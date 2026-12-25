/* The German, Spanish, French, Chinese and Japanese passages of the stage-2
   format test (plan 308, "Sample" and task 8): 60 a language from a named list
   of Project Gutenberg fiction, chosen with a fixed seed. Only the listed files
   are opened. No labels; the rosters are made later. Offsets count in the book's
   text after unwrapping. Reachable from nothing in the app. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conventionsFor } from '../../dialogue-structure/lang/index.js';
import { buildNameIndex } from '../../dialogue-structure/name-matcher.js';
import { parseChapterStructure } from '../../dialogue-structure/parser.js';
import { hasWrappedLines } from '../../stage2-output-shape.js';
import { sha256, type Passage } from './runner.js';
import { dialogueTag, pickPassages, type BookPool, type Candidate } from './pick.js';
import { tokensOf, truthOf } from './score.js';
import { cutPassages, passageTarget, prepareText } from './text.js';

export const OTHER_LANGUAGES = ['de', 'es', 'fr', 'zh', 'ja'] as const;
export type OtherLanguage = (typeof OTHER_LANGUAGES)[number];

const PER_LANGUAGE = 60;
const LONG_PER_LANGUAGE = 15;
/** The most passages one book may give. */
export const PER_BOOK_OTHER = 6;
const MIN_SPEECH_SPANS = 5;
/* A file's front matter, or a translator's or transcriber's note, is not the
   book. */
const NOTE_RE =
  /^(?:Produced by |Title: |A note from the digitizer)|この翻訳は|翻訳底本|翻訳後記|Anmerkungen zur Transkription/m;

export interface OtherBook {
  /** Project Gutenberg id, and the file name. */
  id: number;
  title: string;
  author: string;
  /** First publication; for a modern translation, its release. */
  year: number;
  /** A modern translation: used only for what the other books cannot give. */
  modern?: true;
}

const book = (id: number, title: string, author: string, year: number): OtherBook => ({
  id,
  title,
  author,
  year,
});

const modern = (id: number, title: string, author: string, year: number): OtherBook => ({
  ...book(id, title, author, year),
  modern: true,
});

