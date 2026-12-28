/* Plain text + Markdown parser. Splits chapters on Markdown headings
   (#, ##), `Chapter N` lines, and a broader set of common chapter-equivalent
   markers (Day One, Part I, Prologue, etc.). Falls back to one chapter
   holding everything. */

import type { ChapterHint, ManuscriptFormat } from '../store/manuscripts.js';
import {
  tagExcitedDialog,
  tagHesitantDialog,
  tagMarkdownEmphasis,
  tagShoutingDialog,
} from './audio-tags.js';
import { nonEnglishHeadingLexicon } from '../tts/language-registry.js';
import {
  hasCjkChar,
  isJapaneseText,
  readingCovers,
  CELL_BAR,
  KANA_CHARS,
  REPEAT_MARK,
  UNREADABLE_RE,
} from '../util/cjk.js';

/* Heading detection — built from three alternatives:
   1) Markdown H1/H2 (`# Foo` or `## Foo`).
   2) Numbered section: `<keyword> <number>` where number is Arabic, Roman,
      or English ordinal/cardinal up to ninety-nine. Covers `Chapter 3`,
      `Day Two`, `Part IV`, `Book Twenty-One`, `Act V`, etc.
   3) Standalone section markers that don't need a number: `Prologue`,
      `Epilogue`, `Interlude`, `Preface`, `Introduction`, `Afterword`,
      `Foreword`. The `\b` boundary avoids matching `Prologueia` etc.

   Length cap on the calling side (≤120 chars) keeps mid-paragraph lines
   that happen to start with one of these tokens from misfiring.

   Non-English keywords from the language registry are unioned in so that
   Capítulo/Kapitel/Глава etc. split chapters without knowing the language
   at parse time. */

/* Union of English + non-English alternatives for language-agnostic parsing. */
const NE_LEX = nonEnglishHeadingLexicon();
const DIVISION_KEYWORDS = ['part', 'book', 'act', 'section', 'scene'];
const ALL_HEADING_KEYWORDS = [
  ...['chapter', 'day', ...DIVISION_KEYWORDS],
  ...NE_LEX.keywords,
].join('|');
const CHAPTER_KEYWORDS = ['chapter', 'day', ...NE_LEX.keywords].join('|');
const ALL_NUMBER_WORDS = [
  'one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen',
  'fifteen','sixteen','seventeen','eighteen','nineteen','twenty','thirty','forty','fifty','sixty','seventy',
  'eighty','ninety','hundred',
  ...NE_LEX.numberWords,
].join('|');

/* `ALL_STANDALONE_TERMS` is every standalone-heading word across every
   registry language (Latin/Cyrillic AND CJK) — used as-is by
   `BARE_STANDALONE_HEADING_RE` below, which anchors on `\s*$` and so has no
   trouble with CJK codepoints. `CHAPTER_HEADING_RE`'s standalone alternative
   is different: it anchors with `\b`, and `\b` is ASCII-\w-based — it never
   borders a Han/Kana codepoint, so a CJK term placed there can never match
   (issue #1576). Split the union in two: `ALL_STANDALONE` (Latin/Cyrillic
   only) feeds the `\b`-bounded alternative; the CJK subset is folded into
   the whole-line-anchored `CJK_STANDALONE` alternative instead, which uses
   `CJK_SEP` (whitespace/separator/end-of-line) rather than `\b`. */
const ALL_STANDALONE_TERMS = [
  'prologue','epilogue','interlude','preface','introduction','afterword','foreword',
  ...NE_LEX.standalone,
];
const ALL_STANDALONE = ALL_STANDALONE_TERMS.filter((s) => !hasCjkChar(s)).join('|');

/* Numbered-section number: Arabic digit, Roman numeral, or English/non-English word
   form (with optional compound for 21–99: "twenty-one", "thirty two", …). */
const NUMBER_PART = `(?:[ivxlcdm\\d]+|(?:${ALL_NUMBER_WORDS})(?:[-\\s](?:${ALL_NUMBER_WORDS}))?)`;

