import { describe, it, expect } from 'vitest';
import { isPreviewEntry } from './preview-entry';
import type { PreviewRegenCtx } from './ui-slice';

const base: PreviewRegenCtx = { bookId: 'A', characterId: 'c', previewChapterId: 3, remainingChapterIds: [4], reason: '', note: '' };
const recorded: PreviewRegenCtx = { ...base, completed: { reviewOutcome: 'recorded', stubFallback: false } };
const owing = (owedEntryId: string): PreviewRegenCtx => ({
  ...base,
  completed: { reviewOutcome: 'recorded', stubFallback: false, owedEntryId },
});

describe('isPreviewEntry (#5034 / #5400)', () => {
  it('no preview → false', () => {
    expect(isPreviewEntry(null, 'A', { id: 'r1', chapterId: 3 })).toBe(false);
  });
  it('another book → false', () => {
    expect(isPreviewEntry(base, 'B', { id: 'r1', chapterId: 3 })).toBe(false);
  });
  it('another chapter → false', () => {
    expect(isPreviewEntry(base, 'A', { id: 'r1', chapterId: 4 })).toBe(false);
  });
  it('completed with no owedEntryId + same book and chapter → true (OD30 chapter match)', () => {
    expect(isPreviewEntry(recorded, 'A', { id: 'r1', chapterId: 3 })).toBe(true);
  });
  it('ruling (a) — a preview that has not completed owns no entry of its chapter', () => {
    expect(isPreviewEntry(base, 'A', { id: 'r1', chapterId: 3 })).toBe(false);
    expect(isPreviewEntry({ ...base, remainingChapterIds: [4, 5] }, 'A', { id: 'revision:3:old', chapterId: 3 })).toBe(false);
  });
  it('with owedEntryId → true only for that id', () => {
    expect(isPreviewEntry(owing('rOwed'), 'A', { id: 'rOwed', chapterId: 3 })).toBe(true);
    expect(isPreviewEntry(owing('rOwed'), 'A', { id: 'r1', chapterId: 3 })).toBe(false);
  });
  it('#5396 — the preview\'s own stub is its entry even when it names an owed entry', () => {
    const p: PreviewRegenCtx = { ...owing('rOwed'), stub: { id: 'revision:3:c', chapterId: 3, characterId: 'c', segments: [] } };
    expect(isPreviewEntry(p, 'A', { id: 'revision:3:c', chapterId: 3 })).toBe(true);
    expect(isPreviewEntry(p, 'A', { id: 'r1', chapterId: 3 })).toBe(false);
  });
});
