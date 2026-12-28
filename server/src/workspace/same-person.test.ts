/* Plan 317 part 4 (#6597) — the five rules for "is this the same person?", on plain rows. */

import { describe, expect, it } from 'vitest';
import { sameByNameOrRow, samePerson, type PersonRow, type PersonSide } from './same-person.js';

/* A side that no rule matches by itself: its name and link id are its own unless given. */
function side(
  bookId: string,
  id: string,
  row: Partial<PersonRow> = {},
  linkId = `${bookId}-${id}`,
): PersonSide<PersonRow> {
  return { bookId, linkId, row: { id, name: `${bookId} ${id}`, ...row } };
}

const noChain = (): boolean => false;
const chain =
  (from: PersonSide<PersonRow>, to: PersonSide<PersonRow>) =>
  (f: PersonRow, t: PersonRow): boolean =>
    f === from.row && t === to.row;

type Pair = {
  a: PersonSide<PersonRow>;
  b: PersonSide<PersonRow>;
  leadsTo: (from: PersonRow, to: PersonRow) => boolean;
};

const byName = (): Pair => ({
  a: side('one', 'wren', { name: 'Wren' }),
  b: side('two', 'bird', { name: 'The Bird', aliases: ['wren'] }),
  leadsTo: noChain,
});
const byChain = (): Pair => {
  const a = side('one', 'wren');
  const b = side('two', 'bird');
  return { a, b, leadsTo: chain(b, a) };
};
const byRow = (): Pair => ({
  a: side('one', 'wren', {}, 'wren'),
  b: side('two', 'wren', {}, 'wren'),
  leadsTo: noChain,
});
const byShare = (): Pair => ({
  a: side('one', 'wren', { voiceId: 'bob', sharedVoiceId: 'bob' }, 'bob'),
  b: side('two', 'bob', { voiceId: 'bob' }, 'bob'),
  leadsTo: noChain,
});
const byOwnMark = (): Pair => ({
  a: side('one', 'wren', { voiceId: 'wren' }, 'wren'),
  b: side('two', 'sparrow', { voiceId: 'wren', ownVoiceId: 'wren' }, 'wren'),
  leadsTo: noChain,
});

const rules: Array<[string, () => Pair]> = [
  ['rule 1, a common name or alias', byName],
  ['rule 2, the link chain', byChain],
  ['rule 3, the same row in another book', byRow],
  ['rule 4, a share on purpose', byShare],
  ['rule 5, a row that left a share', byOwnMark],
];

const holds = ({ a, b, leadsTo }: Pair): boolean => samePerson(a, b, leadsTo);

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
