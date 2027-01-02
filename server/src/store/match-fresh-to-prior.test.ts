import { describe, it, expect } from 'vitest';
import { matchFreshToPrior, extendPlan, buildReservedIds, mintId } from './match-fresh-to-prior.js';
import { pairKey } from './cast-merge-suggestions.js';
import { applyMatchPlan } from './plan-overlay.js';
import type {
  FreshRow,
  MatchDecision,
  MatchHistory,
  MatchInput,
  MatchPlan,
  PriorRow,
  StoredSuggestion,
} from './reanalysis-types.js';

const OK: MatchHistory = {
  status: 'ok',
  supersededBy: {},
  supersededByKind: {},
  displaced: {},
  notSamePerson: [],
};
const hist = (h: Partial<MatchHistory> = {}): MatchHistory => ({ ...OK, ...h });
const p = (id: string, name: string, extra: Record<string, unknown> = {}): PriorRow => ({ id, name, ...extra });
const f = (id: string, name: string, aliases?: string[]): FreshRow => ({ id, name, ...(aliases ? { aliases } : {}) });

function plan(
  fresh: FreshRow[],
  prior: PriorRow[],
  o: {
    history?: MatchHistory;
    openSuggestions?: StoredSuggestion[];
    runToken?: string;
    currentBookId?: string;
    reserved?: string[];
  } = {},
): MatchPlan {
  const history = o.history ?? OK;
  const reservedIds = buildReservedIds({ prior, history });
  for (const r of fresh) reservedIds.add(r.id); // R6: the caller reserves every raw id of the run
  for (const r of o.reserved ?? []) reservedIds.add(r);
  const input: MatchInput = {
    fresh,
    prior,
    history,
    openSuggestions: o.openSuggestions ?? [],
    reservedIds,
    runToken: o.runToken ?? 'tok1',
    // An explicit `currentBookId: undefined` reaches the matcher (a legacy book with no id).
    currentBookId: 'currentBookId' in o ? o.currentBookId : 'book-1',
  };
  return matchFreshToPrior(input);
}

const join = (d: MatchDecision | undefined) => {
  expect(d?.kind).toBe('join');
  return d as Extract<MatchDecision, { kind: 'join' }>;
};
const fresh_ = (d: MatchDecision | undefined) => {
  expect(d?.kind).toBe('new');
  return d as Extract<MatchDecision, { kind: 'new' }>;
};

