/* Book text for the stage-2 format test (plan 308, "Sample" and task 4).
   Reachable from nothing in the app. */

export type QuoteStyle = 'straight' | 'curly' | 'british';

/** A prepared text and, for each of its characters, the offset in the source. */
export interface PreparedText {
  text: string;
  /** `text.length + 1` entries; the last is the source length. */
  toSource: number[];
}

const START_RE = /\*{3} ?START OF TH(?:E|IS) PROJECT GUTENBERG EBOOK[\s\S]*?\*{3}/;
const END_RE = /\*{3} ?END OF TH(?:E|IS) PROJECT GUTENBERG EBOOK/;
const TRAILER_RE = /^End of (?:the |this )?Project Gutenberg/gim;

/** The book between the licence markers, and where it starts in the source. */
export function stripGutenbergWrapper(source: string): { text: string; offset: number } {
  const start = START_RE.exec(source);
  const end = END_RE.exec(source);
  if (!start && !end) return { text: source, offset: 0 };
  if (!start || !end) throw new Error('only one Gutenberg licence marker found');

  const from = start.index + start[0].length;
  let body = source.slice(from, end.index);
  const trailer = [...body.matchAll(TRAILER_RE)].pop();
  if (trailer && body.length - trailer.index < 500) body = body.slice(0, trailer.index);
  const lead = body.length - body.trimStart().length;
  return { text: body.trim(), offset: from + lead };
}

/* A source whose lines are nearly all this short was wrapped by hand or machine. */
const MAX_WRAP = 100;
const WIDEST_WRAP = 80;

function wrapWidth(lines: string[]): number {
  const lengths = lines
    .map((l) => l.trimEnd().length)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const p95 = lengths[Math.floor(lengths.length * 0.95)] ?? 0;
  return p95 > MAX_WRAP ? 0 : Math.min(p95, WIDEST_WRAP);
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Whether the break after `line` is inside a paragraph: the line is so full that
    the next word would hardly have fitted. Headings and verse lines are not. */
function carriesOn(line: string, next: string, width: number, unspaced: boolean): boolean {
  if (!width || !line.trim() || !next.trim()) return false;
  if (unspaced ? indentOf(next) > 0 : indentOf(next) > indentOf(line)) return false;
  if (line.length > WIDEST_WRAP + 10) return false;
  const word = unspaced ? 1 : 1 + next.trim().split(/\s/u, 1)[0].length;
  return line.length + word > width * 0.8;
}

/* Aozora markup in Japanese files. A note is `［＃…］` and may quote one other.
   Ruby is kana in `《》` after a kanji (`※` stands for one the file cannot
   encode) or after a base that `｜` opens; anything else in `《》` is text. */
const NOTE_RE = /［＃(?:[^［］\n]|［[^［］\n]*］)*］/gu;
const RUBY = '《[\\p{sc=Hiragana}\\p{sc=Katakana}ー゛゜〱-〵]+》';
const BASED_RUBY_RE = new RegExp(`(｜)[^｜《》\\n]+(${RUBY})`, 'gu');
const KANJI_RUBY_RE = new RegExp(`(?<=[\\p{sc=Han}※])${RUBY}`, 'gu');

/** The text without what `re` finds: its two groups if it has them, else the match. */
function without(prepared: PreparedText, re: RegExp): PreparedText {
  let text = '';
  const toSource: number[] = [];
  let kept = 0;
  const cut = (from: number, length: number) => {
    text += prepared.text.slice(kept, from);
    for (let i = kept; i < from; i++) toSource.push(prepared.toSource[i]);
    kept = from + length;
  };
  for (const match of prepared.text.matchAll(re)) {
    const [whole, opening, closing] = match;
    if (opening === undefined) cut(match.index, whole.length);
    else {
      cut(match.index, opening.length);
      cut(match.index + whole.length - closing.length, closing.length);
    }
  }
  cut(prepared.text.length, 0);
  toSource.push(prepared.toSource[prepared.text.length]);
  return { text, toSource };
}

/** Removes the licence wrapper and joins the lines inside each paragraph, with a
    space, or with nothing for zh and ja. Japanese also loses its ruby and notes. */
export function prepareText(source: string, language: string): PreparedText {
  const unspaced = /^(?:zh|ja)\b/i.test(language);
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  const stripped = stripGutenbergWrapper(source.slice(bom));
  const lines = stripped.text.split('\n');
  const width = wrapWidth(lines);

  let text = '';
  const toSource: number[] = [];
  const append = (piece: string, at: number) => {
    for (let i = 0; i < piece.length; i++) toSource.push(at + i);
    text += piece;
  };

  let at = bom + stripped.offset;
  let joined = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    const skip = joined ? indentOf(line) : 0;
    append(line.slice(skip), at + skip);
    if (i + 1 < lines.length) {
      joined = carriesOn(line, lines[i + 1].trimEnd(), width, unspaced);
      const newline = at + lines[i].length;
      if (!joined) append('\n', newline);
      else if (!unspaced) append(' ', newline);
    }
    at += lines[i].length + 1;
  }
  toSource.push(source.length);
  const prepared = { text, toSource };
  if (!/^ja\b/i.test(language)) return prepared;
  return [NOTE_RE, BASED_RUBY_RE, KANJI_RUBY_RE].reduce(without, prepared);
}

