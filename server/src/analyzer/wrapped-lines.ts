/* Line breaks inside a chapter's paragraphs (PDF, hard-wrapped text): finding them
   (`hasWrappedLines`) and joining them (`joinWrappedLines`). Pure. Rule, limits and
   figures: plan 298, "Revision 2026-12-26: joining wrapped lines (#6301)". */

import { stripAudioTagsKeepingLines } from '../parsers/audio-tags.js';
import { isRealCloser, repairMisprintedClosers } from './dialogue-structure/parser.js';
import {
  isPunctuatedCloser,
  closesStraightSingle,
  opensStraightSingle,
  usesStraightSingleQuotes,
} from './dialogue-structure/straight-single.js';
import type { LanguageConventions } from './dialogue-structure/types.js';

/* A line whose last mark ends a sentence or a quotation. */
const ENDED_RE = /[.!?…"”'’»)\]][*_]*$/u;
/* #6682 — `“` and `«` close German dialogue (`„…“`, `»…«`). In English `“` opens a
   quotation, so they count for German only. */
const GERMAN_CLOSER_RE = /[“«][*_]*$/u;
const isEnded = (line: string, ended: RegExp, language: string | undefined): boolean =>
  ended.test(line) || (language === 'de' && GERMAN_CLOSER_RE.test(line));
/* A line whose first letter, behind any marks, is lowercase. */
const CARRIES_ON_RE = /^[\s\p{Ps}\p{Pi}\p{Pd}"'*_….]*\p{Ll}/u;

/** Whether a chapter body has line breaks inside its paragraphs (PDF,
    hard-wrapped text). A unit would end at each, so such a chapter runs
    full text unless its lines are joined first (`joinWrappedLines`). Two signs,
    either is enough, both only after an unended line: the next one starts
    lowercase, or (with no blank line between) most lines do this whatever
    follows. Calibrated in plan 298, "Wrapped text". */
export function hasWrappedLines(body: string, language?: string): boolean {
  let pairs = 0;
  let lowercase = 0;
  let adjacent = 0;
  let previous = '';
  let blank = false;
  for (const raw of body.split('\n')) {
    const line = stripAudioTagsKeepingLines(raw).trim();
    if (!line) {
      blank = true;
      continue;
    }
    if (previous) {
      pairs++;
      if (!isEnded(previous, ENDED_RE, language)) {
        if (CARRIES_ON_RE.test(line)) lowercase++;
        if (!blank) adjacent++;
      }
    }
    previous = line;
    blank = false;
  }
  return (
    (lowercase >= 3 && lowercase >= 0.02 * pairs) || (adjacent >= 8 && adjacent >= 0.2 * pairs)
  );
}

/** A line counts as full when the next line's first word would have taken it past
    this share of the column, so the break may be a wrap. */
const FULL = 0.8;
/** Below this share of full lines among the certain wraps, width says nothing. */
const MIN_EVEN = 0.95;
const MIN_CERTAIN_WRAPS = 3;
/** A line at a page end that comes back this often is a header or a footer. */
const FURNITURE_REPEATS = 3;

/* The mark that ends a sentence, or a dash cut off by a closing quote, behind any closers. */
const SENTENCE_END_RE = /(?:[.!?…]|[—–-](?=[”"’']))[”"’'»)\]*_\s]*$/u;
const LAST_WORD_RE = /(?<![\p{L}\p{M}\p{N}])([\p{L}\p{M}]+)\.$/u;
const OPENS_DOUBLE_RE = /^[\s\p{Ps}\p{Pd}*_….]*[“"«„]/u;
const OPENS_SINGLE_RE = /^[\s\p{Ps}\p{Pd}*_….]*‘/u;
/* #6321 — in a chapter printed in straight single marks. */
const OPENS_STRAIGHT_RE = /^[\s\p{Ps}\p{Pd}*_….]*['‘]/u;
const LEADS_IN_RE = /[:—–-]$/u;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const CAPITAL_START_RE = /^\P{L}*\p{Lu}/u;
/* Markdown block marks, read from the text whatever the format. A heading or a table row
   starts afresh, and a heading or a whole table row also ends there. */
const STARTS_BLOCK_RE = /^(?:#{1,6}\s|\|)/;
/* A list mark. A mark that repeats (`* * *`, `- - -`) is a scene break or an omission.
   A number has two digits at most, so that a year is not one. */
const LIST_ITEM_RE = /^(?:([-*+])\s(?!\s*\1(?:\s|$))|\d{1,2}[.)]\s)/;
const ENDS_BLOCK_RE = /^(?:#{1,6}\s|\|.*\|$)/;

interface Line {
  text: string;
  /** `text` without parser tags: what the page printed. */
  bare: string;
  indent: number;
  blankBefore: boolean;
}

function linesOf(body: string): Line[] {
  const out: Line[] = [];
  let blankBefore = false;
  for (const raw of body.split('\n')) {
    const text = raw.trim();
    if (!text) {
      blankBefore = true;
      continue;
    }
    out.push({
      text,
      bare: stripAudioTagsKeepingLines(text).replace(/\s+/g, ' '),
      indent: raw.length - raw.trimStart().length,
      blankBefore,
    });
    blankBefore = false;
  }
  return out;
}

function endsSentence(line: string, abbreviations: readonly string[]): boolean {
  if (!SENTENCE_END_RE.test(line)) return false;
  const word = LAST_WORD_RE.exec(line)?.[1];
  return !word || !(abbreviations.includes(word) || /^\p{Lu}$/u.test(word));
}

type Quote = 'double' | 'single';
const QUOTE_OPENERS = new Set(['“', '"', '‘']);
/* What a `‘` stands behind when it opens a quotation. Elsewhere it is a misprint (`it‘s`). */
const BEFORE_OPENER_RE = /[\s\p{Ps}\p{Pi}\p{Pd}"]/u;

/** The quotations still open after `line`, outermost first. Closing one closes what
    was left open inside it. `’` closes only where the parser takes it for a closing
    mark. A straight `'` counts only in a chapter printed in that pair (#6321), where
    a bare one before a lower-case word is a possessive. */
function quotesOpenAfter(open: Quote[], line: string, straightSingle: boolean): Quote[] {
  const without = (q: Quote) => open.slice(0, open.indexOf(q));
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '“' || c === '"') {
      if (!open.includes('double')) open = [...open, 'double'];
      else if (c === '"') open = without('double');
    } else if (c === '”') {
      if (open.includes('double')) open = without('double');
    } else if (c === '‘') {
      const opens = i === 0 || BEFORE_OPENER_RE.test(line[i - 1]);
      if (opens && !open.includes('single')) open = [...open, 'single'];
    } else if (c === '’' && open.includes('single') && isRealCloser(line, i, c, QUOTE_OPENERS)) {
      open = without('single');
    } else if (c === "'" && straightSingle) {
      if (opensStraightSingle(line, i)) {
        if (!open.includes('single')) open = [...open, 'single'];
      } else if (
        open.includes('single') &&
        (isPunctuatedCloser(line, i) ||
          (closesStraightSingle(line, i) && !/^\s+\p{Ll}/u.test(line.slice(i + 1))))
      ) {
        open = without('single');
      }
    }
  }
  return open;
}

/** Per line: is it a page header, a footer or a page number? Only a line next to a
    blank line, or first or last in the chapter, can be. */
function findFurniture(lines: Line[]): boolean[] {
  const atPageEdge = lines.map(
    (l, i) => i === 0 || i === lines.length - 1 || l.blankBefore || lines[i + 1].blankBefore,
  );
  const face = (l: Line) => l.bare.replace(/[\d\s]+/g, '');
  const seen = new Map<string, number>();
  lines.forEach((l, i) => {
    if (atPageEdge[i]) seen.set(face(l), (seen.get(face(l)) ?? 0) + 1);
  });
  return lines.map(
    (l, i) => atPageEdge[i] && (face(l) === '' || seen.get(face(l))! >= FURNITURE_REPEATS),
  );
}

interface WordBook {
  words: Set<string>;
  /** The chapter breaks words at line ends, rather than only after a real hyphen. */
  breaksWords: boolean;
}

function wordsOf(body: string): WordBook {
  const words = new Set<string>();
  const text = body.toLowerCase();
  for (const line of text.split('\n')) {
    for (const w of line.match(/[\p{L}\p{M}]+(?:[-‐][\p{L}\p{M}]+)*[-\u00ad‐]?/gu) ?? []) {
      if (/[-\u00ad‐]$/u.test(w)) continue;
      words.add(w.replaceAll('‐', '-'));
      for (const part of w.split(/[-‐]/)) words.add(part);
    }
  }
  let whole = 0;
  let hyphenated = 0;
  for (const m of text.matchAll(/([\p{L}\p{M}]+)[-‐][ \t]*\n\s*([\p{L}\p{M}]+)/gu)) {
    if (words.has(m[1] + m[2])) whole++;
    else if (words.has(`${m[1]}-${m[2]}`)) hyphenated++;
  }
  return { words, breaksWords: whole > hyphenated };
}

/** What two joined lines have between them: the end of `a` as it stays, and a space
    unless a hyphen broke a word there. */
function seam(a: string, b: string, { words, breaksWords }: WordBook): string {
  if (!/[\p{L}\p{N}][-‐\u00ad]$/u.test(a) || !/^[\p{L}\p{N}]/u.test(b)) return `${a} `;
  if (a.endsWith('\u00ad')) return a.slice(0, -1);
  const left = /([\p{L}\p{M}]+)[-‐]$/u.exec(a)?.[1].toLowerCase();
  const right = /^[\p{L}\p{M}]+/u.exec(b)?.[0].toLowerCase();
  if (!left || !right) return a;
  const drop =
    words.has(left + right) ||
    (breaksWords && !/^\p{Lu}/u.test(b) && !(words.has(left) && words.has(right)));
  return drop ? a.slice(0, -1) : a;
}

export type JoinRefusal = 'no-evidence' | 'uneven-width' | 'verse' | 'still-wrapped';

/** The chapter with its wrapped lines joined and one blank line between its
    paragraphs, or why its breaks cannot be told apart. A doubtful break is kept: a
    lost paragraph end can put two speakers in one paragraph. Calibrated on English. */
export function joinWrappedLines(
  body: string,
  conventions: LanguageConventions,
): { text: string } | { reason: JoinRefusal } {
  const lines = linesOf(body);
  const english = conventions.language === 'en';
  /* #6388 — every test below reads a misprinted closing mark as one. The lines are read
     as one, so that a wrap is not taken for the end of a line, and a closing mark many
     lines on still shows an opening one. `text`, which is what gets joined, is untouched. */
  if (english) {
    const read = repairMisprintedClosers(lines.map((l) => l.bare).join(' '));
    let at = 0;
    for (const l of lines) {
      l.bare = read.slice(at, at + l.bare.length);
      at += l.bare.length + 1;
    }
  }
  const abbreviations = conventions.abbreviations ?? [];
  const lengths = lines.map((l) => l.bare.length).sort((a, b) => a - b);
  const column = lengths[Math.floor(0.95 * (lengths.length - 1))] ?? 0;

  const breaks = lines.slice(1).map((next, i) => {
    const line = lines[i];
    return {
      line,
      next,
      full: line.bare.length + 1 + next.bare.split(' ', 1)[0].length >= FULL * column,
      ended: endsSentence(line.bare, abbreviations),
      lowercase: CARRIES_ON_RE.test(next.bare),
    };
  });

  const certain = breaks.filter((b) => !b.ended && b.lowercase && !b.next.blankBefore);
  if (certain.length < MIN_CERTAIN_WRAPS) return { reason: 'no-evidence' };
  if (certain.filter((b) => b.full).length < MIN_EVEN * certain.length) {
    return { reason: 'uneven-width' };
  }
  const runOn = breaks.filter((b) => !b.next.blankBefore && !ENDED_RE.test(b.line.bare));
  if (runOn.filter((b) => CAPITAL_START_RE.test(b.next.bare)).length >= 0.5 * runOn.length) {
    return { reason: 'verse' };
  }

  /* Do blank lines separate the paragraphs, or only the pages? A short line that ends
     a sentence ends its paragraph, so ask those. */
  const paragraphEnds = breaks.filter((b) => b.ended && !b.lowercase && !b.full);
  const blankBetween = paragraphEnds.length
    ? paragraphEnds.filter((b) => b.next.blankBefore).length >= 0.5 * paragraphEnds.length
    : breaks.filter((b) => b.next.blankBefore).length >= 0.1 * lines.length;

  const furniture = findFurniture(lines);
  const book = wordsOf(body);
  const straightSingle = english && usesStraightSingleQuotes(body);
  const opensSingle = straightSingle ? OPENS_STRAIGHT_RE : OPENS_SINGLE_RE;
  let open: Quote[] = [];
  /* A list mark opens an item after a finished line or a lead-in, or inside a list. In the
     middle of a sentence it is a spaced dash or a number the wrap put first. */
  let inList = false;
  const parts: string[] = [];
  breaks.forEach((b, i) => {
    open = quotesOpenAfter(open, b.line.bare, straightSingle);
    const item =
      LIST_ITEM_RE.test(b.next.bare) &&
      WORD_CHAR_RE.test(b.next.bare) &&
      (inList || b.ended || LEADS_IN_RE.test(b.line.bare) || LIST_ITEM_RE.test(b.line.bare));
    inList = item || (inList && !b.next.blankBefore);
    const join = ((): boolean => {
      if (furniture[i] || furniture[i + 1]) return false;
      if (item || ENDS_BLOCK_RE.test(b.line.bare) || STARTS_BLOCK_RE.test(b.next.bare)) {
        return false;
      }
      if (!WORD_CHAR_RE.test(b.line.bare) || !WORD_CHAR_RE.test(b.next.bare)) return false;
      if (!b.full) return false;
      if (blankBetween && b.next.blankBefore) return !b.ended && b.lowercase;
      /* An indent starts a paragraph, except under a list item that stops mid-sentence. */
      const hangs = LIST_ITEM_RE.test(b.line.bare) && !b.ended && b.lowercase;
      if (b.next.indent > b.line.indent + 1 && !hangs) return false;
      if (!b.ended && b.lowercase) return true;
      if (blankBetween) return true;
      const leadsIn = LEADS_IN_RE.test(b.line.bare);
      if (OPENS_DOUBLE_RE.test(b.next.bare) && (b.ended || open.includes('double') || leadsIn)) return false;
      const reopens = b.ended && open[0] === 'single';
      if (opensSingle.test(b.next.bare) && (reopens || leadsIn)) return false;
      /* A full line that ends a sentence before a capital, outside a quotation: the
         page does not say which it is. */
      return !b.ended || b.lowercase || open.length > 0;
    })();
    if (!join) open = [];
    parts.push(join ? seam(b.line.text, b.next.text, book) : `${b.line.text}\n\n`);
  });
  const text = parts.join('') + lines[lines.length - 1].text;
  /* Single newlines, so that the detector's second sign counts as well. */
  return hasWrappedLines(text.replaceAll('\n\n', '\n')) ? { reason: 'still-wrapped' } : { text };
}

/* `ENDED_RE` and the full stops and closing marks of Chinese and Japanese. */
const ENDED_ANY_RE = /[.!?…”"'’»)\]。！？」』）］】][*_]*$/u;
const MIN_UNENDED = 8;
const MIN_AT_COLUMN = 0.6;

/** Whether the unended lines of a chapter stop because the column was full, so that
    their breaks are wraps. `hasWrappedLines` alone does not say so: it is also true for
    many chapters with whole paragraphs, whose unended lines have every length. */
export function breaksAreWraps(body: string, language?: string): boolean {
  const lines = linesOf(body);
  const lengths = lines.map((l) => l.bare.length).sort((a, b) => a - b);
  const column = lengths[Math.floor(0.95 * (lengths.length - 1))] ?? 0;
  const unended = lines.filter(
    (l, i) =>
      i + 1 < lines.length &&
      !lines[i + 1].blankBefore &&
      !isEnded(l.bare, ENDED_ANY_RE, language),
  );
  return (
    unended.length >= MIN_UNENDED &&
    unended.filter((l) => l.bare.length >= FULL * column).length >= MIN_AT_COLUMN * unended.length
  );
}

/** The one text a chapter's dialogue structure is read from. Every offset taken from it
    belongs to `body` here, never to the stored body. It holds no voice tags (#6708).

    `wrapped` means that lines still break inside paragraphs. A quotation that runs over
    a line end has no closing mark on its line and is not found, so finding none does not
    make a line narration (#6303). Only English is joined: the rule was measured on it.
    A chapter that is not joined counts as wrapped only when `breaksAreWraps` agrees, so
    that whole paragraphs keep every correction. */
export function structureText(
  storedBody: string,
  conventions: LanguageConventions,
): { body: string; wrapped: boolean } {
  const body = stripAudioTagsKeepingLines(storedBody);
  if (!hasWrappedLines(body, conventions.language)) return { body, wrapped: false };
  if (conventions.language === 'en') {
    const joined = joinWrappedLines(body, conventions);
    if ('text' in joined) return { body: joined.text, wrapped: false };
  }
  return { body, wrapped: breaksAreWraps(body, conventions.language) };
}
