/* Plan 291 (#4031) - route-level acceptance tests for the single fresh<->prior
   cast matcher, driven through the real analysis jobs. This file holds the
   harness smoke test, a self-test per harness helper and the mid-run acceptance
   tests (Tasks 23, 27); new cases about either go here. The rest was split into
   analysis.single-matcher-main-identity.test.ts (run start, Phase 0b, resume, cache, planned
   persist, identity acceptance and the narrator name) and
   analysis.single-matcher-subset-job.test.ts (the subset job). Two rows under one
   name (#6853) are in analysis.single-matcher-same-name.test.ts.
   Shared mocks and fixtures: __test-helpers__/analysis-single-matcher.ts. */
import {
  mkSibling,
  LOADED_BOX_TIMEOUT_MS,
  castIoSpy,
  editLinesOrEmpty,
  rollSpy,
  runLots,
  settingsSpy,
  setupSingleMatcher,
  stateSpy,
} from './__test-helpers__/analysis-single-matcher.js';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BODY,
  FRESH_ID,
  NARR,
  PHASE1_GLOBAL,
  PRIOR_ID,
  PRIOR_WREN,
  WREN_FRESH,
  abortAtFirstPhase1,
  blipRemapRead,
  cleanupBook,
  failNextRetirement,
  getLastJob,
  linesById,
  mergeMidRun,
  mkApp,
  mkBook,
  mkJob,
  phase0,
  phase1,
  phase1Script,
  putCast,
  readCache,
  readCast,
  readEdits,
  readHistory,
  readSuggestions,
  recordCastUpdateFrames,
  resetHarness,
  routeVoice,
  run,
  runJob,
  runSubsetRetry,
  sel,
  setNonStoryHook,
  setPhase0Hook,
  setPhase1Hook,
  setPipelined,
  type HarnessBook,
  type Row,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import * as historyStore from '../store/cast-id-history.js';
import * as stateIo from '../workspace/state-io.js';
import request from 'supertest';
import {
  ANALYSIS_CACHE_VERSION,
  clearAnalysisCache,
  mutateAnalysisCache,
  saveAnalysisCache,
} from '../store/analysis-cache.js';
import { resolveAttributionState } from '../store/attribution-health-io.js';
import { userOwnedFingerprint } from '../store/plan-overlay.js';
import { castJsonPath } from '../workspace/paths.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { runMainAnalyzerJob, runSubsetAnalyzerJob } from './analysis.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { collectOrphanedCharacterFallbacks } from '../audio/segments-io.js';
import { getManuscript } from '../store/manuscripts.js';
import type { CharacterOutput } from '../handoff/schemas.js';

setupSingleMatcher();

describe('#4031 analysis-job harness', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  it('smoke: a first analysis of a new book writes its cast', async () => {
    const b = seed([]);
    const events = await run(b.manuscriptId, b.bookDir, 'main');
    const cast = readCast(b.bookDir);
    expect(cast.map((c) => c.id)).toEqual(expect.arrayContaining(['narrator', FRESH_ID]));
    expect(readEdits(b.bookDir).some((s) => s.characterId === FRESH_ID)).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
  });

  it('readers: linesById, readSuggestions and readCache read the surfaces back', async () => {
    const b = seed([{ ...NARR, lines: 4 }, { ...PRIOR_WREN, lines: 7 }]);
    expect(linesById(b.bookDir)).toEqual({ narrator: 4, [PRIOR_ID]: 7 });
    expect(readSuggestions(b.bookDir)).toEqual([]);
    expect(readCache(b.manuscriptId)).toBeNull();
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(readCache(b.manuscriptId)).not.toBeNull();
  });

  it('setPhase0Hook: the hook runs in Phase 0', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    const seen: number[] = [];
    setPhase0Hook((id) => {
      seen.push(id);
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(seen.length).toBeGreaterThan(0);
  });

  it('setPipelined: true takes the pipelined path (analysis.ts pipelinedPerPhase), false does not', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const pipelinedLog = (l: typeof log): boolean =>
      l.mock.calls.some((c: unknown[]) => String(c[0]).includes('pipelined phase0='));
    try {
      const off = seed([{ ...NARR }, { ...PRIOR_WREN }]);
      setPipelined(false);
      await run(off.manuscriptId, off.bookDir, 'main');
      expect(pipelinedLog(log)).toBe(false);

      log.mockClear();
      const on = seed([{ ...NARR }, { ...PRIOR_WREN }]);
      setPipelined(true);
      const events = await run(on.manuscriptId, on.bookDir, 'main');
      expect(pipelinedLog(log)).toBe(true);
      expect(events.some((e) => e.kind === 'result')).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('putCast: a whole-slice cast PUT lands on disk', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    const res = await putCast(mkApp(), b.bookId, [{ ...NARR }, { ...PRIOR_WREN, name: 'Wren Renamed' }]);
    expect(res.status).toBe(200);
    expect(readCast(b.bookDir).find((c) => c.id === PRIOR_ID)?.name).toBe('Wren Renamed');
  });

  it('routeVoice: the voice route writes the override onto the row', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    const res = await routeVoice(mkApp(), b.bookId, PRIOR_ID);
    expect(res.status).toBe(200);
    const row = readCast(b.bookDir).find((c) => c.id === PRIOR_ID);
    expect((row?.overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe(`route-voice-${PRIOR_ID}`);
  });

  it('mergeMidRun: a merge fired from the Phase-0 hook is answered while the run is in flight', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }, { id: 'w3', name: 'Wrenna', role: 'minor', color: '#222222' }]);
    const m = mergeMidRun(mkApp(), b.bookId, 'w3', PRIOR_ID, 'phase0');
    await run(b.manuscriptId, b.bookDir, 'main');
    const res = await m.done;
    expect(res?.status).toBe(200);
    expect(res?.body.sourceId).toBe('w3');
  });

  it('mergeMidRun: the default Phase-1 branch merges a source that still exists then, a prior-only row included, and 404s one that never did', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }, { id: 'w3', name: 'Wrenna', role: 'minor', color: '#222222' }]);
    const live = mergeMidRun(mkApp(), b.bookId, PRIOR_ID, 'narrator');
    await run(b.manuscriptId, b.bookDir, 'main');
    expect((await live.done)?.status).toBe(200);

    /* Plan 291 rule 1: the Phase-0b snapshot carries every prior row forward, so a
       prior-only source (w3) is still in cast.json at the first Phase-1 call. (Before
       Task 16 the interim snapshot dropped it and this answered 404.) */
    const c = seed([{ ...NARR }, { ...PRIOR_WREN }, { id: 'w3', name: 'Wrenna', role: 'minor', color: '#222222' }]);
    const carried = mergeMidRun(mkApp(), c.bookId, 'w3', PRIOR_ID);
    await run(c.manuscriptId, c.bookDir, 'main');
    expect((await carried.done)?.status).toBe(200);

    const d = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    const gone = mergeMidRun(mkApp(), d.bookId, 'never-in-the-cast', PRIOR_ID);
    await run(d.manuscriptId, d.bookDir, 'main');
    expect((await gone.done)?.status).toBe(404);
  });

  it('failNextRetirement: the next retirement write throws once', async () => {
    /* A retirement is recorded by the run-start heal of two identically named rows. (A
       surname join no longer retires anything during the run: the plan-applied roster
       already speaks the prior id.) */
    const b = seed([
      { ...NARR },
      { ...PRIOR_WREN, lines: 40 },
      { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' },
    ]);
    const fault = failNextRetirement();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await run(b.manuscriptId, b.bookDir, 'main');
    } finally {
      warn.mockRestore();
    }
    expect(fault.calls()).toBe(1);
  });

  it('blipRemapRead: the history read at the remap fails once', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }], {});
    const blip = await blipRemapRead();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await run(b.manuscriptId, b.bookDir, 'main');
      expect(blip.count()).toBe(1);
    } finally {
      blip.restore();
      warn.mockRestore();
    }
  });

  it('resetHarness: an armed, unfired failNextRetirement does not leak into the next test', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    const fault = failNextRetirement();
    resetHarness();
    const err = await historyStore.retireCharacterId(b.bookDir, 'nope-a', 'nope-b', 'user').catch((e: Error) => e);
    expect(String((err as Error)?.message ?? '')).not.toContain('simulated');
    expect(fault.calls()).toBe(0);
  });

  it('resetHarness: an armed blipRemapRead no longer replaces readJson afterwards', async () => {
    const blip = await blipRemapRead();
    const armed = vi.mocked(stateIo.readJson).getMockImplementation();
    resetHarness();
    expect(vi.mocked(stateIo.readJson).getMockImplementation()).not.toBe(armed);
    expect(blip.count()).toBe(0);
  });

  it('abortAtFirstPhase1 stops the run; runSubsetRetry resumes the cache it left, without re-seeding', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    setPhase1Hook(abortAtFirstPhase1());
    const stopped = await run(b.manuscriptId, b.bookDir, 'main');
    setPhase1Hook(undefined);
    expect(getLastJob()!.controller.signal.aborted).toBe(true);
    expect(stopped.some((e) => e.kind === 'result')).toBe(false);

    const cache = readCache(b.manuscriptId)!;
    expect(cache.stage1).toBeDefined();
    /* A cached take for a chapter the retry does not run: a re-seed
       (cache := { chapters: {}, stage1 }) would erase it. */
    await saveAnalysisCache(b.manuscriptId, {
      ...cache,
      chapters: {
        ...cache.chapters,
        99: [{ id: 9901, chapterId: 99, characterId: FRESH_ID, confidence: 0.9, text: 'CACHED-SENTINEL' }],
      },
    } as never);

    const phase1Chapters: number[] = [];
    setPhase1Hook((id) => {
      phase1Chapters.push(id);
    });
    const retry = await runSubsetRetry(b);
    expect(phase1Chapters.length).toBeGreaterThan(0); /* the retry did run */
    expect(retry.length).toBeGreaterThan(0);
    expect(JSON.stringify(readCache(b.manuscriptId)!.chapters[99])).toContain('CACHED-SENTINEL');
  });

  it('recordCastUpdateFrames: every cast-update frame is captured as a snapshot', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    let rec!: ReturnType<typeof recordCastUpdateFrames>;
    const events = await run(b.manuscriptId, b.bookDir, 'main', undefined, {
      onJob: (j) => {
        rec = recordCastUpdateFrames(j);
      },
    });
    const sent = events.filter((e) => e.kind === 'cast-update');
    expect(sent.length).toBeGreaterThan(0);
    expect(rec.frames).toHaveLength(sent.length);
    expect(rec.frames[0].length).toBeGreaterThan(0);
  });

  it('recordCastUpdateFrames: a captured frame is a deep copy taken at send time', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    let rec!: ReturnType<typeof recordCastUpdateFrames>;
    const events = await run(b.manuscriptId, b.bookDir, 'main', undefined, {
      onJob: (j) => {
        rec = recordCastUpdateFrames(j);
      },
    });
    const sentFrame = events.find((e) => e.kind === 'cast-update') as unknown as { characters: Row[] };
    const before = JSON.stringify(rec.frames[0]);
    for (const c of sentFrame.characters) c.name = 'MUTATED AFTER SEND';
    expect(JSON.stringify(rec.frames[0])).toBe(before);
    expect(before).not.toContain('MUTATED AFTER SEND');
  });
});

/* ---- Plan 291 Task 23 - mid-run user writes survive a re-analysis (main job) ---- */

/* Task 27: through both jobs (R18). A16 is main-only: see its exemption in the
   run-start block of analysis.single-matcher-main-identity.test.ts. */
