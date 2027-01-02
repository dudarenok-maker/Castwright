/* The run-start prior-cast heal (`dedupePriorCastByName`) and
   `voicedSurvivorsDropped`. The old fresh<->prior overlay this file used to
   cover (`mergeAnalysisResultWithExistingCast` & co, bug #518 / srv-13) was
   deleted by plan 291 (#4031): its cases live in `match-fresh-to-prior.test.ts`
   (the matcher) and `plan-overlay.test.ts` (the voice-field overlay). */

import { describe, it, expect } from 'vitest';
import {
  PRESERVED_VOICE_FIELDS,
  voicedSurvivorsDropped,
  dedupePriorCastByName,
} from './merge-analysis-cast.js';

type C = Record<string, unknown> & { id: string };

describe('voicedSurvivorsDropped', () => {
  it('lists only voiced/reused characters the fresh roster omitted', () => {
    const existing: C[] = [
      { id: 'wren', name: 'Wren', voiceId: 'wren' }, // survives
      { id: 'wisp', name: 'Wisp', voiceState: 'reused', voiceId: 'wisp' }, // dropped + voiced
      { id: 'extra', name: 'Extra' }, // dropped but no voice
    ];
    const fresh: C[] = [{ id: 'wren' }];
    expect(voicedSurvivorsDropped(existing, fresh)).toEqual([{ id: 'wisp', name: 'Wisp' }]);
  });
});