describe('matchFreshToPrior', () => {
  it('A1: a single surname-tolerant candidate joins and keeps the prior id', () => {
    const pl = plan([f('brann-weir', 'Brann Weir')], [p('brann', 'Brann', { voiceId: 'v1' })]);
    const d = join(pl.decisions['brann-weir']);
    expect(d.priorId).toBe('brann');
    expect(d.tier).toBe('surname');
  });

  describe('A2: each #4033 twin roster keeps both twins', () => {
    const twins = [p('wren-a', 'Wren', { notLinkedTo: ['wren-b'] }), p('wren-b', 'Wren', { notLinkedTo: ['wren-a'] })];
    const rosters: Array<[string, string]> = [
      ['wren-a', 'wren-9'],
      ['wren-9', 'wren-a'],
      ['wren-a', 'wren-b'],
    ];
    for (const [x, y] of rosters) {
      it(`${x} + ${y}`, () => {
        const pl = plan([f(x, 'Wren'), f(y, 'Wren')], twins);
        for (const raw of [x, y]) {
          const d = pl.decisions[raw];
          if (raw === 'wren-a' || raw === 'wren-b') expect(join(d).priorId).toBe(raw);
          else {
            const n = fresh_(d);
            expect(n.suggest).toEqual(['wren-a', 'wren-b']);
            expect(n.id).toBe(raw);
          }
        }
      });
    }
    it('wren-2 + wren-7', () => {
      const pl = plan(
        [f('wren-2', 'Wren'), f('wren-7', 'Wren')],
        [p('wren-2', 'Wren', { notLinkedTo: ['wren-7'] }), p('wren-7', 'Wren', { notLinkedTo: ['wren-2'] })],
      );
      expect(join(pl.decisions['wren-2']).priorId).toBe('wren-2');
      expect(join(pl.decisions['wren-7']).priorId).toBe('wren-7');
    });
    it('wren + wren-2', () => {
      const pl = plan(
        [f('wren', 'Wren'), f('wren-2', 'Wren')],
        [p('wren', 'Wren', { notLinkedTo: ['wren-2'] }), p('wren-2', 'Wren', { notLinkedTo: ['wren'] })],
      );
      expect(join(pl.decisions['wren']).priorId).toBe('wren');
      expect(join(pl.decisions['wren-2']).priorId).toBe('wren-2');
    });
  });

  it('A4/N2: a merged-away id and a same-name row both join the survivor', () => {
    const pl = plan(
      [f('brann-weir', 'Brann Weir'), f('ow2', 'Old Weir')],
      [p('old-weir', 'Old Weir')],
      { history: hist({ supersededBy: { 'brann-weir': 'old-weir' }, supersededByKind: { 'brann-weir': 'user' } }) },
    );
    expect(join(pl.decisions['brann-weir'])).toMatchObject({ priorId: 'old-weir', tier: 'history' });
    expect(join(pl.decisions['ow2'])).toMatchObject({ priorId: 'old-weir', tier: 'name' });
    expect(Object.values(pl.decisions).every((d) => d.kind === 'join')).toBe(true);
  });

  it('A5/P4-2: John Smith joins js; John becomes new with suggestions to js and jd', () => {
    const pl = plan(
      [f('x1', 'John Smith'), f('x2', 'John')],
      [p('js', 'John Smith'), p('jd', 'John Doe')],
    );
    expect(join(pl.decisions['x1']).priorId).toBe('js');
    expect(fresh_(pl.decisions['x2']).suggest).toEqual(['jd', 'js']);
  });

  it('A6: one voiced and one unvoiced T3 candidate give a suggestion', () => {
    const pl = plan(
      [f('x', 'Anna')],
      [p('a1', 'Anna Kay', { voiceId: 'v' }), p('a2', 'Anna Lee')],
    );
    expect(fresh_(pl.decisions['x']).suggest).toEqual(['a1', 'a2']);
  });

  it("A7: a new row inherits its candidates' cross-book declines only", () => {
    const pl = plan(
      [f('x', 'Anna')],
      [
        p('a1', 'Anna Kay', { notLinkedTo: [{ bookId: 'book-0', characterId: 'z1' }, { bookId: 'book-1', characterId: 'a2' }] }),
        p('a2', 'Anna Lee', { notLinkedTo: [{ bookId: 'book-0', characterId: 'z2' }, 'a1', { characterId: 'a1' }] }),
      ],
    );
    expect(fresh_(pl.decisions['x']).inheritedDeclines).toEqual([
      { bookId: 'book-0', characterId: 'z1' },
      { bookId: 'book-0', characterId: 'z2' },
    ]);
  });

  it('A7, no currentBookId: no tagged decline can be shown same-book, so every one is inherited', () => {
    const pl = plan(
      [f('x', 'Anna')],
      [
        p('a1', 'Anna Kay', { notLinkedTo: [{ bookId: 'book-0', characterId: 'z1' }, { bookId: 'book-1', characterId: 'a2' }] }),
        p('a2', 'Anna Lee', { notLinkedTo: ['a1', { characterId: 'a1' }] }),
      ],
      { currentBookId: undefined },
    );
    expect(fresh_(pl.decisions['x']).inheritedDeclines).toEqual([
      { bookId: 'book-0', characterId: 'z1' },
      { bookId: 'book-1', characterId: 'a2' },
    ]);
  });

  it('A10: rule 3 holds, a merged-away id joins its survivor even when its name matches another row (no displaced)', () => {
    const pl = plan(
      [f('gone', 'Mira')],
      [p('keep', 'Keeper'), p('mira', 'Mira')],
      { history: hist({ supersededBy: { gone: 'keep' } }) }, // untagged entry reads as user
    );
    expect(join(pl.decisions['gone'])).toMatchObject({ priorId: 'keep', tier: 'history' });
  });

  it('A15: a forced-new row mints an id that is no live, superseded, displaced or raw id', () => {
    const pl = plan(
      [f('wren', 'Wren'), f('wren-n1', 'Other'), f('wren-n2', 'Another')],
      [p('wren', 'Wren Ash'), p('wren-2', 'Wren')],
      { history: hist({ supersededBy: { 'wren-n3': 'wren-2' }, displaced: { 'wren-n4': 'wren-2' } }) },
    );
    const n = fresh_(pl.decisions['wren']);
    expect(n.minted).toBe(true);
    expect(n.suggest).toEqual(['wren', 'wren-2']);
    expect(['wren', 'wren-2', 'wren-n1', 'wren-n2', 'wren-n3', 'wren-n4']).not.toContain(n.id);
    expect(n.id).toBe('wren-n5');
  });

  it('A18: a fresh narrator joins the prior narrator-id row by role', () => {
    const pl = plan([f('narrator', 'Narrator')], [p('char-narrator', 'Narrator')]);
    expect(join(pl.decisions['narrator'])).toMatchObject({ priorId: 'char-narrator', tier: 'narrator' });
  });

  it('A18b: with two prior narrator-id rows the fresh narrator joins the one with the same id', () => {
    const pl = plan([f('narrator', 'Narrator')], [p('char-narrator', 'Narrator'), p('narrator', 'Narrator')]);
    expect(join(pl.decisions['narrator']).priorId).toBe('narrator');
  });

  describe('A21: provenance', () => {
    const prior = [p('survivor', 'Old Name'), p('other', 'Zed')];
    it('an untagged and a user entry are T1', () => {
      const pl = plan(
        [f('u1', 'Zed'), f('u2', 'Zed')],
        prior,
        { history: hist({ supersededBy: { u1: 'survivor', u2: 'survivor' }, supersededByKind: { u2: 'user' } }) },
      );
      expect(join(pl.decisions['u1']).priorId).toBe('survivor');
      expect(join(pl.decisions['u2']).priorId).toBe('survivor');
    });
    it('a heal entry is T1', () => {
      const pl = plan(
        [f('h', 'Zed')],
        prior,
        { history: hist({ supersededBy: { h: 'survivor' }, supersededByKind: { h: 'heal' } }) },
      );
      expect(join(pl.decisions['h']).priorId).toBe('survivor');
    });
    it('an analyzer entry is not T1: the name decides', () => {
      const pl = plan(
        [f('a', 'Zed')],
        prior,
        { history: hist({ supersededBy: { a: 'survivor' }, supersededByKind: { a: 'analyzer' } }) },
      );
      expect(join(pl.decisions['a'])).toMatchObject({ priorId: 'other', tier: 'name' });
    });
  });

  it('A3: degraded history mints <raw>-r<runToken>', () => {
    const pl = plan(
      [f('fresh-one', 'Nobody Known'), f('fresh-two', 'Anna')],
      [p('a1', 'Anna Kay'), p('a2', 'Anna Lee')],
      { history: hist({ status: 'degraded' }), runToken: 'abc' },
    );
    expect(fresh_(pl.decisions['fresh-one'])).toMatchObject({ id: 'fresh-one-rabc', minted: true });
    expect(fresh_(pl.decisions['fresh-two'])).toMatchObject({ id: 'fresh-two-rabc', minted: true });
  });

  it('A3: degraded history still joins by live id and name, but never by supersededBy', () => {
    const pl = plan(
      [f('a1', 'Anna Kay'), f('gone', 'Zed'), f('z', 'Zed')],
      [p('a1', 'Anna Kay'), p('zed', 'Zed')],
      { history: hist({ status: 'degraded', supersededBy: { gone: 'a1' } }) },
    );
    expect(join(pl.decisions['a1']).tier).toBe('id');
    expect(join(pl.decisions['gone'])).toMatchObject({ priorId: 'zed', tier: 'name' });
  });

  describe('A25a: total and deterministic', () => {
    const twins = [p('wren-a', 'Wren', { notLinkedTo: ['wren-b'] }), p('wren-b', 'Wren', { notLinkedTo: ['wren-a'] })];
    const merged = hist({ supersededBy: { 'brann-weir': 'old-weir' }, supersededByKind: { 'brann-weir': 'user' } });
    const fixtures: Array<[string, FreshRow[], PriorRow[], MatchHistory]> = [
      ['empty', [], [], OK],
      ['first analysis', [f('a', 'Anna'), f('b', 'Anna'), f('c', 'Cora')], [], hist({ status: 'absent' })],
      ['twins + wren-9', [f('wren-9', 'Wren'), f('wren-a', 'Wren')], twins, OK],
      ['twins + wren-b', [f('wren-a', 'Wren'), f('wren-b', 'Wren')], twins, OK],
      ['wren + wren-2', [f('wren', 'Wren'), f('wren-2', 'Wren')], [p('wren', 'Wren Ash'), p('wren-2', 'Wren')], OK],
      ['merged-away + same name', [f('brann-weir', 'Brann Weir'), f('ow2', 'Old Weir')], [p('old-weir', 'Old Weir')], merged],
      ['John', [f('x1', 'John Smith'), f('x2', 'John')], [p('js', 'John Smith'), p('jd', 'John Doe')], OK],
      ['narrator flip', [f('narrator', 'Narrator')], [p('char-narrator', 'Narrator')], OK],
      ['degraded', [f('a', 'Anna'), f('n', 'Nobody'), f('narrator', 'Narrator')], [p('a1', 'Anna Kay'), p('a2', 'Anna Lee')], hist({ status: 'degraded' })],
      ['displaced + superseded raws', [f('ghost', 'Ghost'), f('old', 'Old')], [p('keep', 'Keep')], hist({ displaced: { ghost: 'keep' }, supersededBy: { old: 'keep' }, supersededByKind: { old: 'analyzer' } })],
      ['junk rows', [f('wren-9', 'Wren'), f('', ''), f('weird', undefined as unknown as string), f('wren-9', 'Wren')], twins, OK],
    ];
    for (const [title, fresh, prior, history] of fixtures) {
      it(title, () => {
        const a = plan(fresh, prior, { history });
        const ids = [...new Set(fresh.map((r) => r.id).filter((id) => id !== ''))];
        expect(Object.keys(a.decisions).sort()).toEqual([...ids].sort());
        for (const d of Object.values(a.decisions)) expect(['join', 'new']).toContain(d.kind);
        expect(plan(fresh, prior, { history })).toEqual(a);
        expect(plan([...fresh].reverse(), prior, { history })).toEqual(a);
        const newIds = Object.values(a.decisions).flatMap((d) => (d.kind === 'new' ? [d.id] : []));
        expect(new Set(newIds).size).toBe(newIds.length);
        const live = new Set(prior.map((r) => r.id));
        for (const id of newIds) expect(live.has(id)).toBe(false);
      });
    }
  });

  it('a mixed user then analyzer chain is not T1: the analyzer hop stops it and the name decides', () => {
    const pl = plan([f('a', 'Zed')], [p('live', 'Old'), p('other', 'Zed')], {
      history: hist({
        supersededBy: { a: 'b', b: 'live' },
        supersededByKind: { a: 'user', b: 'analyzer' },
      }),
    });
    expect(join(pl.decisions['a'])).toMatchObject({ priorId: 'other', tier: 'name' });
  });

  describe('the narrator is never minted', () => {
    it('degraded history with no prior narrator row keeps the id', () => {
      const pl = plan([f('narrator', 'Narrator')], [p('a1', 'Anna')], { history: hist({ status: 'degraded' }) });
      expect(fresh_(pl.decisions['narrator'])).toMatchObject({ id: 'narrator', minted: false });
    });
    it('a superseded-to-dead-target or displaced narrator id keeps the id', () => {
      const pl = plan([f('narrator', 'Narrator')], [p('a1', 'Anna')], {
        history: hist({ supersededBy: { narrator: 'gone' } }),
      });
      expect(fresh_(pl.decisions['narrator'])).toMatchObject({ id: 'narrator', minted: false });
      const pl2 = plan([f('char-narrator', 'Narrator')], [p('a1', 'Anna')], {
        history: hist({ displaced: { 'char-narrator': 'a1' } }),
      });
      expect(fresh_(pl2.decisions['char-narrator'])).toMatchObject({ id: 'char-narrator', minted: false });
    });
  });

  it('item 13: a cross-book entry whose characterId equals a local id is kept', () => {
    const pl = plan(
      [f('x', 'Anna')],
      [p('a1', 'Anna Kay', { notLinkedTo: [{ bookId: 'book-0', characterId: 'a2' }] }), p('a2', 'Anna Lee')],
    );
    expect(fresh_(pl.decisions['x']).inheritedDeclines).toEqual([{ bookId: 'book-0', characterId: 'a2' }]);
  });

  it('rule 3 over a decline', () => {
    const pl = plan(
      [f('gone', 'Mira')],
      [p('keep', 'Keeper', { notLinkedTo: ['gone'] })],
      { history: hist({ supersededBy: { gone: 'keep' }, supersededByKind: { gone: 'user' } }) },
    );
    expect(join(pl.decisions['gone']).priorId).toBe('keep');
  });

  it('a decline drops a name candidate in either direction', () => {
    // prior declines the fresh raw id
    expect(
      fresh_(plan([f('x', 'Anna')], [p('a1', 'Anna', { notLinkedTo: ['x'] })]).decisions['x']).suggest,
    ).toEqual([]);
    // a notSamePerson record pairs them
    expect(
      fresh_(
        plan([f('x', 'Anna')], [p('a1', 'Anna')], {
          history: hist({ notSamePerson: [{ a: 'a1', b: 'x', at: 't' }] }),
        }).decisions['x'],
      ).suggest,
    ).toEqual([]);
    // a cross-book entry is not a decision about this book
    expect(
      join(
        plan([f('x', 'Anna')], [p('a1', 'Anna', { notLinkedTo: [{ bookId: 'book-0', characterId: 'x' }] })]).decisions['x'],
      ).priorId,
    ).toBe('a1');
  });

  it('F11: a first analysis keeps every raw id', () => {
    const pl = plan([f('a', 'Anna'), f('b', 'Anna'), f('c', 'Cora')], [], { history: hist({ status: 'absent' }) });
    for (const id of ['a', 'b', 'c']) {
      expect(fresh_(pl.decisions[id])).toMatchObject({ id, minted: false, suggest: [] });
    }
  });

  describe('open-question', () => {
    const sug = (newRow: string | undefined, candidate: string | undefined): StoredSuggestion => ({
      sourceId: 's', targetId: 't', a: 'a', b: 'b', reason: 'r', origin: 'plan', newRow, candidate,
    });
    it('a repeat ambiguous name joins the open-question row', () => {
      const rows = [p('q', 'Anna Kay'), p('a1', 'Anna Lee'), p('a2', 'Anna Fox')];
      const pl = plan([f('x', 'Anna')], rows, { openSuggestions: [sug('q', 'a1'), sug('q', 'a2')] });
      expect(join(pl.decisions['x'])).toMatchObject({ priorId: 'q', tier: 'open-question' });
    });
    it('without full coverage of the other candidates it stays a new row', () => {
      const rows = [p('q', 'Anna Kay'), p('a1', 'Anna Lee'), p('a2', 'Anna Fox')];
      const pl = plan([f('x', 'Anna')], rows, { openSuggestions: [sug('q', 'a1')] });
      expect(fresh_(pl.decisions['x']).suggest).toEqual(['a1', 'a2', 'q']);
    });
    it('a legacy suggestion never makes an open-question row', () => {
      const rows = [p('q', 'Anna Kay'), p('a1', 'Anna Lee')];
      const legacy = (sourceId: string, targetId: string): StoredSuggestion => ({
        // names the real rows but carries no newRow / candidate
        sourceId, targetId, a: targetId, b: sourceId, reason: 'r', origin: 'plan',
      });
      const pl = plan([f('x', 'Anna')], rows, { openSuggestions: [legacy('q', 'a1')] });
      expect(fresh_(pl.decisions['x']).suggest).toEqual(['a1', 'q']);
    });
  });

  it('id/name conflict: a live id whose name points at a different row is new, suggesting both', () => {
    const pl = plan([f('x', 'Wren')], [p('x', 'Zed'), p('y', 'Wren')]);
    const n = fresh_(pl.decisions['x']);
    expect(n.suggest).toEqual(['x', 'y']);
    expect(n.minted).toBe(true);
  });

  it('id/name conflict does not fire when the name matches the id row (name or alias)', () => {
    expect(join(plan([f('x', 'Wren')], [p('x', 'Wren'), p('y', 'Wren')]).decisions['x']).priorId).toBe('x');
    expect(
      join(plan([f('x', 'Wren')], [p('x', 'Zed', { aliases: ['Wren'] }), p('y', 'Wren')]).decisions['x']).priorId,
    ).toBe('x');
  });

  it('id/name conflict applies to T1-by-live-id only, never to a history join', () => {
    const pl = plan(
      [f('gone', 'Wren')],
      [p('keep', 'Zed'), p('y', 'Wren')],
      { history: hist({ supersededBy: { gone: 'keep' } }) },
    );
    expect(join(pl.decisions['gone']).priorId).toBe('keep');
  });

  it('catch-all and narrator rows are never name candidates', () => {
    const pl = plan(
      [f('x', 'Unknown Man'), f('y', 'Narrator Two')],
      [p('unknown-male', 'Unknown Man'), p('unknown-female', 'Unknown Man'), p('char-narrator', 'Narrator Two')],
    );
    expect(fresh_(pl.decisions['x']).suggest).toEqual([]);
    expect(fresh_(pl.decisions['y']).suggest).toEqual([]);
  });

  describe('R49: a fresh catch-all row joins only its own live id (PR #4103 pass 1 O1)', () => {
    const vane = p('lord-vane', 'Lord Vane', { voiceState: 'locked' });
    const merged = hist({ supersededBy: { 'unknown-male': 'lord-vane' }, supersededByKind: { 'unknown-male': 'user' } });

    it('a user merge of the bucket into a character is not followed: the bucket stays its own new row', () => {
      const pl = plan([f('unknown-male', 'Unknown male')], [p('narrator', 'Narrator'), vane], { history: merged });
      expect(pl.decisions['unknown-male']).toEqual({
        kind: 'new',
        rawId: 'unknown-male',
        id: 'unknown-male',
        minted: false,
        suggest: [],
        inheritedDeclines: [],
      });
    });

    it('extendPlan (the persist path): the same, and the character gains no "Unknown male" alias', () => {
      const prior = [p('narrator', 'Narrator'), vane];
      const first = plan([f('narrator', 'Narrator')], prior, { history: merged });
      const reservedIds = buildReservedIds({ prior, history: merged, plan: first });
      const ext = extendPlan(first, {
        fresh: [f('unknown-male', 'Unknown male')],
        prior,
        history: merged,
        openSuggestions: [],
        reservedIds,
        runToken: 'two',
        currentBookId: 'book-1',
      });
      expect(fresh_(ext.decisions['unknown-male'])).toMatchObject({ id: 'unknown-male', minted: false });
      const applied = applyMatchPlan(
        [{ id: 'unknown-male', name: 'Unknown male' }],
        { ...ext, decisions: { 'unknown-male': ext.decisions['unknown-male'] } },
        prior,
      );
      expect(applied.idMap).toEqual({});
      expect(applied.characters).toEqual([{ id: 'unknown-male', name: 'Unknown male' }]);
    });

    it('a live bucket row with its own id still joins by id', () => {
      const pl = plan([f('unknown-female', 'Unknown female')], [p('unknown-female', 'Unknown female'), vane]);
      expect(join(pl.decisions['unknown-female'])).toMatchObject({ priorId: 'unknown-female', tier: 'id' });
    });

    it('never by name or surname: "Unknown male" vs a prior "Unknown", or a same-named character', () => {
      const pl = plan(
        [f('unknown-male', 'Unknown male'), f('unknown-female', 'Unknown female')],
        [p('unknown', 'Unknown'), p('stranger', 'Unknown female')],
      );
      expect(fresh_(pl.decisions['unknown-male'])).toMatchObject({ id: 'unknown-male', suggest: [] });
      expect(fresh_(pl.decisions['unknown-female'])).toMatchObject({ id: 'unknown-female', suggest: [] });
    });

    it('a real fresh row still never joins a prior bucket by name or surname', () => {
      const pl = plan([f('x', 'Unknown male'), f('y', 'Unknown')], [p('unknown-male', 'Unknown male')]);
      expect(fresh_(pl.decisions['x']).suggest).toEqual([]);
      expect(fresh_(pl.decisions['y']).suggest).toEqual([]);
    });
  });

  it('two trailing tokens apart never matches', () => {
    const pl = plan([f('x', 'Anna Maria Kay')], [p('a', 'Anna')]);
    expect(fresh_(pl.decisions['x']).suggest).toEqual([]);
  });

  it('an exact name beats the surname tier', () => {
    const pl = plan([f('x', 'Anna')], [p('exact', 'Anna'), p('t1', 'Anna Kay'), p('t2', 'Anna Lee')]);
    expect(join(pl.decisions['x'])).toMatchObject({ priorId: 'exact', tier: 'name' });
  });

  it('Review Focus 2: told-apart twins plus a third fresh Wren is new, suggests both, inherits no same-book decline', () => {
    const pl = plan(
      [f('wren-9', 'Wren')],
      [
        p('wren-a', 'Wren', { notLinkedTo: ['wren-b', { bookId: 'book-1', characterId: 'wren-b' }, { bookId: 'book-0', characterId: 'far' }] }),
        p('wren-b', 'Wren', { notLinkedTo: [{ characterId: 'wren-a' }, 'wren-a'] }),
      ],
      { history: hist({ notSamePerson: [{ a: 'wren-a', b: 'wren-b', at: 't' }] }) },
    );
    const n = fresh_(pl.decisions['wren-9']);
    expect(n.suggest).toEqual(['wren-a', 'wren-b']);
    expect(n.inheritedDeclines).toEqual([{ bookId: 'book-0', characterId: 'far' }]);
  });

  it('Review Focus 5: a displaced raw id is minted, never reclaimed', () => {
    const pl = plan(
      [f('ghost', 'Ghost')],
      [p('other', 'Other')],
      { history: hist({ displaced: { ghost: 'other' } }) },
    );
    const n = fresh_(pl.decisions['ghost']);
    expect(n).toMatchObject({ minted: true, id: 'ghost-n1' });
  });

  it('a superseded raw id is minted too, and the lowest free k skips taken ids', () => {
    const pl = plan(
      [f('old', 'Nobody')],
      [p('keep', 'Keep')],
      {
        history: hist({
          supersededBy: { old: 'keep', 'old-n1': 'keep' },
          supersededByKind: { old: 'analyzer' }, // not T1, so the row is new but its raw id is still superseded
        }),
        reserved: ['old-n2'],
      },
    );
    expect(fresh_(pl.decisions['old']).id).toBe('old-n3');
  });

  it("minting excludes the row's own raw id from taken (R6 reserves it, but a free raw id is kept)", () => {
    const pl = plan([f('solo', 'Solo')], []);
    expect(fresh_(pl.decisions['solo'])).toMatchObject({ id: 'solo', minted: false });
  });

  it('R6: a minted id never collides with another fresh row raw id', () => {
    const pl = plan([f('wren', 'Wren'), f('wren-n1', 'Fresh')], [p('wren', 'Wren Ash'), p('y', 'Wren')]);
    expect(fresh_(pl.decisions['wren']).id).toBe('wren-n2');
    expect(fresh_(pl.decisions['wren-n1']).id).toBe('wren-n1');
  });

  it('R24: numeric-aware ordering, wren-9 sorts before wren-10', () => {
    const pl = plan([f('q', 'Wren')], [p('wren-10', 'Wren Ash'), p('wren-9', 'Wren Bay')]);
    expect(fresh_(pl.decisions['q']).suggest).toEqual(['wren-9', 'wren-10']);
  });
});

