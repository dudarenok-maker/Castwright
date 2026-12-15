import { describe, it, expect } from 'vitest';
import { stripReasoningControlTokens as strip } from './parse.js';

const mk = (...texts: string[]) => texts.map((text, i) => ({ id: i + 1, text }));

describe('stripReasoningControlTokens (#5940)', () => {
  it('(a) drops a trailing standalone /no_think', () => {
    expect(strip(mk('A.', 'B.', '/no_think'), 'A. B.')).toEqual(mk('A.', 'B.'));
  });
  it('(b) drops standalone /think and tokens with surrounding whitespace', () => {
    expect(strip(mk('A.', '/think'), 'A.')).toEqual(mk('A.'));
    expect(strip(mk('A.', '  \n/no_think\n '), 'A.')).toEqual(mk('A.'));
  });
  it('(c) drops a middle token and renumbers 1..N', () => {
    expect(strip(mk('A.', '/no_think', 'B.'), 'A. B.')).toEqual(mk('A.', 'B.'));
  });
  it('(d) strips a glued trailing token from the last sentence, ids unchanged', () => {
    expect(strip(mk('A.', 'He left. /no_think'), 'A. He left.')).toEqual(mk('A.', 'He left.'));
  });
  it('(e) leaves the glued form on a non-last sentence', () => {
    const input = mk('He left. /no_think', 'B.');
    expect(strip(input, 'He left. B.')).toEqual(input);
  });
  it('(f) keeps mid-text, no-whitespace and longer tokens', () => {
    const input = mk('use the /think mode', 'foo/think', '/no_thinking');
    expect(strip(input, 'x')).toEqual(input);
  });
  it('(g) per-token source guard', () => {
    const out = strip(mk('A.', '/no_think', '/think'), 'a chat template with /no_think');
    expect(out).toEqual(mk('A.', '/no_think'));
  });
  it('(h) undefined sourceBody strips', () => {
    expect(strip(mk('A.', '/no_think'), undefined)).toEqual(mk('A.'));
  });
  it('(i) no change returns the same reference', () => {
    const input = mk('A.', 'B.');
    expect(strip(input, 'A. B.')).toBe(input);
  });
  it('(j) only-token input returns []', () => {
    expect(strip(mk('/no_think'), undefined)).toEqual([]);
  });
  it('(k) does not mutate input', () => {
    const input = mk('A.', '/no_think', 'B. /think');
    const snap = JSON.parse(JSON.stringify(input));
    strip(input, undefined);
    expect(input).toEqual(snap);
  });
  it('(l) a doubled glued echo that trims to a bare token is dropped too', () => {
    expect(strip(mk('A.', '/no_think /no_think'), 'A.')).toEqual(mk('A.'));
  });
  it('(m) a glued token on the last SURVIVING sentence is stripped after a standalone drop', () => {
    expect(strip(mk('He left. /no_think', '/no_think'), 'He left.')).toEqual(mk('He left.'));
  });
  it('(n) a doubled echo glued onto a real sentence is fully removed (needs the loop to repeat)', () => {
    expect(strip(mk('He left. /no_think /no_think'), 'He left.')).toEqual(mk('He left.'));
  });
  it('(o) a doubled glued echo after a standalone drop is fully removed from the surviving sentence', () => {
    expect(strip(mk('A. /no_think', '/no_think /no_think'), 'A.')).toEqual(mk('A.'));
  });
});
