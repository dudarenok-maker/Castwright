import { describe, expect, it } from 'vitest';
import { giveSeriesVoice, hasPickedVoice, sameSeriesEntry, takeSeriesVoice, takesKnownGender } from './cast-name-match.js';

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

describe('hasPickedVoice', () => {
  /* #7033 - the app writes the row's own id as its `voiceId` when it removes a series link. */
  it.each([
    [{ id: 'n', voiceId: 'n' }, false],
    [{ id: 'n', voiceId: 'lib-1' }, true],
  ])('%j: %s', (row, picked) => {
    expect(hasPickedVoice(row)).toBe(picked);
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

describe('giveSeriesVoice (#6889)', () => {
  const from = {
    id: 'old',
    matchedFrom: { bookId: 'A', characterId: 'x' },
    voiceId: 'vx',
    voiceUuid: 'u1',
    voiceState: 'reused',
    ttsEngine: 'qwen',
    voiceStyle: 'soft',
    overrideTtsVoices: { qwen: { name: 'q' } },
  };
  const given = (over: Record<string, unknown>, also: Array<Record<string, unknown>> = []) => {
    const target: Record<string, unknown> = { id: 'n', ...over };
    giveSeriesVoice(target, from, also);
    return target;
  };

  it.each([
    ['nothing', {}, {}],
    ['what every profile save writes', { voiceState: 'tuned', ttsEngine: null }, {}],
    ['an engine', { ttsEngine: 'kokoro' }, { ttsEngine: 'kokoro' }],
    ['a persona', { voiceStyle: 'gruff' }, { voiceStyle: 'gruff' }],
    ['a lock', { voiceState: 'locked' }, { voiceState: 'locked' }],
  ])('a row that holds %s takes link and voice, and keeps its own field', (_label, over, kept) => {
    expect(given(over)).toEqual({ ...from, id: 'n', ...kept });
  });

  it.each([['linkedVoice', true], ['sharedVoiceId', 's1'], ['ownVoiceId', 'o1']])('the mark %s goes with the voice', (mark, value) => {
    const target: Record<string, unknown> = { id: 'n' };
    giveSeriesVoice(target, { ...from, [mark]: value });
    expect(target).toEqual({ ...from, id: 'n', [mark]: value });
  });

  it.each([
    ['a voiceId', { voiceId: 'own' }],
    ['a voiceUuid', { voiceUuid: 'own' }],
    ['a voice slot', { overrideTtsVoices: { kokoro: { name: 'k' } } }],
    ['an old single voice', { overrideTtsVoice: { engine: 'coqui', name: 'c' } }],
    ['another link', { matchedFrom: { bookId: 'B', characterId: 'x' } }],
    ['"Don\'t reuse" for the book', { declinedVoiceFrom: ['A'] }],
    ['"Don\'t reuse" for the voice', { declinedVoiceUuids: ['u1'] }],
    ['"not the same person"', { notLinkedTo: [{ bookId: 'A', characterId: 'x' }] }],
  ])('a row that holds %s takes nothing', (_label, over) => {
    expect(given(over)).toEqual({ id: 'n', ...over });
  });

  it('takes nothing when another merged row refuses the earlier entry', () => {
    expect(given({}, [{ declinedVoiceFrom: ['A'] }])).toEqual({ id: 'n' });
  });
});

describe('takesKnownGender (#6889)', () => {
  const nobody = () => false;
  it.each([
    ['neutral takes male', 'neutral', 'male', true],
    ['neutral takes female', 'neutral', 'female', true],
    ['neutral takes no neutral', 'neutral', 'neutral', false],
    ['a known gender stays', 'female', 'male', false],
    ['an absent gender is not `neutral`', undefined, 'male', false],
  ])('%s', (_label, mine, other, takes) => {
    expect(takesKnownGender({ id: 'n', gender: mine }, other, ['n', 'o'], nobody)).toBe(takes);
  });

  it('never the narrator', () => {
    expect(takesKnownGender({ id: 'narrator', gender: 'neutral' }, 'male', [], nobody)).toBe(false);
  });

  it.each(['unknown-male', 'unknown-female'])('not when %s is one of the merged entries: its gender is not known', (id) => {
    expect(takesKnownGender({ id: 'n', gender: 'neutral' }, 'male', [id, 'n'], nobody)).toBe(false);
  });

  it.each(['n', 'o'])('not when there is audio of %s, one of the merged entries', (id) => {
    expect(takesKnownGender({ id: 'n', gender: 'neutral' }, 'male', ['n', 'o'], (x) => x === id)).toBe(false);
  });
});