/* Plan 291 Task 28 (#4031) - the cases of the deleted remap-fresh-to-prior.test.ts
   that no test above already states, restated on the plan. */
describe('matchFreshToPrior - the deleted remap suite, restated', () => {
  it('an exact-name drift joins the prior id', () => {
    expect(join(plan([f('mayrin', 'Мэйрин')], [p('mairin', 'Мэйрин')]).decisions['mayrin']).priorId).toBe('mairin');
  });

  it('#2584/#2570: an established ASCII id survives a fresh non-ASCII id', () => {
    const pl = plan([f('одуван', 'Одуван')], [p('oduvan', 'Одуван', { voiceState: 'tuned' })]);
    expect(join(pl.decisions['одуван']).priorId).toBe('oduvan');
  });

  it('an ambiguous exact name joins neither, suggesting both', () => {
    const n = fresh_(plan([f('a1', 'Alden')], [p('alden', 'Alden'), p('aldan', 'Alden')]).decisions['a1']);
    expect(n.suggest).toEqual(['aldan', 'alden']);
  });

  it('a same-book decline in the on-disk object shape drops the candidate', () => {
    const pl = plan([f('x', 'Alden')], [p('alden', 'Alden', { notLinkedTo: [{ bookId: 'book-1', characterId: 'x' }] })]);
    expect(fresh_(pl.decisions['x']).suggest).toEqual([]);
  });

  it('does not mutate its inputs', () => {
    const fresh = [f('mayrin', 'Мэйрин')];
    const prior = [p('mairin', 'Мэйрин', { notLinkedTo: ['zz'] })];
    const before = JSON.stringify({ fresh, prior });
    plan(fresh, prior);
    expect(JSON.stringify({ fresh, prior })).toBe(before);
  });

  it('a renamed prior narrator row is never a name candidate for a real character', () => {
    const n = fresh_(plan([f('sabine', 'The Chronicler')], [p('narrator', 'The Chronicler')]).decisions['sabine']);
    expect(n.suggest).toEqual([]);
  });

  it('a fresh narrator never joins a real character that shares its name', () => {
    const d = plan([f('narrator', 'The Chronicler')], [p('chronicler', 'The Chronicler')]).decisions['narrator'];
    expect(d.kind === 'join' ? d.priorId : d.id).toBe('narrator');
  });
});