describe.each(['main', 'subset'] as const)('#4031 %s job: mid-run acceptance (Tasks 23, 27)', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
  const go = runJob(kind);
  /* #5232 — a non-fresh main run now replays the saved edits, a user's merge included, so a test that
     means "this run attributes afresh" drops the cached takes and the saved edits first (the F2 M6
     lever: no user action empties takes in production). The subset job always re-attributes. */
  const reattribute = async (b: HarnessBook): Promise<void> => {
    if (kind !== 'main') return;
    await mutateAnalysisCache(b.manuscriptId, { transform: (c) => ({ ...c, chapters: {} }) });
    rmSync(join(b.bookDir, '.audiobook', 'manuscript-edits.json'), { force: true });
  };
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  /* No "<Name> asked" tag in the body (see the Task 22 block in
     analysis.single-matcher-main-identity.test.ts); `BODY` is used by the tests that
     measure attribution health, which need a spoken span. */
  const NEUTRAL = 'The rain fell on the quiet street.\n\nOlga nodded and looked away.';
  const seed = (characters: Row[], supersededBy?: Record<string, string>, body: string = NEUTRAL): HarnessBook => {
    const b = mkBook(characters, supersededBy, body);
    books.push(b);
    return b;
  };
  const app = mkApp();
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    rollSpy.isPlanned = undefined;
    rollSpy.after = undefined;
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    try {
      /* Carry 8 (fix round 1, I3): every test's book ends with the narrator's cast count equal to
         its edits count (0 when the narrator speaks none). */
      for (const b of books) expect(linesById(b.bookDir).narrator ?? 0, `narrator lines (${kind})`).toBe(editLinesOrEmpty(b).narrator ?? 0);
    } finally {
      for (const b of books.splice(0)) await cleanupBook(b);
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const siblings: string[] = [];

  const fr = (id: string, name: string, extra: Record<string, unknown> = {}): CharacterOutput =>
    ({
      id,
      name,
      role: 'lead',
      color: '#123456',
      gender: 'female',
      evidence: [{ quote: 'Olga nodded' }],
      ...extra,
    }) as unknown as CharacterOutput;
  const pr = (id: string, name: string, extra: Row = {}): Row => ({ id, name, role: 'lead', color: '#222222', ...extra });
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r.id));
  const errCode = (events: Array<{ kind: string; code?: unknown }>): unknown =>
    events.find((e) => e.kind === 'error')?.code;
  const done = (events: Array<{ kind: string }>): boolean => events.some((e) => e.kind === 'result');
  const editLines = (b: HarnessBook): Record<string, number> =>
    readEdits(b.bookDir).reduce<Record<string, number>>((acc, s) => {
      const id = String(s.characterId);
      return { ...acc, [id]: (acc[id] ?? 0) + 1 };
    }, {});
  type History = {
    supersededBy: Record<string, string>;
    supersededByKind?: Record<string, string>;
    notSamePerson?: Array<{ a: string; b: string; at: string }>;
  };
  const history = (b: HarnessBook): History =>
    existsSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'))
      ? (readHistory(b.bookDir) as never)
      : { supersededBy: {} };
  const dismissals = (b: HarnessBook): Array<[string, string]> =>
    (history(b).notSamePerson ?? []).map((r): [string, string] => [r.a, r.b]).sort();
  const writeHistory = (b: HarnessBook, h: Record<string, unknown>): void =>
    writeFileSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'), JSON.stringify({ schema: 1, supersededBy: {}, ...h }));
  const pairs = (b: HarnessBook): Array<[unknown, unknown, unknown]> =>
    readSuggestions(b.bookDir)
      .map((s): [unknown, unknown, unknown] => [s.newRow, s.candidate, s.origin])
      .sort((x, y) => (String(x) < String(y) ? -1 : 1));
  const two = (a: string, b: string): string[] => [a, b];
  const edgeTo = (b: HarnessBook, characterId: string) => ({ bookId: b.bookId, characterId });
  const row = (b: HarnessBook, id: string): Row | undefined => readCast(b.bookDir).find((c) => c.id === id);

  /** Runs `fn` once, the first time the run reaches `phase`; every chapter's call waits for
      it, so no take is cached and no roll lands before the user's write has. */
  const midRun = (phase: 'phase0' | 'phase1', fn: () => Promise<unknown>): { result: () => Promise<unknown> } => {
    let p: Promise<unknown> | undefined;
    const hook = async (): Promise<void> => {
      p ??= fn();
      await p;
    };
    if (phase === 'phase0') setPhase0Hook(hook);
    else setPhase1Hook(hook);
    return { result: async () => p };
  };
  const mergeRoute = (b: HarnessBook, sourceId: string, targetId: string) =>
    request(app)
      .post(`/api/books/${b.bookId}/cast/merge`)
      .set('Content-Type', 'application/json')
      .send({ sourceId, targetId });
  const dismissRoute = (b: HarnessBook, sourceId: string, targetId: string) =>
    request(app)
      .post(`/api/books/${b.bookId}/cast/merge-suggestions/dismiss`)
      .set('Content-Type', 'application/json')
      .send({ sourceId, targetId });
  /** What a user delete leaves on disk: the row gone from cast.json, no history entry. */
  const deleteRow = (b: HarnessBook, id: string): Promise<void> =>
    withCastLock(b.bookDir, async () => {
      const p = castJsonPath(b.bookDir);
      const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
      writeFileSync(p, JSON.stringify({ ...cast, characters: cast.characters.filter((c) => c.id !== id) }));
    });
  /** Start fresh (rule 8): the same run as `run(..., 'main')` with `requestedFresh`. */
  const runStartFresh = async (
    b: HarnessBook,
    fresh: { roster: CharacterOutput[]; speakerId: string | string[] },
  ): Promise<Array<{ kind: string; code?: unknown }>> => {
    const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'main');
    const rec = getManuscript(b.manuscriptId);
    if (!rec) throw new Error('manuscript missing');
    (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(phase1(fresh.speakerId), 'phase1-model');
    await runMainAnalyzerJob(job, rec as never, sel(phase0(fresh.roster), 'phase0-model'), {
      requestedFresh: true,
      allowStage1Shrink: true,
      requestedModel: undefined,
    } as never);
    return events;
  };

  /** Two prior Wrens a dismissal keeps apart (a fresh "Wren Ashby" is ambiguous between them). */
  const twoWrens = (extra: Row[] = []): HarnessBook => {
    const b = seed([
      { ...NARR },
      pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }),
      pr('w2b', 'Wren', { role: 'minor', voiceState: 'generated' }),
      ...extra,
    ]);
    writeHistory(b, { notSamePerson: [{ a: PRIOR_ID, b: 'w2b', at: '2026-11-01T00:00:00.000Z' }] });
    return b;
  };
  const ASHBY = { roster: [NARR, fr(FRESH_ID, 'Wren Ashby')], speakerId: FRESH_ID };
  /** A real second analysis. A plain re-run over a finished cache only replays it (no analyzer
      call), so the cache goes first, the way a Re-parse or a cache miss leaves the book. */
  const reanalyse = async (
    b: HarnessBook,
    fresh: { roster: CharacterOutput[]; speakerId: string | string[] },
  ): ReturnType<typeof run> => {
    await clearAnalysisCache(b.manuscriptId);
    return go(b, fresh);
  };

  /* ---- A12 / F9: the suggestion lifecycle ---- */

  it('A12 (rule 7): an open suggestion survives a second re-analysis, and a repeat ambiguous name joins the open-question row', async () => {
    const b = seed([{ ...NARR }, pr('a1', 'Anna Lee', { role: 'minor' }), pr('a2', 'Anna Fox', { role: 'minor' })]);
    const castIds = ['a1', 'a2', 'narrator', 'q'];
    const open = [['q', 'a1', 'plan'], ['q', 'a2', 'plan']];
    /* "Anna" is ambiguous between the two Annas: a new row, with a question to each. */
    const first = await go(b, { roster: [NARR, fr('q', 'Anna')], speakerId: 'q' });
    expect(errCode(first)).toBeUndefined();
    expect(done(first)).toBe(true);
    expect(pairs(b)).toEqual(open);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(castIds);
    /* The user gives the new row its full name. */
    await withCastLock(b.bookDir, async () => {
      const p = castJsonPath(b.bookDir);
      const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
      writeFileSync(p, JSON.stringify({ characters: cast.characters.map((c) => (c.id === 'q' ? { ...c, name: 'Anna Kay' } : c)) }));
    });

    /* A second analysis emits the same row: the open questions are still open. */
    const second = await reanalyse(b, { roster: [NARR, fr('q', 'Anna')], speakerId: 'q' });
    expect(errCode(second)).toBeUndefined();
    expect(done(second)).toBe(true);
    expect(pairs(b)).toEqual(open);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(castIds);
    expect(row(b, 'q')).toMatchObject({ name: 'Anna Kay' });
    expect(editLines(b)).toEqual({ q: 3 });
    expect(linesById(b.bookDir).q).toBe(3);
    expect(history(b).supersededBy).toEqual({});

    /* The same ambiguous name under another raw id: it joins the row that carries the open
       question (all three Annas are candidates), not a second new row. */
    const third = await reanalyse(b, { roster: [NARR, fr('x2', 'Anna')], speakerId: 'q' });
    expect(errCode(third)).toBeUndefined();
    expect(done(third)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(castIds);
    expect(editLines(b)).toEqual({ q: 3 });
    expect(linesById(b.bookDir).q).toBe(3);
    expect(pairs(b)).toEqual(open);
    expect(history(b).supersededBy).toEqual({ x2: 'q' });
    expect(history(b).supersededByKind).toEqual({ x2: 'analyzer' });
  });

  /* Main-only (one line, R18): Start fresh is a main-job request. */
  if (kind === 'main')
    it("R50 (PR #4103 pass 1 F2): Start fresh carries a stopped run's ledger - its untouched rows are dropped, a user-edited one stays", async () => {
      const b = seed([{ ...NARR }, pr('anna', 'Anna')]);
      const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
      const carl = fr('carl', 'Carl Reyes', { role: 'minor', gender: 'male' });
      /* Leg one stops after its Phase-0b snapshot: boris and carl are on disk with 0 lines, run-owned. */
      setPhase1Hook(abortAtFirstPhase1());
      await go(b, { roster: [NARR, fr('anna', 'Anna'), boris, carl], speakerId: 'anna' });
      setPhase1Hook(undefined);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'boris', 'carl', 'narrator']);
      /* Between the runs the user gives carl a voice. */
      expect((await routeVoice(app, b.bookId, 'carl')).status).toBe(200);
      const events = await runStartFresh(b, { roster: [NARR, fr('anna', 'Anna')], speakerId: 'anna' });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'carl', 'narrator']);
      expect(row(b, 'carl')).toMatchObject({ overrideTtsVoices: { qwen: { name: 'route-voice-carl' } } });
      expect(editLines(b)).toEqual({ anna: 3 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 3, narrator: 0 });
      expect(history(b).supersededBy).toEqual({});
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

  /* Main-only (one line, R18): Start fresh is a main-job request. */
  if (kind === 'main')
    it('P2-3 (b): a Start fresh that throws after clearing the cache keeps the carried ledger, and the next one still drops the row', async () => {
      const b = seed([{ ...NARR }, pr('anna', 'Anna')]);
      const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
      setPhase1Hook(abortAtFirstPhase1());
      await go(b, { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: 'anna' });
      setPhase1Hook(undefined);
      const entry = readCache(b.manuscriptId)?.addedRows?.boris;
      expect((entry as { state?: string } | undefined)?.state).toBe('run-owned');
      /* A fault after the clear: the un-confirm's state.json write (a lock timeout, say). */
      stateSpy.failNext = new Error('EBUSY: resource busy or locked (simulated state.json fault)');
      try {
        const failed = await runStartFresh(b, { roster: [NARR, fr('anna', 'Anna')], speakerId: 'anna' });
        expect(failed.some((e) => e.kind === 'error')).toBe(true);
      } finally {
        stateSpy.failNext = undefined;
      }
      expect(readCache(b.manuscriptId)?.addedRows?.boris).toEqual(entry);
      /* The retried Start fresh still knows boris as the stopped run's own and drops him. */
      const events = await runStartFresh(b, { roster: [NARR, fr('anna', 'Anna')], speakerId: 'anna' });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator']);
      expect(editLines(b)).toEqual({ anna: 3 });
    });

  /* PR #4103 pass 2 P2-3 (a): the stopped leg runs through either job; Start fresh is the main job's. */
  describe('P2-3 (a): Start fresh after a stopped run folds an untouched one-off the next run hears again', () => {
    const body = `${NEUTRAL}\n\nThe Jogger waved.`;
    /* "The Jogger" is a descriptor name: a clean run folds his lines into the male bucket. */
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
    const stoppedRun = async (b: HarnessBook): Promise<void> => {
      setPhase1Hook(abortAtFirstPhase1());
      await go(b, FRESH);
      setPhase1Hook(undefined);
      expect(ids(readCast(b.bookDir))).toContain('the-jogger');
      expect((readCache(b.manuscriptId)?.addedRows?.['the-jogger'] as { state?: string } | undefined)?.state).toBe('run-owned');
    };

    it('an untouched run row lands in the bucket, as on a clean run', async () => {
      const control = seed([{ ...NARR }, pr('anna', 'Anna')], undefined, body);
      expect(done(await run(control.manuscriptId, control.bookDir, 'main', FRESH))).toBe(true);
      expect(ids(readCast(control.bookDir)).sort()).toEqual(['anna', 'narrator', 'unknown-male']);

      const b = seed([{ ...NARR }, pr('anna', 'Anna')], undefined, body);
      await stoppedRun(b);
      const events = await runStartFresh(b, FRESH);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(ids(readCast(control.bookDir)).sort());
      expect(editLines(b)).toEqual(editLines(control));
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 5, 'unknown-male': 4, narrator: 0 });
      expect(readCache(b.manuscriptId)?.addedRows?.['the-jogger']).toBeUndefined();
      expect(history(b).supersededBy).toEqual({});
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    const rename = (b: HarnessBook): Promise<void> =>
      withCastLock(b.bookDir, async () => {
        const p = castJsonPath(b.bookDir);
        const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
        writeFileSync(p, JSON.stringify({ characters: cast.characters.map((c) => (c.id === 'the-jogger' ? { ...c, name: 'Jim the Jogger' } : c)) }));
      });
    /* Between the runs (the Start fresh snapshot sees it), or during the Start fresh run's
       Phase 1 (after its snapshot: only the fold's own fingerprint check sees it). */
    for (const when of ['between the runs', 'during the Start fresh run'] as const) {
      it(`a run row the user renamed ${when} stays its own, with its lines`, async () => {
        const b = seed([{ ...NARR }, pr('anna', 'Anna')], undefined, body);
        await stoppedRun(b);
        if (when === 'between the runs') await rename(b);
        else midRun('phase1', () => rename(b));
        const events = await runStartFresh(b, FRESH);
        expect(errCode(events)).toBeUndefined();
        expect(done(events)).toBe(true);
        expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator', 'the-jogger']);
        expect(row(b, 'the-jogger')).toMatchObject({ name: 'Jim the Jogger' });
        expect(editLines(b)).toEqual({ anna: 5, 'the-jogger': 4 });
        expect(linesById(b.bookDir)).toMatchObject({ anna: 5, 'the-jogger': 4, narrator: 0 });
        expect(readCache(b.manuscriptId)?.addedRows?.['the-jogger']).toEqual({ state: 'added-once', gender: 'male' });
        expect(history(b).supersededBy).toEqual({});
      });
    }
  });

  it('A12 (rule 7): a dismissal survives a re-analysis, a Start fresh and a later merge of one of the pair into a third character', async () => {
    const b = twoWrens([pr('olga', 'Olga Marsh', { role: 'minor' })]);
    const first = await go(b, ASHBY);
    expect(done(first)).toBe(true);
    expect(pairs(b)).toEqual([[FRESH_ID, PRIOR_ID, 'plan'], [FRESH_ID, 'w2b', 'plan']]);

    /* The user says "not the same person" for one of the two questions. */
    expect((await dismissRoute(b, FRESH_ID, 'w2b')).status).toBe(200);
    const kept = [[FRESH_ID, PRIOR_ID, 'plan']];
    const dismissed = (): void => {
      expect(dismissals(b)).toEqual([[PRIOR_ID, 'w2b'], ['w2b', FRESH_ID]].sort());
      expect(row(b, FRESH_ID)!.notLinkedTo).toEqual(expect.arrayContaining([edgeTo(b, 'w2b')]));
      expect(row(b, 'w2b')!.notLinkedTo).toEqual(expect.arrayContaining([edgeTo(b, FRESH_ID)]));
      expect(pairs(b)).toEqual(kept);
    };
    dismissed();

    /* A plain re-run replays the cached plan, which still says "new row, ask about both": its
       suggestions are planned again, and only the dismissal keeps the answered pair out. */
    const replay = await go(b, ASHBY, { seedCache: false });
    expect(errCode(replay)).toBeUndefined();
    expect(done(replay)).toBe(true);
    dismissed();

    /* A re-analysis (reconcile included). */
    const second = await reanalyse(b, ASHBY);
    expect(errCode(second)).toBeUndefined();
    expect(done(second)).toBe(true);
    dismissed();
    expect(editLines(b)).toEqual({ [FRESH_ID]: 3 });

    /* Start fresh keeps it. */
    const fresh = await runStartFresh(b, ASHBY);
    expect(fresh.some((e) => e.kind === 'error')).toBe(false);
    expect(done(fresh)).toBe(true);
    dismissed();
    expect(editLines(b)).toEqual({ [FRESH_ID]: 3 });
    expect(linesById(b.bookDir)[FRESH_ID]).toBe(3);

    /* A later merge of w2b into a third character repoints the record onto it. */
    expect((await mergeRoute(b, 'w2b', 'olga')).status).toBe(200);
    expect(ids(readCast(b.bookDir))).not.toContain('w2b');
    expect(dismissals(b)).toEqual([['olga', PRIOR_ID], ['olga', FRESH_ID]].map(([x, y]) => [x, y] as [string, string]).sort());
    expect(row(b, 'olga')!.notLinkedTo).toEqual(expect.arrayContaining([edgeTo(b, FRESH_ID), edgeTo(b, PRIOR_ID)]));
    const fourth = await reanalyse(b, ASHBY);
    expect(errCode(fourth)).toBeUndefined();
    expect(done(fourth)).toBe(true);
    expect(dismissals(b)).toEqual([['olga', PRIOR_ID], ['olga', FRESH_ID]].map(([x, y]) => [x, y] as [string, string]).sort());
    expect(row(b, 'olga')!.notLinkedTo).toEqual(expect.arrayContaining([edgeTo(b, FRESH_ID), edgeTo(b, PRIOR_ID)]));
    /* The pair is not suggested again, and the open question to the other Wren is still open. */
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', PRIOR_ID, FRESH_ID].sort());
    expect(pairs(b)).toEqual(kept);
    expect(editLines(b)).toEqual({ [FRESH_ID]: 3 });
    expect(history(b).supersededBy).toEqual({ w2b: 'olga' });
    expect(history(b).supersededByKind).toEqual({ w2b: 'user' });
  });

  it('F9: dismiss, then merge the pair, then re-analyse - the roster joins the survivor and re-raises nothing', async () => {
    const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren Kay'), pr('w2b', 'Wren Lee', { role: 'minor' })]);
    expect((await dismissRoute(b, PRIOR_ID, 'w2b')).status).toBe(200);
    expect(dismissals(b)).toEqual([[PRIOR_ID, 'w2b']]);
    expect((await mergeRoute(b, 'w2b', PRIOR_ID)).status).toBe(200);
    /* The merge dropped the record and both edges. */
    expect(dismissals(b)).toEqual([]);
    expect(row(b, PRIOR_ID)!.notLinkedTo ?? []).toEqual([]);
    expect(history(b).supersededBy).toEqual({ w2b: PRIOR_ID });

    const events = await go(b, {
      /* The merged-away id (rule 3) and a bare "Wren" that used to be ambiguous between the two. */
      roster: [NARR, fr('w2b', 'Wren Lee'), fr('wx', 'Wren')],
      speakerId: PRIOR_ID,
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', PRIOR_ID]);
    expect(cast.find((c) => c.id === PRIOR_ID)).toMatchObject({ name: 'Wren Kay', aliases: expect.arrayContaining(['Wren Lee']) });
    expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
    expect(linesById(b.bookDir)[PRIOR_ID]).toBe(3);
    expect(readSuggestions(b.bookDir)).toEqual([]);
    expect(dismissals(b)).toEqual([]);
    expect(history(b).supersededBy).toEqual({ w2b: PRIOR_ID, wx: PRIOR_ID });
    expect(history(b).supersededByKind).toMatchObject({ wx: 'analyzer' });
  });

  /* ---- A13: a merge and a dismissal made during the run ---- */

  for (const phase of ['phase0', 'phase1'] as const) {
    it(`A13 (${phase}): a merge and a dismissal made during the run survive ${phase === 'phase0' ? 'the Phase-0b snapshot, the rolls and the persist' : 'the rolls and the persist'}`, async () => {
      const b = seed([
        { ...NARR },
        pr(PRIOR_ID, 'Wren'),
        pr('kit', 'Kit', { role: 'minor', voiceState: 'locked', voiceId: 'kit-voice' }),
        pr('rae', 'Rae', { role: 'minor' }),
        pr('olga', 'Olga', { role: 'minor' }),
      ]);
      const m = midRun(phase, async () => [
        (await mergeRoute(b, 'kit', 'rae')).status,
        (await dismissRoute(b, 'olga', 'rae')).status,
      ]);
      const events = await go(b, { ...ASHBY, speakerId: PRIOR_ID });
      expect(await m.result()).toEqual([200, 200]);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['narrator', 'olga', 'rae', PRIOR_ID]);
      expect(cast.find((c) => c.id === 'rae')).toMatchObject({ name: 'Rae', aliases: expect.arrayContaining(['Kit']) });
      expect(row(b, 'olga')!.notLinkedTo).toEqual([edgeTo(b, 'rae')]);
      expect(row(b, 'rae')!.notLinkedTo).toEqual(expect.arrayContaining([edgeTo(b, 'olga')]));
      expect(dismissals(b)).toEqual([['olga', 'rae']]);
      expect(history(b).supersededBy).toEqual({ kit: 'rae', [FRESH_ID]: PRIOR_ID });
      expect(history(b).supersededByKind).toEqual({ kit: 'user', [FRESH_ID]: 'analyzer' });
      expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
      expect(linesById(b.bookDir)[PRIOR_ID]).toBe(3);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });
  }

  /* ---- A19 (rule 11): a row the run added and the fold drops ---- */

  describe('A19 (rule 11): a fold-dropped run-added row', () => {
    const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    const BORIS_RUN = { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: 'anna' };
    const annaBook = (): HarnessBook => seed([{ ...NARR }, pr('anna', 'Anna')]);

    it('A19: a fold-dropped run-owned row is gone; one the user gave a voice mid-run through a voice route is kept', async () => {
      const b = annaBook();
      const m = midRun('phase1', async () => (await routeVoice(app, b.bookId, 'boris')).status);
      const events = await go(b, BORIS_RUN);
      expect(await m.result()).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['anna', 'boris', 'narrator']);
      expect(row(b, 'boris')).toMatchObject({
        name: 'Boris Vane',
        overrideTtsVoices: { qwen: { name: 'route-voice-boris' } },
        lines: 0,
      });
      expect(editLines(b)).toEqual({ anna: 3 });
      expect(linesById(b.bookDir).anna).toBe(3);
      expect(history(b).supersededBy).toEqual({});
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('A19 negative: a fold-dropped run-added row with no route edit is deleted', async () => {
      const b = annaBook();
      /* The same wait at the same point, with nothing written: only the voice differs. */
      midRun('phase1', async () => undefined);
      const events = await go(b, BORIS_RUN);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator']);
      expect(editLines(b)).toEqual({ anna: 3 });
      expect(linesById(b.bookDir).anna).toBe(3);
      expect(history(b).supersededBy).toEqual({});
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    /* Subset-only (one line, R18): the first run is a main run; the subset Retry after it is the subject. */
    if (kind === 'subset')
      it('F3 (PR #4103 pass 1): a subset Retry stopped in Phase 0a does not re-add a row the main persist fold-dropped', async () => {
        const b = annaBook();
        expect(done(await run(b.manuscriptId, b.bookDir, 'main', BORIS_RUN))).toBe(true);
        expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator']);
        expect(readCache(b.manuscriptId)!.matchPlan?.decisions.boris).toBeUndefined();
        /* Stopped at chapter 3's Phase-0 call: with two chapters in parallel, an earlier
           chapter's Phase-0a snapshot has run, and the subset never reaches its finalise
           (whose own new rows are the confirmed R42 case, not this one). */
        setPhase0Hook(async (ch) => {
          if (ch !== 3) return;
          getLastJob()?.controller.abort();
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        });
        await runSubsetRetry(b, BORIS_RUN);
        expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator']);
        expect(editLines(b)).toEqual({ anna: 3 });
        expect(linesById(b.bookDir)).toMatchObject({ anna: 3, narrator: 0 });
        expect(history(b).supersededBy).toEqual({});
        expect(readSuggestions(b.bookDir)).toEqual([]);
      });
  });

  /* ---- Rule 13 and degraded history ---- */

  /** What the attribution health reports for the book's cache, the way `measure-attribution` reads it. */
  const demotedNarrator = async (b: HarnessBook): Promise<number | undefined> =>
    (await resolveAttributionState(b.bookDir)).measurement?.demotedNarrator;
  const cacheTakes = (b: HarnessBook) => Object.values(readCache(b.manuscriptId)!.chapters).flat();

  it('A20 / Review Focus 4: a mid-run merge whose history write failed answered 500; the source stays gone and its lines land on the narrator, with no attribution_drift', async () => {
    /* The main speaker is the row that is merged away, so every spoken line is rerouted. */
    const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }), pr('olga', 'Olga', { role: 'minor' })], undefined, BODY);
    const failed = failNextRetirement();
    const m = midRun('phase1', () => mergeRoute(b, PRIOR_ID, 'olga'));
    const events = await go(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
    expect(failed.calls()).toBe(1);
    expect(((await m.result()) as request.Response).status).toBe(500);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    /* The source stays gone; the merge's other writes landed. */
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', 'olga']);
    expect(history(b).supersededBy).toEqual({});
    /* Its lines: on the narrator in the edits and in the cache, each marked with where it came from. */
    const edits = readEdits(b.bookDir);
    expect(edits).toHaveLength(3);
    for (const s of edits) expect(s).toMatchObject({ characterId: 'narrator', priorCharacterId: PRIOR_ID });
    expect(cacheTakes(b)).toHaveLength(3);
    for (const s of cacheTakes(b)) expect(s).toMatchObject({ characterId: 'narrator', priorCharacterId: PRIOR_ID });
    expect(linesById(b.bookDir).narrator).toBe(3);
    expect(linesById(b.bookDir).olga ?? 0).toBe(0);
    /* ...and they show in attribution review: one demoted spoken span per chapter. */
    expect(await demotedNarrator(b)).toBe(3);
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('Review Focus 4: a plain mid-run delete of the main speaker never trips the drift gate; its lines are on the narrator', async () => {
    const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }), pr('olga', 'Olga', { role: 'minor' })], undefined, BODY);
    const m = midRun('phase1', () => deleteRow(b, PRIOR_ID));
    const events = await go(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
    await m.result();
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga']);
    const edits = readEdits(b.bookDir);
    expect(edits).toHaveLength(3);
    for (const s of edits) expect(s).toMatchObject({ characterId: 'narrator', priorCharacterId: PRIOR_ID });
    expect(cacheTakes(b)).toHaveLength(3);
    for (const s of cacheTakes(b)) expect(s).toMatchObject({ characterId: 'narrator', priorCharacterId: PRIOR_ID });
    expect(linesById(b.bookDir).narrator).toBe(3);
    expect(await demotedNarrator(b)).toBe(3);
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  /* The two tests above run 3 lines, under the drift gate's 100-sentence floor, so they cannot
     show the gate staying quiet. These run 120 on the deleted or merged-away main speaker. */
  it('Review Focus 4 (drift gate live): a merge-away of the main speaker whose history write failed does not end the run with attribution_drift', async () => {
    const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }), pr('olga', 'Olga', { role: 'minor' })], undefined, BODY);
    failNextRetirement();
    const m = midRun('phase1', () => mergeRoute(b, PRIOR_ID, 'olga'));
    const events = await runLots(b, [NARR, WREN_FRESH], [PRIOR_ID], 40, kind);
    expect(((await m.result()) as request.Response).status).toBe(500);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga']);
    expect(editLines(b)).toEqual({ narrator: 120 });
    for (const s of readEdits(b.bookDir)) expect(s.priorCharacterId).toBe(PRIOR_ID);
    expect(linesById(b.bookDir).narrator).toBe(120);
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('Review Focus 4 (drift gate live): a plain delete of the main speaker does not end the run with attribution_drift', async () => {
    const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }), pr('olga', 'Olga', { role: 'minor' })], undefined, BODY);
    const m = midRun('phase1', () => deleteRow(b, PRIOR_ID));
    const events = await runLots(b, [NARR, WREN_FRESH], [PRIOR_ID], 40, kind);
    await m.result();
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga']);
    expect(editLines(b)).toEqual({ narrator: 120 });
    for (const s of readEdits(b.bookDir)) expect(s.priorCharacterId).toBe(PRIOR_ID);
    expect(linesById(b.bookDir).narrator).toBe(120);
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('item 3: a row the run added and the user deleted mid-run stays deleted, reported and rerouted to the narrator', async () => {
    const b = seed([{ ...NARR }, pr('anna', 'Anna')]);
    const m = midRun('phase1', () => deleteRow(b, 'boris'));
    const events = await go(b, {
      roster: [NARR, fr('anna', 'Anna'), fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' })],
      speakerId: two('anna', 'boris'),
    });
    await m.result();
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator']);
    expect(editLines(b)).toEqual({ anna: 5, narrator: 4 });
    const rerouted = readEdits(b.bookDir).filter((s) => s.characterId === 'narrator');
    for (const s of rerouted) expect(s.priorCharacterId).toBe('boris');
    expect(linesById(b.bookDir)).toMatchObject({ anna: 5, narrator: 4 });
    /* A user delete sticks: the row is known as added-once, never re-added. */
    expect(readCache(b.manuscriptId)!.addedRows?.boris).toEqual({ state: 'added-once', gender: 'male' });
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it("#4100: a narrator row deleted mid-run is re-created and keeps the run's narrator lines", async () => {
    const b = seed([{ ...NARR, overrideTtsVoices: { kokoro: { name: 'bm_george' } } }, pr(PRIOR_ID, 'Wren')]);
    const m = midRun('phase1', () => deleteRow(b, 'narrator'));
    const events = await go(b, {
      roster: [NARR, fr(FRESH_ID, 'Wren Ashby')],
      speakerId: 'narrator',
    });
    await m.result();
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const edits = readEdits(b.bookDir);
    expect(edits).toHaveLength(3);
    for (const s of edits) expect(s.characterId).toBe('narrator');
    for (const s of cacheTakes(b)) expect(s.characterId).toBe('narrator');
    expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    /* The narrator is exempt from rule 13 (#4100): the row is re-created, nothing is restored onto
       it (no voice), and the run's narrator lines stay on it, not marked as rerouted. */
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', PRIOR_ID].sort());
    expect(row(b, 'narrator')).not.toHaveProperty('overrideTtsVoices');
    for (const s of edits) expect(s.priorCharacterId).toBeUndefined();
    expect(cacheTakes(b)).toHaveLength(3);
    for (const s of cacheTakes(b)) expect(s.priorCharacterId).toBeUndefined();
    expect(editLines(b)).toEqual({ narrator: 3 });
    expect(linesById(b.bookDir).narrator).toBe(3);
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('#4100: a narrator row this run added and a foreign write wiped is re-created', async () => {
    const b = seed([pr('anna', 'Anna')]);
    const m = midRun('phase1', async () => {
      expect(row(b, 'narrator')).toBeDefined();
      await deleteRow(b, 'narrator');
    });
    const events = await go(b, {
      roster: [NARR, fr('anna', 'Anna')],
      speakerId: two('anna', 'narrator'),
    });
    await m.result();
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator']);
    for (const s of readEdits(b.bookDir).filter((e) => e.characterId === 'narrator')) {
      expect(s.priorCharacterId).toBeUndefined();
    }
    expect(linesById(b.bookDir).narrator).toBe(editLines(b).narrator);
  });

  it('#4100: a wiped char-narrator row is re-created under its own id', async () => {
    const b = seed([{ ...NARR, id: 'char-narrator' }, pr(PRIOR_ID, 'Wren')]);
    const m = midRun('phase1', () => deleteRow(b, 'char-narrator'));
    const events = await go(b, {
      roster: [NARR, fr(FRESH_ID, 'Wren Ashby')],
      speakerId: 'narrator',
    });
    await m.result();
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = ids(readCast(b.bookDir));
    expect(cast).toContain('char-narrator');
    expect(cast).not.toContain('narrator');
    const edits = readEdits(b.bookDir);
    expect(edits.length).toBeGreaterThan(0);
    for (const s of edits) {
      expect(s.characterId).toBe('char-narrator');
      expect(s.priorCharacterId).toBeUndefined();
    }
    expect(linesById(b.bookDir)['char-narrator']).toBe(edits.length);
    for (const s of cacheTakes(b)) {
      expect(s.characterId).toBe('narrator');
      expect(s.priorCharacterId).toBeUndefined();
    }
  });

  /* ---- Review Focus 2 and 3 ---- */

  it('Review Focus 2: told-apart twins plus a third fresh Wren give a new row, suggestions to both, and no inherited "not Y"', async () => {
    const b = seed([
      { ...NARR },
      pr('wren-a', 'Wren', { notLinkedTo: ['wren-b'] }),
      pr('wren-b', 'Wren', { notLinkedTo: ['wren-a'] }),
    ]);
    writeHistory(b, { notSamePerson: [{ a: 'wren-a', b: 'wren-b', at: '2026-11-01T00:00:00.000Z' }] });
    const events = await go(b, {
      roster: [NARR, fr('wren-a', 'Wren'), fr('wren-b', 'Wren'), fr('wren-c', 'Wren')],
      speakerId: ['wren-a', 'wren-b', 'wren-c'],
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', 'wren-a', 'wren-b', 'wren-c']);
    /* The third Wren is its own row and holds neither twin's decline. */
    const third = cast.find((c) => c.id === 'wren-c')!;
    expect(third).not.toHaveProperty('matchedFrom');
    expect(third.notLinkedTo ?? []).toEqual([]);
    /* Each twin still declines the other (the reconcile adds the record-backed edge beside the seeded one). */
    expect(cast.find((c) => c.id === 'wren-a')!.notLinkedTo).toEqual(expect.arrayContaining(['wren-b']));
    expect(cast.find((c) => c.id === 'wren-b')!.notLinkedTo).toEqual(expect.arrayContaining(['wren-a']));
    expect(JSON.stringify(third)).not.toMatch(/wren-[ab]/);
    expect(pairs(b)).toEqual([['wren-c', 'wren-a', 'plan'], ['wren-c', 'wren-b', 'plan']]);
    expect(editLines(b)).toEqual({ 'wren-a': 3, 'wren-b': 3, 'wren-c': 3 });
    expect(history(b).supersededBy).toEqual({});
  });

  it('Review Focus 3: a user merge whose source is this run\'s new row, between Phase 0b and the persist, resolves onto the survivor', async () => {
    const b = seed([{ ...NARR }, pr('olga', 'Olga', { role: 'minor' })]);
    const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    /* Every roll made after the merge answered, before the persist: what the edits file says then. */
    let merged = false;
    const rolled: string[][] = [];
    rollSpy.isPlanned = () => merged;
    rollSpy.after = (mergedAtCall) => {
      if (mergedAtCall) rolled.push(readEdits(b.bookDir).map((s) => String(s.characterId)));
    };
    const m = midRun('phase1', async () => {
      const res = await mergeRoute(b, 'boris', 'olga');
      merged = true;
      return res;
    });
    const events = await go(b, { roster: [NARR, boris], speakerId: 'boris' });
    /* The new row was already in cast.json (the Phase-0b snapshot) when the user merged it away. */
    expect(((await m.result()) as request.Response).status).toBe(200);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', 'olga']);
    expect(cast.find((c) => c.id === 'olga')).toMatchObject({ name: 'Olga', aliases: expect.arrayContaining(['Boris Vane']) });
    expect(editLines(b)).toEqual({ olga: 3 });
    expect(linesById(b.bookDir).olga).toBe(3);
    /* R34: the cache takes and the mid-run rolled edits speak the survivor too, though the merged-away
       row is one this run added. */
    expect(rolled.length).toBeGreaterThan(0);
    for (const ids of rolled) expect(ids).toEqual(expect.not.arrayContaining(['boris']));
    for (const ids of rolled) expect(ids.length).toBeGreaterThan(0);
    for (const ids of rolled) expect(ids).toEqual(expect.arrayContaining(['olga']));
    expect(cacheTakes(b)).toHaveLength(3);
    for (const s of cacheTakes(b)) expect(s.characterId).toBe('olga');
    expect(readCache(b.manuscriptId)!.matchPlan?.decisions.boris).toMatchObject({ kind: 'join', priorId: 'olga' });
    expect(history(b).supersededBy).toEqual({ boris: 'olga' });
    expect(history(b).supersededByKind).toEqual({ boris: 'user' });
    expect(readSuggestions(b.bookDir)).toEqual([]);
    /* The merged-away row is not left in the ledger as a row to delete or re-add. */
    expect(readCache(b.manuscriptId)!.addedRows?.boris).toBeUndefined();
  });

  it('Review Focus 3 (resume): a merge of a row the stopped leg added, made during the resume, reaches the rolls and the cache', async () => {
    const b = seed([{ ...NARR }, pr('olga', 'Olga', { role: 'minor' })]);
    const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    const BORIS = { roster: [NARR, boris], speakerId: 'boris' };
    /* Leg one: stopped after the Phase-0b snapshot, which left boris in cast.json. */
    setPhase1Hook(abortAtFirstPhase1());
    await go(b, BORIS);
    setPhase1Hook(undefined);
    expect(ids(readCast(b.bookDir))).toContain('boris');
    /* Leg two: the resume reads boris as a prior row; the user merges it away mid-run. */
    let merged = false;
    const rolled: string[][] = [];
    rollSpy.isPlanned = () => merged;
    rollSpy.after = (mergedAtCall) => {
      if (mergedAtCall) rolled.push(readEdits(b.bookDir).map((s) => String(s.characterId)));
    };
    const m = midRun('phase1', async () => {
      const res = await mergeRoute(b, 'boris', 'olga');
      merged = true;
      return res;
    });
    const events = await go(b, BORIS, { seedCache: false });
    expect(((await m.result()) as request.Response).status).toBe(200);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(rolled.length).toBeGreaterThan(0);
    for (const r of rolled) {
      expect(r).toEqual(expect.arrayContaining(['olga']));
      expect(r).toEqual(expect.not.arrayContaining(['boris']));
    }
    expect(cacheTakes(b)).toHaveLength(3);
    for (const s of cacheTakes(b)) expect(s.characterId).toBe('olga');
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga']);
    expect(editLines(b)).toEqual({ olga: 3 });
    expect(linesById(b.bookDir).olga).toBe(3);
    expect(history(b).supersededBy).toEqual({ boris: 'olga' });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  /* ---- PR #4103 pass 1 O2: a mid-run merge of a row the run added, below the fold's line count ---- */

  describe('O2: a mid-run merge of a below-minLines run-added row is honoured by the dedup and the fold', () => {
    const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    const borisVane = fr('boris-vane', 'Boris Vane', { role: 'minor', gender: 'male' });
    const olgaBook = (): HarnessBook => seed([{ ...NARR }, pr('anna', 'Anna'), pr('olga', 'Olga', { role: 'minor' })]);
    /** Merge boris into olga once Phase 1 starts (after the Phase-0b snapshot wrote boris). */
    const mergeBorisIntoOlga = (b: HarnessBook) => midRun('phase1', () => mergeRoute(b, 'boris', 'olga'));
    /** After the run: boris is gone for good, the merge is the cache's decision and the user's record. */
    const expectMergeHonoured = (b: HarnessBook): void => {
      expect(readCache(b.manuscriptId)!.matchPlan?.decisions.boris).toMatchObject({ kind: 'join', priorId: 'olga', tier: 'merge' });
      expect(readCache(b.manuscriptId)!.addedRows?.boris).toBeUndefined();
      expect(history(b).supersededBy).toEqual({ boris: 'olga' });
      expect(history(b).supersededByKind).toEqual({ boris: 'user' });
      expect((history(b) as { displaced?: Record<string, string> }).displaced?.boris).toBeUndefined();
      expect(readSuggestions(b.bookDir)).toEqual([]);
    };

    it('O2: the one line lands on the survivor, not in a bucket; a second run does not re-add the row', async () => {
      const b = olgaBook();
      const FRESH = {
        roster: [NARR, fr('anna', 'Anna'), boris],
        speakerId: 'anna',
      };
      const script = phase1Script((ch) => (ch === 1 ? ['anna', 'boris'] : ['anna']));
      const m = mergeBorisIntoOlga(b);
      const events = await go(b, FRESH, { phase1: script });
      expect(((await m.result()) as request.Response).status).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator', 'olga']);
      expect(row(b, 'olga')).toMatchObject({ name: 'Olga', aliases: expect.arrayContaining(['Boris Vane']) });
      expect(editLines(b)).toEqual({ anna: 3, olga: 1 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 3, olga: 1, narrator: 0 });
      expectMergeHonoured(b);

      setPhase1Hook(undefined);
      /* The cached plan now joins boris to olga, so the Phase-1 prompt names olga: the
         analyzer speaks the plan-applied id, as in A1. */
      const again = await go(b, FRESH, {
        phase1: phase1Script((ch) => (ch === 1 ? ['anna', 'olga'] : ['anna'])),
        seedCache: false,
      });
      expect(errCode(again)).toBeUndefined();
      expect(done(again)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator', 'olga']);
      expect(editLines(b)).toEqual({ anna: 3, olga: 1 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 3, olga: 1, narrator: 0 });
      expectMergeHonoured(b);
    });

    it('O2 (same-name sibling): the merged row\'s line goes to the survivor, not to the other "Boris Vane"', async () => {
      const b = olgaBook();
      const FRESH = { roster: [NARR, fr('anna', 'Anna'), boris, borisVane], speakerId: 'anna' };
      const script = phase1Script((ch) => (ch === 1 ? ['anna', 'boris', 'boris-vane'] : ['anna', 'boris-vane']));
      const m = mergeBorisIntoOlga(b);
      const events = await go(b, FRESH, { phase1: script });
      expect(((await m.result()) as request.Response).status).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'boris-vane', 'narrator', 'olga']);
      expect(editLines(b)).toEqual({ anna: 3, olga: 1, 'boris-vane': 3 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 3, olga: 1, 'boris-vane': 3, narrator: 0 });
      expectMergeHonoured(b);
    });

    /* Main-only (one line, R18): only the main job awaits (its Phase-2 sleep and settings read) between Phase 1 and its dedup. */
    if (kind === 'main')
      it('P3-2 (PR #4103 pass 3): a merge landing in the settings read before the dedup still reaches the survivor, not the sibling', async () => {
        const b = olgaBook();
        const FRESH = { roster: [NARR, fr('anna', 'Anna'), boris, borisVane], speakerId: 'anna' };
        const script = phase1Script((ch) => (ch === 1 ? ['anna', 'boris', 'boris-vane'] : ['anna', 'boris-vane']));
        /* The job's settings read after the Phase-2 sleep: the first one once Phase 2 is under way. */
        let job: { replay: { lastPhase: { phaseId?: number } | null } } | undefined;
        let merged: request.Response | undefined;
        settingsSpy.before = async () => {
          if (merged || job?.replay.lastPhase?.phaseId !== 2) return;
          merged = await mergeRoute(b, 'boris', 'olga');
        };
        let events: Awaited<ReturnType<typeof go>>;
        try {
          events = await go(b, FRESH, { phase1: script, onJob: (j) => (job = j as unknown as typeof job) });
        } finally {
          settingsSpy.before = undefined;
        }
        expect(merged?.status).toBe(200);
        expect(errCode(events)).toBeUndefined();
        expect(done(events)).toBe(true);
        expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'boris-vane', 'narrator', 'olga']);
        expect(editLines(b)).toEqual({ anna: 3, olga: 1, 'boris-vane': 3 });
        expect(linesById(b.bookDir)).toMatchObject({ anna: 3, olga: 1, 'boris-vane': 3, narrator: 0 });
        expectMergeHonoured(b);
      });

    /* Main-only (one line, R18): only the main job reads the cast for its fold protect set (P2-3). */
    if (kind === 'main')
      it('M-c (PR #4103 pass 4): a merge landing in the fold protect-set cast read is honoured by the fold', async () => {
        const b = olgaBook();
        const FRESH = { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: 'anna' };
        const script = phase1Script((ch) => (ch === 1 ? ['anna', 'boris'] : ['anna']));
        /* A run-owned entry on a row the plan joins makes the protect set read the cast (P2-3);
           its stale fingerprint keeps the row protected, as a user-edited row is. */
        await saveAnalysisCache(b.manuscriptId, { version: ANALYSIS_CACHE_VERSION, chapters: {}, addedRows: { anna: { state: 'run-owned', fp: 'stale' } } } as never);
        let job: { replay: { lastPhase: { phaseId?: number } | null } } | undefined;
        let merged: request.Response | undefined;
        castIoSpy.beforePriorRead = async () => {
          if (merged || job?.replay.lastPhase?.phaseId !== 2) return;
          merged = await mergeRoute(b, 'boris', 'olga');
        };
        let events: Awaited<ReturnType<typeof go>>;
        try {
          events = await go(b, FRESH, { phase1: script, seedCache: false, onJob: (j) => (job = j as unknown as typeof job) });
        } finally {
          castIoSpy.beforePriorRead = undefined;
        }
        expect(merged?.status).toBe(200);
        expect(errCode(events)).toBeUndefined();
        expect(done(events)).toBe(true);
        expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator', 'olga']);
        expect(editLines(b)).toEqual({ anna: 3, olga: 1 });
        expect(linesById(b.bookDir)).toMatchObject({ anna: 3, olga: 1, narrator: 0 });
        expectMergeHonoured(b);
      });

    it('P2-2 (PR #4103 pass 2): a merge landing after the first collapse, before the fold, is honoured', async () => {
      const b = olgaBook();
      const FRESH = { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: 'anna' };
      const script = phase1Script((ch) => (ch === 1 ? ['anna', 'boris'] : ['anna']));
      /* The front-matter guard's classifier call sits after the dedup's collapse and before
         the fold in both jobs (boris, 1 line in the first chapter, is its candidate). */
      let merged: request.Response | undefined;
      setNonStoryHook(async () => {
        merged ??= await mergeRoute(b, 'boris', 'olga');
      });
      const events = await go(b, FRESH, { phase1: script });
      expect(merged?.status).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'narrator', 'olga']);
      expect(row(b, 'olga')).toMatchObject({ name: 'Olga', aliases: expect.arrayContaining(['Boris Vane']) });
      expect(editLines(b)).toEqual({ anna: 3, olga: 1 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 3, olga: 1, narrator: 0 });
      expectMergeHonoured(b);
    });

    /* Subset-only (one line, R14): the main job reaches its plan save with a reused plan only on
       a resume whose Phase 0 is cached, so no analyzer seam runs between its cache load and the save. */
    if (kind === 'subset')
      it("O2 (b): a merge during the subset's Phase 0a is not undone by its plan save, though the run stops before its persist", async () => {
        const b = olgaBook();
        const FRESH = { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: 'anna' };
        const both = phase1Script(() => ['anna', 'boris']);
        expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH, { phase1: both }))).toBe(true);
        expect(readCache(b.manuscriptId)!.matchPlan?.decisions.boris).toMatchObject({ kind: 'new', id: 'boris' });
        const m = midRun('phase0', () => mergeRoute(b, 'boris', 'olga'));
        setPhase1Hook(abortAtFirstPhase1());
        await runSubsetRetry(b, FRESH, { phase1: both });
        expect(((await m.result()) as request.Response).status).toBe(200);
        expect(readCache(b.manuscriptId)!.matchPlan?.decisions.boris).toMatchObject({ kind: 'join', priorId: 'olga', tier: 'merge' });
        expect(ids(readCast(b.bookDir))).not.toContain('boris');
        expect(history(b).supersededBy).toEqual({ boris: 'olga' });
      });
  });

  /* ---- PR #4103 pass 2 P2-1: a merge of a fold bucket never poisons the cached plan ---- */

  it('P2-1 / R53: after the user merges the fold bucket into a character, re-analyses on the cached plan complete and put their background lines on a fresh bucket', async () => {
    const b = seed(
      [{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })],
      undefined,
      `${NEUTRAL}\n\nThe Jogger waved.`,
    );
    /* "The Jogger" is a descriptor name: the fold puts his lines in the male bucket. */
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
    expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
    expect(editLines(b)).toEqual({ anna: 5, 'lord-vane': 4 });
    /* R56: the merge records the bucket for the renders; no run follows it. */
    expect(history(b).supersededBy).toEqual({ 'unknown-male': 'lord-vane' });
    /* The merge itself gave the character the bucket's names; the runs below add none. */
    const mergedAliases = row(b, 'lord-vane')!.aliases;
    expect(mergedAliases).toEqual(['Unknown male', 'The Jogger']);
    /* Two re-analyses on the real cache (no clearing): a subset Retry, or a non-fresh main run. */
    for (const pass of [1, 2]) {
      await reattribute(b);
      const events = await go(b, FRESH, { seedCache: false });
      expect(errCode(events), `pass ${pass}`).toBeUndefined();
      expect(done(events), `pass ${pass}`).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'lord-vane', 'narrator', 'unknown-male']);
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 5, 'unknown-male': 4, narrator: 0 });
      /* The character gains no line (none in the edits above) and no alias from this run. */
      expect(row(b, 'lord-vane')!.aliases).toEqual(mergedAliases);
      /* R56: the fresh bucket displaces the merge's render-only entry. */
      expect(history(b).supersededBy).toEqual({});
      expect((history(b) as { displaced?: Record<string, string> }).displaced?.['unknown-male']).toBe('lord-vane');
      expect(readSuggestions(b.bookDir)).toEqual([]);
    }
  }, LOADED_BOX_TIMEOUT_MS);

  /* #5232 pass 1: a non-fresh main run replays the saved edits, a user's bucket merge included, so the
     resume gives the merged-away bucket no line. The persist must not add it back as an empty row, or
     displace the merge's render-only record (R53 / R56). Main-only: this test's subset leg would
     re-attribute every chapter (the harness's `go` targets them all); Generate's Re-analyse attributes
     only its target chapter and replays the rest, which the "one-chapter" tests below cover. */
  if (kind === 'main')
    it('P2-1 / R53 (#5232): a non-fresh run after the bucket merge adds no empty bucket row and keeps the merge record', async () => {
      const b = seed(
        [{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })],
        undefined,
        `${NEUTRAL}\n\nThe Jogger waved.`,
      );
      const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
      const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
      const mergedAliases = row(b, 'lord-vane')!.aliases;
      for (const pass of [1, 2]) {
        const events = await go(b, FRESH, { seedCache: false });
        expect(errCode(events), `pass ${pass}`).toBeUndefined();
        expect(done(events), `pass ${pass}`).toBe(true);
        expect(ids(readCast(b.bookDir)).sort(), `pass ${pass}`).toEqual(['anna', 'lord-vane', 'narrator']);
        expect(editLines(b), `pass ${pass}`).toEqual({ anna: 5, 'lord-vane': 4 });
        expect(row(b, 'lord-vane')!.aliases, `pass ${pass}`).toEqual(mergedAliases);
        expect(history(b).supersededBy, `pass ${pass}`).toEqual({ 'unknown-male': 'lord-vane' });
        expect((history(b) as { displaced?: Record<string, string> }).displaced?.['unknown-male'], `pass ${pass}`).toBeUndefined();
        const resolver = buildCastResolver(readCast(b.bookDir) as Array<{ id: string }>, readHistory(b.bookDir) as never);
        expect(resolver.resolve('unknown-male')?.character.id, `pass ${pass}`).toBe('lord-vane');
        expect(readSuggestions(b.bookDir), `pass ${pass}`).toEqual([]);
      }
    }, LOADED_BOX_TIMEOUT_MS);

  /* #5232 pass 2: a bucket the user merged away comes back line-less on a resume (a non-fresh main run) or a
     Re-analyse of ONE chapter that is not the bucket's (the subset job, which replays the rest). It is not
     added back, whether the fold made the bucket or stage 1 named it. No snapshot writes a placeholder of a
     bucket merged away before it; a run-owned placeholder an earlier snapshot left on disk (a degraded history
     read, or code from before this fix) is ignored by the persist and dropped by the overlay. */
  describe('#5232 pass 2: a merged-away catch-all bucket the run gives no line is not re-added', () => {
    const body = `${NEUTRAL}\n\nThe Jogger waved.`;
    const onlyAnna = phase1Script(() => ['anna', 'anna', 'anna']);
    /** A main resume on the cache the first run left, or a subset Re-analyse of chapter 1 alone. */
    const resume = async (b: HarnessBook, fresh: { roster: CharacterOutput[]; speakerId: string | string[] }) => {
      if (kind === 'main') return go(b, fresh, { seedCache: false, phase1: onlyAnna });
      const rec = getManuscript(b.manuscriptId)!;
      const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'subset');
      await runSubsetAnalyzerJob(
        job,
        rec as never,
        sel(phase0(fresh.roster), 'phase0-model'),
        sel(onlyAnna, 'phase1-model'),
        rec.chapterHints.filter((h) => h.id === 1),
        true,
      );
      return events;
    };
    const expectMergeKept = (b: HarnessBook, bucket: string, into: string, label: string): void => {
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort(), label).toEqual(['anna', into, 'narrator']);
      expect(editLines(b)[bucket], label).toBeUndefined();
      expect(history(b).supersededBy, label).toEqual({ [bucket]: into });
      expect((history(b) as { displaced?: Record<string, string> }).displaced?.[bucket], label).toBeUndefined();
      const resolver = buildCastResolver(cast as Array<{ id: string }>, readHistory(b.bookDir) as never);
      expect(resolver.resolve(bucket)?.character.id, label).toBe(into);
      expect(readSuggestions(b.bookDir), label).toEqual([]);
    };

    it('stage 1 names the male bucket itself: merged into Lord Vane, the resume leaves no empty bucket row', async () => {
      const b = seed([{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })], undefined, body);
      const bucket = fr('unknown-male', 'Unknown male', { role: 'minor', gender: 'male' });
      const S1 = { roster: [NARR, fr('anna', 'Anna'), bucket], speakerId: 'anna' };
      const first = phase1Script((ch) => (ch === 3 ? ['unknown-male', 'unknown-male', 'unknown-male'] : ['anna', 'anna', 'anna']));
      expect(done(await go(b, S1, { phase1: first }))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 6, 'unknown-male': 3 });
      expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
      expect(history(b).supersededBy).toEqual({ 'unknown-male': 'lord-vane' });
      const events = await resume(b, S1);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expectMergeKept(b, 'unknown-male', 'lord-vane', kind);
    });

    it('the fold makes the bucket, merged into Lord Vane: a Re-analyse of one chapter that is not its leaves no empty row', async () => {
      const b = seed([{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })], undefined, body);
      const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
      const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
      expect(done(await go(b, FRESH))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
      const events = await resume(b, FRESH);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expectMergeKept(b, 'unknown-male', 'lord-vane', kind);
    });

    it('the FEMALE bucket merged into Lady Vane is kept out the same way', async () => {
      const b = seed([{ ...NARR }, pr('anna', 'Anna'), pr('lady-vane', 'Lady Vane', { voiceState: 'locked' })], undefined, body);
      const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'female', evidence: [{ quote: 'The Jogger waved' }] });
      const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
      expect(done(await go(b, FRESH))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-female': 4 });
      expect((await mergeRoute(b, 'unknown-female', 'lady-vane')).status).toBe(200);
      const events = await resume(b, FRESH);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expectMergeKept(b, 'unknown-female', 'lady-vane', kind);
    });

    /* #5232 pass 3: a run stopped after its plan snapshot must not leave a merged-away bucket behind either.
       The snapshot (the main job's Phase 0b, the subset job's finalise and Phase-0a snapshots) skips the bucket, so no run
       owns a placeholder of it for the next job to carry as another run's row (invariant 6 keeps that one).
       Both legs below are job-independent drivers, so they run once. */
    if (kind === 'main') {
      /** A subset run on `chapterIds` (with the cache the last run left), stopped at its first Phase-1 call or run to the end. */
      const subsetOn = async (b: HarnessBook, fresh: { roster: CharacterOutput[]; speakerId: string }, chapterIds: number[], stop: boolean): Promise<void> => {
        const rec = getManuscript(b.manuscriptId)!;
        const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'subset');
        if (stop)
          setPhase1Hook(async () => {
            job.controller.abort();
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          });
        await runSubsetAnalyzerJob(
          job,
          rec as never,
          sel(phase0(fresh.roster), 'phase0-model'),
          sel(onlyAnna, 'phase1-model'),
          rec.chapterHints.filter((h) => chapterIds.includes(h.id)),
          true,
        );
        setPhase1Hook(undefined);
        expect(done(events), `subset ${chapterIds} stop=${stop}`).toBe(!stop);
        if (!stop) expect(errCode(events)).toBeUndefined();
      };
      /** Leaves `chapterId` with no sentences and no take, so the next main run attributes it. The
          PUT also marks it emptied by the user, which a main run skips (#5319), so the mark is removed. */
      const loseChapter = async (b: HarnessBook, chapterId: number): Promise<void> => {
        const sentences = readEdits(b.bookDir).filter((s) => s.chapterId !== chapterId);
        expect((await request(app).put(`/api/books/${b.bookId}/state`).send({ slice: 'manuscript', patch: { sentences } })).status).toBe(200);
        const editsPath = join(b.bookDir, '.audiobook', 'manuscript-edits.json');
        const saved = JSON.parse(readFileSync(editsPath, 'utf8')) as Record<string, unknown>;
        delete saved.emptiedChapterIds;
        writeFileSync(editsPath, JSON.stringify(saved));
      };
      const mergedStage1Book = async (): Promise<{ b: HarnessBook; S1: { roster: CharacterOutput[]; speakerId: string } }> => {
        const b = seed([{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })], undefined, body);
        const S1 = { roster: [NARR, fr('anna', 'Anna'), fr('unknown-male', 'Unknown male', { role: 'minor', gender: 'male' })], speakerId: 'anna' };
        const first = phase1Script((ch) => (ch === 3 ? ['unknown-male', 'unknown-male', 'unknown-male'] : ['anna', 'anna', 'anna']));
        expect(done(await run(b.manuscriptId, b.bookDir, 'main', S1, { phase1: first }))).toBe(true);
        expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
        expect(history(b).supersededBy).toEqual({ 'unknown-male': 'lord-vane' });
        return { b, S1 };
      };
      const mainResume = async (b: HarnessBook, S1: { roster: CharacterOutput[]; speakerId: string }): Promise<void> => {
        const events = await run(b.manuscriptId, b.bookDir, 'main', S1, { seedCache: false, phase1: onlyAnna });
        expect(errCode(events)).toBeUndefined();
        expect(done(events)).toBe(true);
      };

      it('a Re-analyse of one chapter stopped after its snapshot, then run to the end, then a main resume: no bucket row, the merge record kept', async () => {
        const { b, S1 } = await mergedStage1Book();
        await subsetOn(b, S1, [1], true);
        /* The snapshot itself wrote no bucket row. */
        expect(ids(readCast(b.bookDir)).sort(), 'after the stopped subset').toEqual(['anna', 'lord-vane', 'narrator']);
        await subsetOn(b, S1, [1], false);
        expectMergeKept(b, 'unknown-male', 'lord-vane', 'subset completed');
        await mainResume(b, S1);
        expectMergeKept(b, 'unknown-male', 'lord-vane', 'main resume');
      });

      it("a main run stopped after its snapshot, a subset Retry of its chapter, then a main resume: no bucket row, the merge record kept", async () => {
        const { b, S1 } = await mergedStage1Book();
        await loseChapter(b, 2);
        setPhase1Hook(abortAtFirstPhase1());
        const stopped = await run(b.manuscriptId, b.bookDir, 'main', S1, { seedCache: false, phase1: onlyAnna });
        setPhase1Hook(undefined);
        expect(done(stopped)).toBe(false);
        expect(ids(readCast(b.bookDir)).sort(), 'after the stopped main run').toEqual(['anna', 'lord-vane', 'narrator']);
        await subsetOn(b, S1, [2], false);
        expectMergeKept(b, 'unknown-male', 'lord-vane', 'subset Retry');
        await mainResume(b, S1);
        expectMergeKept(b, 'unknown-male', 'lord-vane', 'main resume');
      });

      /* The snapshot filter makes this shape unreachable today, so it is built directly: an earlier snapshot
         (a degraded history read, or code from before this fix) left the run's own untouched placeholder of the
         merged-away bucket on disk with a `run-owned` `by: 'subset'` ledger entry. The next main job reads it
         through the cache's `addedRows`; `ownPlaceholder` keeps it from counting as the cast holding the
         bucket, so the overlay's run-owned drop removes it and the persist adds nothing back. */
      it('a stopped subset left its own placeholder of the merged-away bucket on disk: a main resume drops it and keeps the merge record', async () => {
        const { b, S1 } = await mergedStage1Book();
        await subsetOn(b, S1, [1], true);
        expect(ids(readCast(b.bookDir)).sort(), 'after the stopped subset').toEqual(['anna', 'lord-vane', 'narrator']);
        const placeholder = { ...row(b, 'anna')!, id: 'unknown-male', name: 'Unknown male' } as Row;
        await withCastLock(b.bookDir, async () => {
          const p = castJsonPath(b.bookDir);
          const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
          cast.characters.push(placeholder);
          writeFileSync(p, JSON.stringify(cast));
        });
        await mutateAnalysisCache(b.manuscriptId, {
          ledger: { 'unknown-male': { state: 'run-owned', by: 'subset', fp: userOwnedFingerprint(placeholder) } },
        });
        expect(ids(readCast(b.bookDir)), 'seeded').toContain('unknown-male');
        await mainResume(b, S1);
        expectMergeKept(b, 'unknown-male', 'lord-vane', 'main resume over a leftover placeholder');
      });
    }
  });

  /* #5232 pass 1: an ordinary (non-bucket) character merge replays cleanly on a non-fresh main run. */
  if (kind === 'main')
    it('#5232: an ordinary merge (boris into anna) survives a non-fresh run: no row comes back, the history stays', async () => {
      const b = seed([{ ...NARR }, pr('anna', 'Anna')]);
      const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
      const BORIS_TOO = { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: two('anna', 'boris') };
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', BORIS_TOO))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 5, boris: 4 });
      expect((await mergeRoute(b, 'boris', 'anna')).status).toBe(200);
      for (const pass of [1, 2]) {
        const events = await go(b, BORIS_TOO, { seedCache: false });
        expect(errCode(events), `pass ${pass}`).toBeUndefined();
        expect(done(events), `pass ${pass}`).toBe(true);
        expect(ids(readCast(b.bookDir)).sort(), `pass ${pass}`).toEqual(['anna', 'narrator']);
        expect(editLines(b), `pass ${pass}`).toEqual({ anna: 9 });
        expect(linesById(b.bookDir), `pass ${pass}`).toMatchObject({ anna: 9, narrator: 0 });
        expect(history(b).supersededBy, `pass ${pass}`).toEqual({ boris: 'anna' });
        expect(readSuggestions(b.bookDir), `pass ${pass}`).toEqual([]);
      }
    });

  /* ---- PR #4103 pass 4, R53: a merge of a fold bucket is one-shot ---- */

  describe('R53 / R56: a bucket merge moves the lines once and leaves only a render-only record no later run or merge follows', () => {
    const body = `${NEUTRAL}\n\nThe Jogger waved.`;
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
    const vaneBook = (): HarnessBook =>
      seed([{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })], undefined, body);
    /** Run 1 (main) puts the Jogger's lines in the male bucket; the user merges the bucket into Lord Vane. */
    const mergedBook = async (): Promise<{ b: HarnessBook; vaneAliases: unknown }> => {
      const b = vaneBook();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
      expect(editLines(b)).toEqual({ anna: 5, 'lord-vane': 4 });
      /* R56: a render-only record; matching never follows it. */
      expect(history(b).supersededBy).toEqual({ 'unknown-male': 'lord-vane' });
      return { b, vaneAliases: row(b, 'lord-vane')!.aliases };
    };

    it("P4-2: after the merge and a re-run, a downgrade of Anna joins the bucket at Start fresh, never Lord Vane", async () => {
      const { b, vaneAliases } = await mergedBook();
      await reattribute(b);
      const rerun = await go(b, FRESH, { seedCache: false });
      expect(errCode(rerun)).toBeUndefined();
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      /* "Downgrade to a background voice" on Anna. */
      expect((await mergeRoute(b, 'anna', 'unknown-male')).status).toBe(200);
      expect(editLines(b)).toEqual({ 'unknown-male': 9 });
      expect(history(b).supersededBy).toEqual({ anna: 'unknown-male' });
      /* Main-only step (one line, R18): Start fresh is a main-job request. Phase 1 speaks the
         plan-applied id (R29): Anna's prior id is merged away, so the prompt lists the bucket. */
      const fresh = await runStartFresh(b, { roster: FRESH.roster, speakerId: two('unknown-male', 'the-jogger') });
      expect(errCode(fresh)).toBeUndefined();
      expect(done(fresh)).toBe(true);
      expect(readCache(b.manuscriptId)?.matchPlan?.decisions.anna).toMatchObject({ kind: 'join', priorId: 'unknown-male' });
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['lord-vane', 'narrator', 'unknown-male']);
      expect(editLines(b)).toEqual({ 'unknown-male': 9 });
      expect(row(b, 'lord-vane')!.aliases).toEqual(vaneAliases);
      expect(history(b).supersededBy).toEqual({ anna: 'unknown-male' });
    });

    it('M-b: merged, re-added by a re-run, then deleted, the bucket stays gone (R4) though the next run hears its speakers again', async () => {
      const { b, vaneAliases } = await mergedBook();
      /* The re-run brings a fresh bucket back on its own id, as the run's own row. */
      await reattribute(b);
      expect(done(await go(b, FRESH, { seedCache: false }))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      expect(readCache(b.manuscriptId)?.addedRows?.['unknown-male']).toEqual({ state: 'added-once', gender: 'male' });
      await deleteRow(b, 'unknown-male');
      await reattribute(b);
      const events = await go(b, FRESH, { seedCache: false });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'lord-vane', 'narrator']);
      expect(editLines(b)['unknown-male']).toBeUndefined();
      expect(editLines(b)['lord-vane']).toBeUndefined();
      expect(row(b, 'lord-vane')!.aliases).toEqual(vaneAliases);
      expect(history(b).supersededBy).not.toHaveProperty('unknown-male');
    });

    /* R56 (PR #4103 pass 5, owner ruling): the bucket merge records `supersededBy` again, so
       the chapters already rendered with the bucket's lines, and with a character downgraded
       into it before the merge, resolve to the merge target as on `main`. Matching still
       ignores the bucket entry (`followableHistory`). */
    it("R56 / P5-2: downgrade Anna, then merge the bucket into Lord Vane: both ids' rendered lines resolve to Lord Vane", async () => {
      const b = vaneBook();
      expect(done(await go(b, FRESH))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
      expect((await mergeRoute(b, 'anna', 'unknown-male')).status).toBe(200);
      expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
      const cast = readCast(b.bookDir) as Array<{ id: string }>;
      const resolver = buildCastResolver(cast, readHistory(b.bookDir) as never);
      expect(resolver.resolve('unknown-male')?.character.id).toBe('lord-vane');
      expect(resolver.resolve('anna')?.character.id).toBe('lord-vane');
      /* A chapter rendered before the merges: no needs-decision row for its lines. */
      mkdirSync(join(b.bookDir, 'audio'), { recursive: true });
      writeFileSync(
        join(b.bookDir, 'audio', '01-one.segments.json'),
        JSON.stringify({
          chapterId: 1,
          segments: [
            { characterId: 'unknown-male', sentenceIds: [1], voiceName: 'qwen-bucket' },
            { characterId: 'anna', sentenceIds: [2], voiceName: 'qwen-anna' },
          ],
        }),
      );
      const fallbacks = await collectOrphanedCharacterFallbacks(
        b.bookDir,
        [{ id: 1, slug: '01-one' }],
        cast,
        readHistory(b.bookDir) as never,
      );
      expect(Object.keys(fallbacks).sort()).toEqual(['anna', 'unknown-male']);
      for (const f of Object.values(fallbacks)) expect(f.resolution).toBe('alias');
    });

    /* R58 (PR #4103 pass 5b, controller ruling): R56 repoints the downgrade's entry
       (`anna → lord-vane`). `anna` is no bucket key, so `followableHistory` keeps it and a later
       run joins Anna's lines to Lord Vane: the user's own chain, as on `main`. Both jobs do.
       Not a code defect: an earlier main/subset split came from a harness mock answering with a raw
       id absent from the prompt. Phase 1 speaks the plan-applied id (R29), and a raw stale id is
       demoted by the drift gate by design. */
    /* #5232 pass 1: the same sequence as R58 below on a non-fresh main run, which replays the saved
       edits (all of Anna's and the bucket's lines are now Lord Vane's): no empty bucket row, and both
       render-only records stay. */
    if (kind === 'main')
      it('R58 (#5232): downgrade Anna, merge the bucket into Lord Vane, resume: no bucket row, both records kept', async () => {
        const b = vaneBook();
        expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
        expect((await mergeRoute(b, 'anna', 'unknown-male')).status).toBe(200);
        expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
        for (const pass of [1, 2]) {
          const events = await go(b, { roster: FRESH.roster, speakerId: two('lord-vane', 'the-jogger') }, { seedCache: false });
          expect(errCode(events), `pass ${pass}`).toBeUndefined();
          expect(done(events), `pass ${pass}`).toBe(true);
          expect(ids(readCast(b.bookDir)).sort(), `pass ${pass}`).toEqual(['lord-vane', 'narrator']);
          expect(editLines(b), `pass ${pass}`).toEqual({ 'lord-vane': 9 });
          expect(history(b).supersededBy, `pass ${pass}`).toEqual({ anna: 'lord-vane', 'unknown-male': 'lord-vane' });
          expect((history(b) as { displaced?: Record<string, string> }).displaced?.['unknown-male'], `pass ${pass}`).toBeUndefined();
          const resolver = buildCastResolver(readCast(b.bookDir) as Array<{ id: string }>, readHistory(b.bookDir) as never);
          expect(resolver.resolve('unknown-male')?.character.id, `pass ${pass}`).toBe('lord-vane');
          expect(readSuggestions(b.bookDir), `pass ${pass}`).toEqual([]);
        }
      });

    it("R58: downgrade Anna, merge the bucket into Lord Vane, re-run: Anna's lines join Lord Vane", async () => {
      const b = vaneBook();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect((await mergeRoute(b, 'anna', 'unknown-male')).status).toBe(200);
      expect((await mergeRoute(b, 'unknown-male', 'lord-vane')).status).toBe(200);
      expect(history(b).supersededBy).toEqual({ anna: 'lord-vane', 'unknown-male': 'lord-vane' });
      for (const pass of [1, 2]) {
        await reattribute(b);
        /* Phase 1 speaks the plan-applied id (R29): the prompt lists Anna's row as `lord-vane`. */
        const events = await go(b, { roster: FRESH.roster, speakerId: two('lord-vane', 'the-jogger') }, { seedCache: false });
        expect(errCode(events), `pass ${pass}`).toBeUndefined();
        expect(done(events), `pass ${pass}`).toBe(true);
        expect(readCache(b.manuscriptId)?.matchPlan?.decisions.anna, `pass ${pass}`).toMatchObject({ kind: 'join', priorId: 'lord-vane' });
        expect(ids(readCast(b.bookDir)).sort(), `pass ${pass}`).toEqual(['lord-vane', 'narrator', 'unknown-male']);
        expect(editLines(b), `pass ${pass}`).toEqual({ 'lord-vane': 5, 'unknown-male': 4 });
        expect(linesById(b.bookDir), `pass ${pass}`).toMatchObject({ 'lord-vane': 5, 'unknown-male': 4, narrator: 0 });
        expect(history(b).supersededBy, `pass ${pass}`).toEqual({ anna: 'lord-vane' });
        expect((history(b) as { displaced?: Record<string, string> }).displaced?.['unknown-male'], `pass ${pass}`).toBe('lord-vane');
        expect(readSuggestions(b.bookDir), `pass ${pass}`).toEqual([]);
      }
    });
  });

  /* ---- PR #4103 pass 3 P3-1: a merge of the live fold bucket WHILE a run is going ---- */

  describe('P3-1: a mid-run merge of the live bucket never sends that run\'s lines, or a later run\'s, to the merge target', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
    const body = `${NEUTRAL}\n\nThe Jogger waved.`;
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const vaneBook = (): HarnessBook =>
      seed([{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })], undefined, body);
    /** Lands the merge from the front-matter guard's classifier call: after the dedup's
        collapse, before the second collapse and the fold, in both jobs. */
    const mergeFromClassifier = (b: HarnessBook): { status: () => number | undefined; target: () => Row | undefined } => {
      let merged: request.Response | undefined;
      let target: Row | undefined;
      setNonStoryHook(async () => {
        if (merged) return;
        merged = await mergeRoute(b, 'unknown-male', 'lord-vane');
        target = row(b, 'lord-vane');
      });
      return { status: () => merged?.status, target: () => target };
    };
    /** The merge target as the run leaves it: no alias added, and counts never raised above
        what the merge gave it (both jobs recount a row the roster does not name from the
        edits, #4101). */
    const expectTargetUntouched = (b: HarnessBook, afterMerge: Row, label: string): void => {
      const now = row(b, 'lord-vane')!;
      expect(now.aliases, label).toEqual(afterMerge.aliases);
      expect(Number(now.lines ?? 0), label).toBeLessThanOrEqual(Number(afterMerge.lines ?? 0));
      expect(Number(now.scenes ?? 0), label).toBeLessThanOrEqual(Number(afterMerge.scenes ?? 0));
    };
    /* R56 (pass 5): the merge leaves a render-only record. It stays while no bucket is live
       and is displaced once one is; no run follows it either way. */
    const expectBucketRecord = (b: HarnessBook, label: string, bucketLive: boolean): void => {
      if (bucketLive) {
        expect(history(b).supersededBy, label).not.toHaveProperty('unknown-male');
        expect((history(b) as { displaced?: Record<string, string> }).displaced?.['unknown-male'], label).toBe('lord-vane');
      } else {
        expect(history(b).supersededBy['unknown-male'], label).toBe('lord-vane');
      }
      expect(readSuggestions(b.bookDir), label).toEqual([]);
    };
    /** Boris Vane, one line in the first chapter, is the guard's candidate; he folds too. */
    const borisP = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger, borisP], speakerId: 'anna' };
    const script = phase1Script((ch) => (ch === 1 ? ['anna', 'boris', 'the-jogger', 'the-jogger'] : ['anna', 'the-jogger']));

    /* R53 (pass 4): no run follows the merge (R56 keeps its record render-only), so the merged
       run cannot tell it from a delete of the bucket, and its bucket lines go to the narrator
       (rule 13). The merge also removed the bucket's ledger entry, so the next run adds a fresh
       bucket for them. Unreachable for a registered job since R55: these runs are driven
       unregistered, as defence in depth. */
    it('the merged run puts its background lines on the narrator; a further run and a Start fresh put them on a fresh bucket', async () => {
      const b = vaneBook();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH, { phase1: script }))).toBe(true);
      expect(editLines(b)).toEqual({ anna: 3, 'unknown-male': 5 });

      const m = mergeFromClassifier(b);
      await reattribute(b);
      const merged = await go(b, FRESH, { seedCache: false, phase1: script });
      setNonStoryHook(undefined);
      expect(m.status()).toBe(200);
      /* The merge itself gave the character the bucket's names and lines (as on `main`). */
      const afterMerge = m.target()!;
      expect(afterMerge.aliases).toEqual(['Unknown male', 'The Jogger', 'Boris Vane']);
      expect(errCode(merged)).toBeUndefined();
      expect(done(merged)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'lord-vane', 'narrator']);
      expect(editLines(b)).toEqual({ anna: 3, narrator: 5 });
      expect(linesById(b.bookDir)).toMatchObject({ anna: 3, narrator: 5 });
      expect(entryOf(b, 'unknown-male')).toBeUndefined();
      expectTargetUntouched(b, afterMerge, 'run 2 (merge during the run)');
      expectBucketRecord(b, 'run 2 (merge during the run)', false);

      const expectFreshBucket = (events: Array<{ kind: string; code?: unknown }>, edits: Record<string, number>, label: string): void => {
        expect(errCode(events), label).toBeUndefined();
        expect(done(events), label).toBe(true);
        expect(ids(readCast(b.bookDir)).sort(), label).toEqual(['anna', 'lord-vane', 'narrator', 'unknown-male']);
        expect(editLines(b), label).toEqual(edits);
        expect(linesById(b.bookDir), label).toMatchObject({ ...edits, narrator: 0 });
        expect(entryOf(b, 'unknown-male'), label).toEqual({ state: 'added-once', gender: 'male' });
        expectTargetUntouched(b, afterMerge, label);
        expectBucketRecord(b, label, true);
      };
      await reattribute(b);
      expectFreshBucket(await go(b, FRESH, { seedCache: false, phase1: script }), { anna: 3, 'unknown-male': 5 }, 'run 3');

      /* Main-only (one line, R18): Start fresh is a main-job request. */
      if (kind === 'main') {
        const fresh = await runStartFresh(b, { roster: FRESH.roster, speakerId: two('anna', 'the-jogger') });
        expectFreshBucket(fresh, { anna: 5, 'unknown-male': 4 }, 'Start fresh');
      }
    });

    /* M-a (pass 4): a bucket that was live when its run planned it is decided `join
       unknown-male`, and a re-run on that cached plan overlays the join. With a legacy
       `unknown-male -> lord-vane` entry on disk and the bucket merged mid-run, the overlay's
       resolver must not follow the entry (`followableHistory`): the run's lines never land on
       Lord Vane. */
    it('M-a: a live legacy-era bucket merged mid-run: the join is not followed through the legacy entry, which is displaced once the bucket returns', async () => {
      const b = seed(
        [
          { ...NARR },
          pr('anna', 'Anna'),
          pr('lord-vane', 'Lord Vane', { voiceState: 'locked', aliases: ['Unknown male'] }),
          pr('unknown-male', 'Unknown male', { role: 'minor', gender: 'male' }),
        ],
        undefined,
        body,
      );
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH, { phase1: script }))).toBe(true);
      expect(readCache(b.manuscriptId)?.matchPlan?.decisions['unknown-male']).toMatchObject({ kind: 'join', priorId: 'unknown-male' });
      /* The entry as this release's earlier commits kept it beside the live bucket (R49). */
      writeHistory(b, { supersededBy: { 'unknown-male': 'lord-vane' }, supersededByKind: { 'unknown-male': 'user' } });
      const m = mergeFromClassifier(b);
      await reattribute(b);
      const merged = await go(b, FRESH, { seedCache: false, phase1: script });
      setNonStoryHook(undefined);
      expect(m.status()).toBe(200);
      const afterMerge = m.target()!;
      expect(errCode(merged)).toBeUndefined();
      expect(done(merged)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'lord-vane', 'narrator']);
      expect(editLines(b)).toEqual({ anna: 3, narrator: 5 });
      expectTargetUntouched(b, afterMerge, 'run 2');
      /* The bucket is not live, so nothing reclaims the legacy entry yet. */
      expect(history(b).supersededBy).toEqual({ 'unknown-male': 'lord-vane' });

      await reattribute(b);
      const again = await go(b, FRESH, { seedCache: false, phase1: script });
      expect(errCode(again)).toBeUndefined();
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'lord-vane', 'narrator', 'unknown-male']);
      expect(editLines(b)).toEqual({ anna: 3, 'unknown-male': 5 });
      expectTargetUntouched(b, afterMerge, 'run 3');
      expect(history(b).supersededBy).not.toHaveProperty('unknown-male');
      expect((history(b) as { displaced?: Record<string, string> }).displaced?.['unknown-male']).toBe('lord-vane');
    });

    it('a run that folds nothing into the male bucket leaves the ledger entry the merge deleted deleted', async () => {
      const b = vaneBook();
      /* One line each: Boris folds into the male bucket, Greta into the female one. */
      const borisP = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
      const greta = fr('greta', 'Greta Vane', { role: 'minor' });
      const FRESH = { roster: [NARR, fr('anna', 'Anna'), borisP, greta], speakerId: 'anna' };
      const first = phase1Script((ch) => (ch === 1 ? ['anna', 'boris', 'greta'] : ['anna']));
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH, { phase1: first }))).toBe(true);
      expect(editLines(b)).toMatchObject({ 'unknown-male': 1, 'unknown-female': 1 });
      expect(entryOf(b, 'unknown-male')).toEqual({ state: 'added-once', gender: 'male' });

      /* This run hears Anna and Greta only (Greta, one line in the first chapter, is the guard's
         candidate): Boris has no line and is dropped, so nothing re-adds the male bucket after
         the merge removes it. For the main job the cached takes and the saved edits go first (plan
         and ledger kept, the F2 M6 lever) so it attributes afresh rather than replay the first
         run's bucket line; the subset job attributes every chapter anyway (`reattribute` is
         main-only). */
      await reattribute(b);
      const m = mergeFromClassifier(b);
      const events = await go(b, FRESH, {
        seedCache: false,
        phase1: phase1Script((ch) => (ch === 1 ? ['anna', 'greta'] : ['anna'])),
      });
      setNonStoryHook(undefined);
      expect(m.status()).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir))).not.toContain('unknown-male');
      expect(editLines(b)['lord-vane']).toBeUndefined();
      expect(entryOf(b, 'unknown-male')).toBeUndefined();
      expectBucketRecord(b, 'run 2', false);
    });
  });

  /* ---- PR #4103 pass 4 P4-1: the terminal ledger write never drops a row its persist wrote ---- */

  /* The reviewer's route to this shape (a mid-run bucket merge the persist re-added) is gone
     under R53, so the shape is built directly: run 1 leaves the bucket `added-once`; during
     run 2 a route deletes that entry from the cache file (as a merge does) and run 2's persist
     writes the bucket as its own `run-owned` row. A delta taken against the job's copy
     (`added-once`) would then send nothing, and the main job's `clearLedger` would delete the
     persist's `run-owned` entry. */
  it('P4-1: a row the persist wrote keeps its added-once entry, though the job\'s copy already said added-once', async () => {
    const b = seed([{ ...NARR }, pr('anna', 'Anna')], undefined, `${NEUTRAL}\n\nThe Jogger waved.`);
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    expect(entryOf(b, 'unknown-male')).toEqual({ state: 'added-once', gender: 'male' });
    castIoSpy.mapOutcome = async (o) => {
      const out = o as { characters: Row[]; ledger: Record<string, unknown> };
      const bucket = out.characters.find((c) => c.id === 'unknown-male')!;
      await mutateAnalysisCache(b.manuscriptId, { ledger: { 'unknown-male': null } });
      return { ...out, ledger: { ...out.ledger, 'unknown-male': { state: 'run-owned', fp: userOwnedFingerprint(bucket) } } };
    };
    let events: Sent[];
    try {
      events = await go(b, FRESH, { seedCache: false });
    } finally {
      castIoSpy.mapOutcome = undefined;
    }
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir))).toContain('unknown-male');
    expect(entryOf(b, 'unknown-male')).toEqual({ state: 'added-once' });
    /* So the next run's snapshot still knows the bucket as a run row: no re-minted decision. */
    expect(done(await go(b, FRESH, { seedCache: false }))).toBe(true);
    expect(readCache(b.manuscriptId)?.matchPlan?.decisions['unknown-male']).not.toMatchObject({ minted: true });
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('unknown-male'))).toEqual(['unknown-male']);
  });

  /* ---- PR #4103 pass 5, R55: an identity write is refused while the job is registered ---- */

  /* The reviewer's P5-1 timing: the merge fires just after the persist released its cast lock
     (`castIoSpy.mapOutcome`) and before the job's ledger writes. The job is still registered
     there: `runBookJob` holds its token until `startMain` / `startSubset` has awaited the
     whole job and its drain (analysis.ts). So the merge is refused, and the background group
     is still the run's own row on the next run. The other tests in this file drive the job
     unregistered, which is what keeps the earlier race defences under test. */
  it('R55 / P5-1: a bucket merge timed just after the persist is refused, and the group survives on run 3', async () => {
    const b = seed(
      [{ ...NARR }, pr('anna', 'Anna'), pr('lord-vane', 'Lord Vane', { voiceState: 'locked' })],
      undefined,
      `${NEUTRAL}\n\nThe Jogger waved.`,
    );
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
    const { runBookJob } = await import('../workspace/book-jobs.js');
    const bookOp = await import('../workspace/book-op-lock.js');
    let merge: request.Response | undefined;
    castIoSpy.mapOutcome = async (o) => {
      castIoSpy.mapOutcome = undefined;
      merge = await mergeRoute(b, 'unknown-male', 'lord-vane');
      return o;
    };
    let events: Sent[] = [];
    try {
      const reg = await runBookJob(b.bookId, 'analysis', async () => {
        events = await go(b, FRESH, { seedCache: false });
      });
      if (reg === bookOp.BOOK_GONE) throw new Error('test setup: book not found');
      await reg.done;
    } finally {
      castIoSpy.mapOutcome = undefined;
    }
    expect(merge?.status).toBe(409);
    expect(merge?.body.code).toBe('book_busy');
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
    expect(entryOf(b, 'unknown-male')).toEqual({ state: 'added-once', gender: 'male' });
    /* Run 3: the bucket is still the run's own row, so its lines stay on it. */
    expect(done(await go(b, FRESH, { seedCache: false }))).toBe(true);
    expect(ids(readCast(b.bookDir))).toContain('unknown-male');
    expect(editLines(b)).toEqual({ anna: 5, 'unknown-male': 4 });
  });

  /* ---- F2: a run after a main run deletes nothing by the earlier run's ledger ---- */

  const entryOf = (b: HarnessBook, id: string): unknown => readCache(b.manuscriptId)?.addedRows?.[id];

  it(`F2: a ${kind} run after a completed main run deletes nothing`, async () => {
    const b = seed([{ ...NARR }, pr('anna', 'Anna')]);
    const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    const BORIS_TOO = { roster: [NARR, fr('anna', 'Anna'), boris], speakerId: two('anna', 'boris') };
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', BORIS_TOO))).toBe(true);
    expect(entryOf(b, 'boris')).toEqual({ state: 'added-once', gender: 'male' });
    /* The next run, on the cache the main run left (a subset Retry; the main job's re-run of a
       finished cache replays it). */
    const events = await go(b, BORIS_TOO, { seedCache: false });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'boris', 'narrator']);
    expect(entryOf(b, 'boris')).toEqual({ state: 'added-once', gender: 'male' });
    expect(editLines(b)).toEqual({ anna: 5, boris: 4 });
    expect(linesById(b.bookDir)).toMatchObject({ anna: 5, boris: 4, narrator: 0 });
    /* M6: a further run whose roster still names boris but gives him no line - fold-drop
       pressure. He stays, added-once (his stale count is the ruled stale-count issue). The
       main job's cached takes and saved edits go first (plan and ledger kept) - a test lever, since
       no user action empties takes in production - so it attributes afresh rather than replays; the
       subset job attributes every chapter anyway (`reattribute` is main-only): the silence is
       real. */
    await reattribute(b);
    const silent = await go(b, { roster: BORIS_TOO.roster, speakerId: 'anna' }, { seedCache: false });
    expect(errCode(silent)).toBeUndefined();
    expect(done(silent)).toBe(true);
    expect(editLines(b)).toEqual({ anna: 3 });
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['anna', 'boris', 'narrator']);
    expect(entryOf(b, 'boris')).toEqual({ state: 'added-once', gender: 'male' });
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  /* Subset-only (one line, R18): a main run after a stopped main run is its resume, which
     fold-drops the stopped run's untouched rows by ledger (A14b). */
  if (kind === 'subset')
    it('F2: a subset run after a stopped main run deletes nothing by its ledger and refreshes the fingerprints of the rows it writes', async () => {
      const JOGGER = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', ageRange: 'adult', evidence: [{ quote: 'The Jogger waved' }] });
      const FRESH = { roster: [NARR, fr(FRESH_ID, 'Wren Ashby'), JOGGER], speakerId: PRIOR_ID };
      /* The narrator's stale count (fix round 2, I3) makes the afterEach recount check bite here. */
      const priors = (): Row[] => [{ ...NARR, lines: 7 }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }), pr('olga', 'Olga', { role: 'minor' })];
      const body = `${NEUTRAL}\n\nThe Jogger waved.`;
      const straight = seed(priors(), undefined, body);
      expect(done(await run(straight.manuscriptId, straight.bookDir, 'main', FRESH))).toBe(true);
      expect(ids(readCast(straight.bookDir))).not.toContain('the-jogger');

      const b = seed(priors(), undefined, body);
      setPhase1Hook(abortAtFirstPhase1());
      await run(b.manuscriptId, b.bookDir, 'main', FRESH);
      setPhase1Hook(undefined);
      expect((entryOf(b, 'the-jogger') as { state: string }).state).toBe('run-owned');
      /* Between the stop and the subset run, with no user edit of the row:
         - a stale reuse link on it (the stopped run's own last write, as at t:632), which the
           subset's run start prunes;
         - a sibling book whose Jogger the subset's linker stamps onto it;
         - a recorded "not the same person" between it and olga, whose edge the subset's
           reconcile writes onto it. */
      await withCastLock(b.bookDir, async () => {
        const p = castJsonPath(b.bookDir);
        const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
        for (const c of cast.characters) if (c.id === 'the-jogger') c.matchedFrom = { bookId: 'not-in-this-series', characterId: 'x' };
        writeFileSync(p, JSON.stringify(cast));
      });
      await mutateAnalysisCache(b.manuscriptId, { ledger: { 'the-jogger': { state: 'run-owned', fp: userOwnedFingerprint(row(b, 'the-jogger')!) } } });
      const sib = mkSibling(b, [{ id: 'jog-s', name: 'The Jogger', gender: 'male', ageRange: 'adult', voiceId: 'jog-s' }], siblings);
      writeHistory(b, { supersededBy: history(b).supersededBy, notSamePerson: [{ a: 'olga', b: 'the-jogger', at: '2026-11-01T00:00:00.000Z' }] });
      let atStart: Row | undefined;
      setPhase0Hook(() => {
        atStart ??= row(b, 'the-jogger');
      });
      /* The subset also gives the row an alias (its snapshots). */
      const runner = { ...JOGGER, aliases: ['Runner'] } as unknown as CharacterOutput;
      const events = await runSubsetRetry(b, { roster: [NARR, fr(FRESH_ID, 'Wren Ashby'), runner], speakerId: PRIOR_ID });
      setPhase0Hook(undefined);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(atStart?.matchedFrom).toBeUndefined(); /* the run-start prune */
      /* Deletes nothing: the stopped run's silent row is still there (invariant 6). */
      const written = row(b, 'the-jogger')!;
      expect(written).toBeDefined();
      expect(written.aliases).toEqual(expect.arrayContaining(['Runner']));
      /* The linker's stamp: the sibling's voice, reused. */
      expect(sib).toBeTruthy();
      expect(written).toMatchObject({ voiceId: 'jog-s', voiceState: 'reused' });
      /* The link itself is not filled in on a row that is there already, and so neither is its mark. */
      expect(written.matchedFrom).toBeUndefined();
      expect(written.linkedVoice).toBeUndefined();
      expect(written.notLinkedTo).toEqual(expect.arrayContaining([edgeTo(b, 'olga')]));
      /* ...and still the main run's row, with the fingerprint of the subset's last write of it. */
      expect(entryOf(b, 'the-jogger')).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(written) });
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);

      /* The resumed main persist still fold-drops the untouched row: the uninterrupted cast. */
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect(row(b, 'the-jogger')).toBeUndefined();
      expect(ids(readCast(b.bookDir)).sort()).toEqual(ids(readCast(straight.bookDir)).sort());
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual(history(straight).supersededBy);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

  describe('F8 (rule 9): degraded history at persist fails closed', () => {
    const degraded = (): HarnessBook => {
      const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked' }), pr('olga', 'Olga', { role: 'minor' })], undefined, BODY);
      writeFileSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'), '{ not json');
      return b;
    };
    const unreadable = '{ not json';
    const historyFile = (b: HarnessBook): string => readFileSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'), 'utf8');
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      warn.mockRestore();
    });

    it('F8: a plan target merged away mid-run is unresolved, not deleted - the run completes and nothing is rerouted, re-added or written to the history', async () => {
      const b = degraded();
      const m = midRun('phase1', () => mergeRoute(b, PRIOR_ID, 'olga'));
      const events = await go(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
      expect(((await m.result()) as request.Response).status).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      /* The target is gone and is not re-added, and no line is sent to the narrator as a delete. */
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga']);
      expect(readEdits(b.bookDir).filter((s) => s.characterId === 'narrator')).toEqual([]);
      expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
      expect(linesById(b.bookDir).narrator ?? 0).toBe(0);
      /* Logged server-side with the ids (and no path): their lines stay on them. */
      const unresolvedLines = warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('plan target(s) are gone'));
      expect(unresolvedLines).toHaveLength(1);
      expect(unresolvedLines[0]).toMatch(/: w2$/);
      expect(unresolvedLines[0]).not.toContain(b.bookDir);
      /* The unreadable file is left exactly as it was: no retirement, no replacement. */
      expect(historyFile(b)).toBe(unreadable);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('M2: a row the run added and the user deleted mid-run is recorded added-once though the history is degraded (rule 13)', async () => {
      const b = degraded();
      const minted = (raw: string): string => {
        const d = readCache(b.manuscriptId)?.matchPlan?.decisions[raw];
        return d?.kind === 'new' ? d.id : raw;
      };
      let gone = '';
      const m = midRun('phase1', async () => {
        gone = minted('boris');
        await deleteRow(b, gone);
      });
      const events = await go(b, {
        roster: [NARR, WREN_FRESH, fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' })],
        speakerId: (chapterId) => (chapterId === 1 ? minted('boris') : PRIOR_ID),
      });
      await m.result();
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(gone).toMatch(/^boris-r/);
      /* The delete sticks: the row is gone and known as added-once, never re-added. */
      expect(ids(readCast(b.bookDir))).not.toContain(gone);
      expect(readCache(b.manuscriptId)!.addedRows?.[gone]).toEqual({ state: 'added-once', gender: 'male' });
      /* Rule 9: the degraded history cannot tell the delete from a merge, so its lines stay on its
         id (unresolved, not rerouted); the narrator speaks none. */
      expect(editLines(b)).toEqual({ [gone]: 3, [PRIOR_ID]: 6 });
      expect(linesById(b.bookDir)).toEqual({ narrator: 0, [PRIOR_ID]: 6, olga: 0 });
      expect(historyFile(b)).toBe(unreadable);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('F8 control: a degraded history with no merge or delete logs no unresolved targets', async () => {
      const b = degraded();
      const events = await go(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', PRIOR_ID]);
      expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
      expect(warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('plan target(s) are gone'))).toEqual([]);
    });

    it("F8 consequence: a mid-run merge's edits remap is undone for the chapters the run rewrites, and it is logged", async () => {
      const b = degraded();
      /* The book was analysed before: its edits file holds the old run's lines on w2. */
      const old = [1, 2, 3].map((chapterId) => ({
        id: chapterId * 100 + 1,
        chapterId,
        characterId: PRIOR_ID,
        confidence: 0.9,
        text: 'Are you sure this will work',
      }));
      writeFileSync(join(b.bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: old }));
      /* The user merges w2 into olga mid-run; the merge route remaps the edits file. */
      let editsAfterMerge: string[] = [];
      const m = midRun('phase1', async () => {
        const res = await mergeRoute(b, PRIOR_ID, 'olga');
        editsAfterMerge = readEdits(b.bookDir).map((s) => String(s.characterId));
        return res;
      });
      const events = await go(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
      expect(((await m.result()) as request.Response).status).toBe(200);
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      /* Control: the merge's remap did land in the edits file. */
      expect(editsAfterMerge).toEqual(['olga', 'olga', 'olga']);
      /* ...and the run's terminal write undoes it: the history cannot say w2 was merged, so
         every line is back on w2, which has no row. Nothing reaches olga. */
      expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga']);
      expect(historyFile(b)).toBe(unreadable);
      expect(readSuggestions(b.bookDir)).toEqual([]);
      /* Logged: every interim roll of the run fails loudly because the history cannot be read, and
         the operator is told the file needs attention. */
      /* The subset job names itself in the same line ("failed to roll subset manuscript-edits.json"). */
      const rollFailures = warn.mock.calls.filter((c: unknown[]) => /failed to roll (subset )?manuscript-edits\.json/.test(String(c[0])));
      expect(rollFailures.length).toBeGreaterThan(0);
      for (const c of rollFailures) expect(String((c[1] as Error).message)).toMatch(/cast-id-history\.json could not be read/);
      /* ...and the persist names the unresolved target, ids only. */
      const unresolvedLines = warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('plan target(s) are gone'));
      expect(unresolvedLines).toHaveLength(1);
      expect(unresolvedLines[0]).toMatch(/: w2$/);
      expect(unresolvedLines[0]).not.toContain(b.bookDir);
    });
  });
});
