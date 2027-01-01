import { describe, expect, it } from 'vitest';
import { dedupeRosterByName } from '../analyzer/roster-dedup.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import {
  ANALYSIS_OWNED,
  applyMatchPlan,
  overlayPlanOntoCast,
  planConstraintsFor,
  remapSentenceIds,
  rerouteDeletedTargets,
  retargetPlanForMerge,
  userOwnedFingerprint,
} from './plan-overlay.js';
import type { JoinTier, MatchDecision, MatchHistory, MatchPlan, PriorRow, RunAddedLedger } from './reanalysis-types.js';

const BOOK = 'book-1';
const planOf = (...ds: MatchDecision[]): MatchPlan => ({
  version: 1,
  runToken: 't',
  decisions: Object.fromEntries(ds.map((d) => [d.rawId, d])),
});
const join = (rawId: string, priorId: string, tier: JoinTier = 'id'): MatchDecision => ({
  kind: 'join', rawId, priorId, tier,
});
const nw = (rawId: string, id = rawId, extra: Partial<Extract<MatchDecision, { kind: 'new' }>> = {}): MatchDecision => ({
  kind: 'new', rawId, id, minted: id !== rawId, suggest: [], inheritedDeclines: [], ...extra,
});
const history = (over: Partial<MatchHistory> = {}): MatchHistory => ({
  status: 'ok', supersededBy: {}, supersededByKind: {}, displaced: {}, notSamePerson: [], ...over,
});
const same = (id: string): string | null => id;
const fp = userOwnedFingerprint;

type Row = { id: string; name: string } & Record<string, unknown>;
/** R29: the overlay's input is the PLAN-APPLIED roster, so every case runs applyMatchPlan first. */
const overlay = (o: {
  current: PriorRow[]; roster: Row[]; plan: MatchPlan; ledger?: RunAddedLedger;
  resolve?: (id: string) => string | null; historyStatus?: 'ok' | 'absent' | 'degraded'; mode?: 'snapshot' | 'persist';
  knownRunIds?: string[]; hasAudio?: (id: string) => boolean;
  analysed?: Array<{ id: string; name: string; into: string }>;
}) =>
  overlayPlanOntoCast({
    current: o.current, roster: applyMatchPlan(o.roster, o.plan, o.current).characters, plan: o.plan,
    resolve: o.resolve ?? same,
    hasAudio: o.hasAudio ?? (() => false),
    historyStatus: o.historyStatus ?? 'ok', ledger: o.ledger ?? {}, currentBookId: BOOK, mode: o.mode ?? 'snapshot',
    otherLedger: Object.fromEntries((o.knownRunIds ?? []).map((id) => [id, { state: 'added-once' as const }])),
    analysed: o.analysed,
  });

describe('userOwnedFingerprint', () => {
  it('ignores analysis-owned fields and key order', () => {
    const a = { id: 'x', name: 'X', tone: 'warm', lines: 3, scenes: [1] };
    const b = { scenes: [9], tone: 'warm', name: 'X', id: 'x', lines: 99, evidence: ['e'] };
    expect(fp(a)).toBe(fp(b));
    expect(fp({ ...a, tone: 'cold' })).not.toBe(fp(a));
    expect(fp({ id: 'x', o: { b: 1, a: 2 } })).toBe(fp({ id: 'x', o: { a: 2, b: 1 } }));
    expect(ANALYSIS_OWNED).toContain('detectionSource');
  });
});

describe('applyMatchPlan', () => {
  const prior: PriorRow[] = [{ id: 'anna', name: 'Anna Petrova', aliases: ['Annie'] }];

  it('item 12: rows mapping to one output id collapse', () => {
    const roster = [
      { id: 'a1', name: 'Anna', lines: 2, scenes: [1] },
      { id: 'a2', name: 'Anya', lines: 3, scenes: [1, 2] },
      { id: 'n1', name: 'Newt', lines: 1 },
      { id: 'n2', name: 'Newton', lines: 4 },
    ];
    const plan = planOf(join('a1', 'anna', 'name'), join('a2', 'anna', 'name'), nw('n1', 'newt'), nw('n2', 'newt'));
    const { characters, idMap } = applyMatchPlan(roster, plan, prior);
    expect(characters.map((c) => c.id)).toEqual(['anna', 'newt']);
    expect(characters[0]).toMatchObject({ id: 'anna', name: 'Anna Petrova', lines: 5, scenes: [1, 2] });
    expect(characters[1]).toMatchObject({ id: 'newt', lines: 5 });
    expect(idMap).toEqual({ a1: 'anna', a2: 'anna', n1: 'newt', n2: 'newt' });
  });

  it('a joined output takes the prior id and name, aliases = prior ∪ analyzer names; a new row gets no notLinkedTo', () => {
    const plan = planOf(join('a1', 'anna', 'name'), nw('z', 'z', { inheritedDeclines: [{ bookId: 'b9', characterId: 'q' }] }));
    const { characters } = applyMatchPlan(
      [{ id: 'a1', name: 'Anna', aliases: ['A.'] }, { id: 'z', name: 'Zed' }],
      plan,
      prior,
    );
    expect(characters[0]).toMatchObject({ id: 'anna', name: 'Anna Petrova', aliases: ['Annie', 'Anna', 'A.'] });
    expect(characters[1]).not.toHaveProperty('notLinkedTo');
  });

  it("A7b: a joined output takes matchedFrom/notLinkedTo only from its prior row, never the fresh row's", () => {
    const link = { bookId: 'b9', characterId: 'mine' };
    const pri: PriorRow[] = [
      { id: 'p', name: 'P', matchedFrom: link, notLinkedTo: ['x'] },
      { id: 'q', name: 'Q' },
    ];
    const fresh = { matchedFrom: { bookId: 'b9', characterId: 'other' }, notLinkedTo: [{ bookId: 'b9', characterId: 'y' }] };
    const { characters } = applyMatchPlan(
      [{ id: 'f1', name: 'P', ...fresh }, { id: 'f2', name: 'Pee', ...fresh }, { id: 'f3', name: 'Q', ...fresh }],
      planOf(join('f1', 'p', 'name'), join('f2', 'p', 'name'), join('f3', 'q', 'name')),
      pri,
    );
    expect(characters.map((c) => c.id)).toEqual(['p', 'q']);
    expect(characters[0]).toMatchObject({ matchedFrom: link, notLinkedTo: ['x'] });
    expect(characters[1]).not.toHaveProperty('matchedFrom');
    expect(characters[1]).not.toHaveProperty('notLinkedTo');
  });

  it('A18b: the narrator keeps its own id through Phase 1 even when it joins another narrator id', () => {
    const plan = planOf(join('narrator', 'char-narrator', 'narrator'));
    const { characters, idMap } = applyMatchPlan([{ id: 'narrator', name: 'Narrator' }], plan, [
      { id: 'char-narrator', name: 'Narrator' },
    ]);
    expect(characters[0].id).toBe('narrator');
    expect(idMap).toEqual({});
  });

  it('remapSentenceIds rewrites speaker ids through the map', () => {
    const out = remapSentenceIds([{ characterId: 'a1' }, { characterId: 'b' }], { a1: 'anna' });
    expect(out.map((s) => s.characterId)).toEqual(['anna', 'b']);
  });
});

