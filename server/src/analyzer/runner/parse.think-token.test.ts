/* #5940 — isReasoningControlToken: a sentence whose whole text is a Qwen3 reasoning-control token is plumbing, not book text. */

import { describe, it, expect } from 'vitest';
import { isReasoningControlToken } from './parse.js';

describe('isReasoningControlToken', () => {
  it.each(['/no_think', '/think', ' /no_think ', '/NO_THINK'])('is true for %j', (text) => {
    expect(isReasoningControlToken(text)).toBe(true);
  });

  it.each(['Глава 7', '/no_thinking', 'no_think', 'He said /no_think quietly.', ''])('is false for %j', (text) => {
    expect(isReasoningControlToken(text)).toBe(false);
  });
});
