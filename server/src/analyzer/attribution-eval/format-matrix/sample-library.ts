/* The `library` group of the stage-2 format test (plan 308, "The owner's
   library"): present-day English from private, commercial books. The list of
   books and everything that names one stay under the corpus folder; the
   committed manifest holds ids, tags, hashes and counts. Reachable from nothing
   in the app. */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parseEpub } from '../../../parsers/epub.js';
import { countWords, FRONT_MATTER_WORD_THRESHOLD } from '../../../parsers/front-matter.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../../../parsers/version.js';
import { hasWrappedLines } from '../../wrapped-lines.js';
import { dialogueTag, pickPassages, type BookPool, type Candidate } from './pick.js';
import { sha256 } from './runner.js';
import { cut, parserSpeech, personOf, SEXUAL_RE, speakersTag } from './sample.js';
import { seeded, tokensOf, truthOf } from './score.js';

export const LIBRARY_PASSAGES = 60;
const PER_LIBRARY_BOOK = 3;
const MIN_BOOKS = 20;
const LONG_SHARE = 0.25;
/* A book's last pages often open another book. */
const STORY_SHARE = 0.85;
const NOT_STORY =
  /contents|copyright|acknowledg|about the|preview|excerpt|sneak|teaser|dedication|also by|glossary|appendix|author|introduction|foreword|afterword|title page|cover|interview|reading group|bonus/i;

const BOOK_ID = /^lib-\d{2}$/;
const GENRES = [
  'fantasy',
  'sf',
  'thriller',
  'literary',
  'young adult',
  "children's",
  'paranormal',
  'humour',
] as const;
const QUOTE_STYLES = ['curly', 'straight', 'single', 'dash'] as const;

/** One book of `<corpus>/library/books.json`. */
export const LibraryBookSchema = z.object({
  id: z.string().regex(BOOK_ID),
  /** The copy under `<corpus>/library/`. */
  file: z.string().min(1),
  title: z.string(),
  author: z.string().min(1),
  genre: z.enum(GENRES),
  decade: z.string().regex(/^(19|20)\d0s$/),
  famous: z.boolean(),
});
export type LibraryBook = z.infer<typeof LibraryBookSchema>;

const oneOf = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values);

/* Strict, and every string from a fixed list or a fixed shape: nothing that
   names a book can be committed. */
const LibraryRowSchema = z
  .strictObject({
    id: z.string().regex(/^lib-\d{2}-\d{2}$/),
    group: z.literal('library'),
    language: z.literal('en'),
    bookId: z.string().regex(BOOK_ID),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    roster: z.string().regex(BOOK_ID),
    long: z.boolean(),
    words: z.number().int().positive(),
    tags: z.strictObject({
      person: oneOf(['first', 'third']),
      quoteStyle: oneOf(QUOTE_STYLES),
      dialogueShare: oneOf(['under 20%', 'between', 'over 50%']),
      speakers: oneOf(['up to 2', '3 to 4', '5 or more']),
      genre: z.enum(GENRES),
      decade: z.string().regex(/^(19|20)\d0s$/),
      famous: oneOf(['yes', 'no']),
    }),
  })
  .refine((p) => p.roster === p.bookId && p.id.startsWith(`${p.bookId}-`), {
    message: 'the ids of a row do not agree',
  });

export const LibraryManifestSchema = z.strictObject({ passages: z.array(LibraryRowSchema) });
export type LibraryRow = z.infer<typeof LibraryRowSchema>;

export interface LibraryChapter {
  title: string;
  body: string;
}

/** The chapters of an EPUB as the app's import gives them. */
export async function epubChapters(path: string): Promise<LibraryChapter[]> {
  const parsed = await parseEpub(Buffer.alloc(0), {
    sourcePath: path,
    extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
  });
  return parsed.chapters.map((c) => ({ title: c.title, body: c.body }));
}

