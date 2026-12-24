/* The English sample of the stage-2 format test (plan 308, "Sample" and task 8):
   120 labelled passages and 20 contemporary ones, chosen with a fixed seed from a
   named list of books. Texts, labels and rosters are written under the corpus
   folder; the manifest holds ids, offsets, hashes and tags only. Offsets count in
   the book's text after unwrapping. Reachable from nothing in the app. */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { conventionsFor } from '../../dialogue-structure/lang/index.js';
import { buildNameIndex } from '../../dialogue-structure/name-matcher.js';
import { parseChapterStructure } from '../../dialogue-structure/parser.js';
import { hasWrappedLines } from '../../stage2-output-shape.js';
import { parseRosterSnapshot, type RosterSnapshot } from '../roster-schema.js';
import { parseLabelledChapter } from '../schema.js';
import { loadPdncNovel, parseCsv, PDNC_NOVELS, pythonStrings } from './pdnc.js';
import { sha256, type Passage } from './runner.js';
import { seeded, tokensOf, truthOf, type LabelledSpan } from './score.js';
import { cutPassages, passageTarget, prepareText, setQuoteStyle, textOffset, type QuoteStyle } from './text.js';

export const SAMPLE_SEED = 6180;
const LABELLED = 120;
const LONG_LABELLED = 30;
const PER_BOOK = 7;
const PER_CONTEMPORARY = 5;
const STYLES: readonly QuoteStyle[] = ['straight', 'curly', 'british'];
const UNSCORED = new Set(['_group', '_unknowable']);
const PWF_CHAPTERS = [43, 44, 45, 46];

type Person = 'first' | 'third';
type BookType = 'literary' | 'crime' | "children's" | 'other';

const PDNC_BOOKS: Record<(typeof PDNC_NOVELS)[number], { year: number; type: BookType; person?: Person }> = {
  AHandfulOfDust: { year: 1934, type: 'literary' },
  APassageToIndia: { year: 1924, type: 'literary' },
  ARoomWithAView: { year: 1908, type: 'literary' },
  AlicesAdventuresInWonderland: { year: 1865, type: "children's" },
  AnneOfGreenGables: { year: 1908, type: "children's" },
  Emma: { year: 1815, type: 'literary' },
  HardTimes: { year: 1854, type: 'literary' },
  MansfieldPark: { year: 1814, type: 'literary' },
  OliverTwist: { year: 1838, type: 'literary' },
  Persuasion: { year: 1817, type: 'literary' },
  PrideAndPrejudice: { year: 1813, type: 'literary' },
  TheAgeOfInnocence: { year: 1920, type: 'literary' },
  TheAwakening: { year: 1899, type: 'literary' },
  TheManWhoWasThursday: { year: 1908, type: 'crime' },
  TheMysteriousAffairAtStyles: { year: 1920, type: 'crime', person: 'first' },
  TheSportOfTheGods: { year: 1902, type: 'literary' },
  TheSunAlsoRises: { year: 1926, type: 'literary', person: 'first' },
  WinnieThePooh: { year: 1926, type: "children's" },
};

/** Novels released by their authors under a licence that allows copying. The
    licence is named in the file or on the page at `licencePage`, both on the
    author's own site. */
export const CONTEMPORARY = [
  {
    bookId: 'accelerando',
    title: 'Accelerando',
    author: 'Charles Stross',
    year: 2005,
    licence: 'CC BY-NC-ND 2.5',
    licencePage: 'https://www.antipope.org/charlie/blog-static/fiction/accelerando/accelerando.html',
    file: 'book.html',
    html: true,
    from: /<h2><a name="PART1">/,
    to: /<h3><\/h3>(?![\s\S]*<h3><\/h3>)/,
  },
  {
    bookId: 'eastern-standard-tribe',
    title: 'Eastern Standard Tribe',
    author: 'Cory Doctorow',
    year: 2004,
    licence: 'CC BY-ND-NC 1.0',
    licencePage: 'https://craphound.com/est/Cory_Doctorow_-_Eastern_Standard_Tribe.txt',
    file: 'book.txt',
    html: false,
    from: /^1\.[ \t]*\r?$/m,
    to: /^Acknowledge?ments:?[ \t]*\r?$/m,
  },
  {
    bookId: 'for-the-win',
    title: 'For the Win',
    author: 'Cory Doctorow',
    year: 2010,
    licence: 'CC BY-NC-SA 3.0',
    licencePage: 'https://craphound.com/ftw/download/',
    file: 'book.txt',
    html: false,
    from: /^Part I: The gamers/m,
    to: /^Acknowledge?ments:?[ \t]*\r?$/m,
  },
  {
    bookId: 'down-and-out',
    title: 'Down and Out in the Magic Kingdom',
    author: 'Cory Doctorow',
    year: 2003,
    licence: 'CC BY-NC-SA 1.0',
    licencePage: 'https://craphound.com/down/Cory_Doctorow_-_Down_and_Out_in_the_Magic_Kingdom.txt',
    file: 'book.txt',
    html: false,
    from: /^PROLOGUE[ \t]*\r?$/m,
    to: /^Acknowledge?ments:?[ \t]*\r?$/m,
  },
] as const;