describe('overlayPlanOntoCast', () => {
  it('A8: an unvoiced and a decline-only prior row the roster omits are carried forward with their declines', () => {
    const current: PriorRow[] = [
      { id: 'anna', name: 'Anna', voice: 'v1' },
      { id: 'quiet', name: 'Quiet' },
      { id: 'decl', name: 'Decl', notLinkedTo: [{ bookId: 'b9', characterId: 'z' }, 'anna'] },
    ];
    const r = overlay({ current, roster: [{ id: 'anna', name: 'Anna', lines: 2 }], plan: planOf(join('anna', 'anna')) });
    expect(r.characters.map((c) => c.id)).toEqual(['anna', 'quiet', 'decl']);
    expect(r.characters[2]).toEqual(current[2]);
    expect(r.carriedForward).toEqual([{ id: 'quiet', name: 'Quiet' }, { id: 'decl', name: 'Decl' }]);
  });

  it('A9: a joined row keeps its display name and aliases = existing ∪ analyzer name', () => {
    const current: PriorRow[] = [{ id: 'anna', name: 'Anna Petrova', aliases: ['Annie'], voice: 'v1' }];
    const r = overlay({
      current, plan: planOf(join('a1', 'anna', 'name')),
      roster: [{ id: 'a1', name: 'Anna', aliases: ['A.'], lines: 4, evidence: ['e'] }],
    });
    expect(r.characters[0]).toMatchObject({
      id: 'anna', name: 'Anna Petrova', voice: 'v1', aliases: ['Annie', 'Anna', 'A.'], lines: 4, evidence: ['e'],
    });
  });

  it('A7b: a joined row takes no series link from the roster row (the prior has none)', () => {
    const current: PriorRow[] = [{ id: 'anna', name: 'Anna', voice: 'v1' }];
    // Straight into the overlay: a plan-applied roster row that carries a stamp of its own.
    const r = overlayPlanOntoCast({ hasAudio: () => false,
      current, plan: planOf(join('a1', 'anna', 'name')), resolve: same, historyStatus: 'ok', ledger: {},
      currentBookId: BOOK, mode: 'snapshot',
      roster: [{ id: 'anna', name: 'Anna', lines: 2, matchedFrom: { bookId: 'b9', characterId: 'far' } }],
    });
    expect(r.characters[0]).not.toHaveProperty('matchedFrom');
  });

  it("A7b: a joined row keeps the prior row's own series link", () => {
    const link = { bookId: 'b9', characterId: 'mine' };
    const current: PriorRow[] = [{ id: 'anna', name: 'Anna', matchedFrom: link }];
    const r = overlay({
      current, plan: planOf(join('a1', 'anna', 'name')),
      roster: [{ id: 'a1', name: 'Anna', matchedFrom: { bookId: 'b9', characterId: 'other' } }],
    });
    expect(r.characters[0]).toMatchObject({ matchedFrom: link });
  });

  it('A7b: a collapsed new output unions every decision\'s cross-book inherited declines', () => {
    const plan = planOf(
      nw('n1', 'newt', { inheritedDeclines: [{ bookId: 'b8', characterId: 'x' }] }),
      nw('n2', 'newt', { inheritedDeclines: [{ bookId: 'b9', characterId: 'y' }, { bookId: BOOK, characterId: 'same' }] }),
    );
    const r = overlay({ current: [], plan, roster: [{ id: 'n1', name: 'Newt' }, { id: 'n2', name: 'Newton' }] });
    expect(r.characters).toHaveLength(1);
    expect((r.characters[0] as PriorRow).notLinkedTo).toEqual([
      { bookId: 'b8', characterId: 'x', origin: 'inherited' },
      { bookId: 'b9', characterId: 'y', origin: 'inherited' },
    ]);
  });

  it('carry-forward: a decline between two prior rows survives the roster joining each side', () => {
    const current: PriorRow[] = [
      { id: 'p1', name: 'P One', notLinkedTo: ['p2'] },
      { id: 'p2', name: 'P Two', notLinkedTo: ['p1'] },
    ];
    const r = overlay({
      current, plan: planOf(join('f1', 'p1', 'name'), join('f2', 'p2', 'name')),
      roster: [{ id: 'f1', name: 'One', lines: 1 }, { id: 'f2', name: 'Two', lines: 2 }],
    });
    expect(r.characters.map((c) => [c.id, (c as PriorRow).notLinkedTo])).toEqual([['p1', ['p2']], ['p2', ['p1']]]);
  });

  it('A18b: a narrator decision maps onto its priorId', () => {
    const current: PriorRow[] = [{ id: 'char-narrator', name: 'Narrator', voice: 'nv' }];
    const r = overlay({
      current, plan: planOf(join('narrator', 'char-narrator', 'narrator')),
      roster: [{ id: 'narrator', name: 'Narrator', lines: 7 }],
    });
    expect(r.characters).toHaveLength(1);
    expect(r.characters[0]).toMatchObject({ id: 'char-narrator', voice: 'nv', lines: 7 });
  });

  it("R47: the default-name check accepts another language's default, not only English 'Narrator'", () => {
    const r = overlayPlanOntoCast({ hasAudio: () => false,
      current: [{ id: 'narrator', name: 'Рассказчик' }], plan: planOf(join('narrator', 'narrator', 'narrator')),
      resolve: same, historyStatus: 'ok', ledger: {}, currentBookId: BOOK, mode: 'snapshot',
      roster: [{ id: 'narrator', name: 'Narrator', lines: 3 }],
    });
    expect(r.characters[0]).toMatchObject({ id: 'narrator', name: 'Narrator' });
  });

  it("R47: only narrator rows re-localise; a non-narrator joined row named 'Narrator' keeps its name", () => {
    const r = overlayPlanOntoCast({ hasAudio: () => false,
      current: [{ id: 'anna', name: 'Narrator' }], plan: planOf(join('anna', 'anna', 'id')),
      resolve: same, historyStatus: 'ok', ledger: {}, currentBookId: BOOK, mode: 'snapshot',
      roster: [{ id: 'anna', name: 'Anna Petrova', lines: 3 }],
    });
    expect(r.characters[0]).toMatchObject({ id: 'anna', name: 'Narrator' });
  });

  it('field ownership: tone, gender, description and color from the user, filled from the analyzer when absent', () => {
    const current: PriorRow[] = [{ id: 'a', name: 'A', tone: 'warm', gender: 'f', description: '', color: undefined }];
    const r = overlay({
      current, plan: planOf(join('a', 'a')),
      roster: [{ id: 'a', name: 'A', tone: 'cold', gender: 'm', description: 'tall', color: '#fff', attributes: { x: 1 }, detectionSource: 'llm' }],
    });
    expect(r.characters[0]).toMatchObject({
      tone: 'warm', gender: 'f', description: 'tall', color: '#fff', attributes: { x: 1 }, detectionSource: 'llm',
    });
  });

  it('#6610: a Qwen slot and voiceUuid cleared on disk during the run both stay off; a uuid of an unvoiced row is filled in', () => {
    const roster = [{ id: 'a', name: 'A', voiceUuid: 'L', overrideTtsVoices: { qwen: { name: 'qwen-L' } } }];
    const overlaid = (row: object) =>
      overlay({ current: [{ id: 'a', name: 'A', ...row }], plan: planOf(join('a', 'a')), roster }).characters[0];
    expect(overlaid({ overrideTtsVoices: {} })).not.toHaveProperty('voiceUuid');
    expect(overlaid({})).toMatchObject({ voiceUuid: 'L', overrideTtsVoices: { qwen: { name: 'qwen-L' } } });
  });

  it('item 13: a new row already in current takes its user-owned fields from current', () => {
    const current: PriorRow[] = [{ id: 'newt', name: 'Newt', tone: 'dry', voice: 'edited' }];
    const ledger: RunAddedLedger = { newt: { state: 'run-owned', fp: fp(current[0]) } };
    const r = overlay({
      current, ledger, plan: planOf(nw('n1', 'newt')),
      roster: [{ id: 'n1', name: 'Newt', tone: 'cold', lines: 6 }],
    });
    expect(r.characters).toHaveLength(1);
    expect(r.characters[0]).toMatchObject({ id: 'newt', tone: 'dry', voice: 'edited', lines: 6 });
    expect(r.collisions).toEqual([]);
  });

  it("#6853: a known gender replaces a `neutral` only on this run's own untouched row", () => {
    const genderAfter = (row: PriorRow, ledger: RunAddedLedger, fresh = 'male'): unknown =>
      (
        overlay({
          current: [row], ledger, plan: planOf(nw('n1', row.id)),
          roster: [{ id: 'n1', name: 'Newt', gender: fresh }],
        }).characters[0] as Record<string, unknown>
      ).gender;
    const row: PriorRow = { id: 'newt', name: 'Newt', gender: 'neutral' };
    const own = (r: PriorRow): RunAddedLedger => ({ [r.id]: { state: 'run-owned', fp: fp(r) } });
    expect(genderAfter(row, own(row))).toBe('male');
    expect(genderAfter(row, own(row), 'female')).toBe('female');
    // Edited since the run wrote it: the user's row, so it keeps what it holds.
    expect(genderAfter(row, { newt: { state: 'run-owned', fp: 'stale' } })).toBe('neutral');
    // A known gender is never replaced, and the narrator keeps its neutral.
    const female: PriorRow = { ...row, gender: 'female' };
    expect(genderAfter(female, own(female))).toBe('female');
    const narrator: PriorRow = { id: 'narrator', name: 'Newt', gender: 'neutral' };
    expect(genderAfter(narrator, own(narrator))).toBe('neutral');
  });

  it("#6853: another job's run row is replaced too, only while its fingerprint matches", () => {
    const row: PriorRow = { id: 'newt', name: 'Newt', gender: 'neutral' };
    const genderAfter = (entry: RunAddedLedger[string]): unknown =>
      (
        overlayPlanOntoCast({ hasAudio: () => false,
          current: [row], roster: [{ id: 'newt', name: 'Newt', gender: 'male' }], plan: planOf(nw('newt')),
          resolve: same, historyStatus: 'ok', ledger: {}, currentBookId: BOOK, mode: 'persist',
          otherLedger: { newt: entry },
        }).characters[0] as Record<string, unknown>
      ).gender;
    expect(genderAfter({ state: 'run-owned', fp: fp(row) })).toBe('male');
    expect(genderAfter({ state: 'run-owned', fp: 'stale' })).toBe('neutral');
    expect(genderAfter({ state: 'added-once' })).toBe('neutral');
  });

  it("#6853: two rows that collapse keep the known gender over the first row's neutral, not on the narrator", () => {
    const collapsed = (first: string, second: string, id = 'newt'): unknown =>
      (
        overlay({
          current: [], plan: planOf(nw('n1', id), nw('n2', id)),
          roster: [{ id: 'n1', name: 'Newt', gender: first }, { id: 'n2', name: 'Newt', gender: second }],
        }).characters[0] as Record<string, unknown>
      ).gender;
    expect(collapsed('neutral', 'male')).toBe('male');
    expect(collapsed('neutral', 'female')).toBe('female');
    expect(collapsed('male', 'neutral')).toBe('male');
    expect(collapsed('female', 'male')).toBe('female');
    expect(collapsed('neutral', 'male', 'narrator')).toBe('neutral');
  });

  /* #6889 — the dedup merged `n2` into `n1`; both were snapshotted, and the user edited one. */
  describe('#6889: gender and audio on run-added rows', () => {
    const rows = (a: string, b: string): PriorRow[] => [
      { id: 'newt', name: 'Newt', gender: a },
      { id: 'newt-2', name: 'Newt', gender: b },
    ];
    const genders = (o: {
      disk: PriorRow[]; touched?: string[]; written: [string, string]; analyser?: string; hasAudio?: (id: string) => boolean;
      ledger?: RunAddedLedger;
    }) =>
      overlayPlanOntoCast({
        current: o.disk,
        roster: [{ id: 'newt', name: 'Newt', gender: o.analyser ?? o.written.find((g) => g !== 'neutral') ?? 'neutral' }],
        plan: planOf(nw('newt'), nw('newt-2')),
        resolve: same, historyStatus: 'ok', currentBookId: BOOK, mode: 'persist',
        ledger:
          o.ledger ??
          Object.fromEntries(
            o.disk.map((r, i) => [
              r.id,
              o.touched?.includes(r.id)
                ? { state: 'added-once' as const, gender: o.written[i] }
                : { state: 'run-owned' as const, fp: fp(r), gender: o.written[i] },
            ]),
          ),
        hasAudio: o.hasAudio ?? (() => false),
        analysed: [
          { id: 'newt', name: 'Newt', into: 'newt' },
          { id: 'newt-2', name: 'Newt', into: 'newt' },
        ],
      }).characters.map((c) => (c as Record<string, unknown>).gender);

    it('an untouched `neutral` row takes the known gender, unless there is audio of either row', () => {
      const o = { disk: rows('neutral', 'male'), written: ['neutral', 'male'] as [string, string] };
      expect(genders(o)[0]).toBe('male');
      for (const id of ['newt', 'newt-2']) expect(genders({ ...o, hasAudio: (x) => x === id })[0]).toBe('neutral');
    });

    it.each(['newt', 'newt-2'])('a gender the user corrected on %s reaches the entry that has the lines', (id) => {
      const disk = rows('male', 'male').map((r) => (r.id === id ? { ...r, gender: 'female' } : r));
      const o = { disk, touched: [id], written: ['male', 'male'] as [string, string] };
      expect(genders(o)[0]).toBe('female');
      expect(genders({ ...o, hasAudio: () => true })[0]).toBe(disk[0].gender);
    });

    it.each([
      ['newt', 'female', 'male'],
      ['newt-2', 'male', 'female'],
    ])('both edited, the gender corrected on %s: both hold it, so that they can be joined', (_id, a, b) => {
      expect(genders({ disk: rows(a, b), touched: ['newt', 'newt-2'], written: ['male', 'male'] })).toEqual(['female', 'female']);
    });

    it('two different corrections: each row keeps its own', () => {
      const o = { disk: rows('male', 'female'), touched: ['newt', 'newt-2'], written: ['neutral', 'neutral'] as [string, string] };
      expect(genders(o)).toEqual(['male', 'female']);
    });

    it('an edit that is not about the gender corrects nothing', () => {
      expect(genders({ disk: rows('neutral', 'male'), touched: ['newt-2'], written: ['neutral', 'male'] })[0]).toBe('male');
      expect(genders({ disk: rows('female', 'male'), touched: ['newt-2'], written: ['female', 'male'] })[0]).toBe('female');
    });

    /* After a completed run every entry is `added-once`, and the analyzer may give another gender. */
    it.each([
      ['male', 'neutral'],
      ['male', 'female'],
      ['neutral', 'female'],
    ])('nobody edited %s and %s, and the analyzer now says male for both: each keeps its own', (a, b) => {
      const o = { disk: rows(a, b), touched: ['newt', 'newt-2'], written: [a, b] as [string, string], analyser: 'male' };
      expect(genders(o)).toEqual([a, b]);
    });

    it('the gender the user set wins over one of another entry that nobody edited', () => {
      const o = { disk: rows('male', 'female'), touched: ['newt', 'newt-2'], written: ['neutral', 'female'] as [string, string], analyser: 'male' };
      expect(genders(o)).toEqual(['male', 'male']);
    });

    /* #6889 - with three entries of one name, two of them may be a man and a woman: a corrected gender
       then goes to nobody. `merged`: the analyzer rows the dedup joined into the first of them;
       `apart`: analyzer rows that stayed on their own. */
    const spread = (disk: PriorRow[], written: Record<string, string>, merged: string[], apart: string[] = [], name = 'Newt') => {
      const nameOf = (id: string) => (id === 'newt-3' ? name : 'Newt');
      return overlayPlanOntoCast({
        current: disk.map((r) => ({ ...r, name: nameOf(r.id) })),
        roster: [merged[0], ...apart].map((id) => ({ id, name: nameOf(id), gender: 'neutral' })),
        plan: planOf(...[...merged, ...apart].map((id) => nw(id))),
        resolve: same, historyStatus: 'ok', currentBookId: BOOK, mode: 'persist', hasAudio: () => false,
        ledger: Object.fromEntries(
          disk.filter((r) => written[r.id]).map((r) => [r.id, { state: 'added-once' as const, gender: written[r.id] }]),
        ),
        analysed: [...merged.map((id) => ({ id, name: nameOf(id), into: merged[0] })), ...apart.map((id) => ({ id, name: nameOf(id), into: id }))],
      }).characters.map((c) => (c as Record<string, unknown>).gender);
    };
    const MAN_WOMAN = { newt: 'male', 'newt-2': 'female', 'newt-3': 'neutral' };
    const ALL_MALE = { newt: 'male', 'newt-2': 'male', 'newt-3': 'male' };
    it.each<[string[], Record<string, string>, string[]]>([
      /* One correction. */
      [['male', 'female', 'male'], MAN_WOMAN, ['newt', 'newt-2', 'newt-3']],
      [['male', 'female', 'female'], MAN_WOMAN, ['newt', 'newt-2', 'newt-3']],
      [['male', 'female', 'male'], MAN_WOMAN, ['newt-2', 'newt-3']],
      [['male', 'female', 'female'], MAN_WOMAN, ['newt', 'newt-3']],
      [['male', 'female', 'male'], ALL_MALE, ['newt', 'newt-2', 'newt-3']],
      [['male', 'female', 'male'], ALL_MALE, ['newt', 'newt-2']],
      /* Two corrections, one of them on an entry that was not merged. */
      [['male', 'neutral', 'female'], MAN_WOMAN, ['newt', 'newt-3']],
      [['neutral', 'female', 'male'], MAN_WOMAN, ['newt-2', 'newt-3']],
      [['male', 'male', 'female'], MAN_WOMAN, ['newt', 'newt-3']],
    ])('three entries of one name, %j, the app wrote %j, merged %j: nobody takes a gender', (genders3, written, merged) => {
      const disk = ['newt', 'newt-2', 'newt-3'].map((id, i): PriorRow => ({ id, name: 'Newt', gender: genders3[i] }));
      expect(spread(disk, written, merged)).toEqual(genders3);
    });

    /* `newt-3` is not on disk (an earlier run dropped it, or it is new), but this analysis found it. */
    it.each([
      ['merged with the two', ['newt', 'newt-2', 'newt-3'], [], []],
      ['a row of its own', ['newt', 'newt-2'], ['newt-3'], ['neutral']],
    ])('two entries on disk and a third analyzer row of the name, %s: nobody takes a gender', (_label, merged, apart, extra) => {
      const disk = rows('male', 'female');
      expect(spread(disk, ALL_MALE, merged, apart)).toEqual(['male', 'female', ...extra]);
      /* Under another name it does not count. */
      expect(spread(disk, ALL_MALE, merged, apart, 'Newt Arden')).toEqual(['female', 'female', ...extra]);
    });

    it('a third entry on disk with another name does not count', () => {
      const disk = [...rows('male', 'female'), { id: 'newt-3', name: 'Newt Arden', gender: 'male' }];
      expect(spread(disk, ALL_MALE, ['newt', 'newt-2'], [], 'Newt Arden')).toEqual(['female', 'female', 'male']);
    });

    /* Two entries of opposite genders, one of them corrected: joined only when no voice is lost. */
    const va = { overrideTtsVoices: { qwen: { name: 'va' } } };
    const vb = { overrideTtsVoices: { qwen: { name: 'vb' } } };
    const old = { overrideTtsVoice: { engine: 'qwen', name: 'vo' } };
    const series = { matchedFrom: { bookId: 'bk-0', characterId: 'x' }, voiceId: 'x', overrideTtsVoices: { qwen: { name: 'vs' } } };
    const tuned = { voiceState: 'tuned' };
    it.each<[string, object, object, 'joined' | 'apart']>([
      ['two picked voices', { ...va, ...tuned }, vb, 'apart'],
      ['two picked voices, and nobody has lines', { ...va, ...tuned, lines: 0 }, vb, 'apart'],
      ['a picked voice and an old-format one', { ...va, ...tuned }, old, 'apart'],
      ['an old-format voice and a picked one', { ...old, ...tuned }, vb, 'apart'],
      ['a picked voice and a series voice', { ...va, ...tuned }, series, 'apart'],
      ['a series voice and a picked one', series, vb, 'apart'],
      ['two different series voices', series, { ...series, matchedFrom: { bookId: 'bk-0', characterId: 'y' } }, 'apart'],
      ['the same series voice', series, series, 'joined'],
      ['a series voice, and the same voice without the link', { ...series, matchedFrom: null, ...tuned }, series, 'joined'],
      ['two voice ids', { voiceId: 'x', ...tuned }, { voiceId: 'y' }, 'apart'],
      ['two voice uuids', { voiceUuid: 'x', ...tuned }, { voiceUuid: 'y' }, 'apart'],
      ['two engines', { ttsEngine: 'kokoro', ...tuned }, { ttsEngine: 'coqui' }, 'apart'],
      ['two personas', { voiceStyle: 'gruff', ...tuned }, { voiceStyle: 'warm' }, 'apart'],
      /* #7033 - the clean-up keeps the row with the voice, whichever has more lines or is `tuned`. */
      ['a voice on the first only, and the second has lines too', { ...va, ...tuned }, { lines: 1 }, 'joined'],
      ['the same voice', { ...va, ...tuned }, va, 'joined'],
      ['a voice on the first only', { ...va, ...tuned }, {}, 'joined'],
      ['a voice on the second only', {}, vb, 'joined'],
      ['a series voice on the first only', series, {}, 'joined'],
      ['a voice on the first only, which is not `tuned`', va, {}, 'joined'],
      ['an empty voice map on the second only', tuned, { overrideTtsVoices: {} }, 'joined'],
      ['a series voice on the first only, which is `tuned` too', { ...series, ...tuned }, {}, 'joined'],
      ['a series voice the other entry refuses', { ...tuned, declinedVoiceFrom: ['bk-0'] }, series, 'apart'],
      ['a `tuned` series voice the second entry refuses', { ...series, ...tuned }, { declinedVoiceFrom: ['bk-0'] }, 'apart'],
      ['no voice', {}, {}, 'joined'],
    ])('a gender corrected on the second entry, %s', (_label, a, b, expected) => {
      const [x, y] = rows('male', 'female');
      const disk = [{ ...x, lines: 9, ...a }, { ...y, ...tuned, lines: 0, ...b }] as PriorRow[];
      const o = { disk, touched: ['newt', 'newt-2'], written: ['male', 'male'] as [string, string] };
      expect(genders(o)).toEqual([expected === 'joined' ? 'female' : 'male', 'female']);
    });

    it('a voice field the analyzer wrote on an entry nobody edited is not a voice of its own', () => {
      const [x, y] = rows('male', 'female');
      const o = { touched: ['newt-2'], written: ['male', 'male'] as [string, string] };
      expect(genders({ ...o, disk: [{ ...x, ...va }, { ...y, ...vb, ...tuned }] })[0]).toBe('female');
      expect(genders({ ...o, disk: [{ ...x, ...series }, { ...y, ...vb, ...tuned }] })[0]).toBe('male');
      /* The engine came with the series voice: the user's stays beside that voice. */
      expect(genders({ ...o, disk: [{ ...x, ...series, ttsEngine: 'qwen' }, { ...y, ttsEngine: 'kokoro', ...tuned }] })[0]).toBe('female');
    });

    /* #7033 - the entry that stays takes the persona, whichever has more lines by then. */
    it('a persona on the corrected entry only, next to one nobody edited: joined', () => {
      const [x, y] = rows('male', 'female');
      const o = { disk: [{ ...x, lines: 0 }, { ...y, lines: 9, voiceStyle: 'warm' }], written: ['male', 'male'] as [string, string] };
      expect(genders({ ...o, touched: ['newt-2'] })[0]).toBe('female');
      expect(genders({ ...o, touched: ['newt', 'newt-2'] })[0]).toBe('female');
    });

    it('a gender the user cleared is not a correction', () => {
      const [a, b] = rows('male', 'male');
      expect(genders({ disk: [a, { ...b, gender: undefined }], touched: ['newt', 'newt-2'], written: ['male', 'male'] })).toEqual(['male', undefined]);
    });

    it.each([
      ['a row no run added keeps its gender', undefined, ['female', 'male']],
      ['a row nobody edited is still dropped', { state: 'run-owned' as const, fp: fp(rows('male', 'male')[1]), gender: 'male' }, ['female']],
    ])('a correction on the first row: %s', (_label, second, expected) => {
      const ledger: RunAddedLedger = { newt: { state: 'added-once', gender: 'male' }, ...(second ? { 'newt-2': second } : {}) };
      expect(genders({ disk: rows('female', 'male'), written: ['male', 'male'], ledger })).toEqual(expected);
    });

    it('an entry from an older cache, with no gender recorded, is not a correction', () => {
      const ledger: RunAddedLedger = { newt: { state: 'added-once' }, 'newt-2': { state: 'added-once' } };
      expect(genders({ disk: rows('male', 'female'), written: ['male', 'male'], ledger })).toEqual(['male', 'female']);
    });

    it('the ledger keeps the gender the app wrote: on a new row, after an edit, and when it spreads a correction', () => {
      const run = (current: PriorRow[], ledger: RunAddedLedger) =>
        overlayPlanOntoCast({
          current, ledger,
          roster: [{ id: 'newt', name: 'Newt', gender: 'male' }],
          plan: planOf(nw('newt'), nw('newt-2')),
          resolve: same, historyStatus: 'ok', currentBookId: BOOK, mode: 'persist', hasAudio: () => false,
          analysed: [{ id: 'newt', name: 'Newt', into: 'newt' }, { id: 'newt-2', name: 'Newt', into: 'newt' }],
        }).ledger;
      expect(run([], {}).newt).toMatchObject({ state: 'run-owned', gender: 'male' });
      /* `newt-2` was corrected; `newt` got that gender from the app. */
      const disk = rows('male', 'female');
      const old = { state: 'run-owned' as const, fp: 'older', gender: 'male' };
      expect(run(disk, { newt: old, 'newt-2': old })).toEqual({
        newt: { state: 'added-once', gender: 'female' },
        'newt-2': { state: 'added-once', gender: 'male' },
      });
      /* The other way round, with an edit on the entry that takes it. */
      expect(run(rows('female', 'male'), { newt: old, 'newt-2': { state: 'added-once', gender: 'male' } })).toEqual({
        newt: { state: 'added-once', gender: 'male' },
        'newt-2': { state: 'added-once', gender: 'female' },
      });
      /* Known gender over `neutral`, on a row nobody edited. */
      const [n] = rows('neutral', 'male');
      expect(run([n], { newt: { state: 'run-owned', fp: fp(n), gender: 'neutral' } }).newt).toMatchObject({ gender: 'male' });
    });

    it.each([['unknown-male', 'neutral'], ['o', 'male']])('two analyzer rows on one entry: the gender of %s leaves it %s', (other, gender) => {
      const [newt] = rows('neutral', 'male');
      const out = overlayPlanOntoCast({
        current: [newt],
        roster: [{ id: 'newt', name: 'Newt', gender: 'neutral' }, { id: other, name: 'O', gender: 'male' }],
        plan: planOf(nw('newt'), nw(other)),
        resolve: (id) => (id === other ? 'newt' : id), historyStatus: 'ok', currentBookId: BOOK, mode: 'persist',
        ledger: { newt: { state: 'run-owned', fp: fp(newt) }, [other]: { state: 'added-once' } }, hasAudio: () => false,
      });
      expect(out.characters).toMatchObject([{ id: 'newt', gender }]);
    });

    it('the narrator takes no corrected gender', () => {
      const out = overlayPlanOntoCast({
        current: [{ id: 'narrator', name: 'Newt', gender: 'neutral' }, { id: 'newt', name: 'Newt', gender: 'female' }],
        roster: [{ id: 'narrator', name: 'Newt', gender: 'neutral' }],
        plan: planOf(nw('narrator'), nw('newt')),
        resolve: same, historyStatus: 'ok', currentBookId: BOOK, mode: 'persist', hasAudio: () => false,
        ledger: { narrator: { state: 'added-once', gender: 'neutral' }, newt: { state: 'added-once', gender: 'male' } },
        analysed: [
          { id: 'narrator', name: 'Newt', into: 'narrator' },
          { id: 'newt', name: 'Newt', into: 'narrator' },
        ],
      });
      expect(out.characters[0]).toMatchObject({ id: 'narrator', gender: 'neutral' });
    });

    it('a row no run added is not a correction', () => {
      const disk = rows('male', 'female');
      expect(genders({ disk, written: ['male', 'male'], ledger: { newt: { state: 'run-owned', fp: fp(disk[0]), gender: 'male' } } })[0]).toBe('male');
    });
  });

  /* #6853 — `newt` was snapshotted unlinked, `newt-2` with the link; the dedup merged them. */
  const voice = { matchedFrom: { bookId: 'b1', characterId: 'x' }, voiceId: 'vx', overrideTtsVoices: { qwen: { name: 'q' } } };
  const merged = (target: PriorRow, donor: PriorRow | null, ledger?: RunAddedLedger): Record<string, unknown> => {
    const current = donor ? [target, donor] : [target];
    return overlay({
      current,
      ledger: ledger ?? Object.fromEntries(current.map((r) => [r.id, { state: 'run-owned' as const, fp: fp(r) }])),
      plan: planOf(nw('n1', 'newt'), nw('n2', 'newt')),
      roster: [{ id: 'n1', name: 'Newt', ...voice }],
      analysed: current.map((r) => ({ id: r.id, name: 'Newt', into: 'newt' })),
    }).characters[0] as Record<string, unknown>;
  };
  const plain: PriorRow = { id: 'newt', name: 'Newt' };
  const donor: PriorRow = { id: 'newt-2', name: 'Newt', ...voice };

  it('#6853: an unlinked run row takes the link and voice its namesake still holds', () => {
    expect(merged(plain, donor)).toMatchObject(voice);
  });

  it.each([
    ['no run added the row', plain, donor, { 'newt-2': { state: 'run-owned', fp: fp(donor) } }],
    ['the user declined the voice on the linked row', plain, { id: 'newt-2', name: 'Newt', declinedVoiceFrom: ['b1'] }, undefined],
    ['no row on disk holds the link', plain, null, undefined],
    ['the row holds another link', { ...plain, matchedFrom: { bookId: 'b0', characterId: 'x' } }, donor, undefined],
  ] as const)('#6853: no voice field comes across when %s', (_label, target, from, ledger) => {
    const out = merged(target, from, ledger as RunAddedLedger | undefined);
    expect(out).not.toHaveProperty('voiceId');
    expect(out).not.toHaveProperty('overrideTtsVoices');
    expect(out.matchedFrom).toEqual((target as Record<string, unknown>).matchedFrom);
  });

  /* At persist the roster carries the link the plan saw, which the row on disk may have lost
     since. A row no run added is not given it back. */
  it('#6853: a row no run added does not take the link and voice', () => {
    const out = overlayPlanOntoCast({ hasAudio: () => false,
      current: [plain, donor],
      roster: [{ id: 'newt', name: 'Newt', ...voice }],
      plan: planOf(join('n1', 'newt'), join('n2', 'newt')),
      resolve: same,
      historyStatus: 'ok',
      ledger: { 'newt-2': { state: 'run-owned', fp: fp(donor) } },
      currentBookId: BOOK,
      mode: 'persist',
    }).characters[0] as Record<string, unknown>;
    expect(out).not.toHaveProperty('voiceId');
    expect(out).not.toHaveProperty('matchedFrom');
  });

  it('#6853: a row nobody has edited takes them over the voice fields the analyzer wrote on it', () => {
    expect(merged({ ...plain, voiceStyle: 'the analyzer wrote this' }, donor)).toMatchObject(voice);
  });

  it('#6853: an untouched linked row gives them also when this run resolved another voice', () => {
    expect(merged(plain, { ...donor, voiceId: 'older' })).toMatchObject(voice);
  });


  const edited: RunAddedLedger = { newt: { state: 'added-once' }, 'newt-2': { state: 'added-once' } };

  it.each([
    ['an edit that is not about the voice', { color: 'eliza', role: 'major', voiceState: 'tuned', ttsEngine: null }],
    ['an empty voice map', { overrideTtsVoices: {} }],
    ['a new engine (#6889)', { ttsEngine: 'kokoro' }],
    ['a new persona (#6889)', { voiceStyle: 'gruff' }],
    ['a lock (#6889)', { voiceState: 'locked' }],
  ])('#6853: an edited run row still takes the link and voice after %s', (_label, over) => {
    const out = merged({ ...plain, ...over }, { ...donor, color: 'eliza' }, edited);
    expect(out).toMatchObject({ ...voice, ...('overrideTtsVoices' in over || 'color' in over ? {} : over) });
    if ('color' in over) expect(out).toMatchObject({ color: 'eliza', role: 'major' });
  });

  /* #6889 - `newt` and the entries merged into it, each [name, linked]; `outside` was not merged. */
  const named = (over: Record<string, unknown>, name: string, others: Array<[string, boolean]>, outside?: string) => {
    const rows = others.map(([n, isLinked], i): PriorRow => ({ id: `other-${i}`, name: n, ...(isLinked ? voice : {}) }));
    const current: PriorRow[] = [{ id: 'newt', name, ...over }, ...rows, ...(outside ? [{ id: 'outside', name: outside, ...voice }] : [])];
    return overlay({
      current,
      ledger: Object.fromEntries(current.map((r) => [r.id, { state: 'added-once' as const }])),
      plan: planOf(nw('n1', 'newt'), nw('n2', 'newt')),
      roster: [{ id: 'n1', name: 'Newt Arden', ...voice }],
      analysed: [{ id: 'newt', name }, ...rows].map((r) => ({ id: r.id, name: r.name as string, into: 'newt' })),
    }).characters[0] as Record<string, unknown>;
  };
  const NAMES = [['Newt', 'Newt Arden'], ['Newt Arden', 'Newt']];
  const PICKS = [{ ttsEngine: 'kokoro' }, { voiceStyle: 'gruff' }, { voiceState: 'locked' }];

  it.each(NAMES.flatMap(([a, b]) => PICKS.map((over) => [a, over, b] as const)))(
    '#6889: %s with %j takes nothing from %s, who may be somebody else',
    (a, over, b) => {
      const out = named(over, a, [[b, true]]);
      expect(out).toMatchObject(over);
      for (const k of ['matchedFrom', 'voiceId', 'overrideTtsVoices']) expect(out).not.toHaveProperty(k);
    },
  );

  it.each(NAMES)('#6853: %s with a new colour still takes link and voice from %s', (a, b) => {
    expect(named({ color: 'eliza', voiceState: 'tuned' }, a, [[b, true]])).toMatchObject({ ...voice, color: 'eliza' });
  });

  it('#6889: of several merged entries, the one that holds the link decides', () => {
    const lock = { voiceState: 'locked' };
    expect(named(lock, 'Newt', [['Newt', false], ['Newt Arden', true]])).not.toHaveProperty('matchedFrom');
    expect(named(lock, 'Newt', [['Newt Arden', false], ['Newt', true]])).toMatchObject({ ...voice, ...lock });
    expect(named(lock, 'Newt', [['Newt Arden', true], ['Newt', true]])).toMatchObject({ ...voice, ...lock });
    expect(named(lock, 'Newt', [['Newt Arden', true]], 'Newt')).not.toHaveProperty('matchedFrom');
  });

  it.each([
    ['a voiceId', { voiceId: 'own' }],
    ['a voiceUuid', { voiceUuid: 'own' }],
    ['a voice slot', { overrideTtsVoices: { kokoro: { name: 'k' } } }],
    ['the book declined', { declinedVoiceFrom: ['b1'] }],
    ['the voice declined', { declinedVoiceUuids: ['u1'] }],
    ['a "not the same person" mark', { notLinkedTo: [{ bookId: 'b1', characterId: 'x' }] }],
  ])('#6853: an edited run row takes nothing when it holds %s', (_label, over) => {
    const out = overlay({
      current: [{ ...plain, ...over }, { ...donor, voiceUuid: 'u1' }],
      ledger: edited,
      plan: planOf(nw('n1', 'newt'), nw('n2', 'newt')),
      roster: [{ id: 'n1', name: 'Newt', ...voice, voiceUuid: 'u1' }],
    }).characters[0] as Record<string, unknown>;
    expect(out).not.toHaveProperty('matchedFrom');
    expect(out.overrideTtsVoices).toEqual((over as Record<string, unknown>).overrideTtsVoices);
    expect(out.voiceId).toBe((over as Record<string, unknown>).voiceId);
  });

  it.each([
    ['another voice', { overrideTtsVoices: { qwen: { name: 'other' } } }],
    ['a persona', { voiceStyle: 'gruff' }],
    ['another engine', { ttsEngine: 'kokoro' }],
    ['another voiceId', { voiceId: 'other' }],
    ['a voiceUuid', { voiceUuid: 'other' }],
    ['no link', { matchedFrom: undefined }],
  ])('#6853: nothing comes across when the linked row now holds %s', (_label, over) => {
    const out = merged(plain, { ...donor, ...over }, edited);
    expect(out).not.toHaveProperty('matchedFrom');
    expect(out).not.toHaveProperty('voiceId');
  });

  it('#6853: a row nothing was merged into still gets the voice of its own link filled', () => {
    const current = [plain];
    const out = overlay({
      current,
      ledger: { newt: { state: 'run-owned', fp: fp(plain) } },
      plan: planOf(nw('n1', 'newt')),
      roster: [{ id: 'n1', name: 'Newt', ...voice }],
    }).characters[0] as Record<string, unknown>;
    expect(out.voiceId).toBe('vx');
  });

  it('#6853: the narrator takes nothing', () => {
    const narrator: PriorRow = { id: 'narrator', name: 'Newt' };
    const out = overlay({
      current: [narrator, donor],
      ledger: Object.fromEntries([narrator, donor].map((r) => [r.id, { state: 'run-owned' as const, fp: fp(r) }])),
      plan: planOf(nw('n1', 'narrator')),
      roster: [{ id: 'n1', name: 'Newt', ...voice }],
    }).characters[0] as Record<string, unknown>;
    expect(out.matchedFrom).toBeUndefined();
  });

  it('a new row is added with its final id and a run-owned ledger entry', () => {
    const r = overlay({ current: [], plan: planOf(nw('z', 'z-n1')), roster: [{ id: 'z', name: 'Zed', lines: 1 }] });
    expect(r.characters).toHaveLength(1);
    expect(r.characters[0]).toMatchObject({ id: 'z-n1', name: 'Zed' });
    expect(r.ledger['z-n1']).toEqual({ state: 'run-owned', fp: fp(r.characters[0] as Record<string, unknown>) });
  });

  it('R29: a name join, a history join and a minted row all land on their plan-applied ids', () => {
    const current: PriorRow[] = [
      { id: 'anna', name: 'Anna Petrova', voice: 'va' },
      { id: 'boris', name: 'Boris', voice: 'vb' },
    ];
    const r = overlay({
      current,
      plan: planOf(join('a1', 'anna', 'name'), join('b-old', 'boris', 'history'), nw('z', 'z-n1')),
      roster: [
        { id: 'a1', name: 'Anna', lines: 2 },
        { id: 'b-old', name: 'Boris B', lines: 3 },
        { id: 'z', name: 'Zed', lines: 1 },
      ],
    });
    expect(r.collisions).toEqual([]);
    expect(r.characters.map((c) => c.id)).toEqual(['anna', 'boris', 'z-n1']);
    expect(r.characters[0]).toMatchObject({ voice: 'va', lines: 2 });
    expect(r.characters[1]).toMatchObject({ voice: 'vb', lines: 3 });
    expect(r.ledger['z-n1']?.state).toBe('run-owned');
  });

  it('persist mode: a roster id with no decision throws an invariant error naming the id', () => {
    expect(() =>
      overlay({ current: [{ id: 'a', name: 'A' }], plan: planOf(), roster: [{ id: 'orphan-id', name: 'O' }], mode: 'persist' }),
    ).toThrow(/orphan-id/);
  });

  it('a roster id with no decision is skipped in snapshot mode', () => {
    const r = overlay({ current: [{ id: 'a', name: 'A' }], plan: planOf(), roster: [{ id: 'mystery', name: 'M' }] });
    expect(r.characters.map((c) => c.id)).toEqual(['a']);
  });

  it('A20: a target gone with no history stays gone and is reported', () => {
    const r = overlay({
      current: [{ id: 'a', name: 'A' }], plan: planOf(join('g', 'gone')), roster: [{ id: 'g', name: 'Gone', lines: 2 }],
      resolve: (id) => (id === 'a' ? id : null), historyStatus: 'absent',
    });
    expect(r.deletedTargets).toEqual(['gone']);
    expect(r.unresolved).toEqual([]);
    expect(r.characters.map((c) => c.id)).toEqual(['a']);
  });

  it('F8: with degraded history a gone target is unresolved', () => {
    const r = overlay({
      current: [{ id: 'a', name: 'A' }], plan: planOf(join('g', 'gone')), roster: [{ id: 'g', name: 'Gone' }],
      resolve: () => null, historyStatus: 'degraded',
    });
    expect(r.unresolved).toEqual(['gone']);
    expect(r.deletedTargets).toEqual([]);
    expect(r.characters.map((c) => c.id)).toEqual(['a']);
  });

  it('a target merged away resolves to its survivor', () => {
    const current: PriorRow[] = [{ id: 'surv', name: 'Survivor', voice: 'sv' }];
    const r = overlay({
      current, plan: planOf(join('g', 'merged')), roster: [{ id: 'g', name: 'Merged', lines: 3 }],
      resolve: (id) => (id === 'merged' ? 'surv' : id),
    });
    expect(r.characters).toHaveLength(1);
    expect(r.characters[0]).toMatchObject({ id: 'surv', voice: 'sv', lines: 3, aliases: ['Merged'] });
    expect(r.deletedTargets).toEqual([]);
  });

  it('item 3: a run-added row gone with no history is reported and rerouted', () => {
    const ledger: RunAddedLedger = { newt: { state: 'run-owned', fp: 'x' } };
    const r = overlay({
      current: [{ id: 'a', name: 'A' }], ledger, plan: planOf(nw('n1', 'newt')),
      roster: [{ id: 'n1', name: 'Newt', lines: 2 }], resolve: (id) => (id === 'a' ? id : null), historyStatus: 'absent',
    });
    expect(r.deletedTargets).toEqual(['newt']);
    const sentences = rerouteDeletedTargets([{ characterId: 'newt' }, { characterId: 'a' }], new Set(r.deletedTargets));
    expect(sentences.map((s) => s.characterId)).toEqual(['narrator', 'a']);
  });

  it('rerouteDeletedTargets sets priorCharacterId', () => {
    const out = rerouteDeletedTargets([{ characterId: 'gone' }], new Set(['gone']));
    expect(out[0]).toEqual({ characterId: 'narrator', priorCharacterId: 'gone' });
  });

  it('rerouteDeletedTargets sends a deleted target to the book\'s own narrator id', () => {
    const out = rerouteDeletedTargets([{ characterId: 'gone' }], new Set(['gone']), 'char-narrator');
    expect(out[0]).toEqual({ characterId: 'char-narrator', priorCharacterId: 'gone' });
  });

  it('item 12: a new id live on disk but not in the ledger is reported as a collision', () => {
    const current: PriorRow[] = [{ id: 'wren', name: 'Wren', voice: 'live' }];
    const r = overlay({ current, plan: planOf(nw('wren', 'wren')), roster: [{ id: 'wren', name: 'Other Wren', lines: 1 }] });
    expect(r.collisions).toEqual(['wren']);
    expect(r.characters).toEqual(current);
  });

  it('R2: a new id live on disk that another job ledger knows is overlaid, not a collision', () => {
    const current: PriorRow[] = [{ id: 'dina', name: 'Dina' }];
    const r = overlay({
      current, plan: planOf(nw('dina')), roster: [{ id: 'dina', name: 'Dina', lines: 3 }], knownRunIds: ['dina'],
    });
    expect(r.collisions).toEqual([]);
    expect(r.characters).toEqual([expect.objectContaining({ id: 'dina', lines: 3 })]);
    expect(r.ledger).toEqual({});
  });

  it('R2: a known run row absent from disk is gone, never re-added', () => {
    const r = overlay({
      current: [{ id: 'a', name: 'A' }], plan: planOf(nw('dina')), roster: [{ id: 'dina', name: 'Dina', lines: 3 }],
      knownRunIds: ['dina'],
    });
    expect(r.characters.map((c) => c.id)).toEqual(['a']);
    expect(r.deletedTargets).toEqual(['dina']);
  });

  it('F3: a new row persists only cross-book inherited declines', () => {
    const d = nw('z', 'z', {
      inheritedDeclines: ['p1', { characterId: 'p2' }, { bookId: BOOK, characterId: 'p3' }, { bookId: 'b9', characterId: 'q' }],
    });
    const r = overlay({ current: [], plan: planOf(d), roster: [{ id: 'z', name: 'Zed' }] });
    expect(r.characters[0]).toMatchObject({ notLinkedTo: [{ bookId: 'b9', characterId: 'q' }] });
  });

  it("#4988: the overlay stamps origin 'inherited' on the declines it copies onto a re-minted row", () => {
    const d = nw('z', 'z-2', { inheritedDeclines: [{ bookId: 'b9', characterId: 'q' }] });
    const r = overlay({ current: [{ id: 'z', name: 'Zed' }], plan: planOf(d), roster: [{ id: 'z', name: 'Zed' }] });
    expect((r.characters.find((c) => c.id === 'z-2') as PriorRow).notLinkedTo).toEqual([
      { bookId: 'b9', characterId: 'q', origin: 'inherited' },
    ]);
  });

  it("#4988: a fresh row keeps its own 'user' origin, and a copy is stamped inherited whatever the candidate recorded", () => {
    const own = { bookId: 'b9', characterId: 'q', origin: 'user' };
    const d = nw('z', 'z-2', { inheritedDeclines: [{ bookId: 'b8', characterId: 'x', origin: 'user' }] });
    const r = overlay({
      current: [{ id: 'z', name: 'Zed' }],
      plan: planOf(d),
      roster: [{ id: 'z', name: 'Zed', notLinkedTo: [own] }],
    });
    expect((r.characters.find((c) => c.id === 'z-2') as PriorRow).notLinkedTo).toEqual([
      own,
      { bookId: 'b8', characterId: 'x', origin: 'inherited' },
    ]);
  });

  it("#4988: a narrator added at persist keeps its prior row's own mark unstamped", () => {
    const own = { bookId: 'b9', characterId: 'q' };
    const r = overlayPlanOntoCast({ hasAudio: () => false,
      current: [], roster: [{ id: 'narrator', name: 'Narrator', notLinkedTo: [own] }],
      plan: planOf(join('narrator', 'narrator')), resolve: () => null, historyStatus: 'ok', ledger: {},
      currentBookId: BOOK, mode: 'persist',
    });
    expect((r.characters[0] as PriorRow).notLinkedTo).toEqual([own]);
  });

  it('item 11: a bucket id joins a prior bucket row and keeps its name', () => {
    const current: PriorRow[] = [{ id: 'minor-male', name: 'Minor Male Voices', voice: 'bv' }];
    const r = overlay({
      current, plan: planOf(join('minor-male', 'minor-male')),
      roster: [{ id: 'minor-male', name: 'Minor Characters (Male)', lines: 9 }],
    });
    expect(r.characters[0]).toMatchObject({ id: 'minor-male', name: 'Minor Male Voices', voice: 'bv', lines: 9 });
  });
});