export function quoteStyleOf(text: string): (typeof QUOTE_STYLES)[number] {
  const count = (re: RegExp) => text.match(re)?.length ?? 0;
  const counts = {
    curly: count(/“/g),
    straight: Math.ceil(count(/"/g) / 2),
    /* A mark that opens: one after a space or at the start of a line. */
    single: count(/(?<![\p{L}\p{N}])[‘'](?=[\p{L}\p{N}])/gu),
    dash: count(/^[ \t]*[—–―]/gm),
  };
  return QUOTE_STYLES.reduce((best, style) => (counts[style] > counts[best] ? style : best));
}

const SAID =
  'said|says|asked|asks|replied|answered|whispered|shouted|muttered|murmured|called|cried|added|snapped|yelled';
const NAME = "(\\p{Lu}[\\p{Ll}'’]+)";
const NAMED_RE = new RegExp(`\\b(?:(?:${SAID})[ \\t]+${NAME}|${NAME}[ \\t]+(?:${SAID}))\\b`, 'gu');
const NOT_A_NAME = new Set(['He', 'She', 'They', 'It', 'I', 'We', 'You', 'The', 'And', 'But']);

/* The names beside a speech verb: an estimate of the speakers, made before any
   roster exists. */
function namedSpeakers(text: string): number {
  const names = [...text.matchAll(NAMED_RE)].map((m) => m[1] ?? m[2]);
  return new Set(names.filter((n) => !NOT_A_NAME.has(n))).size;
}

interface Source extends Candidate {
  text: string;
  chapter: number;
}

/* The chapters a passage may come from, with their places in the book. */
function storyChapters(chapters: LibraryChapter[]) {
  const story = chapters
    .map((c, index) => ({ ...c, index }))
    .filter((c) => !NOT_STORY.test(c.title) && countWords(c.body) >= FRONT_MATTER_WORD_THRESHOLD);
  const total = story.reduce((n, c) => n + c.body.length, 0);
  let before = 0;
  return story.filter((c) => {
    const starts = before;
    before += c.body.length;
    return starts < STORY_SHARE * total;
  });
}

const speechOf = (text: string) => parserSpeech(text, { characters: [] });

function candidatesOf(bookId: string, chapters: LibraryChapter[]): Source[] {
  return storyChapters(chapters).flatMap((c) =>
    cut(bookId, `${bookId}-c${c.index}`, c.body, null)
      .filter(
        (s) =>
          !hasWrappedLines(s.text) && !SEXUAL_RE.test(s.text) && speechOf(s.text).length >= 5,
      )
      .map((s) => ({ ...s, chapter: c.index })),
  );
}

function tagsOf(text: string) {
  const speech = speechOf(text);
  const tokens = tokensOf(text, 'en');
  const spoken = truthOf(tokens, speech).filter((s) => s !== null).length;
  return {
    words: tokens.length,
    person: personOf(text, speech),
    quoteStyle: quoteStyleOf(text),
    dialogueShare: dialogueTag(spoken / tokens.length),
    speakers: speakersTag(namedSpeakers(text)),
  };
}

export interface LibrarySample {
  passages: LibraryRow[];
  texts: Map<string, string>;
  /** What each id is, for the corpus folder only. */
  table: Array<Record<string, string | number>>;
}

export async function buildLibrary(
  books: LibraryBook[],
  chaptersOf: (book: LibraryBook) => Promise<LibraryChapter[]>,
  seed: number,
): Promise<LibrarySample> {
  if (books.length < MIN_BOOKS) throw new Error(`${books.length} books: at least ${MIN_BOOKS}`);
  if (new Set(books.map((b) => b.author)).size !== books.length) {
    throw new Error('two books by one author');
  }
  if (new Set(books.map((b) => b.id)).size !== books.length) throw new Error('two books, one id');

  const pools: BookPool<Source>[] = [];
  for (const book of books) {
    const candidates = candidatesOf(book.id, await chaptersOf(book));
    for (const c of candidates) {
      const t = tagsOf(c.text);
      c.bucket = `${t.dialogueShare} / ${t.speakers} / ${t.quoteStyle} / ${t.person}`;
    }
    pools.push({ bookId: book.id, quota: 0, longQuota: 0, candidates });
  }

  /* One each in turn, in a seeded order, up to three; then a quarter of the
     places long, among the books that have a long passage to give. */
  const random = seeded(seed);
  const order = pools
    .map((pool) => ({ pool, key: random() }))
    .sort((a, b) => a.key - b.key)
    .map((x) => x.pool);
  const places = Math.min(LIBRARY_PASSAGES, PER_LIBRARY_BOOK * order.length);
  for (let i = 0; i < places; i++) order[i % order.length].quota++;
  let long = Math.round(LONG_SHARE * places);
  for (const pool of [...order].reverse()) {
    if (long && pool.candidates.some((c) => c.long)) {
      pool.longQuota = 1;
      long--;
    }
  }

  const byId = new Map(books.map((b) => [b.id, b]));
  const out: LibrarySample = { passages: [], texts: new Map(), table: [] };
  const numbers = new Map<string, number>();
  const picked = pickPassages(order, seed).sort((a, b) =>
    a.bookId === b.bookId ? a.chapter - b.chapter || a.start - b.start : a.bookId < b.bookId ? -1 : 1,
  );
  for (const c of picked) {
    const book = byId.get(c.bookId)!;
    const n = (numbers.get(c.bookId) ?? 0) + 1;
    numbers.set(c.bookId, n);
    const id = `${c.bookId}-${String(n).padStart(2, '0')}`;
    const { words, ...tags } = tagsOf(c.text);
    out.texts.set(id, c.text);
    out.passages.push(
      LibraryRowSchema.parse({
        id,
        group: 'library',
        language: 'en',
        bookId: c.bookId,
        sha256: sha256(c.text),
        roster: c.bookId,
        long: c.long,
        words,
        tags: { ...tags, genre: book.genre, decade: book.decade, famous: book.famous ? 'yes' : 'no' },
      }),
    );
    out.table.push({
      id,
      title: book.title,
      author: book.author,
      file: book.file,
      chapter: c.chapter,
      start: c.start,
      end: c.end,
    });
  }
  return out;
}

/** Writes the passages and the id table under the corpus folder, and the
    manifest beside the others. Never over an earlier sample. */
export function writeLibrary(sample: LibrarySample, corpus: string, lists: string): void {
  const manifest = join(lists, 'library.json');
  const table = join(corpus, 'library', 'table.json');
  const passages = join(corpus, 'passages');
  const files = [...sample.texts.keys()].map((id) => join(passages, `${id}.txt`));
  const found = [manifest, table, ...files].find((path) => existsSync(path));
  if (found) throw new Error(`${found} exists: the sample is chosen once`);
  mkdirSync(passages, { recursive: true });
  mkdirSync(join(corpus, 'library'), { recursive: true });
  for (const [id, text] of sample.texts) writeFileSync(join(passages, `${id}.txt`), text, 'utf8');
  writeFileSync(table, JSON.stringify(sample.table, null, 2), 'utf8');
  const rows = sample.passages.map((p) => `    ${JSON.stringify(p)}`).join(',\n');
  writeFileSync(manifest, `{\n  "passages": [\n${rows}\n  ]\n}\n`, 'utf8');
}