export function sourceOffset(prepared: PreparedText, index: number): number {
  return prepared.toSource[index];
}

/** The first text index at or after a source offset. */
export function textOffset(prepared: PreparedText, offset: number): number {
  let low = 0;
  let high = prepared.text.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (prepared.toSource[mid] < offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

const MARKS: Record<
  QuoteStyle,
  { outer: [string, string]; inner: [string, string]; apostrophe: string }
> = {
  straight: { outer: ['"', '"'], inner: ['‘', '’'], apostrophe: "'" },
  curly: { outer: ['“', '”'], inner: ['‘', '’'], apostrophe: '’' },
  british: { outer: ['‘', '’'], inner: ['“', '”'], apostrophe: '’' },
};

const WORD_CHAR = /[\p{L}\p{N}]/u;
const OPENS_AFTER = /[\s([{"\-–—_]/u;
const SPACE = /\s/u;
/* Words that start with an apostrophe, so the mark before them opens nothing. */
const ELIDED_RE =
  /^(?:tis|twas|twere|twill|twould|em|im|er|ere|cause|bout|un|uns|way|n|\d\ds?)(?![\p{L}\p{N}])/iu;

function isCloserCandidate(line: string, i: number): boolean {
  const prev = line[i - 1] ?? ' ';
  const next = line[i + 1] ?? ' ';
  return line[i] === "'" && !SPACE.test(prev) && !WORD_CHAR.test(next);
}

function hasLaterCloser(line: string, i: number): boolean {
  for (let j = i + 1; j < line.length; j++) if (isCloserCandidate(line, j)) return true;
  return false;
}

function restyleLine(line: string, style: QuoteStyle): string {
  const { outer, inner, apostrophe } = MARKS[style];
  const out = line.split('');
  let inOuter = false;
  let inInner = false;
  for (let i = 0; i < line.length; i++) {
    const prev = line[i - 1] ?? ' ';
    const next = line[i + 1] ?? ' ';
    if (line[i] === '"') {
      let opens: boolean;
      if (SPACE.test(prev) && !SPACE.test(next)) opens = true;
      else if (!SPACE.test(prev) && SPACE.test(next)) opens = false;
      else opens = !inOuter;
      out[i] = outer[opens ? 0 : 1];
      inOuter = opens;
    } else if (line[i] === "'") {
      out[i] = apostrophe;
      if (WORD_CHAR.test(prev) && WORD_CHAR.test(next)) continue;
      if (inInner && isCloserCandidate(line, i)) {
        /* After an "s" it may be a plural possessive with the quote still open. */
        if (/s/i.test(prev) && hasLaterCloser(line, i)) continue;
        out[i] = inner[1];
        inInner = false;
      } else if (
        !inInner &&
        OPENS_AFTER.test(prev) &&
        !SPACE.test(next) &&
        !ELIDED_RE.test(line.slice(i + 1)) &&
        hasLaterCloser(line, i)
      ) {
        out[i] = inner[0];
        inInner = true;
      }
    }
  }
  return out.join('');
}

/** Rewrites every quote mark in an unwrapped text in one style. The result has
    the same length, so offsets into the input still hold. */
export function setQuoteStyle(text: string, style: QuoteStyle): string {
  return text
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .split('\n')
    .map((line) => restyleLine(line, style))
    .join('\n');
}

export function passageTarget(language: string, long: boolean): number {
  if (long) return 12_000;
  return /^(?:zh|ja)\b/i.test(language) ? 2_500 : 5_000;
}

/** Consecutive passages of whole paragraphs, each as near `target` characters as
    a paragraph end allows. A last one under half the target is dropped. */
export function cutPassages(text: string, target: number): { start: number; end: number }[] {
  const passages: { start: number; end: number }[] = [];
  const paragraphs = [...text.matchAll(/[^\n]+/g)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  let first = 0;
  while (first < paragraphs.length) {
    const { start } = paragraphs[first];
    let last = first;
    while (last + 1 < paragraphs.length && paragraphs[last].end - start < target) last++;
    if (
      last > first &&
      paragraphs[last].end - start - target > target - (paragraphs[last - 1].end - start)
    ) {
      last--;
    }
    const { end } = paragraphs[last];
    if (end - start >= target / 2) passages.push({ start, end });
    first = last + 1;
  }
  return passages;
}