describe('extendPlan', () => {
  it('extendPlan uses its own runToken and never re-decides a covered row', () => {
    const prior = [p('a1', 'Anna Kay'), p('a2', 'Anna Lee')];
    const history = hist({ status: 'degraded' });
    const first = plan([f('r1', 'Nobody')], prior, { history, runToken: 'one' });
    const reservedIds = buildReservedIds({ prior, history, plan: first });
    reservedIds.add('r2');
    const ext = extendPlan(first, {
      fresh: [f('r1', 'Anna'), f('r2', 'Nobody Else')], // r1 is already covered: its name changed on purpose
      prior,
      history,
      openSuggestions: [],
      reservedIds,
      runToken: 'two',
      currentBookId: 'book-1',
    });
    expect(ext.decisions['r1']).toEqual(first.decisions['r1']);
    expect(fresh_(ext.decisions['r1']).id).toBe('r1-rone');
    expect(fresh_(ext.decisions['r2']).id).toBe('r2-rtwo');
    expect(ext.runToken).toBe('one');
    expect(first.decisions['r2']).toBeUndefined(); // input plan not mutated
  });

  it('extendPlan never hands out an id the input plan already minted, even when the minted row left the prior', () => {
    const prior = [p('wren', 'Wren Ash'), p('y', 'Wren')];
    const first = plan([f('wren', 'Wren')], prior);
    expect(fresh_(first.decisions['wren']).id).toBe('wren-n1');
    const reservedIds = buildReservedIds({ prior, history: OK, plan: first });
    const ext = extendPlan(first, {
      fresh: [f('wren-n1', 'Fresh Face')], // the minted row is not in the re-read prior (deleted mid-run)
      prior,
      history: OK,
      openSuggestions: [],
      reservedIds,
      runToken: 'two',
    });
    const d = fresh_(ext.decisions['wren-n1']);
    expect(d.id).not.toBe('wren-n1');
    expect(d.minted).toBe(true);
    const newIds = Object.values(ext.decisions).flatMap((x) => (x.kind === 'new' ? [x.id] : []));
    expect(new Set(newIds).size).toBe(newIds.length);
  });
});