describe('dedupePriorCastByName', () => {
  it('reports the loser\'s id as a retirement, not merely a `dropped` log entry (#2040 Task 8)', () => {
    // Round 3's finding: the fourth collapse site pushed the loser's id into
    // `dropped` (a log array nothing else reads) and `continue`d past the
    // row — no path from the loser's id back to the survivor. Pin that the
    // retirement is now reported so the caller can record it.
    const prior: C[] = [
      { id: 'anton', name: 'Антон', voiceState: 'tuned', voiceUuid: 'U1', lines: 40 },
      { id: 'антон', name: 'Антон', voiceState: 'generated', lines: 2 },
    ];
    const { cast, retirements } = dedupePriorCastByName(prior, undefined);
    expect(cast.map((c) => c.id)).toEqual(['anton']); // stronger voiceState survives
    expect(retirements).toEqual([{ from: 'антон', to: 'anton' }]);
  });

  it('collapses two same-name voiced rows to one survivor', () => {
    const prior: C[] = [
      { id: 'anton', name: 'Антон', voiceState: 'tuned', voiceUuid: 'U1', lines: 40 },
      { id: 'антон', name: 'Антон', voiceState: 'generated', lines: 2 },
    ];
    const { cast, dropped } = dedupePriorCastByName(prior, undefined);
    expect(cast).toHaveLength(1);
    expect(cast[0].id).toBe('anton'); // stronger voiceState survives
    expect(cast[0].voiceUuid).toBe('U1');
    expect(dropped.map((d) => d.id)).toEqual(['антон']);
  });

  it('a designed voice and a reused one: both stay, and the question points at the designed one (Coalfall guard, #7033)', () => {
    const prior: C[] = [
      { id: 'a-reused', name: 'Света', voiceState: 'reused', voiceId: 'lib-1' },
      {
        id: 'a-bespoke',
        name: 'Света',
        voiceState: 'generated',
        overrideTtsVoices: { qwen: { name: 'q-sveta' } },
      },
    ];
    const { cast, questions } = dedupePriorCastByName(prior, undefined);
    expect(cast).toEqual(prior);
    expect(questions.map((q) => [q.sourceId, q.targetId])).toEqual([['a-reused', 'a-bespoke']]);
  });

  it('folds the dropped row name into the survivor aliases', () => {
    const prior: C[] = [
      { id: 'boris', name: 'Борис Игнатьевич', voiceState: 'tuned', lines: 30, aliases: ['шеф'] },
      { id: 'boris-2', name: 'Борис Игнатьевич', voiceState: 'generated', lines: 1, aliases: ['Гесер'] },
    ];
    const { cast } = dedupePriorCastByName(prior, undefined);
    expect(cast).toHaveLength(1);
    expect(cast[0].aliases).toEqual(expect.arrayContaining(['шеф', 'Гесер']));
    // survivor's own name is NOT folded in as a redundant alias
    expect(cast[0].aliases).not.toContain('Борис Игнатьевич');
  });

  it('does NOT collapse a notLinkedTo-separated same-name pair', () => {
    const prior: C[] = [
      { id: 'john-a', name: 'John', voiceState: 'tuned', notLinkedTo: [{ bookId: 'b', characterId: 'john-b' }] },
      { id: 'john-b', name: 'John', voiceState: 'tuned' },
    ];
    const { cast } = dedupePriorCastByName(prior, undefined);
    expect(cast).toHaveLength(2);
  });

  it('collapses a pair whose only notLinkedTo edge was recorded in ANOTHER book (#3965)', () => {
    const prior: C[] = [
      { id: 'tom', name: 'Old Tom', voiceState: 'locked', notLinkedTo: [{ bookId: 'book-1', characterId: 'tom' }] },
      { id: 'tom-2', name: 'Old Tom', voiceState: 'generated', notLinkedTo: [{ bookId: 'book-1', characterId: 'tom' }] },
    ];
    const { cast, retirements } = dedupePriorCastByName(prior, 'book-2');
    expect(cast.map((r) => r.id)).toEqual(['tom']);
    expect(retirements).toEqual([{ from: 'tom-2', to: 'tom' }]);
  });

  it('still refuses to collapse a pair separated by a SAME-book notLinkedTo edge (#3965)', () => {
    const prior: C[] = [
      { id: 'john-a', name: 'John', voiceState: 'tuned', notLinkedTo: [{ bookId: 'book-2', characterId: 'john-b' }] },
      { id: 'john-b', name: 'John', voiceState: 'tuned' },
    ];
    expect(dedupePriorCastByName(prior, 'book-2').cast).toHaveLength(2);
  });

  it('still refuses to collapse a pair separated by a legacy notLinkedTo entry with no bookId (#3965)', () => {
    const prior: C[] = [
      { id: 'john-a', name: 'John', voiceState: 'tuned', notLinkedTo: [{ characterId: 'john-b' }] },
      { id: 'john-b', name: 'John', voiceState: 'tuned' },
    ];
    expect(dedupePriorCastByName(prior, 'book-2').cast).toHaveLength(2);
  });

  it("#4988: the collapse keeps origin 'user' over an inherited copy and over no origin, in either row order", () => {
    const a = { bookId: 'book-1', characterId: 'x' };
    const b = { bookId: 'book-1', characterId: 'y' };
    const c = { bookId: 'book-1', characterId: 'z' };
    const user = (e: typeof a) => ({ ...e, origin: 'user' });
    const inherited = (e: typeof a) => ({ ...e, origin: 'inherited' });
    const one = [user(a), inherited(b), c];
    const two = [inherited(a), user(b), inherited(c)];
    for (const [first, second] of [[one, two], [two, one]]) {
      const { cast } = dedupePriorCastByName(
        [
          { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0, notLinkedTo: first },
          { id: 'tom-2', name: 'Old Tom', lines: 3, notLinkedTo: second },
        ],
        'book-2',
      );
      expect(cast[0].notLinkedTo).toEqual([user(a), user(b), c]);
    }
    for (const [first, second] of [[[a], [user(a)]], [[user(a)], [a]]]) {
      const { cast } = dedupePriorCastByName(
        [
          { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0, notLinkedTo: first },
          { id: 'tom-2', name: 'Old Tom', lines: 3, notLinkedTo: second },
        ],
        'book-2',
      );
      expect(cast[0].notLinkedTo).toEqual([user(a)]);
    }
  });

  it("#4988: the collapse keeps a dropped row's user mark over the survivor's inherited copy", () => {
    const mark = { bookId: 'book-1', characterId: 'x' };
    const { cast } = dedupePriorCastByName(
      [
        { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0, notLinkedTo: [{ ...mark, origin: 'inherited' }] },
        { id: 'tom-2', name: 'Old Tom', lines: 3, notLinkedTo: [mark] },
      ],
      'book-2',
    );
    expect(cast[0].notLinkedTo).toEqual([mark]);
  });

  it('the collapse unions every dropped notLinkedTo onto the survivor, deduped by (bookId, characterId) (#3965)', () => {
    const shared = { bookId: 'book-1', characterId: 'tom' };
    const prior: C[] = [
      { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0, notLinkedTo: [shared] },
      { id: 'tom-2', name: 'Old Tom', lines: 3, notLinkedTo: [{ ...shared }, { bookId: 'book-3', characterId: 'x' }] },
    ];
    const { cast } = dedupePriorCastByName(prior, 'book-2');
    expect(cast.map((r) => r.id)).toEqual(['tom']);
    expect(cast[0].notLinkedTo).toEqual([shared, { bookId: 'book-3', characterId: 'x' }]);
    expect(prior[0].notLinkedTo).toEqual([shared]);
  });

  it('the collapse carries both decline markers of every dropped row onto the survivor (#3992)', () => {
    const prior: C[] = [
      { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0, declinedVoiceFrom: ['book-1'], declinedVoiceUuids: ['u1'] },
      { id: 'tom-2', name: 'Old Tom', lines: 3, declinedVoiceFrom: ['book-1', 'book-3'], declinedVoiceUuids: ['u2'] },
    ];
    const { cast } = dedupePriorCastByName(prior, 'book-2');
    expect(cast.map((r) => r.id)).toEqual(['tom']);
    expect(cast[0].declinedVoiceFrom).toEqual(['book-1', 'book-3']);
    expect(cast[0].declinedVoiceUuids).toEqual(['u1', 'u2']);
    expect(prior[0].declinedVoiceFrom).toEqual(['book-1']);
  });

  it('a collapse where no row declined a voice adds no marker keys (#3992)', () => {
    const prior: C[] = [
      { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0 },
      { id: 'tom-2', name: 'Old Tom', lines: 3 },
    ];
    const { cast } = dedupePriorCastByName(prior, 'book-2');
    expect(cast[0]).not.toHaveProperty('declinedVoiceFrom');
    expect(cast[0]).not.toHaveProperty('declinedVoiceUuids');
  });

  it("a row's own SAME-book self-naming edge still blocks the collapse; a cross-book one does not (#3965)", () => {
    // The seed writes the reject-orphan edge onto the re-minted orphan itself,
    // so a self-edge is the surviving record of a rejected pair.
    const prior: C[] = [
      { id: 'a', name: 'X', notLinkedTo: [{ bookId: 'b1', characterId: 'a' }] },
      { id: 'b', name: 'X' },
    ];
    expect(dedupePriorCastByName(prior, undefined).cast).toHaveLength(2);
    expect(dedupePriorCastByName(prior, 'b1').cast).toHaveLength(2);
    expect(dedupePriorCastByName(prior, 'b2').cast).toHaveLength(1);
  });

  it("refuses a collapse when one row declines the link another row carries in matchedFrom (#3965)", () => {
    // The decline is cross-book ({book-1, old-tom} in book-2), so the id-edge
    // gate ignores it; but fusing the rows would hand the declined link to the
    // survivor, which the next run's linker then lands.
    const linked: C = {
      id: 'thomas',
      name: 'Old Tom',
      voiceState: 'reused',
      voiceId: 'v_b1',
      lines: 0,
      matchedFrom: { bookId: 'book-1', characterId: 'old-tom' },
    };
    const declining: C = {
      id: 'old-tom',
      name: 'Old Tom',
      lines: 3,
      notLinkedTo: [{ bookId: 'book-1', characterId: 'old-tom' }],
    };
    expect(dedupePriorCastByName([linked, declining], 'book-2').cast).toHaveLength(2);
    expect(dedupePriorCastByName([declining, linked], 'book-2').cast).toHaveLength(2);
    // A bare-string decline of the same target blocks too.
    expect(
      dedupePriorCastByName([linked, { ...declining, notLinkedTo: ['old-tom'] }], 'book-2').cast,
    ).toHaveLength(2);
  });

  it('a bare-string or bookId-less decline of the link target blocks, with a target no member owns (#3965)', () => {
    const linked: C = {
      id: 'thomas',
      name: 'Old Tom',
      voiceState: 'reused',
      voiceId: 'v_b1',
      lines: 0,
      matchedFrom: { bookId: 'book-1', characterId: 'tom-b1' },
    };
    const decliner = (notLinkedTo: unknown[]): C => ({
      id: 'old-tom',
      name: 'Old Tom',
      lines: 3,
      notLinkedTo,
    });
    expect(dedupePriorCastByName([linked, decliner(['tom-b1'])], 'book-2').cast).toHaveLength(2);
    expect(
      dedupePriorCastByName([linked, decliner([{ characterId: 'tom-b1' }])], 'book-2').cast,
    ).toHaveLength(2);
    // Controls: a different bare string / a different book still collapse.
    expect(dedupePriorCastByName([linked, decliner(['other'])], 'book-2').cast).toHaveLength(1);
    expect(
      dedupePriorCastByName([linked, decliner([{ bookId: 'book-3', characterId: 'tom-b1' }])], 'book-2')
        .cast,
    ).toHaveLength(1);
  });

  it('the union keeps a loser decline of the same character in ANOTHER book (#3965)', () => {
    const prior: C[] = [
      { id: 'tom', name: 'Old Tom', voiceState: 'locked', lines: 0, notLinkedTo: [{ bookId: 'book-1', characterId: 'tom' }] },
      { id: 'tom-2', name: 'Old Tom', lines: 3, notLinkedTo: [{ bookId: 'book-3', characterId: 'tom' }] },
    ];
    const { cast } = dedupePriorCastByName(prior, 'book-2');
    expect(cast.map((r) => r.id)).toEqual(['tom']);
    expect(cast[0].notLinkedTo).toEqual([
      { bookId: 'book-1', characterId: 'tom' },
      { bookId: 'book-3', characterId: 'tom' },
    ]);
  });

  it('collapses when the decline names a different book or a different target than the other row’s link (#3965)', () => {
    const linked: C = {
      id: 'thomas',
      name: 'Old Tom',
      voiceState: 'reused',
      voiceId: 'v_b1',
      lines: 0,
      matchedFrom: { bookId: 'book-1', characterId: 'old-tom' },
    };
    const otherBook: C = {
      id: 'old-tom',
      name: 'Old Tom',
      lines: 3,
      notLinkedTo: [{ bookId: 'book-3', characterId: 'old-tom' }],
    };
    const otherTarget: C = {
      id: 'old-tom',
      name: 'Old Tom',
      lines: 3,
      notLinkedTo: [{ bookId: 'book-1', characterId: 'someone-else' }],
    };
    expect(dedupePriorCastByName([linked, otherBook], 'book-2').cast).toHaveLength(1);
    expect(dedupePriorCastByName([linked, otherTarget], 'book-2').cast).toHaveLength(1);
  });

  it('two locked same-name rows with different voices stay apart; the question points at the row with the lines (#7033, owner decision)', () => {
    const prior: C[] = [
      { id: 'mira', name: 'Mira', voiceState: 'locked', voiceId: 'v_a', lines: 0 },
      { id: 'mira-2', name: 'Mira', voiceState: 'locked', voiceId: 'v_b', lines: 3 },
    ];
    const { cast, retirements, questions } = dedupePriorCastByName(prior, 'book-2');
    expect(cast).toEqual(prior);
    expect(retirements).toEqual([]);
    expect(questions.map((q) => [q.sourceId, q.targetId])).toEqual([['mira', 'mira-2']]);
  });

  it('never collapses narrator rows sharing a name', () => {
    const prior: C[] = [
      { id: 'narrator', name: 'Narrator', voiceState: 'tuned' },
      { id: 'char-narrator', name: 'Narrator', voiceState: 'generated' },
    ];
    const { cast } = dedupePriorCastByName(prior, undefined);
    expect(cast).toHaveLength(2);
  });

  it('excludes a char-narrator row from grouping even when a REAL character shares its name (#1895)', () => {
    /* Discriminating fixture: unlike the narrator-vs-narrator pair above (a
       size-1 group either way, so it can't tell isNarrator's id-check apart
       from a no-op), this narrator shares its name with an UNRELATED real
       character. If 'char-narrator' were ever NOT recognised as a narrator
       id, it would fall into the same name-group as 'sasha-2' (group size
       2) and get collapsed away — losing the narrator row entirely. */
    const prior: C[] = [
      { id: 'char-narrator', name: 'Sasha', voiceState: 'tuned' },
      { id: 'sasha-2', name: 'Sasha', voiceState: 'generated' },
    ];
    const { cast } = dedupePriorCastByName(prior, undefined);
    expect(cast.map((c) => c.id).sort()).toEqual(['char-narrator', 'sasha-2']);
  });

  it('leaves distinct names untouched and preserves order', () => {
    const prior: C[] = [
      { id: 'a', name: 'Alice', voiceState: 'tuned' },
      { id: 'b', name: 'Bob', voiceState: 'tuned' },
    ];
    const { cast, dropped } = dedupePriorCastByName(prior, undefined);
    expect(cast.map((c) => c.id)).toEqual(['a', 'b']);
    expect(dropped).toEqual([]);
  });

  it('collapses accent-variant spellings (normaliseNameKey deburrs Latin)', () => {
    const prior: C[] = [
      { id: 'cafe', name: 'Cafe', voiceState: 'generated', voiceUuid: 'U2' },
      { id: 'café', name: 'Café', voiceState: 'generated' },
    ];
    const { cast } = dedupePriorCastByName(prior, undefined);
    expect(cast).toHaveLength(1);
  });
});