/* CJK (zh/ja) chapter headings are the CIRCUMFIX `第<number>章` — keyword
   *after* the number, no whitespace between them, and kanji/fullwidth
   numerals that NUMBER_PART doesn't cover. The Latin `KEYWORD \s NUMBER`
   shape above can never match this, so it needs its own alternative.

   MUST be whole-line anchored: the number+ender must be followed by
   end-of-line or a separator, never arbitrary prose. A naive prefix match
   (`^第[…]+[章話…]`) also matches mid-sentence text like `第三章で述べたよう
   に…` ("as stated in chapter 3…") and compounds like `第二部隊が丘を…`
   (第N部隊 = "the Nth squad") — and parseText deletes a matched line as the
   chapter title, silently eating prose. The lookahead below caps the whole
   line at CJK_HEADING_MAX_LEN chars (a real CJK heading is short) and the
   trailing group only allows a separator or end-of-string right after the
   ender character, so a continuation like `で`/`が`/`隊` fails the match. */
const CJK_HEADING_MAX_LEN = 20;
const CJK_NUMBER = '[0-9０-９〇一二三四五六七八九十百千]+';
const CJK_ENDER = '[章話回節部幕巻]'; // 章話回節部幕巻
const CJK_SEP = '(?:[\\s：:—-]|$)'; // whitespace, fullwidth/halfwidth colon, em-dash, hyphen, or end-of-line
/* Base full-form CJK standalone headings, unioned with the CJK subset of
   the registry's per-language `headingLexicon.standalone` (issue #1576) —
   single-token terms like 序/跋 (zh) and あとがき/前書き (ja) that can only
   ever reach a chapter split through this whole-line-anchored alternative,
   never the `\b`-bounded `ALL_STANDALONE` above. */
const CJK_STANDALONE_TERMS = [
  ...new Set(['序章', '終章', 'プロローグ', 'エピローグ', ...ALL_STANDALONE_TERMS.filter(hasCjkChar)]),
];
const CJK_STANDALONE = CJK_STANDALONE_TERMS.join('|'); // 序章|終章|プロローグ|エピローグ|序|跋|あとがき|前書き
const CJK_HEADING_ALT = `(?=.{1,${CJK_HEADING_MAX_LEN}}$)(?:第${CJK_NUMBER}${CJK_ENDER}${CJK_SEP}|(?:${CJK_STANDALONE})${CJK_SEP})`; // 第<number><ender>

const CHAPTER_HEADING_RE = new RegExp(
  `^(?:#{1,2}\\s+\\S|(?:${ALL_HEADING_KEYWORDS})\\s+${NUMBER_PART}\\b|(?:${ALL_STANDALONE})\\b|${CJK_HEADING_ALT})`,
  'iu',
);

/* "Bare" heading detection — used to decide whether to look ahead for a
   subtitle on the next non-empty line. A bare heading is just `Chapter 3`,
   `Day Two`, or `Prologue` with no descriptive text; books commonly put
   the chapter name on a separate line below. A heading like
   `Chapter 3: The Beginning` is already self-descriptive — no merge. */
const BARE_NUMBERED_HEADING_RE = new RegExp(
  `^(?:${ALL_HEADING_KEYWORDS})\\s+${NUMBER_PART}\\s*$`,
  'iu',
);
/* Uses the FULL (Latin/Cyrillic + CJK) term union, not the `\b`-bounded
   `ALL_STANDALONE` above — this pattern anchors on `\s*$`, which has no
   CJK boundary problem, so a CJK bare heading (`序`, `跋`, …) still needs
   to be recognised here. */
const BARE_STANDALONE_HEADING_RE = new RegExp(
  `^(?:${ALL_STANDALONE_TERMS.join('|')})\\s*$`,
  'iu',
);

/* Cap on subtitle line length. Real chapter names rarely exceed 80 chars;
   anything longer is almost certainly a body sentence. Re-used by the
   first-line-promotion path in chapters/refresh-titles (plan 70b). */
export const MAX_SUBTITLE_LEN = 80;

/* Words that are conventionally lowercased mid-title. A title-cased
   candidate is allowed to drop these without disqualifying. */
const TITLE_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'at',
  'in',
  'on',
  'by',
  'to',
  'for',
  'but',
  'with',
  'from',
  'into',
  'over',
  'under',
  'as',
  'vs',
  'via',
]);

/* A subtitle must "look like a title" — first word capitalised, every
   subsequent word either capitalised or a known stopword. Rules out body
   prose like "First body" (capital + lowercase non-stopword) without
   rejecting real titles like "The Cook's Particular Soup" or "Storms,
   In Practice". Numeric/punctuation-only tokens are skipped. */
