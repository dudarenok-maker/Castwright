import { describe, it, expect } from 'vitest';
import {
  charsPerTokenForText,
  cloudBodyCharBudget,
  resolveMaxInputTokensPerRequest,
  outputAwareBodyCharCap,
  OUTPUT_AWARE_FIXED_PROMPT_TOKENS,
} from './token-budget.js';

describe('charsPerTokenForText', () => {
  it('returns ~4 for all-Latin text', () => {
    expect(charsPerTokenForText('The quick brown fox jumps')).toBeCloseTo(4, 5);
  });
  it('returns ~2.5 for all-Cyrillic text', () => {
    expect(charsPerTokenForText('Антон Городецкий шёл домой')).toBeLessThan(2.7);
    expect(charsPerTokenForText('Антон Городецкий шёл домой')).toBeGreaterThan(2.3);
  });
  it('defaults to Latin for empty text', () => {
    expect(charsPerTokenForText('')).toBe(4);
  });
});

describe('cloudBodyCharBudget', () => {
  it('sizes a Cyrillic body to fewer chars than an equal token cap of Latin', () => {
    const ru = 'а'.repeat(1000);
    const en = 'a'.repeat(1000);
    expect(cloudBodyCharBudget(ru)).toBeLessThan(cloudBodyCharBudget(en));
  });
  it('subtracts reserved chars (roster overhead)', () => {
    const body = 'a'.repeat(1000);
    expect(cloudBodyCharBudget(body, 5000)).toBe(cloudBodyCharBudget(body, 0) - 5000);
  });
  it('reserves tokens in token-space (script-correct: expands at the body rate)', () => {
    // Latin body: 4 chars/token → each reserved token removes 4 body chars.
    const latin = 'a'.repeat(1000);
    expect(cloudBodyCharBudget(latin, 0, 1000)).toBe(cloudBodyCharBudget(latin, 0) - 1000 * 4);
    // Cyrillic body: 2.5 chars/token → each reserved token removes only 2.5 chars,
    // so the SAME token reservation removes fewer chars than for Latin. A fixed
    // char reservation could not track this — that's why stage-1 reserves tokens.
    const cyr = 'а'.repeat(1000);
    expect(cloudBodyCharBudget(cyr, 0, 1000)).toBe(cloudBodyCharBudget(cyr, 0) - 1000 * 2.5);
  });
  it('never drops below the 2000 floor', () => {
    expect(cloudBodyCharBudget('a'.repeat(10), 10_000_000)).toBe(2000);
    expect(cloudBodyCharBudget('a'.repeat(10), 0, 10_000_000)).toBe(2000);
  });
});

describe('resolveMaxInputTokensPerRequest', () => {
  it('defaults to 12000', () => {
    expect(resolveMaxInputTokensPerRequest()).toBe(12000);
  });
});

describe('outputAwareBodyCharCap (#5625)', () => {
  it('(a) returns 6192 for a 16384 window', () => {
    expect(outputAwareBodyCharCap(16384)).toBe(6192);
  });
  it('(b) returns 2096 for an 8192 window', () => {
    expect(outputAwareBodyCharCap(8192)).toBe(2096);
  });
  it('(c) has no cap at or above 32768 (the ceiling is exclusive)', () => {
    expect(outputAwareBodyCharCap(32768)).toBeUndefined();
    expect(outputAwareBodyCharCap(65536)).toBeUndefined();
    expect(typeof outputAwareBodyCharCap(32767)).toBe('number');
  });
  it('(d) returns exactly the 1000-char floor for a tiny or invalid context', () => {
    for (const n of [2048, 0, -5, NaN]) expect(outputAwareBodyCharCap(n)).toBe(1000);
  });
  it('(e) is monotonic non-decreasing across 4096..32767', () => {
    let prev = outputAwareBodyCharCap(4096) as number;
    for (let n = 4097; n <= 32767; n++) {
      const cur = outputAwareBodyCharCap(n) as number;
      expect(cur).toBeGreaterThanOrEqual(prev);
      prev = cur;
    }
  });
  it('(f) keeps prompt + body + 3x output inside the window; the old 9000-char stage-2 budget did not', () => {
    const window = 16384;
    const cap = outputAwareBodyCharCap(window) as number;
    const total = (bodyChars: number) => {
      const bodyTokens = bodyChars / 2;
      // 3 is the owner's decided output:body ratio, pinned here independently of the constant under test.
      return OUTPUT_AWARE_FIXED_PROMPT_TOKENS + bodyTokens + 3 * bodyTokens;
    };
    expect(total(cap)).toBeLessThanOrEqual(window);
    // A117 row: a 6131-token prompt + 10253 output tokens filled the whole 16384 window at the old 9000-char budget.
    expect(6131 + 10253).toBeGreaterThanOrEqual(window);
    expect(total(9000)).toBeGreaterThan(window);
  });
});