/* Title and author as the Gutenberg catalogue gives them. */
export const OTHER_BOOKS: Record<OtherLanguage, OtherBook[]> = {
  de: [
    book(24782, 'Der Dunkelgraf', 'Ludwig Bechstein', 1854),
    book(27220, 'Himmelsvolk', 'Waldemar Bonsels', 1915),
    book(28042, 'Die Leute von Seldwyla, Band 2', 'Gottfried Keller', 1874),
    book(34811, 'Buddenbrooks', 'Thomas Mann', 1901),
    book(35312, 'Aus dem Leben eines Taugenichts', 'Joseph von Eichendorff', 1826),
    book(35328, 'Königliche Hoheit', 'Thomas Mann', 1909),
    book(50285, 'Dr. Mabuse, der Spieler', 'Norbert Jacques', 1921),
    book(50528, 'Pitt und Fox', 'Friedrich Huch', 1909),
    book(64414, 'Der Jäger von Fall', 'Ludwig Ganghofer', 1883),
    book(65661, 'Der Zauberberg. Erster Band', 'Thomas Mann', 1924),
    book(65662, 'Der Zauberberg. Zweiter Band', 'Thomas Mann', 1924),
    book(75802, 'Der Steppenwolf', 'Hermann Hesse', 1927),
    book(76360, 'Die Elixiere des Teufels', 'E. T. A. Hoffmann', 1815),
    book(77073, 'Die Flucht der Beate Hoyermann', 'Thea von Harbou', 1916),
    book(78125, 'Liebe ist ewig', 'Wilhelm von Polenz', 1900),
  ],
  es: [
    book(2000, 'Don Quijote', 'Miguel de Cervantes Saavedra', 1605),
    book(23035, 'Quilito', 'Carlos María Ocantos', 1891),
    book(23236, 'Mare nostrum', 'Vicente Blasco Ibáñez', 1918),
    book(25640, 'Los argonautas', 'Vicente Blasco Ibáñez', 1914),
    book(25777, 'El idilio de un enfermo', 'Armando Palacio Valdés', 1884),
    book(26655, 'Tristán o el pesimismo', 'Armando Palacio Valdés', 1906),
    book(26771, 'Thespis (novelas cortas y cuentos)', 'Carlos Octavio Bunge', 1907),
    book(26983, 'Sangre y arena', 'Vicente Blasco Ibáñez', 1908),
    book(52597, 'Insolación y Morriña', 'Emilia Pardo Bazán', 1889),
    book(55514, 'Cuentos de amor', 'Emilia Pardo Bazán', 1898),
  ],
  fr: [
    book(2419, 'La dame aux camélias', 'Alexandre Dumas fils', 1848),
    book(2650, 'Du côté de chez Swann', 'Marcel Proust', 1913),
    book(4791, 'Voyage au Centre de la Terre', 'Jules Verne', 1864),
    book(5097, 'Vingt mille Lieues Sous Les Mers', 'Jules Verne', 1870),
    book(13951, 'Les trois mousquetaires', 'Alexandre Dumas', 1844),
    book(14287, "L'île mystérieuse", 'Jules Verne', 1875),
    book(17989, 'Le comte de Monte-Cristo, Tome I', 'Alexandre Dumas', 1844),
    book(19919, 'Maman Léo', 'Paul Féval', 1869),
    book(24850, 'Lourdes', 'Émile Zola', 1894),
    book(32854, 'Arsène Lupin, gentleman-cambrioleur', 'Maurice Leblanc', 1907),
    book(38674, 'De la terre à la lune', 'Jules Verne', 1865),
    book(62215, "Le Fantôme de l'Opéra", 'Gaston Leroux', 1910),
    book(76724, 'La chasse au météore', 'Jules Verne', 1908),
    book(78101, "L'homme à l'Hispano", 'Pierre Frondaie', 1925),
  ],
  zh: [
    book(23835, '隋唐演義', '褚人穫', 1695),
    book(23838, '楊家將', '熊大木', 1606),
    book(23863, '水滸傳', '施耐庵', 1589),
    book(23910, '封神演義', '陸西星', 1605),
    book(23950, '三國志演義', '羅貫中', 1522),
    book(23962, '西遊記', '吳承恩', 1592),
    book(24029, '冷眼观', '王浚卿', 1907),
    book(24032, '儒林外史', '吳敬梓', 1750),
    book(24231, '韓湘子全傳', '楊爾曾', 1623),
    book(25128, '孽海花', '曾樸', 1905),
    book(25187, '花月痕', '魏子安', 1888),
    book(25521, '玉梨魂', '徐枕亞', 1912),
  ],
  ja: [
    book(1982, '羅生門', '芥川龍之介', 1917),
    book(31757, 'お目出たき人', '武者小路実篤', 1911),
    book(32941, '何處へ', '正宗白鳥', 1908),
    book(33307, '友情', '武者小路実篤', 1919),
    book(34084, '法螺男爵旅土産', '佐々木邦', 1910),
    book(35327, 'あめりか物語', '永井荷風', 1908),
    book(36459, '羹', '谷崎潤一郎', 1912),
    book(34013, '血笑記', 'Leonid Andreyev, tr. 二葉亭四迷', 1908),
    /* Kiyotoshi Hayashi's translations: the books above cannot give 60. */
    modern(32978, '下宿人', 'Marie Belloc Lowndes, tr. Kiyotoshi Hayashi', 2010),
    modern(34158, '入れかわった男', 'E. Phillips Oppenheim, tr. Kiyotoshi Hayashi', 2010),
    modern(35018, '雲形紋章', 'John Meade Falkner, tr. Kiyotoshi Hayashi', 2011),
    modern(36358, '火星の記憶', 'Raymond F. Jones, tr. Kiyotoshi Hayashi', 2011),
    modern(39287, '苦悶の欄', 'Earl Derr Biggers, tr. Kiyotoshi Hayashi', 2012),
    modern(41325, '幽霊書店', 'Christopher Morley, tr. Kiyotoshi Hayashi', 2012),
  ],
};

