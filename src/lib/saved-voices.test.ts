import { describe, expect, it } from 'vitest';
import { withSavedVoices, withoutBorrowedVoice } from './saved-voices';
import type { Character } from './types';

const row = (id: string, extra: object = {}) =>
  ({ id, name: id, voiceId: 'v_shared', ...extra }) as unknown as Character;
const design = {
  ttsEngine: 'qwen' as const,
  voiceUuid: 'u1',
  voiceStyle: 'warm',
  overrideTtsVoices: { qwen: { name: 'qwen-u1' } },
};

describe('withSavedVoices (#6259)', () => {
  it('takes every voice field, and drops a pick in the old single field', () => {
    const before = [row('a', { overrideTtsVoice: { engine: 'kokoro', name: 'am_adam' } }), row('b')];
    const next = withSavedVoices(before, before, [{ id: 'a', ...design }]);
    expect(next[0]).toEqual({ ...row('a'), ...design });
    expect(next[1]).toBe(before[1]);
  });

  it('clears what the answer leaves out', () => {
    const before = [row('a', design)];
    expect(withSavedVoices(before, before, [{ id: 'a' }])).toEqual([row('a')]);
  });

  it('drops a voice id the answer says is gone, and keeps one the answer does not mention', () => {
    const before = [row('a'), row('b')];
    const next = withSavedVoices(before, before, [{ id: 'a', ...design, voiceId: null }, { id: 'b', ...design }]);
    expect(next[0].voiceId).toBeUndefined();
    expect(next[1].voiceId).toBe('v_shared');
    /* The id is the only change the answer brings. */
    const same = [row('a', design)];
    expect(withSavedVoices(same, same, [{ id: 'a', ...design, voiceId: null }])[0].voiceId).toBeUndefined();
  });

  it('keeps a voice id changed while the request ran', () => {
    const now = [row('a', { voiceId: 'picked' })];
    expect(withSavedVoices(now, [row('a')], [{ id: 'a', ...design, voiceId: null }])).toBe(now);
  });

  it.each([
    ['voice', { overrideTtsVoices: { kokoro: { name: 'bf_emma' } } }],
    ['link', { matchedFrom: { bookId: 'b0', characterId: 'x' } }],
  ])('keeps a %s changed while the request ran', (_, edit) => {
    const now = [row('a', edit)];
    expect(withSavedVoices(now, [row('a')], [{ id: 'a', ...design }])).toBe(now);
  });

  it('keeps another edit made meanwhile, and still takes the voice', () => {
    const now = [row('a', { name: 'Renamed' })];
    expect(withSavedVoices(now, [row('a')], [{ id: 'a', ...design }])).toEqual([
      { ...row('a'), name: 'Renamed', ...design },
    ]);
  });

  it('returns the same rows when nothing changes, or no answer came', () => {
    const rows = [row('a', { ...design, overrideTtsVoice: null })];
    expect(withSavedVoices(rows, rows, [{ id: 'a', ...design }])).toBe(rows);
    expect(withSavedVoices(rows, rows, undefined)).toBe(rows);
  });
});

describe('withoutBorrowedVoice (#6259)', () => {
  const lent = { ...design, overrideTtsVoices: { qwen: { name: 'qwen-u1' }, coqui: { name: 'Ana' } } };

  it('clears every field that still holds the borrowed value, and the mark', () => {
    const cleared = withoutBorrowedVoice(row('a', { ...lent, borrowedVoice: lent }));
    expect(cleared).toEqual(row('a'));
    /* Named, so that spreading it over the row clears the row too. */
    expect(Object.keys(cleared)).toEqual(
      expect.arrayContaining(['ttsEngine', 'voiceUuid', 'voiceStyle', 'overrideTtsVoices', 'borrowedVoice']),
    );
  });

  it('keeps what the row has itself', () => {
    const own = {
      ttsEngine: 'coqui',
      voiceUuid: 'u2',
      voiceStyle: 'cold',
      overrideTtsVoices: { qwen: { name: 'qwen-u2' }, kokoro: { name: 'bf_emma' } },
    };
    expect(withoutBorrowedVoice(row('a', { ...own, borrowedVoice: lent }))).toEqual(row('a', own));
  });

  it('keeps an empty map of its own', () => {
    const cleared = withoutBorrowedVoice(row('a', { ...lent, borrowedVoice: { ...lent, ownMap: true } }));
    expect(cleared.overrideTtsVoices).toEqual({});
  });

  it('returns a row that borrows nothing as it is', () => {
    const own = row('a', design);
    expect(withoutBorrowedVoice(own)).toBe(own);
  });
});