describe('overlayPlanOntoCast ledger (invariant 6)', () => {
  const rosterOf = (extra: Record<string, unknown> = {}): Row[] => [{ id: 'n1', name: 'Newt', lines: 1, ...extra }];

  it('A19: a fold-dropped run-owned row whose disk fingerprint still matches is removed; one given a voice on disk is kept', () => {
    const plain: PriorRow = { id: 'fold', name: 'Fold' };
    const voiced: PriorRow = { id: 'keep', name: 'Keep' };
    const ledger: RunAddedLedger = {
      fold: { state: 'run-owned', fp: fp(plain) },
      keep: { state: 'run-owned', fp: fp(voiced) },
    };
    const r = overlay({ current: [plain, { ...voiced, voice: 'user-given' }], ledger, plan: planOf(), roster: [], mode: 'persist' });
    expect(r.characters.map((c) => c.id)).toEqual(['keep']);
    expect(r.droppedRunAdded).toEqual(['fold']);
    expect(r.ledger.fold).toBeUndefined();
    expect(r.ledger.keep).toEqual({ state: 'added-once' });
  });

  it('a run-owned row the final roster lacks is kept in snapshot mode', () => {
    const row: PriorRow = { id: 'fold', name: 'Fold' };
    const r = overlay({ current: [row], ledger: { fold: { state: 'run-owned', fp: fp(row) } }, plan: planOf(), roster: [] });
    expect(r.characters).toEqual([row]);
    expect(r.droppedRunAdded).toEqual([]);
  });

  it("F2: the job's own rewrite of colour, aliases or a linker stamp between two writes does not convert a row", () => {
    const first = overlay({ current: [], plan: planOf(nw('n1', 'newt')), roster: rosterOf() });
    // Second write: the overlay itself changes the row's aliases (analyzer name union).
    const second = overlay({
      current: first.characters as PriorRow[], ledger: first.ledger, plan: planOf(nw('n1', 'newt')),
      roster: rosterOf({ name: 'Newton', color: '#abc' }),
    });
    expect(second.characters[0]).toMatchObject({ aliases: ['Newton'], color: '#abc' });
    expect(second.ledger.newt).toEqual({ state: 'run-owned', fp: fp(second.characters[0] as Record<string, unknown>) });
    // Third write: disk is exactly the second write, so it must still read as the job's own.
    const third = overlay({
      current: second.characters as PriorRow[], ledger: second.ledger, plan: planOf(nw('n1', 'newt')), roster: rosterOf(),
    });
    expect(third.ledger.newt.state).toBe('run-owned');
  });

  it('F2: a user-owned field changed on disk between two job writes converts the row to added-once, and it stays added-once', () => {
    const first = overlay({ current: [], plan: planOf(nw('n1', 'newt')), roster: rosterOf() });
    const edited = { ...(first.characters[0] as PriorRow), voice: 'user-given' };
    const second = overlay({ current: [edited], ledger: first.ledger, plan: planOf(nw('n1', 'newt')), roster: rosterOf() });
    expect(second.ledger.newt).toEqual({ state: 'added-once' });
    const third = overlay({ current: second.characters as PriorRow[], ledger: second.ledger, plan: planOf(nw('n1', 'newt')), roster: rosterOf() });
    expect(third.ledger.newt).toEqual({ state: 'added-once' });
    const persisted = overlay({ current: third.characters as PriorRow[], ledger: third.ledger, plan: planOf(), roster: [], mode: 'persist' });
    expect(persisted.characters.map((c) => c.id)).toEqual(['newt']);
  });

  it('F2: a ledger row absent from cast.json is not re-added', () => {
    const ledger: RunAddedLedger = { newt: { state: 'run-owned', fp: 'x' } };
    const r = overlay({
      current: [], ledger, plan: planOf(nw('n1', 'newt')), roster: rosterOf(),
      resolve: () => null, historyStatus: 'absent',
    });
    expect(r.characters).toEqual([]);
    expect(r.deletedTargets).toEqual(['newt']);
    // Item 4: a gone run-owned row becomes added-once, so clearing the ledger can never let it be re-added.
    expect(r.ledger.newt).toEqual({ state: 'added-once' });
  });

  it('item 4: a degraded-history gone run-owned row also becomes added-once', () => {
    const ledger: RunAddedLedger = { newt: { state: 'run-owned', fp: 'x' } };
    const r = overlay({
      current: [], ledger, plan: planOf(nw('n1', 'newt')), roster: rosterOf(), resolve: () => null, historyStatus: 'degraded',
    });
    expect(r.unresolved).toEqual(['newt']);
    expect(r.ledger.newt).toEqual({ state: 'added-once' });
  });

  it('a ledger row marked added-once and absent from current is not re-added', () => {
    const ledger: RunAddedLedger = { newt: { state: 'added-once' } };
    const r = overlay({ current: [], ledger, plan: planOf(nw('n1', 'newt')), roster: rosterOf(), resolve: () => null });
    expect(r.characters).toEqual([]);
    expect(r.deletedTargets).toEqual(['newt']);
  });
});