describe('dedupePriorCastByName — male and female under one name (#6853)', () => {
  const voice = (name: string) => ({ voiceState: 'tuned', overrideTtsVoices: { qwen: { name } } });
  const row = (id: string, gender: string, over: Record<string, unknown> = {}): C => ({
    id,
    name: 'Pell Arden',
    gender,
    ...over,
  });
  const cases: Array<[string, C[]]> = [
    ['both unvoiced', [row('pell-m', 'male'), row('pell-f', 'female')]],
    ['both voiced', [row('pell-m', 'male', voice('mv')), row('pell-f', 'female', voice('fv'))]],
    ['a neutral beside them', [row('pell-n', 'neutral'), row('pell-m', 'male'), row('pell-f', 'female')]],
  ];
  it.each(cases)('%s: nothing is collapsed or retired', (_label, prior) => {
    const r = dedupePriorCastByName(prior, undefined);
    expect(r.cast).toEqual(prior);
    expect(r.dropped).toEqual([]);
    expect(r.retirements).toEqual([]);
  });

  it('neutral and one known gender still collapse', () => {
    const r = dedupePriorCastByName([row('pell-n', 'neutral'), row('pell-m', 'male')], undefined);
    expect(r.cast).toHaveLength(1);
  });
});

describe('dedupePriorCastByName — series links and a known gender (#6889)', () => {
  const none = { openSuggestions: [], notSamePerson: [], skipIds: new Set<string>() };
  const quiet = { ...none, hasAudio: () => false };
  const link = (bookId: string, characterId = 'x') => ({ matchedFrom: { bookId, characterId } });
  const voice = (name: string) => ({ voiceState: 'tuned', voiceId: name, overrideTtsVoices: { qwen: { name } } });
  const row = (id: string, over: Record<string, unknown> = {}): C => ({ id, name: 'Pell Arden', lines: 1, ...over });
  const linked = (id: string, bookId: string, v: string, over: Record<string, unknown> = {}): C =>
    row(id, { ...link(bookId), ...voice(v), ...over });

  it('rows linked to different earlier entries stay apart with their voices, and are asked about', () => {
    const prior = [linked('pell-a', 'A', 'va', { lines: 9 }), linked('pell-b', 'B', 'vb')];
    const r = dedupePriorCastByName(prior, undefined, quiet);
    expect(r.cast).toEqual(prior);
    expect(r.retirements).toEqual([]);
    expect(r.questions).toEqual([
      { sourceId: 'pell-b', targetId: 'pell-a', a: 'pell-a', b: 'pell-b', reason: 'Same name «Pell Arden»', origin: 'dedup' },
    ]);
  });

  it.each([
    ['both linked to one entry', linked('pell-a', 'A', 'v'), linked('pell-b', 'A', 'v')],
    ['only one linked', row('pell-a'), linked('pell-b', 'A', 'v')],
    ['a link without a characterId is one to its own id', row('x', { matchedFrom: { bookId: 'A' } }), linked('pell-b', 'A', 'v')],
  ])('%s: still one entry and no question', (_label, a, b) => {
    const r = dedupePriorCastByName([a, b], undefined, quiet);
    expect(r.cast).toHaveLength(1);
    expect(r.cast[0]).toMatchObject({ ...link('A'), ...voice('v') });
    expect(r.questions).toEqual([]);
  });

  it('two rows of one entry join, and the row of another entry stays beside them', () => {
    const r = dedupePriorCastByName(
      [linked('pell-a', 'A', 'va', { lines: 5 }), linked('pell-b', 'B', 'vb'), linked('pell-c', 'A', 'va')],
      undefined,
      quiet,
    );
    expect(r.cast.map((c) => c.id)).toEqual(['pell-a', 'pell-b']);
    expect(r.retirements).toEqual([{ from: 'pell-c', to: 'pell-a' }]);
  });

  it.each([
    ['', {}],
    [' and a profile save made it `tuned`', { voiceState: 'tuned' }],
  ])('no question points at the entry without link and voice, though it has the most lines%s', (_label, over) => {
    const prior = [linked('p1', 'A', 'va', { voiceState: 'reused' }), linked('p2', 'B', 'vb', { voiceState: 'reused' }), row('p3', { lines: 9, ...over })];
    const pairs = dedupePriorCastByName(prior, undefined, quiet).questions.map((q) => [q.sourceId, q.targetId]);
    expect(pairs.filter((p) => p.includes('p3'))).toEqual([['p3', 'p1'], ['p3', 'p2']]);
  });

  it.each(['tuned', 'locked'])('a question points at a designed voice, not at a %s entry with a voiceId only', (voiceState) => {
    const prior = [linked('p1', 'A', 'va', { voiceState: 'reused' }), row('p2', { ...link('B'), voiceId: 'vb', voiceState, lines: 9 })];
    for (const cast of [prior, [...prior].reverse()]) {
      expect(dedupePriorCastByName(cast, undefined, quiet).questions.map((q) => q.targetId)).toEqual(['p1']);
    }
  });

  it.each([['a link', {}], ['a link and a voiceId', { voiceId: 'v' }]])('a question points at an entry with only %s, not at a tuned one with neither', (_label, over) => {
    const prior = [row('p1', { ...link('A'), ...over }), row('p2', { ...link('B'), ...over }), row('p3', { lines: 9, voiceState: 'tuned' })];
    const pairs = dedupePriorCastByName(prior, undefined, quiet).questions.map((q) => [q.sourceId, q.targetId]);
    expect(pairs.filter((p) => p.includes('p3'))).toEqual([['p3', 'p1'], ['p3', 'p2']]);
  });

  it('a question points at the better voice first, then at more lines', () => {
    const ask = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      dedupePriorCastByName([linked('p1', 'A', 'va', a), linked('p2', 'B', 'vb', b)], undefined, quiet).questions[0].targetId;
    expect(ask({ voiceState: 'locked' }, { lines: 9 })).toBe('p1');
    expect(ask({}, { lines: 9 })).toBe('p2');
  });

  it.each([[true, 'neutral'], [false, 'male']])('a `neutral` of the entry that stays, set by the user: %s', (set, gender) => {
    const prior = [row('p1', { gender: 'neutral', lines: 9 }), row('p2', { gender: 'male' })];
    expect(dedupePriorCastByName(prior, undefined, { ...quiet, userGender: () => set }).cast[0]).toMatchObject({ id: 'p1', gender });
  });

  it.each([
    ['answered "not the same person"', {}, { notSamePerson: [{ a: 'pell-a', b: 'pell-b', at: '' }] }],
    ['marked as not linked', { notLinkedTo: ['pell-b'] }, {}],
    ['written by a run that is still open', {}, { skipIds: new Set(['pell-b']) }],
  ])('no question about a pair %s', (_label, over, opts) => {
    const prior = [linked('pell-a', 'A', 'va', over), linked('pell-b', 'B', 'vb')];
    const r = dedupePriorCastByName(prior, undefined, { ...quiet, ...opts });
    expect(r.cast).toEqual(prior);
    expect(r.questions).toEqual([]);
  });

  /* The picked engine makes the unlinked row the one that stays. */
  it('the row that stays takes the link and voice of the dropped one, and keeps its engine', () => {
    const r = dedupePriorCastByName(
      [row('pell-a', { voiceState: 'tuned', ttsEngine: 'kokoro', lines: 9 }), linked('pell-b', 'A', 'v', { voiceState: 'reused' })],
      undefined,
      quiet,
    );
    expect(r.cast).toHaveLength(1);
    expect(r.cast[0]).toMatchObject({ id: 'pell-a', ...link('A'), voiceId: 'v', overrideTtsVoices: { qwen: { name: 'v' } }, ttsEngine: 'kokoro' });
  });

  it.each([
    ['"Don\'t reuse"', { declinedVoiceFrom: ['A'] }],
    ['"not the same person"', { notLinkedTo: [{ bookId: 'A', characterId: 'x' }] }],
    ['a picked voice', { overrideTtsVoices: { qwen: { name: 'picked' } } }],
  ])('the row that stays takes nothing when it holds %s', (_label, over) => {
    const r = dedupePriorCastByName(
      [row('pell-a', { voiceState: 'tuned', lines: 9, ...over }), linked('pell-b', 'A', 'v', { voiceState: 'reused' })],
      undefined,
      quiet,
    );
    const stays = r.cast.find((c) => c.id === 'pell-a')!;
    expect(stays.matchedFrom).toBeUndefined();
    expect(stays.voiceId).toBeUndefined();
    expect(stays.overrideTtsVoices).toEqual((over as Record<string, unknown>).overrideTtsVoices);
  });

  it('a refusal on a third row: the linked row stays apart (#7033)', () => {
    const r = dedupePriorCastByName(
      [
        row('pell-a', { voiceState: 'tuned', lines: 9 }),
        linked('pell-b', 'A', 'v', { voiceState: 'reused' }),
        row('pell-c', { declinedVoiceUuids: ['u1'] }),
      ].map((c) => (c.id === 'pell-b' ? { ...c, voiceUuid: 'u1' } : c)),
      undefined,
      quiet,
    );
    expect(r.cast.map((c) => [c.id, c.voiceId])).toEqual([['pell-a', undefined], ['pell-b', 'v']]);
  });

  const pair = [row('pell-a', { gender: 'neutral', lines: 9 }), row('pell-b', { gender: 'female' })];
  it('`neutral` takes the known gender while neither has audio', () => {
    expect(dedupePriorCastByName(pair, undefined, quiet).cast).toMatchObject([{ id: 'pell-a', gender: 'female' }]);
  });

  it.each([
    ['the one that stays has audio', (id: string) => id === 'pell-a'],
    ['the dropped one has audio', (id: string) => id === 'pell-b'],
    ['nobody could tell', undefined],
  ])('`neutral` stays when %s', (_label, hasAudio) => {
    const { cast } = dedupePriorCastByName(pair, undefined, { ...none, hasAudio });
    expect(cast).toMatchObject([{ id: 'pell-a', gender: 'neutral' }]);
  });
});

