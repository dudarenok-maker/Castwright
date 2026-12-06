import { describe, it, expect } from 'vitest';
import { isPreviewEntry } from './preview-entry';
import type { PreviewRegenCtx } from './ui-slice';

const base: PreviewRegenCtx = { bookId: 'A', characterId: 'c', previewChapterId: 3, remainingChapterIds: [4], reason: '', note: '' };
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
  it('no owedEntryId + same book and chapter → true (OD30 chapter match)', () => {
    expect(isPreviewEntry(base, 'A', { id: 'r1', chapterId: 3 })).toBe(true);
  });
  it('with owedEntryId → true only for that id', () => {
    expect(isPreviewEntry(owing('rOwed'), 'A', { id: 'rOwed', chapterId: 3 })).toBe(true);
    expect(isPreviewEntry(owing('rOwed'), 'A', { id: 'r1', chapterId: 3 })).toBe(false);
  });
});
