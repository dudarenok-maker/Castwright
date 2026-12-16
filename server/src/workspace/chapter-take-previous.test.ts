/* The A/B take functions in the take module (#4334, spec §7 Phase 1 step 3).
   The restore cases are `restoreTake`'s, in chapter-take.restore.test.ts;
   Accept's are `acceptTake`'s, in chapter-take.accept.test.ts; the preserve
   half is `commitTake`'s step 5, covered by chapter-take.commit.test.ts. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  findPreviousAudio,
  hasPreviousAudio,
  TAKE_SUFFIXES,
  takeSuffixPath,
} from './chapter-take.js';

const SLUG = '01-one';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chapter-take-previous-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const p = (name: string) => join(root, name);

describe('findPreviousAudio', () => {
  it('returns null without a previous take, and the descriptor of the name it found', () => {
    expect(findPreviousAudio(root, SLUG)).toBeNull();
    writeFileSync(p(`${SLUG}.previous.mp3`), 'PREV');
    expect(findPreviousAudio(root, SLUG)).toEqual({
      path: p(`${SLUG}.previous.mp3`),
      ext: 'mp3',
      mime: 'audio/mpeg',
      urlSuffix: 'audio/previous.mp3',
    });
  });
});

describe('TAKE_SUFFIXES / takeSuffixPath', () => {
  it('holds the live exts, the six sidecars and every previous.* part (3 + 6 + 3 + 6 = 18)', () => {
    expect(new Set(TAKE_SUFFIXES).size).toBe(TAKE_SUFFIXES.length);
    expect(TAKE_SUFFIXES).toHaveLength(18);
    expect(TAKE_SUFFIXES).toContain('previous.m4a');
    expect(TAKE_SUFFIXES).toContain('previous.render-integrity-attempted.json');
  });
  it('builds join(audioRoot, slug.suffix)', () => {
    expect(takeSuffixPath(root, SLUG, 'previous.ogg')).toBe(join(root, `${SLUG}.previous.ogg`));
  });
});

describe('hasPreviousAudio', () => {
  it('is false when nothing is preserved and true for .previous.mp3', () => {
    expect(hasPreviousAudio(root, SLUG)).toBe(false);
    writeFileSync(p(`${SLUG}.previous.mp3`), '');
    expect(hasPreviousAudio(root, SLUG)).toBe(true);
  });
  it('P5: is true for a chapter with only .previous.ogg', () => {
    writeFileSync(p(`${SLUG}.previous.ogg`), '');
    expect(hasPreviousAudio(root, SLUG)).toBe(true);
  });
});
