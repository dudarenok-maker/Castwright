/* Which refusal a mispaired parse-fallback book answers (#5145 review). `checkParseHintsPairing`
   stops at the first failing chapter, so a chapter whose saved sentences are in no chapter
   (`score`, `alt === 0`) would otherwise hide a really shifted chapter after it. Pure: no I/O,
   no lock, and it imports only the check itself (no import cycle). */

import { checkParseHintsPairing, type PairingInput, type PairingResult } from './hints-proof.js';

export type PairingFailure = Exclude<PairingResult, { paired: true }>;

export type ParsePairingVerdict =
  | { kind: 'paired' }
  /** Every failing chapter's saved sentences are in no chapter and the rest of the book pairs. In book order. */
  | { kind: 'mismatch'; chapterIds: number[] }
  /** Some chapter is really shifted (or fails another way): the failure the check answers today. */
  | { kind: 'shifted'; result: PairingFailure };

const isUngrounded = (r: PairingFailure): r is Extract<PairingFailure, { reason: 'score' }> =>
  r.reason === 'score' && r.alt === 0;

/** Re-runs the check with each `alt === 0` chapter's sentences left out until the book pairs or
    another failure appears; at most one pass per chapter. */
export function judgeParsePairing(input: PairingInput): ParsePairingVerdict {
  const chapterIds: number[] = [];
  let sentences = input.sentences;
  for (let pass = 0; pass <= input.stateChapters.length; pass++) {
    const result = checkParseHintsPairing({ ...input, sentences });
    if (result.paired) return chapterIds.length === 0 ? { kind: 'paired' } : { kind: 'mismatch', chapterIds };
    if (!isUngrounded(result)) return { kind: 'shifted', result };
    chapterIds.push(result.chapterId);
    sentences = sentences.filter((s) => s.chapterId !== result.chapterId);
  }
  /* Unreachable: each pass removes one chapter's evidence. */
  return { kind: 'mismatch', chapterIds };
}