/* A contemporary passage with any of these is not taken. */
const SEXUAL_RE =
  /\b(?:sex\w*|naked\w*|nude\w*|orgasm\w*|erect(?:ion)?|penis|cock|vagina\w*|clit\w*|breasts?|nipples?|groin|crotch|thighs?|fuck(?:s|ed|ing)? (?:me|her|him)|condoms?|arous\w*|masturbat\w*|porn\w*|lust\w*|semen|bondage|whore\w*|rape[ds]?|raping)\b/i;

const ENTITIES: Record<string, string> = {
  quot: '"',
  amp: '&',
  lt: '<',
  gt: '>',
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  copy: '©',
  Mu: 'Μ',
};
const ACCENTS: Record<string, string> = {
  acute: '\u0301',
  grave: '\u0300',
  circ: '\u0302',
  uml: '\u0308',
  cedil: '\u0327',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#\d+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)));
    if (ENTITIES[name]) return ENTITIES[name];
    const accented = /^([a-zA-Z])(acute|grave|circ|uml|cedil)$/.exec(name);
    return accented ? (accented[1] + ACCENTS[accented[2]]).normalize('NFC') : whole;
  });
}

/** The story of a downloaded book, from the `from` mark to the `to` mark: plain
    text, without rules or the dedications to bookshops. */
