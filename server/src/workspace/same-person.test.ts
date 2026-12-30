/* Plan 317 part 4 (#6597) — the five rules for "is this the same person?", on plain rows. */

import { describe, expect, it } from 'vitest';
import { sameByNameOrRow, samePerson, type ChainOf, type PersonRow, type PersonSide } from './same-person.js';

/* A side that no rule matches by itself: its name and link id are its own unless given. */
function side(
  bookId: string,
  id: string,
  row: Partial<PersonRow> = {},
  linkId = `${bookId}-${id}`,
): PersonSide<PersonRow> {
  return { bookId, linkId, row: { id, name: `${bookId} ${id}`, ...row } };
}

const noChain: ChainOf = () => [];
const chain =
  (from: PersonSide<PersonRow>, to: PersonSide<PersonRow>): ChainOf =>
  (f) =>
    f.row === from.row ? [to] : [];

type Pair = {
  a: PersonSide<PersonRow>;
  b: PersonSide<PersonRow>;
  chainOf: ChainOf;
};

const byName = (): Pair => ({
  a: side('one', 'wren', { name: 'Wren' }),
  b: side('two', 'bird', { name: 'The Bird', aliases: ['wren'] }),
  chainOf: noChain,
});
const byChain = (): Pair => {
  const a = side('one', 'wren');
  const b = side('two', 'bird');
  return { a, b, chainOf: chain(b, a) };
};
const byRow = (): Pair => ({
  a: side('one', 'wren', {}, 'wren'),
  b: side('two', 'wren', {}, 'wren'),
  chainOf: noChain,
});
const byShare = (): Pair => ({
  a: side('one', 'wren', { voiceId: 'bob', sharedVoiceId: 'bob' }, 'bob'),
  b: side('two', 'bob', { voiceId: 'bob' }, 'bob'),
  chainOf: noChain,
});
const byOwnMark = (): Pair => ({
  a: side('one', 'wren', { voiceId: 'wren' }, 'wren'),
  b: side('two', 'sparrow', { voiceId: 'wren', ownVoiceId: 'wren' }, 'wren'),
  chainOf: noChain,
});

const rules: Array<[string, () => Pair]> = [
  ['rule 1, a common name or alias', byName],
  ['rule 2, the link chain', byChain],
  ['rule 3, the same row in another book', byRow],
  ['rule 4, a share on purpose', byShare],
  ['rule 5, a row that left a share', byOwnMark],
];

const holds = ({ a, b, chainOf }: Pair): boolean => samePerson(a, b, chainOf);

describe('samePerson', () => {
  it.each(rules)('%s: true', (_, pair) => {
    expect(holds(pair())).toBe(true);
  });

  it('rule 1: false for different names', () => {
    const { a, b } = byName();
    b.row.aliases = ['robin'];
    expect(samePerson(a, b, noChain)).toBe(false);
  });

  it('rule 1: false for two rows whose names normalise to nothing', () => {
    expect(samePerson(side('one', 'a', { name: '?' }), side('two', 'b', { name: '!' }), noChain)).toBe(
      false,
    );
  });

  it('rule 2: true in both directions of the chain', () => {
    const { a, b } = byChain();
    expect(samePerson(a, b, chain(a, b))).toBe(true);
    expect(samePerson(a, b, chain(b, a))).toBe(true);
  });

  it('rule 2: false for a chain that leads to a third row', () => {
    const { a, b } = byChain();
    expect(samePerson(a, b, chain(b, side('three', 'other')))).toBe(false);
  });

  describe('rule 2: two rows whose links lead to the same third one', () => {
    const not = (bookId: string, characterId: string): Partial<PersonRow> => ({ notLinkedTo: [{ bookId, characterId }] });
    /* `a` -> `via` -> `to`, and `b` -> `to`. The rows of a chain are read anew each time. */
    const join = (
      over: Partial<PersonRow> & { id?: string } = {},
      { via = {}, to = {}, ends = 'top' }: { via?: Partial<PersonRow>; to?: Partial<PersonRow>; ends?: string } = {},
    ): boolean[] => {
      const a = side('one', over.id ?? 'a', over);
      const b = side('two', 'b');
      const between = side('three', 'between', via);
      const top = (): PersonSide<PersonRow> => side('zero', to.id ?? 'top', to);
      const other = side('four', 'other');
      const chainOf: ChainOf = (from) =>
        from.row === a.row ? [{ ...between }, top()] : from.row === b.row ? [ends === 'top' ? top() : other] : [];
      return [samePerson(a, b, chainOf), samePerson(b, a, chainOf)];
    };

    it('are one person, also when the links meet further back', () => {
      expect(join()).toEqual([true, true]);
    });

    it.each([
      ['their links end at different ones', () => join({}, { ends: 'other' })],
      ['they are marked different', () => join(not('two', 'b'))],
      ['one is marked different from the third', () => join(not('zero', 'top'))],
      ['one is marked different from a row between', () => join(not('three', 'between'))],
      ['a row between is marked different from the other', () => join({}, { via: not('two', 'b') })],
      ["one declined the voice of the third one's book", () => join({ declinedVoiceFrom: ['zero'] })],
      ['one declined the link itself', () => join({ declinedVoiceFrom: ['three'] })],
      ['one declined the voice the third one plays', () => join({ declinedVoiceUuids: ['u'] }, { to: { voiceUuid: 'u' } })],
      ['a row between declined its link', () => join({}, { via: { declinedVoiceFrom: ['zero'] } })],
      ['one is an "unknown" row', () => join({ id: 'unknown-male' })],
      ['a row between is an "unknown" one', () => join({}, { via: { id: 'unknown-female' } })],
      ['the third is the narrator', () => join({}, { to: { id: 'narrator' } })],
    ])('are not when %s', (_what, answer) => {
      expect(answer()).toEqual([false, false]);
    });
  });

  it('rule 3: false for the same character id on another link id', () => {
    expect(samePerson(side('one', 'wren', {}, 'wren'), side('two', 'wren', {}, 'bob'), noChain)).toBe(
      false,
    );
  });

  it('rule 4: true when both rows carry the share mark', () => {
    const a = side('one', 'wren', { voiceId: 'bob', sharedVoiceId: 'bob' }, 'bob');
    const b = side('two', 'robin', { voiceId: 'bob', sharedVoiceId: 'bob' }, 'bob');
    expect(samePerson(a, b, noChain)).toBe(true);
  });

  it('rule 4: false when only one of the two shares on purpose, either way round', () => {
    const { a } = byShare();
    const b = side('two', 'robin', { voiceId: 'bob' }, 'bob');
    expect(samePerson(a, b, noChain)).toBe(false);
    expect(samePerson(b, a, noChain)).toBe(false);
  });

  it('rule 4: false for a share mark that names another voice', () => {
    const { a, b } = byShare();
    a.row.sharedVoiceId = 'robin';
    expect(samePerson(a, b, noChain)).toBe(false);
  });

  it('rule 5: false with a and b swapped', () => {
    const { a, b } = byOwnMark();
    expect(samePerson(b, a, noChain)).toBe(false);
  });

  it('rule 5: false for a mark that names another voice', () => {
    const { a, b } = byOwnMark();
    b.row.ownVoiceId = 'sparrow';
    expect(samePerson(a, b, noChain)).toBe(false);
  });

  it("rule 5: false when the link id is not the re-voiced character's own id", () => {
    const a = side('one', 'wren', {}, 'bob');
    const b = side('two', 'sparrow', { voiceId: 'bob', ownVoiceId: 'bob' }, 'bob');
    expect(samePerson(a, b, noChain)).toBe(false);
  });

  it('false for equal link ids with nothing else', () => {
    const a = side('one', 'wren', { voiceId: 'bob' }, 'bob');
    const b = side('two', 'robin', { voiceId: 'bob' }, 'bob');
    expect(samePerson(a, b, noChain)).toBe(false);
  });
});