/** The marks that open speech in each language's books. */
const MARKS: Record<OtherLanguage, Record<string, RegExp>> = {
  de: { '„“': /„/g, '»«': /»(?=\p{L})/gu, '«»': /«(?=\p{L})/gu, '""': /"[^"\n]*"/g },
  es: { dash: /^[ \t]*(?:--|[—–―-])/gm, '«»': /«/g, '“”': /“/g },
  fr: { dash: /^[ \t]*(?:--|[—–―-])/gm, '«»': /«/g },
  zh: { '「」': /「/g, '『』': /『/g, '“”': /“/g, '""': /"[^"\n]*"/g },
  ja: { '「」': /「/g, '『』': /『/g },
};

/** The mark that opens most often in a passage, or `none`. */
export function dialogueMark(text: string, language: OtherLanguage): string {
  let best = 'none';
  let most = 0;
  for (const [mark, re] of Object.entries(MARKS[language])) {
    const n = text.match(re)?.length ?? 0;
    if (n > most) [best, most] = [mark, n];
  }
  return best;
}

interface OtherCandidate extends Candidate {
  text: string;
  speech: { speakerId: string; start: number; end: number }[];
}

function spokenShare(text: string, speech: OtherCandidate['speech'], language: OtherLanguage) {
  const tokens = tokensOf(text, language);
  return truthOf(tokens, speech).filter((s) => s !== null).length / tokens.length;
}

/** The passages of one book's source that the app would give the short format and
    that hold dialogue. */
export function otherCandidates(
  source: string,
  bookId: string,
  language: OtherLanguage,
): OtherCandidate[] {
  const text = prepareText(source.replace(/\r\n?/g, '\n'), language).text;
  const names = buildNameIndex([], conventionsFor(language)!);
  return [false, true].flatMap((long) =>
    cutPassages(text, passageTarget(language, long)).flatMap(({ start, end }) => {
      const passage = text.slice(start, end);
      if (hasWrappedLines(passage) || NOTE_RE.test(passage)) return [];
      const speech = parseChapterStructure(passage, names)
        .flatMap((p) => p.spans)
        .filter((s) => s.kind === 'speech')
        .map((s) => ({ speakerId: 'speech', start: s.start, end: s.end }));
      if (speech.length < MIN_SPEECH_SPANS) return [];
      return {
        bookId,
        unit: bookId,
        start,
        end,
        long,
        /* Picks are spread over how much of a passage is spoken. Spreading over
           marks would favour passages that only quote a word or a title. */
        bucket: dialogueTag(spokenShare(passage, speech, language)),
        text: passage,
        speech,
      };
    }),
  );
}

export interface OtherSample {
  passages: Array<Passage & Record<string, unknown>>;
  texts: Map<string, string>;
}

/* One more for each book in turn that has room, until `left` are given out. */
function deal(counts: number[], room: number[], order: number[], left: number): number {
  let gave = true;
  while (left > 0 && gave) {
    gave = false;
    for (const i of order) {
      if (left > 0 && counts[i] < room[i]) {
        counts[i]++;
        left--;
        gave = true;
      }
    }
  }
  return left;
}

/** How many passages, and how many long ones, each book gives: shared as evenly
    as the books' candidates allow, at most 6 a book, a quarter long. Modern
    translations make up only what the other books cannot. */