export function bookBody(raw: string, book: { html?: boolean; from: RegExp; to: RegExp }): string {
  const source = raw.replace(/\r\n?/g, '\n');
  const from = book.from.exec(source)?.index;
  if (from === undefined) throw new Error(`no start mark ${book.from} in the book`);
  const to = book.to.exec(source.slice(from))?.index;
  if (to === undefined) throw new Error(`no end mark ${book.to} in the book`);
  let text = source.slice(from, from + to);
  if (book.html) {
    text = decodeEntities(
      text
        .replace(/\n/g, ' ')
        .replace(/<\/?(?:p|div|h\d|br|hr|li|ul|ol|blockquote|pre)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ''),
    )
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n\n');
  }
  return text
    .replace(/\[\[[\s\S]*?\]\]/g, '')
    .split('\n')
    .filter((l) => !/^\s*(?:#|[=*\-_~# ]{3,})\s*$/.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* The letters and digits of a text outside its audio tags, and each one's offset. */
function lettersOf(text: string): { letters: string; at: number[] } {
  let letters = '';
  const at: number[] = [];
  const untagged = text.replace(/\[[^\]\n]*\]/g, (tag) => ' '.repeat(tag.length));
  for (const m of untagged.matchAll(/[\p{L}\p{N}]/gu)) {
    for (let i = 0; i < m[0].length; i++) at.push(m.index + i);
    letters += m[0];
  }
  return { letters, at };
}

/** Offsets for labelled lines that hold only their text, in reading order,
    compared on letters and digits. A span runs from the line's first to its
    last letter or digit; a line with neither has no span. */
export function locateLines(
  text: string,
  lines: { speakerId: string; text: string }[],
): LabelledSpan[] {
  const whole = lettersOf(text);
  let from = 0;
  return lines.flatMap((line, i) => {
    const want = lettersOf(line.text).letters;
    if (!want) return [];
    const found = whole.letters.indexOf(want, from);
    if (found < 0) throw new Error(`labelled line ${i + 1} is not in the text after the one before`);
    from = found + want.length;
    return [{ speakerId: line.speakerId, start: whole.at[found], end: whole.at[from - 1] + 1 }];
  });
}

const GENDERS: Record<string, 'male' | 'female'> = { M: 'male', F: 'female' };

const slug = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'character';

/** A roster from PDNC's character list, and its ids by PDNC's ids. Groups and
    unknown speakers are not characters. */
export function pdncRoster(csv: string): { roster: RosterSnapshot; ids: Map<string, string> } {
  const characters: RosterSnapshot['characters'] = [{ id: 'narrator', name: 'Narrator' }];
  const ids = new Map<string, string>();
  const used = new Set(['narrator']);
  for (const row of parseCsv(csv)) {
    const name = row['Main Name'];
    if (UNSCORED.has(name)) continue;
    if (name === '_narr') {
      ids.set(row['Character ID'], 'narrator');
      continue;
    }
    let id = slug(name);
    for (let n = 2; used.has(id); n++) id = `${slug(name)}-${n}`;
    used.add(id);
    ids.set(row['Character ID'], id);
    const aliases = pythonStrings(row['Aliases'])
      .filter((a) => a !== name)
      .sort();
    const gender = GENDERS[row['Gender']];
    characters.push({
      id,
      name,
      ...(gender ? { gender } : {}),
      ...(aliases.length ? { aliases } : {}),
    });
  }
  return { roster: { characters }, ids };
}

export const dialogueTag = (share: number) =>
  share > 0.5 ? 'over 50%' : share < 0.2 ? 'under 20%' : 'between';

export const speakersTag = (n: number) => (n <= 2 ? 'up to 2' : n <= 4 ? '3 to 4' : '5 or more');

/** First person when the narration says I more than he, she and they. */
export function personOf(text: string, speech: { start: number; end: number }[]): Person {
  let narration = '';
  let at = 0;
  for (const s of speech) {
    narration += `${text.slice(at, s.start)} `;
    at = s.end;
  }
  narration += text.slice(at);
  const count = (re: RegExp) => narration.match(re)?.length ?? 0;
  return count(/\b(?:I|[Mm]e|[Mm]y)\b/g) > count(/\b(?:[Hh]e|[Ss]he|[Tt]hey|[Hh]im|[Hh]er)\b/g)
    ? 'first'
    : 'third';
}

export interface Candidate {
  bookId: string;
  /** The chapter or book that `start` and `end` count in. */
  unit: string;
  start: number;
  end: number;
  long: boolean;
  /** What the picks are spread over. */
  bucket: string;
}

export interface BookPool<T extends Candidate = Candidate> {
  bookId: string;
  quota: number;
  longQuota: number;
  candidates: T[];
}

/** One passage from each book in turn until every quota is met: the long ones
    first, each from the bucket with the fewest picks so far, by chance within it. */
export function pickPassages<T extends Candidate>(books: BookPool<T>[], seed: number): T[] {
  const random = seeded(seed);
  const picked: T[] = [];
  const inBucket = new Map<string, number>();
  const rounds = Math.max(...books.map((b) => b.quota));
  for (let round = 0; round < rounds; round++) {
    for (const book of books) {
      if (round >= book.quota) continue;
      const mine = picked.filter((p) => p.bookId === book.bookId);
      const long = mine.filter((p) => p.long).length < book.longQuota;
      const open = book.candidates.filter(
        (c) =>
          c.long === long &&
          !mine.some((p) => p.unit === c.unit && c.start < p.end && p.start < c.end),
      );
      if (!open.length) throw new Error(`${book.bookId} has too few passages for its quota`);
      const least = Math.min(...open.map((c) => inBucket.get(c.bucket) ?? 0));
      const best = open.filter((c) => (inBucket.get(c.bucket) ?? 0) === least);
      const choice = best[Math.floor(random() * best.length)];
      inBucket.set(choice.bucket, least + 1);
      picked.push(choice);
    }
  }
  return picked;
}

interface Source extends Candidate {
  text: string;
  /** Labelled speech, offsets into `text`; absent on contemporary passages. */
  lines?: LabelledSpan[];
  chapter?: number;
}

/* The candidates of one labelled or unlabelled text, cut at both lengths. */
function cut(
  bookId: string,
  unit: string,
  text: string,
  spans: LabelledSpan[] | null,
  chapter?: number,
): Source[] {
  return [false, true].flatMap((long) =>
    cutPassages(text, passageTarget('en', long)).map(({ start, end }) => ({
      bookId,
      unit,
      start,
      end,
      long,
      bucket: '',
      chapter,
      text: text.slice(start, end),
      ...(spans
        ? {
            lines: spans
              .filter((s) => s.start < end && s.end > start)
              .map((s) => ({
                speakerId: s.speakerId,
                start: Math.max(s.start, start) - start,
                end: Math.min(s.end, end) - start,
              })),
          }
        : {}),
    })),
  );
}

function parserSpeech(text: string, roster: RosterSnapshot) {
  const conventions = conventionsFor('en')!;
  return parseChapterStructure(text, buildNameIndex(roster.characters, conventions))
    .flatMap((p) => p.spans)
    .filter((s) => s.kind === 'speech')
    .map((s) => ({ speakerId: 'speech', start: s.start, end: s.end }));
}

/* Words of a passage, and those inside the given spans. */
function speechWords(text: string, spans: LabelledSpan[]) {
  const tokens = tokensOf(text, 'en');
  return { words: tokens.length, speech: truthOf(tokens, spans).filter((s) => s !== null).length };
}

const speakerCount = (lines: LabelledSpan[]) =>
  new Set(lines.map((l) => l.speakerId).filter((id) => !UNSCORED.has(id))).size;

function labelledBucket(c: Source): string {
  const { words, speech } = speechWords(c.text, c.lines!);
  return `${dialogueTag(speech / words)} / ${speakersTag(speakerCount(c.lines!))}`;
}

/* Kept: passages the app would give the short format, with something to score. */
const usable = (c: Source) =>
  !hasWrappedLines(c.text) && c.lines!.filter((l) => !UNSCORED.has(l.speakerId)).length >= 3;

interface LabelledBook {
  pool: Omit<BookPool<Source>, 'quota' | 'longQuota'>;
  roster: RosterSnapshot;
  year: string;
  type: BookType;
  person?: Person;
}

function pdncBooks(corpus: string): LabelledBook[] {
  return PDNC_NOVELS.map((novel) => {
    const dir = join(corpus, 'pdnc');
    const { chapter } = loadPdncNovel(dir, novel);
    const csv = readFileSync(join(dir, novel, 'character_info.csv'), 'utf8');
    const { roster, ids } = pdncRoster(csv);
    const spans = chapter.lines.map((l) => ({
      speakerId: ids.get(l.speakerId) ?? '_unknowable',
      start: l.start,
      end: l.end,
    }));
    const bookId = `pdnc-${novel}`;
    const { year, type, person = 'third' } = PDNC_BOOKS[novel];
    return {
      pool: { bookId, candidates: cut(bookId, novel, chapter.chapterText, spans) },
      roster,
      year: String(year),
      type,
      person,
    };
  });
}

/* A committed or hand-corrected chapter, whose lines carry no offsets. */
function chapterCandidates(bookId: string, path: string, roster: RosterSnapshot, chapter: number) {
  const { chapterText, lines } = parseLabelledChapter(JSON.parse(readFileSync(path, 'utf8')));
  const prepared = prepareText(chapterText, 'en');
  /* Only speech is labelled: these files label the narration too. */
  const spoken = lines.filter((l) => l.speakerId !== 'narrator');
  /* A few corrected lines are worded unlike their chapter: they stay unlabelled. */
  const whole = lettersOf(chapterText).letters;
  const held = spoken.filter((l) => whole.includes(lettersOf(l.text).letters));
  if (held.length < spoken.length) {
    console.log(`[format-matrix] ${bookId} ${chapter}: ${spoken.length - held.length} of ${spoken.length} spoken lines are not in the text`);
  }
  const spans = locateLines(chapterText, held).map((s) => ({
    speakerId: s.speakerId,
    start: textOffset(prepared, s.start),
    end: textOffset(prepared, s.end),
  }));
  const known = new Set(roster.characters.map((c) => c.id));
  const stray = spans.find((s) => !known.has(s.speakerId));
  if (stray) throw new Error(`${bookId}: the roster has no ${stray.speakerId}`);
  return cut(bookId, `${bookId}-${chapter}`, prepared.text, spans, chapter);
}

const rosterAt = (path: string) => parseRosterSnapshot(JSON.parse(readFileSync(path, 'utf8')));

function ownBooks(corpus: string, fixtures: string): LabelledBook[] {
  const pwf = join(corpus, 'pwf');
  const pwfRoster = rosterAt(join(pwf, 'playing-with-fire.roster.json'));
  const coalfall = rosterAt(join(fixtures, 'coalfall.roster.json'));
  return [
    {
      pool: {
        bookId: 'coalfall',
        candidates: chapterCandidates('coalfall', join(fixtures, 'coalfall-ch1.en.labelled.json'), coalfall, 1),
      },
      roster: coalfall,
      year: 'unpublished',
      type: 'other',
    },
    {
      pool: {
        bookId: 'playing-with-fire',
        candidates: PWF_CHAPTERS.flatMap((n) =>
          chapterCandidates(
            'playing-with-fire',
            join(pwf, `playing-with-fire-ch${n}.en.labelled.json`),
            pwfRoster,
            n,
          ),
        ),
      },
      roster: pwfRoster,
      year: '2008',
      type: "children's",
    },
  ];
}

export interface Sample {
  passages: Array<Passage & Record<string, unknown>>;
  /** Passage texts and labels by id, rosters by name. */
  texts: Map<string, string>;
  labels: Map<string, LabelledSpan[]>;
  rosters: Map<string, RosterSnapshot>;
  /** Speech words over all labelled passages, as shares of all their words. */
  speech: { words: number; labelled: number; parser: number; byStyle: Record<string, [number, number]> };
}

export function buildSample(corpus: string, fixtures: string): Sample {
  const own = ownBooks(corpus, fixtures);
  const novels = pdncBooks(corpus);
  for (const book of [...own, ...novels]) {
    book.pool.candidates = book.pool.candidates.filter(usable);
    for (const c of book.pool.candidates) c.bucket = labelledBucket(c);
  }

  /* Coalfall is one chapter; Playing with Fire gets the most a book may give, all
     of standard length; the 18 novels share the rest, which novels get one more
     drawn by the seed. */
  const [coalfall, pwf] = own;
  const rest = LABELLED - 1 - PER_BOOK;
  const random = seeded(SAMPLE_SEED);
  const order = novels
    .map((book) => ({ book, key: random() }))
    .sort((a, b) => a.key - b.key)
    .map((x) => x.book);
  const share = (total: number, i: number) =>
    Math.floor(total / order.length) + (i < total % order.length ? 1 : 0);
  const pools: BookPool<Source>[] = [
    { ...coalfall.pool, quota: 1, longQuota: 0 },
    { ...pwf.pool, quota: PER_BOOK, longQuota: 0 },
    ...order.map((book, i) => ({
      ...book.pool,
      quota: share(rest, i),
      /* Counted from the end, so that extra long and extra passages spread. */
      longQuota: share(LONG_LABELLED, order.length - 1 - i),
    })),
  ];
  const books = new Map([...own, ...novels].map((b) => [b.pool.bookId, b]));

  const out: Sample = {
    passages: [],
    texts: new Map(),
    labels: new Map(),
    rosters: new Map(),
    speech: { words: 0, labelled: 0, parser: 0, byStyle: {} },
  };
  const numbers = new Map<string, number>();
  const idFor = (bookId: string) => {
    const n = (numbers.get(bookId) ?? 0) + 1;
    numbers.set(bookId, n);
    return `${bookId}-${String(n).padStart(2, '0')}`;
  };
  const add = (
    c: Source,
    text: string,
    group: 'en' | 'contemporary',
    more: Record<string, unknown>,
    tags: Record<string, string>,
  ) => {
    const id = idFor(c.bookId);
    out.texts.set(id, text);
    out.passages.push({
      id,
      group,
      language: 'en',
      bookId: c.bookId,
      sha256: sha256(text),
      roster: c.bookId,
      ...(c.chapter === undefined ? {} : { chapter: c.chapter }),
      start: c.start,
      end: c.end,
      long: c.long,
      ...more,
      tags,
    });
    return id;
  };

  pickPassages(pools, SAMPLE_SEED).forEach((c, i) => {
    const book = books.get(c.bookId)!;
    const style = STYLES[i % STYLES.length];
    const text = setQuoteStyle(c.text, style);
    const lines = c.lines!;
    const labelled = speechWords(text, lines);
    const parsed = speechWords(text, parserSpeech(text, book.roster));
    out.speech.words += labelled.words;
    out.speech.labelled += labelled.speech;
    out.speech.parser += parsed.speech;
    const byStyle = (out.speech.byStyle[style] ??= [0, 0]);
    byStyle[0] += (100 * labelled.speech) / labelled.words / (LABELLED / STYLES.length);
    byStyle[1] += (100 * parsed.speech) / parsed.words / (LABELLED / STYLES.length);
    const id = add(c, text, 'en', { quoteStyle: style }, {
      person: book.person ?? personOf(text, lines),
      quoteStyle: style,
      dialogueShare: dialogueTag(labelled.speech / labelled.words),
      speakers: speakersTag(speakerCount(lines)),
      bookType: book.type,
      year: book.year,
    });
    out.labels.set(id, lines.filter((l) => !UNSCORED.has(l.speakerId)));
    out.rosters.set(c.bookId, book.roster);
  });

  const none: RosterSnapshot = { characters: [] };
  const sources = new Map<string, string>();
  const contemporary = CONTEMPORARY.map((book, i) => {
    const raw = readFileSync(join(corpus, 'contemporary', book.bookId, book.file), 'utf8');
    sources.set(book.bookId, sha256(raw));
    const text = prepareText(bookBody(raw, book), 'en').text;
    const candidates = cut(book.bookId, book.bookId, text, null).filter(
      (c) => !hasWrappedLines(c.text) && !SEXUAL_RE.test(c.text) && parserSpeech(c.text, none).length >= 5,
    );
    for (const c of candidates) {
      const { words, speech } = speechWords(c.text, parserSpeech(c.text, none));
      c.bucket = dialogueTag(speech / words);
    }
    /* A quarter long: two passages in one book, one in each of the others. */
    return { bookId: book.bookId, quota: PER_CONTEMPORARY, longQuota: i === 0 ? 2 : 1, candidates };
  });
  for (const c of pickPassages(contemporary, SAMPLE_SEED)) {
    const book = CONTEMPORARY.find((b) => b.bookId === c.bookId)!;
    const speech = parserSpeech(c.text, none);
    const counted = speechWords(c.text, speech);
    add(
      c,
      c.text,
      'contemporary',
      {
        source: {
          title: book.title,
          author: book.author,
          licence: book.licence,
          licencePage: book.licencePage,
          fileSha256: sources.get(c.bookId),
        },
      },
      {
        person: personOf(c.text, speech),
        quoteStyle: 'straight',
        dialogueShare: dialogueTag(counted.speech / counted.words),
        bookType: 'other',
        year: String(book.year),
      },
    );
  }
  return out;
}

export function writeSample(sample: Sample, corpus: string, lists: string): void {
  for (const folder of ['passages', 'labels', 'rosters']) {
    mkdirSync(join(corpus, folder), { recursive: true });
  }
  for (const [id, text] of sample.texts) {
    writeFileSync(join(corpus, 'passages', `${id}.txt`), text, 'utf8');
  }
  for (const [id, lines] of sample.labels) {
    writeFileSync(join(corpus, 'labels', `${id}.json`), JSON.stringify(lines), 'utf8');
  }
  for (const [name, roster] of sample.rosters) {
    writeFileSync(join(corpus, 'rosters', `${name}.json`), JSON.stringify(roster, null, 2), 'utf8');
  }
  const passages = sample.passages.map((p) => `    ${JSON.stringify(p)}`).join(',\n');
  writeFileSync(join(lists, 'manifest.json'), `{\n  "passages": [\n${passages}\n  ]\n}\n`, 'utf8');
}

/** Passages and books behind each tag value, per group. */
export function tagTable(passages: Sample['passages']): string {
  const rows = new Map<string, { en: number; contemporary: number; books: Set<string> }>();
  for (const p of passages) {
    for (const [tag, value] of Object.entries(p.tags as Record<string, string>)) {
      const key = `${tag} | ${value}`;
      const row = rows.get(key) ?? { en: 0, contemporary: 0, books: new Set<string>() };
      row[p.group === 'en' ? 'en' : 'contemporary']++;
      row.books.add(p.bookId);
      rows.set(key, row);
    }
  }
  return [
    '| tag | value | labelled | contemporary | novels |',
    '|---|---|---|---|---|',
    ...[...rows.keys()].sort().map((key) => {
      const r = rows.get(key)!;
      return `| ${key} | ${r.en} | ${r.contemporary} | ${r.books.size}${r.books.size < 4 ? ' (few books)' : ''} |`;
    }),
  ].join('\n');
}