/* R53 (PR #4103 pass 4): the overlay has no bucket rule of its own. A bucket merge records
   nothing, and the resolver the persist hands in never follows a legacy bucket key
   (`followableHistory`), so a gone bucket resolves to nothing. The pass-3 units that fed
   it a bucket -> survivor resolution tested an input that can no longer occur; they are
   replaced by the `followableHistory` units (cast-id-history.test.ts) and the route test
   "M-a: a live legacy-era bucket merged mid-run" (analysis.single-matcher.test.ts). */
describe('overlayPlanOntoCast: a gone run row (R4)', () => {
  const vane: PriorRow = { id: 'lord-vane', name: 'Lord Vane', aliases: ['Unknown male'], lines: 5 };
  const bucket: Row = { id: 'unknown-male', name: 'Unknown male', lines: 4, scenes: 2 };

  it('a run-row bucket the user deleted (no survivor) stays gone (R4)', () => {
    const r = overlay({
      current: [vane], roster: [bucket], plan: planOf(nw('unknown-male')),
      ledger: { 'unknown-male': { state: 'added-once' } }, resolve: (id) => (id === 'lord-vane' ? id : null), mode: 'persist',
    });
    expect(r.characters.map((c) => c.id)).toEqual(['lord-vane']);
    expect(r.deletedTargets).toEqual(['unknown-male']);
  });

  it('a non-bucket run row merged away still lands on its survivor', () => {
    const r = overlay({
      current: [vane], roster: [{ id: 'boris', name: 'Boris', lines: 1 }], plan: planOf(nw('boris')),
      ledger: { boris: { state: 'added-once' } }, resolve: (id) => (id === 'boris' || id === 'lord-vane' ? 'lord-vane' : null), mode: 'persist',
    });
    expect(r.characters.map((c) => c.id)).toEqual(['lord-vane']);
    expect(r.characters[0]).toMatchObject({ lines: 1, aliases: expect.arrayContaining(['Boris']) });
  });
});