describe('"Not the same character"', () => {
  it.each(rules)('%s: a veto on the first row wins', (_, pair) => {
    const p = pair();
    p.a.row.notLinkedTo = [{ bookId: p.b.bookId, characterId: p.b.row.id }];
    expect(holds(p)).toBe(false);
  });

  it.each(rules)('%s: a veto on the second row wins', (_, pair) => {
    const p = pair();
    p.b.row.notLinkedTo = [{ bookId: p.a.bookId, characterId: p.a.row.id }];
    expect(holds(p)).toBe(false);
  });

  it('a veto that names another row changes nothing', () => {
    const p = byName();
    p.a.row.notLinkedTo = [{ bookId: 'three', characterId: p.b.row.id }];
    p.b.row.notLinkedTo = [{ bookId: p.a.bookId, characterId: 'other' }];
    expect(holds(p)).toBe(true);
  });
});

describe('the narrator and the two "unknown" rows', () => {
  const buckets = ['narrator', 'unknown-male', 'unknown-female'];

  it.each(buckets)('%s: equal names do not match', (id) => {
    const a = side('one', id, { name: 'Same' }, 'x');
    const b = side('two', id, { name: 'Same' }, 'y');
    expect(samePerson(a, b, noChain)).toBe(false);
    expect(sameByNameOrRow(a, b)).toBe(false);
  });

  it.each(buckets)('%s: a named row does not match it by name, either way round', (id) => {
    const a = side('one', id, { name: 'Same' });
    const b = side('two', 'wren', { name: 'Same' });
    expect(samePerson(a, b, noChain)).toBe(false);
    expect(samePerson(b, a, noChain)).toBe(false);
  });

  it.each(buckets)('%s: the same row in another book matches (rule 3)', (id) => {
    const a = side('one', id, {}, id);
    const b = side('two', id, {}, id);
    expect(samePerson(a, b, noChain)).toBe(true);
    expect(sameByNameOrRow(a, b)).toBe(true);
  });
});

describe('sameByNameOrRow', () => {
  it.each([byName, byRow])('true for a name or the same row (%#)', (pair) => {
    const { a, b } = pair();
    expect(sameByNameOrRow(a, b)).toBe(true);
  });

  it.each([byChain, byShare, byOwnMark])('false where only rule 2, 4 or 5 holds (%#)', (pair) => {
    const { a, b } = pair();
    expect(sameByNameOrRow(a, b)).toBe(false);
  });

  it('keeps the veto, in both directions', () => {
    const first = byName();
    first.a.row.notLinkedTo = [{ bookId: first.b.bookId, characterId: first.b.row.id }];
    expect(sameByNameOrRow(first.a, first.b)).toBe(false);
    const second = byRow();
    second.b.row.notLinkedTo = [{ bookId: second.a.bookId, characterId: second.a.row.id }];
    expect(sameByNameOrRow(second.a, second.b)).toBe(false);
  });
});