export function looksLikeTitle(s: string): boolean {
  const words = s.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}']+$/gu, '');
    if (word.length === 0) continue;
    const first = word[0];
    if (/\p{Lu}/u.test(first)) continue; // uppercase letter (any script)
    if (/\p{Nd}/u.test(first)) continue; // decimal digit
    if (i === 0) return false;
    if (TITLE_STOPWORDS.has(word.toLowerCase())) continue;
    return false;
  }
  return true;
}

/* Heading lines are short. Anything longer than this is almost certainly a
   sentence that just happens to begin with a heading-keyword token (e.g.
   "Day after day, she returned to the lighthouse..."). */
export const MAX_HEADING_LEN = 120;

/* Strip cosmetic decoration that plaintext manuscripts often wrap around
   chapter markers: `+ DAY ONE +`, `=== Chapter 3 ===`, `*** Prologue ***`,
   `~~ Part I ~~`. Preserves `#` so markdown H1/H2 still match the regex's
   markdown branch. Symmetric strip on both ends. */
function normaliseHeading(line: string): string {
  return line.replace(/^[^\p{L}\p{N}#]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '');
}

/* True for a line parseText splits on as a chapter KEYWORD + NUMBER heading (`CHAPTER I.`,
   `Chapter One`, `Chapter 3: The Beginning`, `第3章`) — the same regex and decoration
   strip the split itself uses, minus the standalone words (Prologue, Preface, …) and the
   English divisions above chapters (Part, Book, Act, Scene), which say nothing about how
   the book numbers its chapters: a book of four `Book N` parts is still all chapters to
   find. The keyword list is `chapter`, `day` and every non-English lexicon keyword, so a
   non-English division (`Часть 1`, `Parte 1`, `Partie 2`, `Teil 3`, `Libro 1`, `Livre 2`,
   `Buch 1`) and the French lexicon's `Section 1` count as chapter headings here. That only
   leaves such a book alone, never worse than before the numeral rewrite.
   pdf.ts asks it whether a text already has real chapter headings (#6046). */
const NUMBERED_HEADING_RE = new RegExp(
  `^(?:(?:${CHAPTER_KEYWORDS})\\s+${NUMBER_PART}\\b|(?=.{1,${CJK_HEADING_MAX_LEN}}$)第${CJK_NUMBER}${CJK_ENDER}${CJK_SEP})`,
  'iu',
);
export function isNumberedChapterHeading(line: string): boolean {
  if (line.length > MAX_HEADING_LEN) return false;
  const norm = normaliseHeading(line);
  return norm.length > 0 && NUMBERED_HEADING_RE.test(norm);
}

/* Filename pattern used to auto-detect Author / Series / Position / Title.
   Matches `Author - Series 01 - Title.ext` and a few common variants. */
const FILENAME_RE = /^(?<author>.+?)\s+-\s+(?<series>.+?)\s+(?<pos>\d+)\s+-\s+(?<title>.+)$/;

export interface ParsedManuscript {
  format: ManuscriptFormat;
  title: string;
  sourceText: string;
  chapters: ChapterHint[];
  /** Best-effort metadata detected from filename / EPUB OPF. Null when not found. */
  author: string | null;
  series: string | null;
  seriesPosition: number | null;
  /** True when series / seriesPosition came from a title-parenthetical
      heuristic (parseSeriesFromTitle) rather than authoritative metadata
      (Calibre OPF tags or filename). The frontend surfaces this as a
      "auto-extracted from title — verify" chip on the confirm screen so
      the user knows the value is a guess and can override. */
  seriesFromTitle: boolean;
}

/** Pull `Author - Series N - Title` out of a filename. Returns nulls when the
    filename doesn't match. */
export function parseFilenameMetadata(fileName?: string): {
  author: string | null;
  series: string | null;
  seriesPosition: number | null;
  title: string | null;
} {
  if (!fileName) return { author: null, series: null, seriesPosition: null, title: null };
  const stem = fileName.replace(/\.[^.]+$/, '').trim();
  const m = FILENAME_RE.exec(stem);
  if (!m?.groups) return { author: null, series: null, seriesPosition: null, title: null };
  return {
    author: m.groups.author?.trim() || null,
    series: m.groups.series?.trim() || null,
    seriesPosition: m.groups.pos ? parseInt(m.groups.pos, 10) : null,
    title: m.groups.title?.trim() || null,
  };
}

/* Conservative title-parenthetical heuristic for series extraction.
   Matches `(<series> Book N)` or `(<series> #N)` at the end of a title,
   case-insensitive, decimal positions allowed for novellas (e.g. 1.5).
   Anything else passes through untouched — keeps false-positives low on
   ordinary subtitles like "(Revised Edition)" or "(A Novel)". */
/* The pattern, as a regex, was
     /^(?<title>.+?)\s*\((?<series>.+?)\s+(?:Book|#)\s*(?<pos>\d+(?:\.\d+)?)\)\s*$/i
   but its lazy series rescanned to the end of the title from every `(`, so 40 KB of
   `( ` held an import for 4.5 s (#5765). `seriesFromTitle` returns what it returned,
   in one backward parse of the fixed tail and one forward pass over the openers:
   the `)` is the last non-space character, the position digits sit before it, and
   `Book`/`#` before them; the lazy title and series then take the first `(` that
   leaves both non-empty and free of line terminators. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
const SPACE = /\s/;
const DIGIT = /[0-9]/;
const BOOK = /^book$/i;

function seriesFromTitle(s: string): { title: string; series: string; pos: string } | null {
  let r = s.length - 1;
  while (r >= 0 && SPACE.test(s[r]!)) r--;
  if (r < 0 || s[r] !== ')') return null;
  const digitsBefore = (end: number): number => {
    let i = end;
    while (i >= 0 && DIGIT.test(s[i]!)) i--;
    return i + 1; // start of the digit run ending at `end`
  };
  // where the token (`Book` or `#`) starts when `p` is where the position starts
  const tokenStart = (p: number): number => {
    let i = p - 1;
    while (i >= 0 && SPACE.test(s[i]!)) i--;
    if (i >= 0 && s[i] === '#') return i;
    if (i >= 3 && BOOK.test(s.slice(i - 3, i + 1))) return i - 3;
    return -1;
  };
  let p = digitsBefore(r - 1);
  if (p > r - 1) return null;
  let ts = tokenStart(p);
  if (ts < 0 && p >= 2 && s[p - 1] === '.') {
    const q = digitsBefore(p - 2);
    if (q <= p - 2) {
      p = q;
      ts = tokenStart(p);
    }
  }
  // `\s+` before the token; w is where that run of spaces starts
  if (ts < 1 || !SPACE.test(s[ts - 1]!)) return null;
  let w = ts - 1;
  while (w > 0 && SPACE.test(s[w - 1]!)) w--;

  const firstLT = s.search(LINE_TERMINATOR);
  // nextLT[i]: the first line terminator at or after i (s.length when none)
  const nextLT = new Array<number>(s.length + 1);
  nextLT[s.length] = s.length;
  for (let i = s.length - 1; i >= 0; i--) nextLT[i] = LINE_TERMINATOR.test(s[i]!) ? i : nextLT[i + 1]!;
  let spaceFrom = 0; // start of the run of spaces ending just before the current index
  for (let q = 0; q <= ts - 3; q++) {
    if (q > 0 && !SPACE.test(s[q - 1]!)) spaceFrom = q;
    if (s[q] !== '(' || q < 1) continue;
    const titleEnd = Math.max(1, spaceFrom);
    if (firstLT !== -1 && firstLT < titleEnd) return null; // a later `(` only lengthens the title
    const seriesEnd = Math.max(q + 2, w);
    if (nextLT[q + 1]! < seriesEnd) continue;
    return { title: s.slice(0, titleEnd), series: s.slice(q + 1, seriesEnd), pos: s.slice(p, r) };
  }
  return null;
}

/** Try to split a `(Series Book N)` / `(Series #N)` suffix off the title.
    Returns the cleaned title and the extracted series/seriesPosition on
    a hit; otherwise the input title passes through and series is null. */
export function parseSeriesFromTitle(rawTitle: string): {
  title: string;
  series: string | null;
  seriesPosition: number | null;
} {
  const trimmed = rawTitle.trim();
  const m = seriesFromTitle(trimmed);
  if (!m) return { title: trimmed, series: null, seriesPosition: null };
  return {
    title: m.title.trim(),
    series: m.series.trim(),
    seriesPosition: parseFloat(m.pos),
  };
}

/* Look ahead from `startIdx` for a line that looks like a chapter
   subtitle following a bare numbered/standalone heading. Skips blank
   lines, then validates the next non-empty line.

   Returns { text, consumedIndex } on hit (caller advances past
   consumedIndex so the subtitle doesn't bleed into the chapter body),
   or null when no subtitle is detected.

   Heuristics — a candidate qualifies as a subtitle when it is:
   - ≤ MAX_SUBTITLE_LEN chars
   - Not itself a chapter heading (don't eat the next chapter)
   - Doesn't end with `.` or `!` (those signal a full sentence). `?`
     and `:` are allowed — chapter titles like "Who Killed Roger
     Ackroyd?" and "An Encounter: First Light" are legitimate.
   - Looks like a title (title-case-with-stopwords rule — see
     `looksLikeTitle`). This is the key filter that distinguishes a
     real subtitle from a sentence that happens to be short. */
function findSubtitle(
  lines: string[],
  startIdx: number,
): { text: string; consumedIndex: number } | null {
  let i = startIdx;
  while (i < lines.length && lines[i].trim() === '') i++;
  if (i >= lines.length) return null;
  const candidate = lines[i].trim();
  if (candidate.length === 0 || candidate.length > MAX_SUBTITLE_LEN) return null;
  const norm = normaliseHeading(candidate);
  if (norm.length > 0 && CHAPTER_HEADING_RE.test(norm)) return null;
  if (/[.!]$/.test(candidate)) return null;
  if (!looksLikeTitle(candidate)) return null;
  return { text: candidate, consumedIndex: i };
}

/* Aozora Bunko markup in Japanese text (#6245). An editor's note is `［＃…］` and may
   quote one other. Ruby is a reading in `《》` after a run of kanji or after a base that
   `｜` (or a half-width `|`) opens; anything else in `《》` is text. A reading holds kana,
   and may hold dots, repeat marks, `〔〕` and white space beside it. `※`, `〓` and a
   private-use character stand for one the file cannot encode, so there the reading
   replaces the base, but only when `readingCovers` says it can stand for all of it. */
const NOTE_RE = /［＃(?:[^［］\n]|［[^［］\n]*］)*］/gu;
/* The repeat mark `二の字点` is such a `※` too, and a reading after it often covers only
   the word that follows (`各※帽子《ぼうし》`). Its note goes before the others, so it is
   marked first. The pattern takes any gaiji note and the callback looks inside: a
   pattern that looked for the name itself was quadratic on a note with no closer. */
const GAIJI_NOTE_RE = /※［＃[^［］\n]*］/gu;
const markRepeat = (note: string): string => (note.includes('二の字点') ? REPEAT_MARK : note);
const MARKS = '\\s・･·／＼″〔〕';
/* The two classes share no character, so a failed match does not backtrack. */
const READING = `《([${MARKS}]*[${KANA_CHARS}][${KANA_CHARS}${MARKS}]*)》`;
/* `〆` is read as a word, though Unicode does not count it as Han. */
const KANJI = `\\p{sc=Han}〆※〓\\p{Co}${REPEAT_MARK}`;
/* One pass from left to right, so a word whose reading is gone never joins the base of
   the next one. The half-width `|` opens a base only with no space after it (Markdown
   tables use it too). The lookbehind starts a match only where a run starts, which
   keeps the scan linear. */
const RUBY_RE = new RegExp(
  `(?:｜([^｜《》\\n]+)|\\|(?!\\s)([^｜|《》\\n]+)|(?<![${KANJI}])([${KANJI}]+))${READING}`,
  'gu',
);

/* In a Markdown table row every `|` is a cell bar, never the mark that opens a base.
   `unquote` gives the line without the block quote marks that would hide a row. */
function markCellBars(line: string, unquote: (s: string) => string): string {
  const row = unquote(line).trim();
  return row.length > 1 && row.startsWith('|') && row.endsWith('|')
    ? line.replaceAll('|', CELL_BAR)
    : line;
}

function rubyText(match: string, ...groups: (string | undefined)[]): string {
  const [marked, halfMarked, run, reading] = groups;
  const base = (marked ?? halfMarked ?? run)!;
  if (!UNREADABLE_RE.test(base)) return base;
  return readingCovers(base, reading!) ? reading! : match;
}

function dropReadingNotes(text: string, unquote: (s: string) => string): string {
  return text
    .split('\n')
    .map((line) => markCellBars(line, unquote))
    .join('\n')
    .replace(GAIJI_NOTE_RE, markRepeat)
    .replace(NOTE_RE, '')
    .replace(RUBY_RE, rubyText)
    .replaceAll(REPEAT_MARK, '※')
    .replaceAll(CELL_BAR, '|');
}

/** The clean-up that `parseText` applies to `text`, for a string that must still be
    found in the result (a PDF outline title). Whether it applies is decided by the
    whole text: a title of kanji alone does not show that the book is Japanese. */
export function readingNoteCleaner(
  text: string,
  extractorVersion: number,
  unquote: (s: string) => string = (s) => s,
): (s: string) => string {
  return extractorVersion >= 9 && isJapaneseText(text)
    ? (s) => dropReadingNotes(s, unquote)
    : (s) => s;
}

/* The block quote marks that open a Markdown line, nested ones included: each `>` may
   stand behind up to 3 spaces and takes one space after it. */
const QUOTE_MARKS_RE = /^(?: {0,3}> ?)+/gm;

/* German speech marks `>…<` and `>>…<<` can open a line too. From such a mark this reads
   to the next angle mark of the paragraph, past HTML tags, a whole inner pair on one line
   and the `> ` of later lines, and captures the `<` run it stops at. It must be run only
   from a mark on a character: such a read usually ends by the next line that has an
   unpaired one, and from an ordinary `> ` line each would run on to the end. The reads do
   pile up, in quadratic time, over thousands of lines of one paragraph that each have a tag
   glued between a word and a `>`, and then a closing `<`. */
const HTML_TAG = String.raw`<(?:!--[^<>\n]*|\/?[A-Za-z][\w:-]*(?:\s[^<>\n=]*=[^<>\n]*|(?:\s*\/)?))>`;
const NEXT_ANGLE_RE = new RegExp(
  String.raw`(?:[^<>\n]|${HTML_TAG}|>+(?=\S)[^<>\n]*[^\s<>]<+|\n(?:(?: {0,3}> )+)?(?![^\S\n]*(?:\n|$)))*(<*)`,
  'y',
);

/* Removes the block quote marks, and a byte order mark that would hide the first. Of a run
   of `>` on a character, as many stay as `<` close it, directly after a character. */
function dropQuoteMarks(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(QUOTE_MARKS_RE, (marks, at: number, all: string) => {
    let open = marks.length;
    while (marks[open - 1] === '>') open--;
    const run = marks.length - open;
    const end = at + marks.length;
    let speech = 0;
    // `run > 0` changes no result; it is what keeps a long quotation linear (see above).
    if (run > 0 && /\S/.test(all[end] ?? '')) {
      NEXT_ANGLE_RE.lastIndex = end;
      const close = NEXT_ANGLE_RE.exec(all)![1]!.length;
      if (close <= run && /\S/.test(all[NEXT_ANGLE_RE.lastIndex - close - 1]!)) speech = close;
    }
    const quote = marks.slice(0, marks.length - speech);
    // With no quotation mark before the speech, the line keeps its indent too.
    return quote.includes('>') ? marks.slice(quote.length) : marks;
  });
}

/** `extractorVersion` is the book's (`version.ts`): from version 3 the quote
    detectors restart pairing at each paragraph (#5564). Required, like every
    parser layer's (#4217). */
export function parseText(
  text: string,
  opts: { fileName?: string; format: 'markdown' | 'plaintext'; extractorVersion: number },
): ParsedManuscript {
  /* From version 12 (#6537) Markdown stores no block quote marks. Headings are still
     detected on the lines as written, so dropping a mark never makes a new one. */
  const unquote =
    opts.format === 'markdown' && opts.extractorVersion >= 12 ? dropQuoteMarks : (s: string) => s;
  // From version 9, before the split, so that headings lose their readings as well.
  text = readingNoteCleaner(text, opts.extractorVersion, unquote)(text);
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // The whole text at once: a speech mark may close on a later line. No newline is removed.
  const unquoted = unquote(text).replace(/\r\n/g, '\n').split('\n');
  let title = '';
  const chapters: ChapterHint[] = [];
  let buf: string[] = [];
  let currentTitle = '';
  /* True when `currentTitle` is the app-made `Chapter N` fallback rather than
     text read from the manuscript. Reset on every new heading. */
  let currentTitleSynthesized = false;

  function flush() {
    const rawBody = buf.join('\n').trim();
    if (rawBody.length > 0) {
      const v = opts.extractorVersion;
      const body = tagHesitantDialog(
        tagExcitedDialog(tagShoutingDialog(tagMarkdownEmphasis(rawBody), v), v),
        v,
      );
      const synthesized = !currentTitle || currentTitleSynthesized;
      chapters.push({
        id: chapters.length + 1,
        title: currentTitle || `Chapter ${chapters.length + 1}`,
        body,
        ...(synthesized ? { titleSynthesized: true } : {}),
      });
    }
    buf = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();

    // First H1 captures the book title.
    if (!title && /^#\s+\S/.test(line)) {
      title = line.replace(/^#\s+/, '').trim();
      continue;
    }

    /* Test against the decoration-stripped form so `+ DAY ONE +` and
       `=== Chapter 3 ===` are recognised. The original line length still
       gates false-positives (a long sentence wrapped in decoration would
       exceed MAX_HEADING_LEN and be ignored). */
    const norm = normaliseHeading(line);
    if (line.length <= MAX_HEADING_LEN && norm.length > 0 && CHAPTER_HEADING_RE.test(norm)) {
      flush();
      /* Preserve the heading text as the chapter title — the stripped form
         so `+ DAY ONE +` displays as `DAY ONE`, and `## Day One` as
         `Day One`. Falls back to `Chapter N` only when normalisation left
         nothing meaningful behind. */
      const strippedHeading = norm.replace(/^#{1,2}\s+/, '').trim();
      const headingText = strippedHeading || `Chapter ${chapters.length + 1}`;
      currentTitleSynthesized = !strippedHeading;
      /* Subtitle merge: when the heading is a "bare" numbered or
         standalone form (just `Chapter 3` or `Prologue` with nothing
         after), look at the next non-empty line. If it passes the
         subtitle heuristics, merge into `Chapter 3 — The Beginning`
         and consume the subtitle line so it doesn't show up in body.
         Headings that already carry descriptive text
         (`Chapter 3: The Beginning`, markdown `## Day One`) are left
         alone. */
      if (
        BARE_NUMBERED_HEADING_RE.test(headingText) ||
        BARE_STANDALONE_HEADING_RE.test(headingText)
      ) {
        const subtitle = findSubtitle(unquoted, i + 1);
        if (subtitle) {
          currentTitle = `${headingText} — ${subtitle.text}`;
          i = subtitle.consumedIndex;
          continue;
        }
      }
      currentTitle = headingText;
      continue;
    }

    buf.push(unquoted[i]!);
  }
  flush();

  if (chapters.length === 0) {
    // No headings at all — treat the whole thing as one chapter.
    const v = opts.extractorVersion;
    const body = tagHesitantDialog(
      tagExcitedDialog(tagShoutingDialog(tagMarkdownEmphasis(unquote(text).trim()), v), v),
      v,
    );
    const fallbackTitle = title || opts.fileName;
    chapters.push({
      id: 1,
      title: fallbackTitle ?? 'Chapter 1',
      body,
      ...(fallbackTitle ? {} : { titleSynthesized: true }),
    });
  }

  const fileMeta = parseFilenameMetadata(opts.fileName);

  if (!title) {
    title = fileMeta.title || opts.fileName?.replace(/\.[^.]+$/, '') || 'Untitled manuscript';
  }

  /* Series-extraction priority (Bug B): authoritative filename metadata
     wins; otherwise try the title-parenthetical heuristic so a markdown
     H1 like "The Tidewatcher’s Oath (The Hollow Tide Book 3)" still yields
     series + seriesPosition. Strips the parenthetical off the title on
     a hit so the saved manuscript title is clean. */
  let resolvedSeries = fileMeta.series;
  let resolvedSeriesPosition = fileMeta.seriesPosition;
  let seriesFromTitle = false;
  if (!resolvedSeries) {
    const fromTitle = parseSeriesFromTitle(title);
    if (fromTitle.series) {
      title = fromTitle.title;
      resolvedSeries = fromTitle.series;
      resolvedSeriesPosition = fromTitle.seriesPosition;
      seriesFromTitle = true;
    }
  }

  const sourceText = chapters.map((c) => c.body).join('\n\n');
  return {
    format: opts.format,
    title,
    sourceText,
    chapters,
    author: fileMeta.author,
    series: resolvedSeries,
    seriesPosition: resolvedSeriesPosition,
    seriesFromTitle,
  };
}