describe('overlayPlanOntoCast: the narrator is exempt from rule 13 at persist (#4100)', () => {
  const narr: Row = { id: 'narrator', name: 'Narrator', lines: 3, voiceStyle: 'folk' };
  const wren: PriorRow = { id: 'w2', name: 'Wren' };
  const none = (): string | null => null;

  it('U1 joined, gone: the narrator row is re-added, never gone', () => {
    const r = overlay({ current: [wren], roster: [narr], plan: planOf(join('narrator', 'narrator')), resolve: none, mode: 'persist' });
    expect(r.characters.map((c) => c.id)).toEqual(['w2', 'narrator']);
    const row = r.characters[1];
    expect(row).toEqual({ id: 'narrator', name: 'Narrator', lines: 3, scenes: 0, voiceStyle: 'folk' });
    expect(r.deletedTargets).toEqual([]);
    expect(r.unresolved).toEqual([]);
    expect(r.ledger.narrator).toEqual({ state: 'run-owned', fp: fp(row) });
  });

  it('U2 char-narrator: the added row keeps the join priorId', () => {
    const r = overlay({ current: [wren], roster: [narr], plan: planOf(join('narrator', 'char-narrator', 'narrator')), resolve: none, mode: 'persist' });
    expect(r.characters.map((c) => c.id)).toEqual(['w2', 'char-narrator']);
  });

  it('U3 run-added, gone: re-added and ledgered run-owned', () => {
    for (const ledger of [{ narrator: { state: 'added-once' } }, { narrator: { state: 'run-owned', fp: 'x' } }] as RunAddedLedger[]) {
      const r = overlay({ current: [wren], roster: [narr], plan: planOf(nw('narrator')), ledger, resolve: none, mode: 'persist' });
      expect(r.characters.map((c) => c.id)).toEqual(['w2', 'narrator']);
      expect(r.deletedTargets).toEqual([]);
      expect(r.ledger.narrator?.state).toBe('run-owned');
    }
  });

  it('U4 degraded history: re-added and never unresolved', () => {
    const r = overlay({ current: [wren], roster: [narr], plan: planOf(join('narrator', 'narrator')), resolve: none, historyStatus: 'degraded', mode: 'persist' });
    expect(r.characters.map((c) => c.id)).toEqual(['w2', 'narrator']);
    expect(r.unresolved).toEqual([]);
  });

  it('U5 another narrator row exists: the group lands on it, no second row', () => {
    const r = overlay({
      current: [{ id: 'char-narrator', name: 'Teller', voice: 'nv' }], roster: [narr],
      plan: planOf(join('narrator', 'narrator')), resolve: none, mode: 'persist',
    });
    expect(r.characters.map((c) => c.id)).toEqual(['char-narrator']);
    expect(r.characters[0]).toMatchObject({ name: 'Teller', voice: 'nv', lines: 3 });
    expect(r.deletedTargets).toEqual([]);
  });

  it('U6 snapshot mode is unchanged: the narrator still goes gone', () => {
    const r = overlay({ current: [wren], roster: [narr], plan: planOf(join('narrator', 'narrator')), resolve: none, mode: 'snapshot' });
    expect(r.characters.map((c) => c.id)).toEqual(['w2']);
    expect(r.deletedTargets).toEqual(['narrator']);
  });

  it('U7 rule 13 is intact for non-narrator rows', () => {
    const r = overlay({
      current: [{ id: 'narrator', name: 'Narrator' }], roster: [narr, { id: 'bob', name: 'Bob', lines: 1 }],
      plan: planOf(join('narrator', 'narrator'), join('bob', 'bob')), resolve: (id) => (id === 'bob' ? null : id), mode: 'persist',
    });
    expect(r.deletedTargets).toEqual(['bob']);
    expect(r.characters.map((c) => c.id)).toEqual(['narrator']);
  });
});