describe('dedupePriorCastByName — different voices (#7033)', () => {
  const none = { openSuggestions: [], notSamePerson: [], skipIds: new Set<string>() };
  const row = (id: string, over: Record<string, unknown> = {}): C => ({ id, name: 'Pell Arden', gender: 'male', lines: 1, ...over });
  const slot = (name: string) => ({ overrideTtsVoices: { qwen: { name } } });
  const link = (characterId: string) => ({ matchedFrom: { bookId: 'A', characterId } });
  const heal = (rows: C[], opts = {}) => dedupePriorCastByName(rows, undefined, { ...none, ...opts });
  const pairs = (rows: C[], opts = {}) => heal(rows, opts).questions.map((q) => [q.sourceId, q.targetId]);

  it.each([
    ['designed voices', slot('v1'), slot('v2')],
    ['the emotions of one voice', slot('v1'), { overrideTtsVoices: { qwen: { name: 'v1', variants: { angry: { name: 'x' } } } } }],
    ['an old single pick and a designed voice', { overrideTtsVoice: { engine: 'coqui', name: 'v1' } }, slot('v2')],
    ['library voices', { voiceId: 'lib-1' }, { voiceId: 'lib-2' }],
    ['voice uuids', { voiceUuid: 'u1' }, { voiceUuid: 'u2' }],
    ['a linked voice and a picked one', { ...link('x'), voiceId: 'x' }, slot('v2')],
    ['a link alone and a picked voice', link('x'), slot('v2')],
    ['one link, and a voice of her own on one', { ...link('x'), ...slot('v1') }, { ...link('x'), ...slot('v2') }],
    ['a linked voice and "Don\'t reuse" of it', { ...link('x'), ...slot('v1') }, { declinedVoiceFrom: ['A'], voiceState: 'tuned', lines: 9 }],
    ['engines', { ttsEngine: 'kokoro' }, { ttsEngine: 'qwen' }],
    ['engines beside one voice', { ...slot('v1'), ttsEngine: 'kokoro' }, { ...slot('v1'), ttsEngine: 'qwen' }],
    ['personas', { voiceStyle: 'warm' }, { voiceStyle: 'gruff' }],
    ['an engine, and a voice for another engine', { ttsEngine: 'kokoro' }, slot('v1')],
    ['a linked voice, and one without the link that holds more', { ...link('x'), ...slot('v1') }, { ...slot('v1'), voiceUuid: 'u' }],
    ['voices for two engines beside a shared one', { overrideTtsVoices: { qwen: { name: 'v1' }, kokoro: { name: 'k1' } } }, { ...slot('v1'), voiceId: 'lib-1' }],
  ])('%s differ: nothing is joined, and one question', (_label, a, b) => {
    for (const rows of [[row('p1', a), row('p2', b)], [row('p2', b), row('p1', a)]]) {
      const r = heal(rows);
      expect(r.cast).toEqual(rows);
      expect(r.retirements).toEqual([]);
      expect(r.questions).toHaveLength(1);
    }
  });

  it.each([
    ['the same voice', slot('v1'), slot('v1')],
    ['the same voice, once as an old single pick', slot('v1'), { overrideTtsVoice: { engine: 'qwen', name: 'v1' } }],
    ['the id the app gives a row without a voice', { voiceId: 'p1' }, { voiceId: 'p2' }],
    ['one link, and one row that holds less of its voice', { ...link('x'), voiceId: 'x' }, { ...link('x'), voiceId: 'x', voiceUuid: 'u', ...slot('v1') }],
    ['empty fields', { voiceId: '', voiceStyle: '', overrideTtsVoices: {} }, { ttsEngine: null, matchedFrom: null }],
    ['empty fields beside a voice', { voiceUuid: '', ...slot('v1') }, { voiceUuid: null, voiceId: 'lib-1', ...slot('v1') }],
    ['one link, written with another confidence', { matchedFrom: { bookId: 'A', characterId: 'x', confidence: 0.9 } }, { ...link('x'), voiceId: 'x' }],
    ['one link, and an old "Don\'t reuse" mark on one', { ...link('x'), voiceId: 'x' }, { ...link('x'), voiceId: 'x', declinedVoiceFrom: ['A'] }],
    ['a library voice, and an engine on the other', { voiceId: 'lib-1' }, { ttsEngine: 'qwen' }],
    ['a lock on one', { voiceState: 'locked' }, { voiceState: 'tuned' }],
  ])('%s: joined as before, without a question', (_label, a, b) => {
    const r = heal([row('p1', a), row('p2', b)]);
    expect(r.cast).toHaveLength(1);
    expect(r.questions).toEqual([]);
  });

  /* The row without a voice has more lines, and a profile save made it `tuned`, or it is locked. */
  it.each([
    ['a designed voice', slot('v1')],
    ['an old single pick', { overrideTtsVoice: { engine: 'qwen', name: 'v1' } }],
    ['a library voice', { voiceId: 'lib-1' }],
    ['a linked voice', { ...link('x'), voiceId: 'x', ...slot('v1') }],
    ['a linked old single pick', { ...link('x'), overrideTtsVoice: { engine: 'qwen', name: 'v1' } }],
  ])('%s on one row only: it survives the join', (_label, voice) => {
    for (const voiceState of ['tuned', 'locked']) {
      const rows = [row('p1', { voiceState, lines: 9, voiceId: 'p1' }), row('p2', voice)];
      for (const r of [heal(rows), heal([...rows].reverse())]) {
        expect(r.cast).toMatchObject([voice]);
        expect(r.questions).toEqual([]);
      }
    }
  });

  it('a linked voice on the row without the edits: the row with the edits stays, and is `tuned` or `locked` still', () => {
    const series = { ...link('p2'), voiceId: 'p2', ...slot('v1') };
    for (const voiceState of ['tuned', 'locked']) {
      const rows = [row('p1', { voiceState, role: 'mine' }), row('p2', { ...series, voiceState: 'reused', lines: 9 })];
      for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([{ id: 'p1', role: 'mine', voiceState, ...series }]);
    }
  });

  it.each([
    ['the same voice, fuller on the other', { ...slot('v1') }, { ...slot('v1'), voiceUuid: 'u' }],
    ['no voice on either', {}, {}],
  ])('%s: the row that stays keeps its voice state', (_label, a, b) => {
    const rows = [row('p2', { ...b, voiceState: 'generated' }), row('p1', { ...a, voiceState: 'reused', lines: 9 })];
    expect(heal(rows).cast).toMatchObject([{ id: 'p1', voiceState: 'reused', ...b }]);
  });

  it('a row that no one edited takes the voice state with the linked voice', () => {
    const rows = [row('p1', { voiceState: 'reused', lines: 9 }), row('p2', { ...link('x'), voiceState: 'generated' })];
    expect(heal(rows).cast).toMatchObject([{ id: 'p1', voiceState: 'generated', ...link('x') }]);
  });

  it('the same voice, and one row holds another engine\'s too: the row with the edits stays and takes that', () => {
    const two = { overrideTtsVoices: { qwen: { name: 'v1' }, kokoro: { name: 'k1' } } };
    const rows = [row('p1', { ...slot('v1'), voiceState: 'tuned', lines: 9 }), row('p2', two)];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([{ id: 'p1', voiceState: 'tuned', ...two }]);
  });

  it('an engine and a persona that only the dropped row holds go to the one that stays', () => {
    const mine = { ttsEngine: 'qwen', voiceStyle: 'warm' };
    const rows = [row('p1', { ...mine, voiceState: 'tuned', lines: 9 }), row('p2', slot('v1'))];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([{ id: 'p2', ...slot('v1'), ...mine }]);
  });

  it('the same voice with and without the link: the row with the edits stays, takes the link, and nobody is asked', () => {
    const series = { ...link('x'), voiceId: 'x', ...slot('v1') };
    const rows = [row('p1', { ...slot('v1'), voiceState: 'tuned', lines: 9 }), row('p2', series)];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r).toMatchObject({ cast: [{ id: 'p1', voiceState: 'tuned', ...series }], questions: [] });
  });

  it('two rows with one link: the one with the edits stays, and takes what it lacks of the voice', () => {
    const rows = [row('p1', { ...link('x'), voiceId: 'x', voiceState: 'tuned', lines: 9 }), row('p2', { ...link('x'), voiceId: 'x', ...slot('v1') })];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([{ id: 'p1', voiceState: 'tuned', ...slot('v1') }]);
  });

  it('the mark of a linked voice goes along with it (#6391)', () => {
    const linkedVoice = { from: { bookId: 'A', characterId: 'x' }, slots: { qwen: { name: 'v1' } } };
    const rows = [row('p1', { voiceState: 'tuned', lines: 9 }), row('p2', { ...link('x'), voiceId: 'x', ...slot('v1'), linkedVoice })];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([{ id: 'p1', ...slot('v1'), linkedVoice }]);
  });

  /* #7117 - the series linker writes the earlier character's id as `voiceId`: usually the row's own. */
  describe('a linked row whose `voiceId` is its own id, beside a duplicate', () => {
    const series = { ...link('p1'), voiceId: 'p1', voiceUuid: 'u', ...slot('v1') };
    it.each([
      ['locked', series],
      ['tuned', series],
      ['reused', series],
      ['tuned', { ...series, matchedFrom: undefined }],
      ['tuned', { ...series, ttsEngine: 'qwen', overrideTtsVoice: { engine: 'qwen', name: 'v1' } }],
    ])('%s, duplicate %j: the real one stays, and nobody is asked', (voiceState, twin) => {
      const rows = [row('p1', { ...series, voiceState, role: 'mine', lines: 40 }), row('p2', { ...twin, voiceState: 'reused', role: 'found' })];
      for (const r of [heal(rows), heal([...rows].reverse())]) {
        expect(r).toMatchObject({ cast: [{ id: 'p1', ...series, voiceState, role: 'mine', lines: 40 }], questions: [] });
        expect(r.cast).toHaveLength(1);
      }
    });

    it('beside a third row with another voice: the two are joined, and one question is left', () => {
      const rows = [row('p1', { ...series, lines: 40 }), row('p2', series), row('p3', slot('v2'))];
      const r = heal(rows);
      expect(r.cast.map((c) => c.id)).toEqual(['p1', 'p3']);
      expect(r.questions.filter((q) => ![q.a, q.b].includes('p2'))).toHaveLength(1);
    });
  });

  it('a duplicate whose `voiceId` names the other row holds no more than it: the other one stays', () => {
    const rows = [row('p1', { ...slot('v1'), voiceState: 'tuned', lines: 40 }), row('p2', { ...slot('v1'), voiceId: 'p1' })];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([{ id: 'p1', voiceState: 'tuned', ...slot('v1') }]);
  });

  it.each([
    ['of the dropped row', { ...slot('v1') }, { ...slot('v1'), voiceUuid: 'u', voiceId: 'p2' }],
    ['of the row that stays, which takes a link', { voiceId: 'p1' }, { ...link('x'), ...slot('v1') }],
  ])('an own id that is no voice, %s, is not a `voiceId` afterwards', (_label, a, b) => {
    const { cast } = heal([row('p1', { ...a, voiceState: 'tuned' }), row('p2', b)]);
    expect(cast).toMatchObject([{ id: 'p1', ...slot('v1') }]);
    expect(cast[0].voiceId).toBeUndefined();
  });

  /* #7117 - `p2` was on the voice of `p1`, or had left it. Joined, it is `p1`. */
  it.each([
    ['"shares a voice", taken from the dropped row', { voiceId: 'p1' }, { voiceId: 'p1', sharedVoiceId: 'p1' }],
    ['"shares a voice", on the row that stays', { voiceId: 'p1', sharedVoiceId: 'p1' }, {}],
    ['"left a shared voice", taken from the dropped row', {}, { voiceId: 'p1', ownVoiceId: 'p1' }],
  ])('%s: no mark that names the row that stays', (_label, a, b) => {
    const rows = [row('p1', { ...slot('v1'), voiceUuid: 'u', lines: 4, ...a }), row('p2', { ...slot('v1'), voiceUuid: 'u', ...b })];
    for (const { cast } of [heal(rows), heal([...rows].reverse())]) {
      expect(cast).toMatchObject([{ id: 'p1', ...slot('v1') }]);
      expect([cast[0].sharedVoiceId, cast[0].ownVoiceId]).toEqual([undefined, undefined]);
    }
  });

  it.each([
    ['its own', { voiceId: 'p1', ownVoiceId: 'p1' }, { voiceId: 'p1' }],
    ['its own, and the other row has the mark too', { voiceId: 'p1', ownVoiceId: 'p1' }, { voiceId: 'p1', ownVoiceId: 'p1' }],
    ['that came with a link: it names the earlier character', {}, { ...link('p1'), voiceId: 'p1', ownVoiceId: 'p1' }],
  ])('the row that stays keeps "left a shared voice" under its own id, %s', (_label, a, b) => {
    const rows = [row('p1', { ...slot('v1'), voiceState: 'tuned', ...a }), row('p2', { ...slot('v1'), ...b })];
    expect(heal(rows).cast).toMatchObject([{ id: 'p1', ownVoiceId: 'p1' }]);
  });

  it('"left a shared voice" of a third character goes to the row that stays', () => {
    const rows = [row('p1', { ...slot('v1'), lines: 9 }), row('p2', { ...slot('v1'), voiceId: 'w', ownVoiceId: 'w' })];
    expect(heal(rows).cast).toMatchObject([{ id: 'p1', voiceId: 'w', ownVoiceId: 'w' }]);
  });

  it.each([
    ['only the dropped row has one', {}, { ttsModelKey: 'big' }, 'big'],
    ['both have one', { ttsModelKey: 'small' }, { ttsModelKey: 'big' }, 'small'],
    ['the row that stays speaks with another engine', { ttsEngine: 'kokoro' }, { ttsModelKey: 'big' }, undefined],
    ['the row that stays speaks with Qwen', { ttsEngine: 'qwen' }, { ttsModelKey: 'big' }, 'big'],
  ])('the Qwen quality tier when %s: joined without a question', (_label, a, b, tier) => {
    const rows = [row('p1', { ...a, lines: 9 }), row('p2', b)];
    for (const r of [heal(rows), heal([...rows].reverse())]) {
      expect(r).toMatchObject({ cast: [{ id: 'p1' }], questions: [] });
      expect(r.cast[0].ttsModelKey).toBe(tier);
    }
  });

  it('the row that stays keeps a mark of its voice which the fuller row lacks', () => {
    const rows = [row('p1', { ...slot('v1'), voiceId: 'w', sharedVoiceId: 'w', voiceState: 'tuned' }), row('p2', { ...slot('v1'), voiceId: 'w', voiceUuid: 'u' })];
    expect(heal(rows).cast).toMatchObject([{ id: 'p1', voiceId: 'w', sharedVoiceId: 'w', voiceUuid: 'u' }]);
  });

  it('a tuned row without a voice takes the fuller of two linked ones', () => {
    const rows = [
      row('p1', { voiceState: 'tuned', lines: 9 }),
      row('p2', { ...link('x'), voiceId: 'x', voiceState: 'tuned' }),
      row('p3', { ...link('x'), voiceId: 'x', voiceState: 'reused', ...slot('v1') }),
    ];
    for (const r of [heal(rows), heal([...rows].reverse())]) expect(r.cast).toMatchObject([slot('v1')]);
  });

  it('three rows, two with one voice: those two are joined, and the third is asked about', () => {
    const rows = [row('p1', { ...slot('v1'), lines: 5 }), row('p2', slot('v2')), row('p3', slot('v1'))];
    for (const order of [rows, [...rows].reverse()]) {
      const r = heal(order);
      expect(r.cast.map((c) => c.id).sort()).toEqual(['p1', 'p2']);
      const live = r.questions.filter((q) => q.sourceId !== 'p3' && q.targetId !== 'p3');
      expect(live.map((q) => [q.sourceId, q.targetId])).toEqual([['p2', 'p1']]);
    }
  });

  it('two voices and a row without one: nobody is joined, and no question points at the row without a voice', () => {
    const rows = [row('p1', { ...slot('v1'), lines: 2 }), row('p2', slot('v2')), row('p3', { lines: 9, voiceState: 'tuned' })];
    for (const order of [rows, [...rows].reverse()]) {
      expect(heal(order).cast).toEqual(order);
      expect(pairs(order).sort()).toEqual([['p2', 'p1'], ['p3', 'p1'], ['p3', 'p2']]);
    }
  });

  it('a row that shares a voice with each of two different ones: nobody is joined', () => {
    const two = (kokoro: string) => ({ overrideTtsVoices: { qwen: { name: 'v1' }, kokoro: { name: kokoro } } });
    const rows = [row('p1', slot('v1')), row('p2', two('k1')), row('p3', two('k2'))];
    expect(heal(rows).cast).toEqual(rows);
  });

  it('`neutral` and a known gender with different voices stay apart; a man and a woman do too, without a question', () => {
    const rows = (gender: string) => [row('p1', { gender, ...slot('v1') }), row('p2', { gender: 'female', ...slot('v2') })];
    expect(heal(rows('neutral'))).toMatchObject({ cast: rows('neutral'), questions: [{ a: 'p1', b: 'p2' }] });
    expect(heal(rows('male'))).toMatchObject({ cast: rows('male'), questions: [] });
  });

  it('a question never points at the row without a voice when the other has a library voice', () => {
    const rows = [row('p1', { voiceState: 'tuned', ttsEngine: 'kokoro', lines: 9 }), row('p2', { voiceId: 'lib-1', ttsEngine: 'qwen' })];
    expect(pairs(rows)).toEqual([['p1', 'p2']]);
  });

  it('a question never points at an empty voice map', () => {
    const rows = [row('p1', { overrideTtsVoices: {}, voiceState: 'tuned', ttsEngine: 'kokoro', lines: 9 }), row('p2', { ...slot('v1'), ttsEngine: 'qwen' })];
    expect(pairs(rows)).toEqual([['p1', 'p2']]);
  });

  it.each([
    ['"not the same person"', {}, { notSamePerson: [{ a: 'p1', b: 'p2', at: '' }] }],
    ['a `notLinkedTo` mark', { notLinkedTo: ['p2'] }, {}],
    ['suggestions that cannot be read', {}, { healDisabled: true }],
  ])('%s: both stay, and no question', (_label, over, opts) => {
    const rows = [row('p1', { ...slot('v1'), ...over }), row('p2', slot('v2'))];
    expect(heal(rows, opts)).toMatchObject({ cast: rows, questions: [] });
  });
});

