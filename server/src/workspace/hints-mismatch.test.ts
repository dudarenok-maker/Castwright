/* judgeParsePairing (#5145 review): a chapter whose saved sentences are in no chapter must not hide a
 * really shifted chapter after it. Hand-built fixtures, same shape as hints-proof.test.ts. */

import { describe, it, expect } from 'vitest';
import { judgeParsePairing } from './hints-mismatch.js';
import type { PairingInput } from './hints-proof.js';

type Sentence = PairingInput['sentences'][number];

const own = (c: number, k: number) => `Chapter ${c} own evidence sentence number ${k} here.`;
const nowhere = (c: number) => `This invented sentence for chapter ${c} is in no chapter at all.`;
const says = (chapterId: number, texts: string[]): Sentence[] => texts.map((text) => ({ chapterId, text }));
const ownLines = (c: number, n: number) => Array.from({ length: n }, (_, k) => own(c, k));
const body = (lines: string[]) => ['It began.', ...lines, 'It ended.'].join('\n');

function input(
  bodies: string[],
  sentences: Sentence[],
  opts: { evidenceLess?: PairingInput['evidenceLess']; stateTitles?: string[] } = {},
): PairingInput {
  const parseTitles = bodies.map((_, i) => `Heading ${i + 1}`);
  const stateTitles = opts.stateTitles ?? parseTitles;
  return {
    stateChapters: bodies.map((_, i) => ({ id: i + 1, title: stateTitles[i]! })),
    sentences,
    parse: bodies.map((b, i) => ({ title: parseTitles[i]!, body: b })),
    evidenceLess: opts.evidenceLess ?? 'count-id',
  };
}

const bodies3 = [body(ownLines(1, 6)), body(ownLines(2, 6)), body(ownLines(3, 6))];

describe('judgeParsePairing', () => {
  it('a paired book is paired', () => {
    const v = judgeParsePairing(input(bodies3, [...says(1, ownLines(1, 6)), ...says(2, ownLines(2, 6))]));
    expect(v).toEqual({ kind: 'paired' });
  });

  it('one chapter whose sentences are in no chapter is a mismatch naming it', () => {
    const v = judgeParsePairing(input(bodies3, [...says(1, [nowhere(1)]), ...says(2, ownLines(2, 6))]));
    expect(v).toEqual({ kind: 'mismatch', chapterIds: [1] });
  });

  it('two such chapters are a mismatch listing both in book order', () => {
    const v = judgeParsePairing(
      input(bodies3, [...says(1, [nowhere(1)]), ...says(2, ownLines(2, 6)), ...says(3, [nowhere(3)])]),
    );
    expect(v).toEqual({ kind: 'mismatch', chapterIds: [1, 3] });
  });

  it('an invented chapter before two swapped chapters is the shifted verdict, not a mismatch', () => {
    const v = judgeParsePairing(
      input(bodies3, [...says(1, [nowhere(1)]), ...says(2, ownLines(3, 6)), ...says(3, ownLines(2, 6))]),
    );
    expect(v).toMatchObject({ kind: 'shifted', result: { paired: false, reason: 'score', chapterId: 2 } });
    expect((v as { result: { alt: number } }).result.alt).toBeGreaterThan(0);
  });

  it('an invented chapter before a displaced block is the shifted verdict naming that block', () => {
    const dup = 'The refrain only ever appears in chapter three.';
    const v = judgeParsePairing(
      input(
        [body(ownLines(1, 6)), body(ownLines(2, 12)), body([...ownLines(3, 5), dup])],
        [...says(1, [nowhere(1)]), ...says(2, [...ownLines(2, 12), dup, dup, dup]), ...says(3, ownLines(3, 5))],
      ),
    );
    expect(v).toMatchObject({ kind: 'shifted', result: { reason: 'displaced-block', chapterId: 2, intoChapterId: 3 } });
  });

  it('an invented chapter before an evidence-less chapter with a wrong title is the shifted title verdict', () => {
    const v = judgeParsePairing(
      input(bodies3, [...says(1, [nowhere(1)]), ...says(2, ownLines(2, 6))], {
        evidenceLess: 'title',
        stateTitles: ['Heading 1', 'Heading 2', 'Something else entirely'],
      }),
    );
    expect(v).toMatchObject({ kind: 'shifted', result: { reason: 'title', chapterId: 3 } });
  });
});