describe('#6893: a known gender picks the old entry of that name', () => {
  const g = (id: string, gender?: string, name = 'Pell Arden'): FreshRow => ({ id, name, gender });
  const M = p('old-m', 'Pell Arden', { gender: 'male' });
  const F = p('old-f', 'Pell Arden', { gender: 'female' });
  const N = p('old-n', 'Pell Arden', { gender: 'neutral' });
  const asks = (...pairs: Array<[string, string]>): StoredSuggestion[] =>
    pairs.map(([newRow, candidate]) => ({
      sourceId: newRow, targetId: candidate, a: newRow, b: candidate, reason: 'r', origin: 'plan', newRow, candidate,
    }));
  /* raw id -> the old entry it joined, or the suggestions of its new row. */
  const brief = (pl: MatchPlan) =>
    Object.fromEntries(
      Object.entries(pl.decisions).map(([raw, d]) => [raw, d.kind === 'join' ? `${d.priorId} (${d.tier})` : d.suggest]),
    );

  it('a man and a woman under new ids each join their own entry, in any order', () => {
    const fresh = [g('x1', 'male'), g('x2', 'female')];
    const expected = { x1: 'old-m (name)', x2: 'old-f (name)' };
    for (const rows of [fresh, [...fresh].reverse()]) {
      for (const prior of [[M, F], [F, M]]) expect(brief(plan(rows, prior))).toEqual(expected);
    }
  });

  it('only one of the two is found: that one joins', () => {
    expect(brief(plan([g('x1', 'female')], [M, F]))).toEqual({ x1: 'old-f (name)' });
  });

  it('two old men and a woman: the woman joins, the man stays a question', () => {
    const M2 = p('old-m2', 'Pell Arden', { gender: 'male' });
    expect(brief(plan([g('x1', 'male'), g('x2', 'female')], [M, M2, F]))).toEqual({
      x1: ['old-f', 'old-m', 'old-m2'],
      x2: 'old-f (name)',
    });
  });

  it.each([['neutral'], [undefined], [''], ['unknown']])('a new row of gender %j stays a question', (gender) => {
    expect(brief(plan([g('x1', gender)], [M, F]))).toEqual({ x1: ['old-f', 'old-m'] });
  });

  it('a neutral new row does not join the one neutral entry either', () => {
    expect(brief(plan([g('x1', 'neutral')], [M, N]))).toEqual({ x1: ['old-m', 'old-n'] });
  });

  it('a neutral old entry beside one man: the man joins, a woman stays a question', () => {
    expect(brief(plan([g('x1', 'male')], [M, N]))).toEqual({ x1: 'old-m (name)' });
    expect(brief(plan([g('x1', 'female')], [M, N]))).toEqual({ x1: ['old-m', 'old-n'] });
  });

  it('a declined entry does not count: not the man, and the rest decides', () => {
    const notX = { ...M, notLinkedTo: ['x1'] };
    const M2 = p('old-m2', 'Pell Arden', { gender: 'male' });
    expect(brief(plan([g('x1', 'male')], [notX, F, N]))).toEqual({ x1: ['old-f', 'old-n'] });
    expect(brief(plan([g('x1', 'male')], [notX, F, M2]))).toEqual({ x1: 'old-m2 (name)' });
    const history = hist({ notSamePerson: [{ a: 'old-m', b: 'x1', at: 't' }] });
    expect(brief(plan([g('x1', 'male')], [M, F, N], { history }))).toEqual({ x1: ['old-f', 'old-n'] });
  });

  it('a single entry of that name is joined whatever its gender', () => {
    expect(brief(plan([g('x1', 'male')], [F]))).toEqual({ x1: 'old-f (name)' });
  });

  it('a short and a full name stay a question', () => {
    const prior = [{ ...M, name: 'Pell Arden' }, { ...F, name: 'Pell Marsh' }];
    expect(brief(plan([g('x1', 'male', 'Pell')], prior))).toEqual({ x1: ['old-f', 'old-m'] });
  });

  it('a row with a live id joins by id, and an id/name conflict stays a question', () => {
    expect(brief(plan([g('old-m', 'female')], [M, F]))).toEqual({ 'old-m': 'old-m (id)' });
    const zed = p('zed', 'Zed', { gender: 'male' });
    expect(brief(plan([g('zed', 'female')], [zed, M, F]))).toEqual({ zed: ['old-f', 'old-m', 'zed'] });
  });

  it('comes before the open question, which still takes the rows it does not settle', () => {
    const Q = p('q', 'Pell Arden', { gender: 'neutral' });
    const openSuggestions = asks(['q', 'old-m'], ['q', 'old-f']);
    expect(brief(plan([g('x1', 'male'), g('x2', 'neutral')], [M, F, Q], { openSuggestions }))).toEqual({
      x1: 'old-m (name)',
      x2: 'q (open-question)',
    });
    const two = [M, F, { ...Q, gender: 'male' }];
    expect(brief(plan([g('x1', 'male')], two, { openSuggestions }))).toEqual({ x1: 'q (open-question)' });
  });

  describe('two rows of one analysis never meet on one entry by gender', () => {
    it('two men of one name: both stay questions, the woman joins', () => {
      const fresh = [g('x1', 'male'), g('x2', 'male'), g('x3', 'female')];
      for (const rows of [fresh, [...fresh].reverse()]) {
        expect(brief(plan(rows, [M, F]))).toEqual({
          x1: ['old-f', 'old-m'],
          x2: ['old-f', 'old-m'],
          x3: 'old-f (name)',
        });
      }
    });

    it('two men of one name and one open question: both go to that entry', () => {
      const Q = p('q', 'Pell Arden', { gender: 'neutral' });
      const openSuggestions = asks(['q', 'old-m'], ['q', 'old-f']);
      expect(brief(plan([g('x1', 'male'), g('x2', 'male')], [M, F, Q], { openSuggestions }))).toEqual({
        x1: 'q (open-question)',
        x2: 'q (open-question)',
      });
    });

    it.each([['a-first'], ['z-last']])('the entry is another row\'s, by id (%s)', (id) => {
      const own = { ...M, id };
      expect(brief(plan([g(id, 'neutral'), g('x1', 'male')], [own, F]))).toMatchObject({ x1: expect.any(Array) });
    });

    it('the entry is another row\'s, by a merge the user made', () => {
      const history = hist({ supersededBy: { zz: 'old-m' }, supersededByKind: { zz: 'user' } });
      expect(brief(plan([g('x1', 'male'), g('zz', 'male', 'Brann')], [M, F], { history }))).toEqual({
        x1: ['old-f', 'old-m'],
        zz: 'old-m (history)',
      });
    });

    it('the entry is another row\'s, its only candidate after a decline', () => {
      const notX2 = { ...F, notLinkedTo: ['x2'] };
      expect(brief(plan([g('x1', 'male'), g('x2', 'neutral')], [M, notX2]))).toEqual({
        x1: ['old-f', 'old-m'],
        x2: 'old-m (name)',
      });
    });
  });

  describe('extendPlan', () => {
    const extend = (first: MatchPlan, fresh: FreshRow[], prior: PriorRow[], landed: string[]) =>
      extendPlan(first, {
        fresh,
        prior,
        history: OK,
        openSuggestions: [],
        reservedIds: buildReservedIds({ prior, history: OK, plan: first }),
        runToken: 'two',
        currentBookId: 'book-1',
        landed: new Set(landed),
      });

    it('a row found later joins by gender too, and a covered row keeps its decision', () => {
      const first = plan([g('x1', 'neutral')], [M, F]);
      const ext = extend(first, [g('x1', 'male'), g('x2', 'female')], [M, F], ['x1']);
      expect(brief(ext)).toEqual({ x1: ['old-f', 'old-m'], x2: 'old-f (name)' });
    });

    it('an entry that a row of the run already landed on is not picked', () => {
      const first = plan([g('x1', 'male')], [M, F]);
      expect(brief(extend(first, [g('x2', 'male')], [M, F], ['old-m'])).x2).toEqual(['old-f', 'old-m']);
    });

    it('a decision whose row the run no longer has does not hold the entry', () => {
      const first = plan([g('x1', 'male')], [M, F]);
      expect(brief(extend(first, [g('x2', 'male')], [M, F], [])).x2).toBe('old-m (name)');
    });
  });
});

