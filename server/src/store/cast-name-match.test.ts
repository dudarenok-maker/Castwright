import { describe, expect, it } from 'vitest';
import { linksToOnePerson, seriesLinkKey as key, takeSeriesVoice } from './cast-name-match.js';

const link = (bookId: string, characterId: string) => ({ bookId, characterId });

describe('linksToOnePerson (#6853)', () => {
  const person = (rows: string[], declined: string[] = []) => ({ rows, declined });
  const [a, b, c] = [key('A', 'x'), key('B', 'x'), key('C', 'x')];

  it.each([
    ['one is in the other chain', person([a]), person([b, a]), true],
    ['they reach a common row', person([b, a]), person([c, a]), true],
    ['they reach nothing common', person([a]), person([b]), false],
    ['one side declines a row of the other', person([b, a], [c]), person([c, a]), false],
    ['the other side does', person([b, a]), person([c, a], [b]), false],
  ])('%s', (_label, x, y, same) => {
    const people = new Map([
      [b, x],
      [c, y],
    ]);
    expect(linksToOnePerson(link('B', 'x'), link('C', 'x'), people)).toBe(same);
  });

  it('without the earlier casts, only the same row is the same person', () => {
    expect(linksToOnePerson(link('A', 'x'), link('A', 'x'))).toBe(true);
    expect(linksToOnePerson(link('A', 'x'), link('B', 'x'))).toBe(false);
    expect(linksToOnePerson({ bookId: 'A' }, { bookId: 'A' })).toBe(false);
  });
});

describe('takeSeriesVoice (#6853)', () => {
  const voiced = {
    matchedFrom: link('A', 'x'),
    voiceId: 'vx',
    voiceUuid: 'u1',
    voiceState: 'reused',
    overrideTtsVoices: { qwen: { name: 'q' } },
  };
  const take = (target: object, from: object, declined?: Parameters<typeof takeSeriesVoice>[2]) => {
    const t = { ...target };
    return { taken: takeSeriesVoice(t, from, declined), t };
  };

  it('a row with neither takes the whole set, and drops what the set does not hold', () => {
    expect(take({ id: 'n', voiceStyle: 'own persona' }, voiced)).toEqual({ taken: true, t: { id: 'n', ...voiced } });
  });

  it('a row with a link but no voice takes a voiced set whole', () => {
    expect(take({ matchedFrom: link('B', 'x'), voiceId: 'vb' }, voiced).t).toEqual(voiced);
  });

  it('a row with no link takes a link that has no voice', () => {
    expect(take({ voiceId: 'n' }, { matchedFrom: link('A', 'x'), voiceId: 'vx' }).t).toEqual({
      matchedFrom: link('A', 'x'),
      voiceId: 'vx',
    });
  });

  it.each([
    ['it has a voice of its own', { overrideTtsVoices: { qwen: { name: 'mine' } } }, voiced, undefined],
    ['it has a legacy voice of its own', { overrideTtsVoice: { engine: 'qwen', name: 'mine' } }, voiced, undefined],
    ['both are linked and neither is voiced', { matchedFrom: link('B', 'x') }, { matchedFrom: link('A', 'x') }, undefined],
    ['the other has nothing', {}, { voiceId: 'vx' }, undefined],
    ['the book was declined', {}, voiced, { from: ['A'] }],
    ['the voice was declined', {}, voiced, { uuids: ['u1'] }],
  ])('takes nothing when %s', (_label, target, from, declined) => {
    expect(take(target, from, declined)).toEqual({ taken: false, t: target });
  });
});
