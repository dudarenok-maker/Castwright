/* Stage-2 "numbered units" (#2366, plan 298): the server splits a call's body
   into units the model attributes by position. Pure: no I/O, no model calls, no
   config reads. */

import { conventionsFor } from './dialogue-structure/lang/index.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';

/** Languages the units shape is switched on for. */
export const UNIT_LANGUAGES: readonly string[] = ['en'];

/* A period after a lone capital is an initial ("Seamus T. Steepe"). */
const INITIAL_RE = /(?<![\p{L}\p{M}\p{N}])\p{Lu}\.$/u;
const LAST_WORD_RE = /(?<![\p{L}\p{M}\p{N}])([\p{L}\p{M}]+)\.$/u;

/** Sentence ranges of `text`: offsets into it, whitespace-trimmed. No split
    after one of the language's `abbreviations` or after an initial. Throws for
    zh/ja, whose prose this Latin boundary cannot split. */
export function splitUnitSentences(
  text: string,
  lang: string,
): Array<{ start: number; end: number }> {
  const conventions = conventionsFor(lang);
  if (conventions?.language === 'zh' || conventions?.language === 'ja') {
    throw new Error(`splitUnitSentences has no sentence splitter for '${conventions.language}'`);
  }
  const abbreviations = new Set(conventions?.abbreviations);
  const ranges: Array<{ start: number; end: number }> = [];
  const push = (from: number, to: number): void => {
    const piece = text.slice(from, to);
    const start = from + (piece.length - piece.trimStart().length);
    const end = to - (piece.length - piece.trimEnd().length);
    if (start < end) ranges.push({ start, end });
  };
  let from = 0;
  for (const match of text.matchAll(new RegExp(SENTENCE_SPLIT_RE, 'g'))) {
    const before = text.slice(from, match.index);
    if (INITIAL_RE.test(before)) continue;
    const word = LAST_WORD_RE.exec(before)?.[1];
    if (word && abbreviations.has(word)) continue;
    push(from, match.index);
    from = match.index + match[0].length;
  }
  push(from, text.length);
  return ranges;
}