export function quotas(
  books: { modern?: true; standard: number; long: number }[],
  total = PER_LANGUAGE,
  longTotal = LONG_PER_LANGUAGE,
): { quota: number[]; longQuota: number[] } {
  const all = books.map((_, i) => i);
  const room = books.map((b) => Math.min(PER_BOOK_OTHER, b.standard));
  const quota = books.map(() => 0);
  let left = deal(
    quota,
    room,
    all.filter((i) => !books[i].modern),
    total,
  );
  left = deal(
    quota,
    room,
    all.filter((i) => books[i].modern),
    left,
  );
  if (left) throw new Error(`the books give ${total - left} passages of ${total}`);
  /* A long passage covers about three standard ones, so a book with few of
     those keeps to standard. */
  const longRoom = books.map((b, i) =>
    Math.max(0, Math.min(b.long, quota[i], Math.floor((b.standard - quota[i]) / 4))),
  );
  const longQuota = books.map(() => 0);
  left = deal(longQuota, longRoom, [...all].reverse(), longTotal);
  if (left) throw new Error(`the books give ${longTotal - left} long passages of ${longTotal}`);
  return { quota, longQuota };
}

/** 60 passages a language from its listed books. */
export function otherPassages(
  booksDir: string,
  seed: number,
  lists: Partial<Record<OtherLanguage, OtherBook[]>> = OTHER_BOOKS,
): OtherSample {
  const out: OtherSample = { passages: [], texts: new Map() };
  for (const language of OTHER_LANGUAGES) {
    const books = lists[language];
    if (!books) continue;
    const about = new Map<string, OtherBook & { fileSha256: string }>();
    const found = books.map((b) => {
      const source = readFileSync(join(booksDir, language, `${b.id}.txt`), 'utf8');
      const bookId = `${language}-${b.id}`;
      about.set(bookId, { ...b, fileSha256: sha256(source) });
      return { bookId, candidates: otherCandidates(source, bookId, language) };
    });
    const { quota, longQuota } = quotas(
      found.map(({ candidates }, i) => ({
        modern: books[i].modern,
        standard: candidates.filter((c) => !c.long).length,
        long: candidates.filter((c) => c.long).length,
      })),
    );
    const pools: BookPool<OtherCandidate>[] = found
      .map((pool, i) => ({ ...pool, quota: quota[i], longQuota: longQuota[i] }))
      .filter((pool) => pool.quota > 0);

    const numbers = new Map<string, number>();
    for (const c of pickPassages(pools, seed)) {
      const n = (numbers.get(c.bookId) ?? 0) + 1;
      numbers.set(c.bookId, n);
      const id = `${c.bookId}-${String(n).padStart(2, '0')}`;
      const { id: gutenberg, title, author, year, fileSha256 } = about.get(c.bookId)!;
      out.texts.set(id, c.text);
      out.passages.push({
        id,
        group: 'other',
        language,
        bookId: c.bookId,
        sha256: sha256(c.text),
        roster: c.bookId,
        start: c.start,
        end: c.end,
        long: c.long,
        source: { gutenberg, title, author, fileSha256 },
        tags: {
          dialogueShare: c.bucket,
          dialogueMark: dialogueMark(c.text, language),
          year: String(year),
        },
      });
    }
  }
  return out;
}

/** One row a language: books, passages, the passages' main marks, and the years. */
export function languageTable(passages: OtherSample['passages']): string {
  return [
    '| language | books | passages | long | dialogue marks (passages) | period |',
    '|---|---|---|---|---|---|',
    ...OTHER_LANGUAGES.flatMap((language) => {
      const mine = passages.filter((p) => p.group === 'other' && p.language === language);
      if (!mine.length) return [];
      const marks = new Map<string, number>();
      for (const p of mine) {
        const mark = (p.tags as Record<string, string>).dialogueMark;
        marks.set(mark, (marks.get(mark) ?? 0) + 1);
      }
      const years = mine.map((p) => Number((p.tags as Record<string, string>).year));
      const list = [...marks].map(([mark, n]) => `${mark} ${n}`).join(', ');
      return `| ${language} | ${new Set(mine.map((p) => p.bookId)).size} | ${mine.length} | ${
        mine.filter((p) => p.long).length
      } | ${list} | ${Math.min(...years)} to ${Math.max(...years)} |`;
    }),
  ].join('\n');
}
