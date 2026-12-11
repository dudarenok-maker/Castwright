import { describe, expect, it } from 'vitest';
import { MANUSCRIPT_EXTRACTOR_VERSION, extractorVersionsUpToCurrent } from './version.js';

describe('extractorVersionsUpToCurrent', () => {
  it('lists every version from 1 to the current one, so the parity harness covers a future bump', () => {
    const all = extractorVersionsUpToCurrent();
    expect(all[0]).toBe(1);
    expect(all.at(-1)).toBe(MANUSCRIPT_EXTRACTOR_VERSION);
    expect(all).toEqual(Array.from({ length: MANUSCRIPT_EXTRACTOR_VERSION }, (_, i) => i + 1));
  });
});