describe('retargetPlanForMerge', () => {
  it("item 12: retargetPlanForMerge copies the target's new decision", () => {
    const plan = planOf(nw('s', 's-n1', { suggest: ['q'] }), nw('t', 't-n1', { suggest: ['p'], inheritedDeclines: [{ bookId: 'b9', characterId: 'x' }] }), join('j', 'prior'));
    const out = retargetPlanForMerge(plan, 's-n1', 't-n1');
    expect(out.decisions.s).toEqual({ ...plan.decisions.t, rawId: 's' });
    expect(out.decisions.t).toEqual(plan.decisions.t);
    expect(out.decisions.j).toEqual(plan.decisions.j);
    expect(plan.decisions.s).toMatchObject({ id: 's-n1' });
  });

  it("otherwise writes join(target, 'merge') for every decision on the source", () => {
    const plan = planOf(join('a', 'src'), nw('b', 'src'));
    const out = retargetPlanForMerge(plan, 'src', 'prior-t');
    expect(out.decisions.a).toEqual({ kind: 'join', rawId: 'a', priorId: 'prior-t', tier: 'merge' });
    expect(out.decisions.b).toEqual({ kind: 'join', rawId: 'b', priorId: 'prior-t', tier: 'merge' });
  });
});

describe('planConstraintsFor', () => {
  const prior: PriorRow[] = [
    { id: 'p1', name: 'P1', notLinkedTo: ['p2', { bookId: 'b9', characterId: 'far' }, { bookId: BOOK, characterId: 'p4' }] },
    { id: 'p2', name: 'P2' },
  ];
  /** R29: constraints are computed over the plan-applied roster. */
  const constraintsOf = (roster: Row[], plan: MatchPlan, pri: PriorRow[], hist = history()) =>
    planConstraintsFor({
      roster: applyMatchPlan(roster, plan, pri).characters, plan, prior: pri, history: hist, currentBookId: BOOK,
    });
  const declinedOf = (c: ReturnType<typeof constraintsOf>, id: string): readonly string[] =>
    (c.planned.get(id) as { declinedIds: readonly string[] }).declinedIds;

  it("item 1: planConstraintsFor lists a candidate's same-book declines", () => {
    const plan = planOf(nw('a', 'a', { suggest: ['p1'] }), join('j', 'p2', 'name'));
    const c = constraintsOf([{ id: 'a', name: 'A' }, { id: 'j', name: 'Jay' }], plan, prior);
    const info = c.planned.get('a');
    expect(info).toMatchObject({ kind: 'new', candidates: ['p1'] });
    expect(declinedOf(c, 'a')).toEqual(['p2', 'p4']);
    expect(c.planned.get('p2')).toEqual({ kind: 'join', priorId: 'p2' });
    expect(c.currentBookId).toBe(BOOK);
  });

  it('#6853: a new row carries its candidates\' declined voices', () => {
    const pri: PriorRow[] = [{ id: 'p1', name: 'P1', declinedVoiceFrom: ['b9'], declinedVoiceUuids: ['u9'] }];
    const plan = planOf(nw('a', 'a', { suggest: ['p1'] }));
    const c = constraintsOf([{ id: 'a', name: 'A' }], plan, pri);
    expect(c.planned.get('a')).toMatchObject({ declinedVoiceFrom: ['b9'], declinedVoiceUuids: ['u9'] });
  });

  it('R29: constraints are keyed by the output id - a name join, a history join and a minted row', () => {
    const plan = planOf(join('f1', 'p2', 'name'), join('f2', 'p1', 'history'), nw('z', 'z-n1', { suggest: ['p1'] }));
    const c = constraintsOf(
      [{ id: 'f1', name: 'One' }, { id: 'f2', name: 'Two' }, { id: 'z', name: 'Zed' }], plan, prior,
    );
    expect([...c.planned.keys()].sort()).toEqual(['p1', 'p2', 'z-n1']);
    expect(c.planned.get('p2')).toEqual({ kind: 'join', priorId: 'p2' });
    expect(c.planned.get('p1')).toEqual({ kind: 'join', priorId: 'p1' });
    expect(c.planned.get('z-n1')).toMatchObject({ kind: 'new', minted: true, candidates: ['p1'] });
  });

  it('R29: decisions sharing an output id union their candidates, declines and raw-id declines', () => {
    const plan = planOf(
      nw('n1', 'newt', { suggest: ['p1'], inheritedDeclines: [{ bookId: 'b8', characterId: 'x' }] }),
      nw('n2', 'newt', { suggest: ['p2'], inheritedDeclines: [{ bookId: 'b9', characterId: 'y' }] }),
    );
    const c = constraintsOf([{ id: 'n1', name: 'Newt' }, { id: 'n2', name: 'Newton' }], plan, prior, history({
      notSamePerson: [{ a: 'n2', b: 'zz', at: 't' }],
    }));
    expect([...c.planned.keys()]).toEqual(['newt']);
    const info = c.planned.get('newt') as unknown as { candidates: string[]; inheritedDeclines: unknown[] };
    expect([...info.candidates].sort()).toEqual(['p1', 'p2']);
    expect(info.inheritedDeclines).toEqual([{ bookId: 'b8', characterId: 'x' }, { bookId: 'b9', characterId: 'y' }]);
    expect([...declinedOf(c, 'newt')]).toEqual(expect.arrayContaining(['p2', 'p4', 'p1', 'zz']));
  });

  it('a decline written on the other side, and a notSamePerson record, count too', () => {
    const plan = planOf(nw('a', 'a-n1', { suggest: ['p2'] }), nw('b', 'b', { suggest: [] }));
    const c = constraintsOf([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], plan, prior, history({
      notSamePerson: [{ a: 'b', b: 'zz', at: 't' }],
    }));
    expect(declinedOf(c, 'a-n1')).toEqual(['p1']);
    expect(declinedOf(c, 'b')).toEqual(['zz']);
  });

  it('item 1 round trip: minted and name-joined rows are refused or kept by the dedup through the producer keys', () => {
    // Two minted `new` rows whose candidates hold a notSamePerson record stay separate; a name-joined row
    // keeps its prior id. All three share one display name, so only the constraints keep them apart.
    const pri: PriorRow[] = [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }, { id: 'ann', name: 'Ann Lee' }];
    const roster: Row[] = [
      { id: 'f0', name: 'Ann Lee' },
      { id: 'ann', name: 'Ann Lee' },
      { id: 'ann2', name: 'Ann Lee' },
    ];
    const plan = planOf(join('f0', 'ann', 'name'), nw('ann', 'ann-n1', { suggest: ['p1'] }), nw('ann2', 'ann2-n1', { suggest: ['p2'] }));
    const applied = applyMatchPlan(roster, plan, pri).characters;
    const constraints = planConstraintsFor({
      roster: applied, plan, prior: pri,
      history: history({ notSamePerson: [{ a: 'p1', b: 'p2', at: 't' }] }), currentBookId: BOOK,
    });
    const run = (c: typeof constraints) =>
      dedupeRosterByName(applied as unknown as CharacterOutput[], [], { constraints: c }).characters.map((x) => x.id);
    expect(applied.map((x) => x.id)).toEqual(['ann', 'ann-n1', 'ann2-n1']);
    expect(run(constraints)).toEqual(['ann', 'ann-n1', 'ann2-n1']);
    // Control: with declinedIds emptied the two new rows still refuse the joined one but merge together.
    const emptied = {
      ...constraints,
      planned: new Map([...constraints.planned].map(([k, v]) => [k, v.kind === 'new' ? { ...v, declinedIds: [] } : v])),
    };
    expect(run(emptied)).toEqual(['ann', 'ann-n1']);
  });
});
