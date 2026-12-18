/* #4013 (plan 302) — the one gradient picker. The expected pairs are what the
   two private copies it replaced (routes/import.ts, workspace/scan.ts) returned,
   so no existing book changes colour. */

import { describe, expect, it } from 'vitest';
import { deterministicGradient } from './gradient.js';

describe('deterministicGradient', () => {
  it.each([
    ['coalfall', ['#3E5F4A', '#162820']],
    ['tempId-1', ['#5C3A1E', '#2A1810']],
    ['', ['#3C194F', '#0F0E0D']],
  ])('%j matches the value the old copies produced', (seed, expected) => {
    expect(deterministicGradient(seed)).toEqual(expected);
    expect(deterministicGradient(seed)).toEqual(expected);
  });
});