describe('#7110: a known gender counts at the open-question entry too', () => {
  const g = (id: string, gender?: string): FreshRow => ({ id, name: 'Pell Arden', gender });
  const e = (id: string, gender?: string, extra = {}) => p(id, 'Pell Arden', { gender, ...extra });
  const [M1, M2, F] = [e('m1', 'male'), e('m2', 'male'), e('f', 'female')];
  const asks = (newRow: string, ...candidates: string[]): StoredSuggestion[] =>
    candidates.map((candidate) => ({
      sourceId: newRow, targetId: candidate, a: newRow, b: candidate, reason: 'r', origin: 'plan', newRow, candidate,
    }));
  /* raw id -> the entry it joined, or the id of its new entry and the entries it asks about. */
  const brief = (pl: MatchPlan) =>
    Object.fromEntries(
      Object.entries(pl.decisions).map(([raw, d]) => [raw, d.kind === 'join' ? d.priorId : { [d.id]: d.suggest }]),
    );

  it.each([['male', 'female'], ['female', 'male']])('a %s open entry does not take a %s row, which gets an entry and questions', (own, other) => {
    const rows = [e('a', own), e('b', own), e('q', own)];
    const openSuggestions = asks('q', 'a', 'b');
    expect(brief(plan([g('x', other)], rows, { openSuggestions }))).toEqual({ x: { x: ['a', 'b', 'q'] } });
    expect(brief(plan([g('x', own)], rows, { openSuggestions }))).toEqual({ x: 'q' });
  });

  it.each(['neutral', undefined, '', 'unknown'])('with gender %j on either side the row joins as before', (none) => {
    const openSuggestions = asks('q', 'm1', 'm2');
    expect(brief(plan([g('x', none)], [M1, M2, e('q', 'male')], { openSuggestions }))).toEqual({ x: 'q' });
    for (const known of ['male', 'female']) {
      expect(brief(plan([g('x', known)], [M1, M2, e('q', none)], { openSuggestions }))).toEqual({ x: 'q' });
    }
  });

  it.each([['q-m', 'q-f'], ['z-m', 'a-f']])('with an open entry for each, every row lands on its own, in any order (%s, %s)', (man, woman) => {
    const rows = [M1, M2, e('f2', 'female'), F, e(man, 'male'), e(woman, 'female')];
    const all = ['m1', 'm2', 'f', 'f2'];
    const expected = { x1: man, x2: woman, x3: woman };
    for (const openSuggestions of [
      [...asks(man, ...all), ...asks(woman, ...all, man)],
      [...asks(woman, ...all), ...asks(man, ...all, woman)],
      [...asks(man, ...all), ...asks(woman, ...all)],
    ]) {
      for (const prior of [rows, [...rows].reverse()]) {
        expect(brief(plan([g('x1', 'male'), g('x2', 'female'), g('x3', 'female')], prior, { openSuggestions }))).toEqual(expected);
      }
    }
  });

  it('two open men: the one that asks about the other; without one, a new entry', () => {
    const rows = [M1, M2, e('q1', 'male'), e('q2', 'male')];
    const both = [...asks('q1', 'm1', 'm2'), ...asks('q2', 'm1', 'm2')];
    expect(brief(plan([g('x', 'male')], rows, { openSuggestions: [...both, ...asks('q2', 'q1')] }))).toEqual({ x: 'q2' });
    expect(brief(plan([g('x', 'male')], rows, { openSuggestions: both }))).toEqual({ x: { x: ['m1', 'm2', 'q1', 'q2'] } });
  });

  it('an open man and an open neutral entry: the one that asks about the other', () => {
    const rows = [M1, M2, e('q', 'male'), e('n', 'neutral')];
    const both = [...asks('q', 'm1', 'm2'), ...asks('n', 'm1', 'm2')];
    expect(brief(plan([g('x', 'male')], rows, { openSuggestions: [...both, ...asks('n', 'q')] }))).toEqual({ x: 'n' });
    expect(brief(plan([g('x', 'male')], rows, { openSuggestions: [...both, ...asks('q', 'n')] }))).toEqual({ x: 'q' });
  });

  it.each(['neutral', undefined, '', 'unknown'])('an open entry of gender %j that does not ask about everyone takes nobody', (none) => {
    const rows = [e('f1', 'female'), e('f2', 'female'), e('n', none)];
    const openSuggestions = asks('n', 'f2');
    for (const gender of ['male', 'neutral', undefined]) {
      expect(brief(plan([g('x', gender)], rows, { openSuggestions }))).toEqual({ x: { x: ['f1', 'f2', 'n'] } });
    }
    expect(brief(plan([g('x1', 'male'), g('x2', 'male')], rows, { openSuggestions }))).toEqual({
      x1: { x1: ['f1', 'f2', 'n'] },
      x2: { x2: ['f1', 'f2', 'n'] },
    });
  });

  it('an open man and an open neutral entry beside a woman: the one that asks about the other, if it asks about all it must', () => {
    const rows = [M1, M2, F, e('q', 'male'), e('n', 'neutral')];
    const man = (...openSuggestions: StoredSuggestion[][]) => brief(plan([g('x', 'male')], rows, { openSuggestions: openSuggestions.flat() }));
    const own = { x: { x: ['f', 'm1', 'm2', 'n', 'q'] } };
    expect(man(asks('q', 'm1', 'm2', 'n'), asks('n', 'm1', 'm2', 'f'))).toEqual({ x: 'q' });
    expect(man(asks('q', 'm1', 'm2'), asks('n', 'm1', 'm2', 'f', 'q'))).toEqual({ x: 'n' });
    expect(man(asks('q', 'm1', 'm2'), asks('n', 'm1', 'm2', 'q'))).toEqual(own);
    expect(man(asks('q', 'm1', 'm2'), asks('n', 'm1', 'm2', 'f'))).toEqual(own);
  });

  it('only the surname matches and the entries have different names: an open entry of the own gender must ask about everyone too', () => {
    const rows = [M1, M2, e('q', 'male'), { ...e('w', 'female'), name: 'Pell Marsh' }];
    const pell = [{ id: 'x', name: 'Pell', gender: 'male' }];
    const openSuggestions = [...asks('q', 'm1', 'm2'), ...asks('w', 'm1', 'm2', 'q')];
    expect(brief(plan(pell, rows, { openSuggestions }))).toEqual({ x: { x: ['m1', 'm2', 'q', 'w'] } });
    /* An open entry that does ask about everyone: its own gender joins, the other does not. */
    const three = rows.slice(0, 3);
    expect(brief(plan(pell, three, { openSuggestions: asks('q', 'm1', 'm2') }))).toEqual({ x: 'q' });
    expect(brief(plan([{ ...pell[0], gender: 'female' }], three, { openSuggestions: asks('q', 'm1', 'm2') }))).toEqual({
      x: { x: ['m1', 'm2', 'q'] },
    });
  });

  it('only the surname matches and the entries have one name: everyone goes to the open entry of the own gender', () => {
    const rows = [M1, M2, e('q', 'male'), { ...e('w', 'female'), name: 'pell  arden' }];
    const pell = (id: string, gender: string) => ({ id, name: 'Pell', gender });
    for (const openSuggestions of [
      [...asks('q', 'm1', 'm2'), ...asks('w', 'm1', 'm2')],
      [...asks('q', 'm1', 'm2'), ...asks('w', 'm1', 'm2', 'q')],
    ]) {
      expect(brief(plan([pell('x1', 'male'), pell('x2', 'male'), pell('x3', 'female')], rows, { openSuggestions }))).toEqual({
        x1: 'q',
        x2: 'q',
        x3: 'w',
      });
    }
  });

  it('two men of one analysis do not go to the one old man because the open entry is a woman', () => {
    const openSuggestions = asks('q', 'm1', 'f');
    expect(brief(plan([g('x1', 'male'), g('x2', 'male')], [M1, F, e('q', 'female')], { openSuggestions }))).toEqual({
      x1: { x1: ['f', 'm1', 'q'] },
      x2: { x1: ['f', 'm1', 'q'] },
    });
  });

  it('the rows of one analysis it turns away share one new entry, the others stay on it', () => {
    const openSuggestions = asks('q', 'm1', 'm2');
    const fresh = [g('x1', 'female'), g('x2', 'male'), g('x3', 'female'), g('x4', 'neutral')];
    for (const rows of [fresh, [...fresh].reverse()]) {
      expect(brief(plan(rows, [M1, M2, e('q', 'male')], { openSuggestions }))).toEqual({
        x1: { x1: ['m1', 'm2', 'q'] },
        x2: 'q',
        x3: { x1: ['m1', 'm2', 'q'] },
        x4: 'q',
      });
    }
    expect(plan(fresh, [M1, M2, e('q', 'male')], { openSuggestions }).decisions['x3'].rawId).toBe('x3');
  });

  it('with no open entry, two women of one analysis get an entry each, as before', () => {
    expect(brief(plan([g('x1', 'female'), g('x2', 'female')], [M1, M2]))).toEqual({
      x1: { x1: ['m1', 'm2'] },
      x2: { x2: ['m1', 'm2'] },
    });
  });

  it('an answered question is not asked again and does not open a second entry', () => {
    /* The user said of the woman's entry that it is neither `m1` nor the man's open entry. */
    const openSuggestions = [...asks('q', 'm1', 'm2'), ...asks('w', 'm2')];
    const history = hist({ notSamePerson: [{ a: 'm1', b: 'w', at: 't' }, { a: 'q', b: 'w', at: 't' }] });
    const rows = [M1, M2, e('q', 'male'), e('w', 'female')];
    expect(brief(plan([g('x1', 'female'), g('x2', 'female'), g('x3', 'male')], rows, { openSuggestions, history }))).toEqual({
      x1: 'w',
      x2: 'w',
      x3: 'q',
    });
    /* A new id the user told apart from `m1` before: no question about that pair. */
    const told = { ...M1, notLinkedTo: ['x'] };
    expect(brief(plan([g('x', 'female')], [told, M2, e('q', 'male')], { openSuggestions: asks('q', 'm1', 'm2') }))).toEqual({
      x: { x: ['m2', 'q'] },
    });
  });

  it('extendPlan: a row found later follows the same rule', () => {
    const prior = [M1, M2, e('q', 'male')];
    const openSuggestions = asks('q', 'm1', 'm2');
    const first = plan([g('x1', 'male')], prior, { openSuggestions });
    const ext = extendPlan(first, {
      fresh: [g('x2', 'female')],
      prior,
      history: OK,
      openSuggestions,
      reservedIds: buildReservedIds({ prior, history: OK, plan: first }),
      runToken: 'two',
      landed: new Set(['q']),
    });
    expect(brief(ext)).toEqual({ x1: 'q', x2: { x2: ['m1', 'm2', 'q'] } });
  });
});

