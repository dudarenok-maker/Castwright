/* #4013 (plan 302) — line breaking, shrink-to-fit and ellipsis for the designed
   cover, in pure JS over the shaped runs of the font library, so the layout is
   the same on every OS. The renderer draws what shapeLine returns, so what is
   measured is what is drawn. */

import type { Font, GlyphRun } from 'fontkit';
import { normaliseCoverText, splitFontRuns, type ScriptFonts } from './fonts.js';

/** The width of the cover's text box, in px. */
export const TEXT_BOX_WIDTH = 1280;
export const TITLE_MAX_LINES = 4;
/** 8 px steps from 140, the last clamped to the 72 px floor. */
export const TITLE_SIZES: readonly number[] = [140, 132, 124, 116, 108, 100, 92, 84, 76, 72];

export type FontWeight = 'regular' | 'semibold';

export interface ShapedRun {
  font: Font;
  run: GlyphRun;
  /** Advance width of the run in px. */
  width: number;
}

/** A line as it is drawn: one shaped run (kerning and ligatures) per font. */
export function shapeLine(
  fonts: ScriptFonts,
  text: string,
  sizePx: number,
  weight: FontWeight = 'semibold',
): ShapedRun[] {
  return splitFontRuns(fonts, text).map((part) => {
    const faces = part.latin && fonts.latin ? fonts.latin : fonts;
    const font = faces[weight];
    const run = font.layout(part.text);
    return { font, run, width: (run.advanceWidth * sizePx) / font.unitsPerEm };
  });
}

export function measureLine(
  fonts: ScriptFonts,
  text: string,
  sizePx: number,
  weight: FontWeight = 'semibold',
): number {
  return shapeLine(fonts, text, sizePx, weight).reduce((sum, r) => sum + r.width, 0);
}

/* ── Break opportunities ─────────────────────────────────────────────── */

const NO_LINE_START = new Set('、。，．・：；？！）」』】〉》〕］｝”’…—');
const NO_LINE_END = new Set('（「『【〈《〔［｛“‘');

/* Ideographs, kana, CJK punctuation and fullwidth forms. */
const CJK =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\u30a0-\u30ff\uff00-\uffef]/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), (s) => s.segment);

/** Kinsoku: may a line end with `before` and the next one start with `after`? */
const kinsokuAllows = (before: string, after: string): boolean =>
  !NO_LINE_END.has(before) && !NO_LINE_START.has(after);

/* Between two CJK characters; quotes, ellipses and dashes count as CJK when the
   character on the other side is. */
function breaksWithoutSpace(before: string, after: string): boolean {
  const punct = (g: string) => NO_LINE_START.has(g) || NO_LINE_END.has(g);
  return (
    (CJK.test(before) && (CJK.test(after) || punct(after))) || (CJK.test(after) && punct(before))
  );
}

interface Word {
  text: string;
  /** A space separates it from the word before. */
  spaced: boolean;
}

/** The pieces a line may not be broken inside, short of splitting a word. */
function words(text: string): Word[] {
  const out: Word[] = [];
  let previous = '';
  let spaced = false;
  for (const g of graphemes(text)) {
    if (g === ' ') {
      spaced = true;
      continue;
    }
    if (previous && kinsokuAllows(previous, g) && (spaced || breaksWithoutSpace(previous, g))) {
      out.push({ text: g, spaced });
    } else if (previous) {
      out[out.length - 1].text += spaced ? ` ${g}` : g;
    } else {
      out.push({ text: g, spaced: false });
    }
    previous = g;
    spaced = false;
  }
  return out;
}

/** Cuts a word that is wider than the line into pieces that fit, by grapheme
    cluster, keeping the kinsoku rules where any cut can. */
function splitWordToFit(word: string, fits: (s: string) => boolean): string[] {
  const pieces: string[] = [];
  let rest = graphemes(word);
  while (rest.length && !fits(rest.join(''))) {
    let longest = 1;
    while (longest < rest.length && fits(rest.slice(0, longest + 1).join(''))) longest++;
    let cut = longest;
    /* The characters either side of the cut, past any space. */
    const allowed = (at: number) =>
      kinsokuAllows(
        rest.slice(0, at).join('').trimEnd().slice(-1),
        rest.slice(at).join('').trim()[0],
      );
    while (cut > 0 && !allowed(cut)) cut--;
    cut ||= longest;
    pieces.push(rest.slice(0, cut).join('').trim());
    rest = rest.slice(cut);
  }
  if (rest.length) pieces.push(rest.join('').trim());
  return pieces;
}

/** Ends `line` in … , dropping as much of it as the width needs. */
function ellipsise(line: string, fits: (s: string) => boolean): string {
  const kept = graphemes(line);
  const joined = () => `${kept.join('').trimEnd()}…`;
  while (kept.length && (NO_LINE_END.has(kept[kept.length - 1]) || !fits(joined()))) kept.pop();
  return joined();
}

export interface LineLayout {
  lines: string[];
  /** Text was left out; the last line ends in …. */
  truncated: boolean;
  /** A word is wider than the line: it was split, or (splitWords false) left
      whole on a line of its own that overflows. */
  splitWord: boolean;
}

/** Greedy line breaking: at spaces, and between CJK characters. */
export function layoutLines(
  fonts: ScriptFonts,
  text: string,
  sizePx: number,
  maxWidth: number,
  maxLines: number,
  opts: { splitWords: boolean; weight?: FontWeight },
): LineLayout {
  const fits = (s: string) => measureLine(fonts, s, sizePx, opts.weight) <= maxWidth;
  const lines: string[] = [];
  let line = '';
  let splitWord = false;

  for (const word of words(normaliseCoverText(text))) {
    const joined = line ? `${line}${word.spaced ? ' ' : ''}${word.text}` : word.text;
    if (fits(joined)) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    line = word.text;
    if (fits(line)) continue;
    splitWord = true;
    if (opts.splitWords) {
      const pieces = splitWordToFit(word.text, fits);
      line = pieces.pop() ?? '';
      lines.push(...pieces);
    }
  }
  if (line) lines.push(line);

  const truncated = lines.length > maxLines;
  if (truncated) {
    lines.length = maxLines;
    lines[maxLines - 1] = ellipsise(lines[maxLines - 1], fits);
  }
  return { lines, truncated, splitWord };
}

/** The largest size at which the title fits in 4 lines with no word split; else
    72 px with long words split, ending in … if it still does not fit. */
export function fitTitle(fonts: ScriptFonts, text: string): { sizePx: number; lines: string[] } {
  const at = (sizePx: number, splitWords: boolean) =>
    layoutLines(fonts, text, sizePx, TEXT_BOX_WIDTH, TITLE_MAX_LINES, { splitWords });
  for (const sizePx of TITLE_SIZES) {
    const { lines, truncated, splitWord } = at(sizePx, false);
    if (!truncated && !splitWord) return { sizePx, lines };
  }
  const sizePx = TITLE_SIZES[TITLE_SIZES.length - 1];
  return { sizePx, lines: at(sizePx, true).lines };
}
