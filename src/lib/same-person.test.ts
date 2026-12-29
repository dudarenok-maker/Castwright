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
const noChain = () => false;
const both = (a: PersonSide, b: PersonSide, leadsTo = noChain as (x: PersonSide, y: PersonSide) => boolean) => [
  samePerson(a, b, leadsTo),
  samePerson(b, a, leadsTo),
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
    expect(both(a, b, (from, to) => from === b && to === a)).toEqual([true, true]);
  });

  it('takes a row that left a share back to the one it left, not the other way round', () => {
    const wren = one({ id: 'wren' });
    const left = two({ id: 'sparrow', voiceId: 'wren', ownVoiceId: 'wren' });
    expect(both(wren, left)).toEqual([true, false]);
  });

  it('keeps apart two rows either of which is marked "Not the same character"', () => {
    const marked = one({ id: 'wren', notLinkedTo: [{ bookId: 'b2', characterId: 'wren' }] });
    const other = two({ id: 'wren' });
    expect(both(marked, other, () => true)).toEqual([false, false]);
    expect([markedDifferent(marked, other), markedDifferent(other, marked)]).toEqual([true, true]);
    /* The mark names a book and a character. */
    expect(both(marked, side('b3', { id: 'wren' }))).toEqual([true, true]);
    expect(both(marked, two({ id: 'wren-2', name: 'wren' }))).toEqual([true, true]);
  });
});
