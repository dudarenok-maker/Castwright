/* #5319 — the "emptied by the user" mark helpers. */

import { describe, it, expect } from 'vitest';
import { carryEmptiedChapterIds, emptiedChapterIds } from './emptied-chapters.js';

describe('emptiedChapterIds', () => {
  it('is undefined for no file and a file without the key', () => {
    expect(emptiedChapterIds(null)).toBeUndefined();
    expect(emptiedChapterIds({})).toBeUndefined();
    expect(emptiedChapterIds({ sentences: [] } as { emptiedChapterIds?: unknown })).toBeUndefined();
  });

  it('returns the array as given', () => {
    expect(emptiedChapterIds({ emptiedChapterIds: [3, 1] })).toEqual([3, 1]);
  });

  it.each([['3'], [[3, 'x']], [[1.5]]])('throws on a malformed field: %j', (bad) => {
    expect(() => emptiedChapterIds({ emptiedChapterIds: bad })).toThrow(
      'manuscript-edits.json has a malformed emptiedChapterIds',
    );
  });
});

describe('carryEmptiedChapterIds', () => {
  it('keeps an id with no sentence in written', () => {
    expect(carryEmptiedChapterIds([3], [{ chapterId: 1 }])).toEqual([3]);
  });

  it('drops an id with a sentence in written', () => {
    expect(carryEmptiedChapterIds([1, 3], [{ chapterId: 3 }])).toEqual([1]);
  });

  it('de-duplicates and sorts', () => {
    expect(carryEmptiedChapterIds([3, 1, 3], [])).toEqual([1, 3]);
  });

  it('is undefined for no ids and for all-dropped', () => {
    expect(carryEmptiedChapterIds(undefined, [])).toBeUndefined();
    expect(carryEmptiedChapterIds([], [])).toBeUndefined();
    expect(carryEmptiedChapterIds([2], [{ chapterId: 2 }])).toBeUndefined();
  });

  it('maps ids through remap', () => {
    expect(carryEmptiedChapterIds([3], [], { 3: 1 })).toEqual([1]);
  });

  it('drops an id remap has no entry for', () => {
    expect(carryEmptiedChapterIds([3], [], { 1: 2 })).toBeUndefined();
  });

  it('keeps ids as they are without remap', () => {
    expect(carryEmptiedChapterIds([3, 7], [])).toEqual([3, 7]);
  });
});