describe('dedupePriorCastByName — suggestions, dismissals and the run ledger (#4031 A11)', () => {
  const pair = (): C[] => [
    { id: 'anton', name: 'Антон', voiceState: 'tuned', voiceUuid: 'U1', lines: 40 },
    { id: 'антон', name: 'Антон', voiceState: 'generated', lines: 2 },
  ];
  const none = { openSuggestions: [], notSamePerson: [], skipIds: new Set<string>() };
  const suggestion = (x: string, y: string) => {
    const [a, b] = x < y ? [x, y] : [y, x];
    return { sourceId: x, targetId: y, a, b, reason: 'r', origin: 'plan' as const };
  };

  it('A11: identical names heal and report a retirement', () => {
    const { cast, retirements } = dedupePriorCastByName(pair(), undefined, none);
    expect(cast.map((c) => c.id)).toEqual(['anton']);
    expect(retirements).toEqual([{ from: 'антон', to: 'anton' }]);
  });

  it('A11: no heal across a dismissal record', () => {
    const { cast, retirements } = dedupePriorCastByName(pair(), undefined, {
      ...none,
      notSamePerson: [{ a: 'anton', b: 'антон', at: '2026-01-01T00:00:00.000Z' }],
    });
    expect(cast).toHaveLength(2);
    expect(retirements).toEqual([]);
  });

  it('A11: a dismissal record is honoured in either order (unsorted record)', () => {
    const { cast } = dedupePriorCastByName(pair(), undefined, {
      ...none,
      notSamePerson: [{ a: 'антон', b: 'anton', at: '2026-01-01T00:00:00.000Z' }],
    });
    expect(cast).toHaveLength(2);
  });

  it('A11: healDisabled returns the prior unchanged', () => {
    const { cast, dropped, retirements } = dedupePriorCastByName(pair(), undefined, {
      ...none,
      healDisabled: true,
    });
    expect(cast).toHaveLength(2);
    expect(dropped).toEqual([]);
    expect(retirements).toEqual([]);
  });

  it('A11: no heal when either member has an open suggestion, even to a third row', () => {
    const prior: C[] = [...pair(), { id: 'third', name: 'Другой', voiceState: 'tuned' }];
    for (const member of ['anton', 'антон']) {
      const { cast } = dedupePriorCastByName(prior, undefined, {
        ...none,
        openSuggestions: [suggestion(member, 'third')],
      });
      expect(cast).toHaveLength(3);
    }
  });

  it('A11: no heal across a notLinkedTo edge', () => {
    const prior: C[] = pair();
    prior[0] = { ...prior[0], notLinkedTo: ['антон'] };
    expect(dedupePriorCastByName(prior, undefined, none).cast).toHaveLength(2);
  });

  it('the heal never touches a skipIds row', () => {
    const { cast, retirements } = dedupePriorCastByName(pair(), undefined, {
      ...none,
      skipIds: new Set(['антон']),
    });
    expect(cast).toHaveLength(2);
    expect(retirements).toEqual([]);
  });
});

