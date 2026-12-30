/* Plan 317 part 4 — the rule of the server's series re-voice, for the re-voice window. */
import { describe, it, expect } from 'vitest';
import { markedDifferent, nameKeysOf, samePerson, type PersonSide } from './same-person';
import type { Character } from './types';

const side = (bookId: string, over: Partial<Character> & { id: string }): PersonSide => {
  const row = { name: over.id, ...over } as Character;
  return { row, bookId, linkId: row.voiceId ?? row.id, nameKeys: nameKeysOf(row) };
};
const one = (over: Partial<Character> & { id: string }) => side('b1', over);
const two = (over: Partial<Character> & { id: string }) => side('b2', over);
const noChain = () => [];
const both = (a: PersonSide, b: PersonSide, chainOf: (x: PersonSide) => PersonSide[] = noChain) => [
  samePerson(a, b, chainOf),
  samePerson(b, a, chainOf),
];

describe('samePerson', () => {
  it.each([
    ['one name', { id: 'a', name: 'Wren' }, { id: 'b', name: 'Wren' }],
    ['case and punctuation', { id: 'castor', name: 'Castor' }, { id: 'cas-tor', name: 'Cas-tor' }],
    ['an alias on one side', { id: 'a', name: 'Wren', aliases: ['Wren Sparrow'] }, { id: 'b', name: 'Wren Sparrow' }],
    ['an alias on both', { id: 'a', name: 'Wren', aliases: ['Sparrow'] }, { id: 'b', name: 'Foster', aliases: ['Sparrow'] }],
    ['a Cyrillic name', { id: 'a', name: 'Анна' }, { id: 'b', name: '«АННА»' }],
    ['one id under two names', { id: 'a', name: 'Wren' }, { id: 'a', name: 'Bird' }],
    ['one id and one link id under two names', { id: 'a', name: 'Wren', voiceId: 'v' }, { id: 'a', name: 'Bird', voiceId: 'v' }],
    ['a voice shared on purpose', { id: 'a', voiceId: 'v', sharedVoiceId: 'v' }, { id: 'v' }],
    ['a voice both share on purpose', { id: 'a', voiceId: 'v', sharedVoiceId: 'v' }, { id: 'b', voiceId: 'v', sharedVoiceId: 'v' }],
  ])('is true both ways round for %s', (_what, a, b) => {
    expect(both(one(a), two(b))).toEqual([true, true]);
  });

  it.each([
    ['one name inside the other', { id: 'a', name: 'Wren' }, { id: 'b', name: 'Wren Sparrow' }],
    ['unrelated names', { id: 'a', name: 'Aldan' }, { id: 'b', name: 'Maelor' }],
    ['different Cyrillic names', { id: 'a', name: 'Анна' }, { id: 'b', name: 'Инна' }],
    ['names of punctuation alone', { id: 'a', name: '***' }, { id: 'b', name: '...' }],
    ['a bucket row', { id: 'unknown-male', name: 'Lord Vane' }, { id: 'lord-vane', name: 'Lord Vane' }],
    ['the narrator', { id: 'narrator', name: 'Lord Vane' }, { id: 'lord-vane', name: 'Lord Vane' }],
    ['an equal link id alone', { id: 'a', voiceId: 'v' }, { id: 'v' }],
    ['an equal link id only one shares on purpose', { id: 'a', voiceId: 'v', sharedVoiceId: 'v' }, { id: 'b', voiceId: 'v' }],
    ['one id on two link ids', { id: 'a', name: 'Wren', voiceId: 'v' }, { id: 'a', name: 'Bird', voiceId: 'w' }],
  ])('is false both ways round for %s', (_what, a, b) => {
    expect(both(one(a), two(b))).toEqual([false, false]);
  });

  it('is true when the link of either leads to the other', () => {
    const a = one({ id: 'a' });
    const b = two({ id: 'b' });
    expect(both(a, b, (from) => (from === b ? [a] : []))).toEqual([true, true]);
  });

  describe('two rows whose links lead to the same third one', () => {
    const top = side('b0', { id: 'top' });
    const between = side('b3', { id: 'between' });
    const join = (over: Partial<Character>, { via = between, to = top, chainB = [to] }: { via?: PersonSide; to?: PersonSide; chainB?: PersonSide[] } = {}) => {
      const a = one({ id: 'a', ...over });
      const b = two({ id: 'b' });
      return both(a, b, (from) => (from === a ? [via, to] : from === b ? chainB : from === via ? [to] : []));
    };
    const not = (bookId: string, characterId: string) => ({ notLinkedTo: [{ bookId, characterId }] });

    it('are one person, also when the links meet further back', () => {
      expect(join({})).toEqual([true, true]);
    });

    it.each([
      ['their links end at different ones', join({}, { chainB: [side('b4', { id: 'other' })] })],
      ['they are marked different', join(not('b2', 'b'))],
      ['one is marked different from the third', join(not('b0', 'top'))],
      ['one is marked different from a row between', join(not('b3', 'between'))],
      ['a row between is marked different from the other', join({}, { via: side('b3', { id: 'between', ...not('b2', 'b') }) })],
      ['one declined the voice of the third one\'s book', join({ declinedVoiceFrom: ['b0'] })],
      ['one declined the link itself', join({ declinedVoiceFrom: ['b3'] })],
      ['one declined the voice the third one plays', join({ declinedVoiceUuids: ['u'] }, { to: side('b0', { id: 'top', voiceUuid: 'u' }) })],
      ['a row between declined its link', join({}, { via: side('b3', { id: 'between', declinedVoiceFrom: ['b0'] }) })],
      ['one is an "unknown" row', join({ id: 'unknown-male' })],
      ['a row between is an "unknown" one', join({}, { via: side('b3', { id: 'unknown-female' }) })],
      ['the third is the narrator', join({}, { to: side('b0', { id: 'narrator' }) })],
    ])('are not when %s', (_what, answer) => {
      expect(answer).toEqual([false, false]);
    });
  });

  it('takes a row that left a share back to the one it left, not the other way round', () => {
    const wren = one({ id: 'wren' });
    const left = two({ id: 'sparrow', voiceId: 'wren', ownVoiceId: 'wren' });
    expect(both(wren, left)).toEqual([true, false]);
  });

  it('keeps apart two rows either of which is marked "Not the same character"', () => {
    const marked = one({ id: 'wren', notLinkedTo: [{ bookId: 'b2', characterId: 'wren' }] });
    const other = two({ id: 'wren' });
    expect(both(marked, other, () => [marked, other])).toEqual([false, false]);
    expect([markedDifferent(marked, other), markedDifferent(other, marked)]).toEqual([true, true]);
    /* The mark names a book and a character. */
    expect(both(marked, side('b3', { id: 'wren' }))).toEqual([true, true]);
    expect(both(marked, two({ id: 'wren-2', name: 'wren' }))).toEqual([true, true]);
  });
});
