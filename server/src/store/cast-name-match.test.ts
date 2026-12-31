import { describe, expect, it } from 'vitest';
import { sameSeriesEntry, takeSeriesVoice } from './cast-name-match.js';

describe('sameSeriesEntry (#6853)', () => {
  const link = (bookId: string, characterId: string, confidence = 1) => ({ bookId, characterId, confidence });

  it.each([
    ['the same entry, whatever the confidence', link('A', 'x', 0.6), link('A', 'x', 0.9), true],
    ['another character', link('A', 'x'), link('A', 'y'), false],
    ['the same id in another book', link('A', 'x'), link('B', 'x'), false],
    ['identical links that name no book', { bookTitle: 'B' }, { bookTitle: 'B' }, true],
    ['differing links that name no book', { bookTitle: 'B' }, { bookTitle: 'C' }, false],
    ['a link and no link', undefined, link('A', 'x'), false],
  ])('%s', (_label, a, b, same) => {
    expect(sameSeriesEntry(a, b)).toBe(same);
  });
});

describe('takeSeriesVoice (#6853)', () => {
  it('takes the link and voice as one set, and drops what the set does not hold', () => {
    const from = {
      id: 'other',
      matchedFrom: { bookId: 'A', characterId: 'x' },
      voiceId: 'vx',
      voiceState: 'reused',
      overrideTtsVoices: { qwen: { name: 'q' } },
    };
    const target = { id: 'n', name: 'N', voiceId: 'own', voiceUuid: 'own-uuid', voiceStyle: 'own persona' };
    takeSeriesVoice(target, from);
    expect(target).toEqual({ ...from, id: 'n', name: 'N' });
  });
});