describe('dedupePriorCastByName — shared-voice mark (#6283)', () => {
  it('keeps the mark together with the voiceId of the row that survives', () => {
    const { cast } = dedupePriorCastByName([
      { id: 'wren-old', name: 'Wren', lines: 0 },
      { id: 'wren-sparrow', name: 'Wren', voiceId: 'wren', sharedVoiceId: 'wren', lines: 3 },
    ], undefined);
    expect(cast).toHaveLength(1);
    expect(cast[0]).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
  });

  it('keeps ownVoiceId together with the voiceId of the row that survives', () => {
    const { cast } = dedupePriorCastByName([
      { id: 'wren-old', name: 'Wren', lines: 0 },
      { id: 'wren-sparrow', name: 'Wren', voiceId: 'wren', ownVoiceId: 'wren', lines: 3 },
    ], undefined);
    expect(cast).toHaveLength(1);
    expect(cast[0]).toMatchObject({ voiceId: 'wren', ownVoiceId: 'wren' });
  });
});

describe('dedupePriorCastByName — linked-voice mark (#6608)', () => {
  it('keeps the whole mark on the survivor, and in the fields a rewrite carries', () => {
    const linkedVoice = {
      from: { bookId: 'b0', characterId: 'wren' },
      voiceUuid: 'u_wren',
      ttsEngine: 'qwen' as const,
      voiceStyle: 'warm, earnest',
      slots: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
    };
    const { cast } = dedupePriorCastByName([
      { id: 'wren-old', name: 'Wren', lines: 0 },
      { ...{
        id: 'wren',
        name: 'Wren',
        role: 'character',
        color: '#abc',
        voiceUuid: 'u_wren',
        ttsEngine: 'qwen',
        voiceStyle: 'warm, earnest',
        matchedFrom: { bookId: 'b0', characterId: 'wren', bookTitle: 'One', confidence: 1 },
        overrideTtsVoices: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
      }, linkedVoice, lines: 3 },
    ], undefined);
    expect(cast).toHaveLength(1);
    const survivor = cast[0] as Record<string, unknown>;
    expect(survivor.linkedVoice).toEqual(linkedVoice);
    const carried = Object.fromEntries(PRESERVED_VOICE_FIELDS.map((key) => [key, survivor[key]]));
    expect(carried.linkedVoice).toEqual(linkedVoice);
  });
});