describe('#7141: a known gender counts at the only entry with exactly that name, while it has an open question', () => {
  const g = (id: string, gender?: string, name = 'Pell'): FreshRow => ({ id, name, gender });
  const e = (id: string, gender?: string, name = 'Pell', extra = {}) => p(id, name, { gender, ...extra });
  const asks = (newRow: string, ...candidates: string[]): StoredSuggestion[] =>
    candidates.map((candidate) => ({
      sourceId: newRow, targetId: candidate, ...pairKey(newRow, candidate), reason: 'r', origin: 'plan', newRow, candidate,
    }));
  const [ARDEN, MARSH] = [e('arden', 'male', 'Pell Arden'), e('marsh', 'female', 'Pell Marsh')];
  /* raw id -> the entry it joined, or the id of its new entry and the entries it asks about. */
  const brief = (pl: MatchPlan) =>
    Object.fromEntries(
      Object.entries(pl.decisions).map(([raw, d]) => [raw, d.kind === 'join' ? d.priorId : { [d.id]: d.suggest }]),
    );

  it.each([['male', 'female'], ['female', 'male']])('a %s entry does not take a %s row, which asks about it and every longer name', (own, other) => {
    const rows = [e('q', own), ARDEN, MARSH];
    for (const openSuggestions of [asks('q', 'arden', 'marsh'), asks('arden', 'q')]) {
      for (const prior of [rows, [...rows].reverse()]) {
        expect(brief(plan([g('x', other)], prior, { openSuggestions }))).toEqual({ x: { x: ['arden', 'marsh', 'q'] } });
        expect(brief(plan([g('x', own)], prior, { openSuggestions }))).toEqual({ x: 'q' });
      }
    }
  });

  it.each(['neutral', undefined, null, '', 'unknown'])('with gender %j on either side the row joins as before', (none) => {
    for (const openSuggestions of [asks('q', 'arden'), asks('arden', 'q')]) {
      expect(brief(plan([g('x', none as string)], [e('q', 'male'), ARDEN], { openSuggestions }))).toEqual({ x: 'q' });
      for (const known of ['male', 'female', none as string]) {
        expect(brief(plan([g('x', known)], [e('q', none as string), ARDEN], { openSuggestions }))).toEqual({ x: 'q' });
      }
    }
  });

  it('without an open question the entry takes either gender', () => {
    const q = e('q', 'male');
    const join = (prior: PriorRow[], openSuggestions: StoredSuggestion[], history = OK) =>
      expect(brief(plan([g('x', 'female')], prior, { openSuggestions, history }))).toEqual({ x: 'q' });
    join([q], []);
    join([q, ARDEN, MARSH], asks('arden', 'marsh')); // a question between two others
    join([q, ARDEN], asks('q', 'gone')); // the other side is no longer in the cast
    join([q, ARDEN], asks('gone', 'q'));
    /* Answered "not the same person", though still stored. */
    for (const openSuggestions of [asks('q', 'arden'), asks('arden', 'q')]) {
      join([q, ARDEN], openSuggestions, hist({ notSamePerson: [{ a: 'arden', b: 'q', at: 't' }] }));
      join([{ ...q, notLinkedTo: ['arden'] }, ARDEN], openSuggestions);
      join([q, { ...ARDEN, notLinkedTo: [{ bookId: 'book-1', characterId: 'q' }] }], openSuggestions);
    }
  });

  it('one answered question and one open: the entry still has an open question', () => {
    const history = hist({ notSamePerson: [{ a: 'arden', b: 'q', at: 't' }] });
    const openSuggestions = asks('q', 'arden', 'marsh');
    expect(brief(plan([g('x', 'female')], [e('q', 'male'), ARDEN, MARSH], { openSuggestions, history }))).toEqual({
      x: { x: ['arden', 'marsh', 'q'] },
    });
  });

  it('a question stored before the entry that asks was recorded counts too', () => {
    const legacy = { ...asks('arden', 'q')[0], newRow: undefined, candidate: undefined };
    expect(brief(plan([g('x', 'female')], [e('q', 'male'), ARDEN], { openSuggestions: [legacy] }))).toEqual({
      x: { x: ['arden', 'q'] },
    });
  });

  it('two rows of one analysis it turns away share one new entry, also when nobody has a longer name', () => {
    const openSuggestions = asks('zed', 'q');
    const zed = e('zed', 'male', 'Zed');
    const fresh = [g('x1', 'female'), g('x2', 'male'), g('x3', 'female'), g('x4', 'neutral')];
    for (const rows of [fresh, [...fresh].reverse()]) {
      expect(brief(plan(rows, [e('q', 'male'), zed], { openSuggestions }))).toEqual({
        x1: { x1: ['q'] },
        x2: 'q',
        x3: { x1: ['q'] },
        x4: 'q',
      });
    }
  });

  it.each([['x1', 'x2'], ['x2', 'x1']])('two rows with different names it turns away share one new entry, and each keeps its own questions and answers (%s, %s)', (full, short) => {
    const rows = [
      e('q', 'male', 'Pell Arden', { notLinkedTo: [{ bookId: 'b2', characterId: 'q2' }] }),
      e('king', 'female', 'Pell King', { notLinkedTo: [{ bookId: 'b2', characterId: 'k2' }] }),
      e('moor', 'male', 'Pell Moor'),
    ];
    const fresh = [g(full, 'female', 'Pell Arden'), g(short, 'female')];
    const openSuggestions = asks('q', 'king', 'moor');
    const pl = plan(fresh, rows, { openSuggestions });
    expect(brief(pl)).toEqual({ [full]: { x1: ['q'] }, [short]: { x1: ['king', 'moor', 'q'] } });
    expect(fresh_(pl.decisions[full]).inheritedDeclines).toEqual([{ bookId: 'b2', characterId: 'q2' }]);
    expect(fresh_(pl.decisions[short]).inheritedDeclines).toHaveLength(2);
    /* "Pell King" was told apart from the short name's id. */
    const told = hist({ notSamePerson: [{ a: 'king', b: short, at: 't' }] });
    expect(brief(plan(fresh, rows, { openSuggestions: asks('q', 'king', 'moor'), history: told }))).toEqual({
      [full]: { x1: ['q'] },
      [short]: { x1: ['moor', 'q'] },
    });
    /* Both ids are taken: one minted id for the two. */
    const minted = plan(fresh, rows, { openSuggestions, history: hist({ displaced: { x1: 'z', x2: 'z' } }) });
    expect(brief(minted)).toEqual({ [full]: { 'x1-n1': ['q'] }, [short]: { 'x1-n1': ['king', 'moor', 'q'] } });
    expect([full, short].map((id) => fresh_(minted.decisions[id])).map((d) => [d.rawId, d.minted])).toEqual([[full, true], [short, true]]);
  });

  it('the next analysis finds that new entry again, one or two rows of its gender', () => {
    const rows = [e('q', 'male'), ARDEN, MARSH, e('w', 'female')];
    const openSuggestions = [...asks('q', 'arden', 'marsh'), ...asks('w', 'arden', 'marsh', 'q')];
    expect(brief(plan([g('x1', 'female'), g('x2', 'male')], rows, { openSuggestions }))).toEqual({ x1: 'w', x2: 'q' });
    expect(brief(plan([g('x1', 'female'), g('x2', 'female')], rows, { openSuggestions }))).toEqual({ x1: 'w', x2: 'w' });
  });

  it('an open entry of its own gender with a longer name takes the row, if it asks about everyone', () => {
    const rows = [e('q', 'male'), ARDEN, MARSH];
    expect(brief(plan([g('x', 'female')], rows, { openSuggestions: asks('marsh', 'q', 'arden') }))).toEqual({ x: 'marsh' });
    expect(brief(plan([g('x', 'female')], rows, { openSuggestions: asks('marsh', 'q') }))).toEqual({
      x: { x: ['arden', 'marsh', 'q'] },
    });
  });

  it('an open `neutral` entry with a longer name does not take the row', () => {
    const rows = [e('q', 'male'), ARDEN, { ...MARSH, gender: 'neutral' }];
    expect(brief(plan([g('x', 'female')], rows, { openSuggestions: asks('marsh', 'q', 'arden') }))).toEqual({
      x: { x: ['arden', 'marsh', 'q'] },
    });
  });

  it('a longer name the row was told apart from is not asked about', () => {
    const rows = [e('q', 'male'), { ...ARDEN, notLinkedTo: ['x'] }, MARSH];
    expect(brief(plan([g('x', 'female')], rows, { openSuggestions: asks('q', 'arden') }))).toEqual({ x: { x: ['marsh', 'q'] } });
  });

  it('only exact names: a single surname match, a live id and a merge the user made join as before', () => {
    const openSuggestions = asks('zed', 'q');
    const zed = e('zed', 'male', 'Zed');
    const full = e('q', 'male', 'Pell Arden');
    expect(brief(plan([g('x', 'female')], [full, zed], { openSuggestions }))).toEqual({ x: 'q' });
    expect(brief(plan([g('q', 'female')], [e('q', 'male'), zed], { openSuggestions }))).toEqual({ q: 'q' });
    const history = hist({ supersededBy: { x: 'q' }, supersededByKind: { x: 'user' } });
    expect(brief(plan([g('x', 'female')], [e('q', 'male'), zed], { openSuggestions, history }))).toEqual({ x: 'q' });
  });

  it('a row without a name joins nobody by name', () => {
    expect(brief(plan([g('x', 'female', '')], [e('q', 'male', ''), ARDEN], { openSuggestions: asks('q', 'arden') }))).toEqual({ x: { x: [] } });
  });

  it('extendPlan: a row found later follows the same rule', () => {
    const prior = [e('q', 'male'), ARDEN];
    const openSuggestions = asks('q', 'arden');
    const first = plan([g('x1', 'male')], prior, { openSuggestions });
    const ext = extendPlan(first, {
      fresh: [g('x2', 'female')],
      prior,
      history: OK,
      openSuggestions,
      reservedIds: buildReservedIds({ prior, history: OK, plan: first }),
      runToken: 'two',
      landed: new Set(['q']),
    });
    expect(brief(ext)).toEqual({ x1: 'q', x2: { x2: ['arden', 'q'] } });
  });
});

describe('buildReservedIds and mintId', () => {
  it('buildReservedIds holds live, superseded, displaced and planned ids', () => {
    const first = plan([f('wren', 'Wren')], [p('wren', 'Wren Ash'), p('y', 'Wren')]);
    const ids = buildReservedIds({
      prior: [p('live', 'L')],
      history: hist({ supersededBy: { gone: 'live' }, displaced: { moved: 'live' } }),
      plan: first,
    });
    expect([...ids].sort()).toEqual(['gone', 'live', 'moved', 'wren', 'wren-n1'].sort());
  });

  it('mintId lowest takes the lowest free k; run mode takes the token', () => {
    expect(mintId('a', new Set(['a-n1', 'a-n3']), { kind: 'lowest' })).toBe('a-n2');
    expect(mintId('a', new Set(), { kind: 'run', runToken: 'z' })).toBe('a-rz');
    expect(mintId('a', new Set(['a-rz']), { kind: 'run', runToken: 'z' })).toBe('a-rz-1');
  });
});
