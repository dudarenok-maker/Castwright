/* Plan 291 (#4031) - route-level acceptance tests of the single cast matcher: the main job's run
   start, Phase 0b, resume, cache saves and planned persist, identity acceptance through both jobs,
   and the narrator name on re-analysis. New cases about these go here; mid-run edits go in
   analysis.single-matcher.test.ts and the subset job in analysis.single-matcher-subset-job.test.ts.
   Shared mocks and fixtures: __test-helpers__/analysis-single-matcher.ts. */
import {
  mkSibling,
  LOADED_BOX_TIMEOUT_MS,
  cacheSpy,
  castIoSpy,
  editLinesOrEmpty,
  rollSpy,
  runLots,
  setupSingleMatcher,
} from './__test-helpers__/analysis-single-matcher.js';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BODY,
  FRESH_ID,
  NARR,
  PHASE1_GLOBAL,
  PRIOR_ID,
  PRIOR_WREN,
  WREN_FRESH,
  abortAtFirstPhase1,
  cleanupBook,
  getLastJob,
  linesById,
  mkApp,
  mkBook,
  mkJob,
  phase0,
  phase1,
  putCast,
  readCache,
  readJson,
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
import { retargetPlanForMerge, userOwnedFingerprint } from '../store/plan-overlay.js';
import { castJsonPath, castMergeSuggestionsJsonPath, qwenVoicesDir } from '../workspace/paths.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { LockAcquisitionTimeoutError, withKeyLock } from '../workspace/file-lock.js';
import {
  dedupAndPrepare,
  linkSeriesReuseOnNewRows,
  otherRunsLedger,
  persistDecisionsTransform,
  resolveCurrentIds,
  subsetCompletedAddedOnce,
  runMainAnalyzerJob,
  type AnalysisJob,
} from './analysis.js';
import { EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import { refreshLedger } from '../workspace/analysis-cast-io.js';
import { getManuscript } from '../store/manuscripts.js';
import type { Analyzer } from '../analyzer/index.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import type { MatchPlan } from '../store/reanalysis-types.js';
import type { LibraryCharacterRecord } from '../workspace/library-cast-scan.js';
import type { LinkSeriesReuseOptions } from '../workspace/series-reuse-link.js';

setupSingleMatcher();

/* ---- Plan 291 Task 15 - the main job's run start ---------------------------- */

describe('#4031 main job: run start and cache classification', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = {
    retries: process.env.STAGE2_COVERAGE_RETRIES,
    lag: process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS,
  };
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  const audiobook = (b: HarnessBook, file: string): string => join(b.bookDir, '.audiobook', file);
  const WREN_DUP: Row = { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' };
  const wrenRows = (rows: Row[]): Row[] => rows.filter((r) => r.name === 'Wren');
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    for (const [k, v] of [
      ['STAGE2_COVERAGE_RETRIES', orig.retries],
      ['ANALYZER_PHASE1_MIN_LAG_CHAPTERS', orig.lag],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  /* The first Phase-1 call of a pipelined run: was Phase 0b's roster already cached? */
  async function stage1AtFirstPhase1(b: HarnessBook): Promise<boolean | undefined> {
    process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS = '0';
    setPipelined(true);
    let seen: boolean | undefined;
    let release!: () => void;
    const firstPhase1 = new Promise<void>((r) => {
      release = r;
    });
    /* The last Phase-0 chapter waits for the first Phase-1 call (or 300ms), so a
       Phase 1 that is NOT held gets in before Phase 0b. */
    setPhase0Hook(async (id) => {
      if (id === 3) await Promise.race([firstPhase1, new Promise((r) => setTimeout(r, 300))]);
    });
    setPhase1Hook(() => {
      seen ??= readCache(b.manuscriptId)?.stage1 !== undefined;
      release();
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    return seen;
  }

  /* A17 is main-only (R14): the subset job builds no Phase-0 watermark, so Phase 1 never pipelines there. */
  it('A17a: with per-phase models on a cast book, no Phase-1 take exists before Phase 0b', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }]);
    expect(await stage1AtFirstPhase1(b)).toBe(true);
  });

  it('A17a: a first analysis of a new book (no prior, no history) keeps its pipelining', async () => {
    const b = seed([]);
    expect(await stage1AtFirstPhase1(b)).toBe(false);
  });

  it('A17a: the pipelined operator log says held-for-plan only for a held book', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const line = (): string => log.mock.calls.map((c: unknown[]) => String(c[0])).find((l) => l.includes('pipelined phase0=')) ?? '';
    try {
      setPipelined(true);
      const cast = seed([{ ...NARR }, { ...PRIOR_WREN }]);
      await run(cast.manuscriptId, cast.bookDir, 'main');
      expect(line()).toContain('held-for-plan');
      log.mockClear();
      const fresh = seed([]);
      await run(fresh.manuscriptId, fresh.bookDir, 'main');
      expect(line()).not.toContain('held-for-plan');
      expect(line()).toContain('pipelined phase0=');
    } finally {
      log.mockRestore();
    }
  });

  it('R8: a snapshot re-mint reaches the takes a pipelined run made before Phase 0b', async () => {
    /* A first analysis keeps its pipelining, so Phase 1 attributes chapters in the
       analyzer's id space before the plan exists. A row created on disk under that
       same id while the run is in Phase 0 makes the Phase-0b snapshot re-mint the
       run's row, and every take - the ones already made included - must follow. */
    const b = seed([]);
    process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS = '0';
    setPipelined(true);
    let release!: () => void;
    const firstPhase1 = new Promise<void>((r) => {
      release = r;
    });
    setPhase0Hook(async (id) => {
      if (id !== 3) return;
      await Promise.race([firstPhase1, new Promise((r) => setTimeout(r, 300))]);
      writeFileSync(
        join(b.bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({ characters: [{ id: FRESH_ID, name: 'Someone Else', role: 'character' }] }),
      );
    });
    let preplanTakes = 0;
    /* Chapter 3's take is held until the re-mint is on disk (bounded), so at least
       one roll is made after it, carrying the earlier chapters' pre-plan takes. */
    const reminted = (): boolean =>
      readCache(b.manuscriptId)?.matchPlan?.decisions[FRESH_ID]?.kind === 'new' &&
      (readCache(b.manuscriptId)?.matchPlan?.decisions[FRESH_ID] as { id?: string }).id === `${FRESH_ID}-n1`;
    setPhase1Hook(async (chapterId) => {
      release();
      if (chapterId !== 3) return;
      for (let i = 0; i < 100 && !reminted(); i++) await new Promise((r) => setTimeout(r, 20));
    });
    /* The analyzer answers in whatever id space the roster it was given uses: the
       raw id before the plan, the re-minted one after. */
    const speaker = (): string => {
      if (readCache(b.manuscriptId)?.matchPlan) return `${FRESH_ID}-n1`;
      preplanTakes += 1;
      return FRESH_ID;
    };
    /* Every per-chapter roll made once the plan exists: what manuscript-edits.json
       says at that moment (a stopped run leaves exactly that on disk). */
    const postPlanRolls: Array<Record<string, number>> = [];
    const countLines = (): Record<string, number> =>
      (readEdits(b.bookDir) as Array<{ characterId: string }>).reduce<Record<string, number>>(
        (acc, s) => ({ ...acc, [s.characterId]: (acc[s.characterId] ?? 0) + 1 }),
        {},
      );
    /* Sampled on the re-mint (the second patch), not on the plan's presence (the first):
       a roll that lands between the two patches carries no re-mint to follow yet. */
    rollSpy.isPlanned = reminted;
    rollSpy.after = (planned) => {
      if (planned) postPlanRolls.push(countLines());
    };
    try {
      await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: speaker });
    } finally {
      rollSpy.isPlanned = undefined;
      rollSpy.after = undefined;
    }
    expect(preplanTakes).toBeGreaterThan(0); // the scenario fired: a take predates the plan
    /* The rolls follow the re-mint too: the pre-plan takes they carry never land on
       the raw id, which is now the user's row. */
    expect(postPlanRolls.length).toBeGreaterThan(0);
    for (const rolled of postPlanRolls) {
      expect(rolled[FRESH_ID]).toBeUndefined();
      expect(rolled[`${FRESH_ID}-n1`]).toBeGreaterThan(0);
    }
    const lines = (readEdits(b.bookDir) as Array<{ characterId: string }>).reduce<Record<string, number>>(
      (acc, s) => ({ ...acc, [s.characterId]: (acc[s.characterId] ?? 0) + 1 }),
      {},
    );
    expect(lines[`${FRESH_ID}-n1`]).toBe(9); // three lines in each of three chapters
    expect(lines[FRESH_ID]).toBeUndefined();
  });

  it('A17a: a book with only a merge history is held too', async () => {
    const b = seed([], { w9: PRIOR_ID });
    expect(await stage1AtFirstPhase1(b)).toBe(true);
  });

  /* A16 is main-only (R14): a Re-parse clears the analysis cache (book-state.ts reparse, `clearAnalysisCache` ~:1768), so the next run is a main one. */
  it('A16 (route): Re-parse, then re-analyse - the carryover is in cast.json at run start with its dismissal records', async () => {
    const b = seed([]);
    const olga = {
      id: 'olga',
      name: 'Olga',
      aliases: ['Olya'],
      role: 'minor',
      color: '#444444',
      voiceId: 'v_olga',
      voiceState: 'locked',
    };
    writeFileSync(audiobook(b, 'cast-reuse-carryover.json'), JSON.stringify({ characters: [olga] }));
    const record = { a: 'olga', b: 'olya', at: '2026-11-01T00:00:00.000Z' };
    writeFileSync(
      audiobook(b, 'cast-id-history.json'),
      JSON.stringify({ schema: 1, supersededBy: {}, notSamePerson: [record] }),
    );
    let atStart: Row[] | undefined;
    setPhase0Hook(() => {
      atStart ??= readCast(b.bookDir);
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(atStart?.find((c) => c.id === 'olga')).toMatchObject(olga);
    expect(readJson(b.bookDir, 'cast-id-history.json').notSamePerson).toEqual([record]);
  });

  it('A11 (route): identical names heal at run start, in cast.json and in the history as a heal', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN, lines: 40 }, { ...WREN_DUP }]);
    let atStart: { cast: Row[]; history: Record<string, unknown> } | undefined;
    setPhase0Hook(() => {
      atStart ??= { cast: readCast(b.bookDir), history: readJson(b.bookDir, 'cast-id-history.json') };
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(wrenRows(atStart!.cast).map((r) => r.id)).toEqual([PRIOR_ID]);
    expect(atStart!.history.supersededBy).toEqual({ w2b: PRIOR_ID });
    expect(atStart!.history.supersededByKind).toEqual({ w2b: 'heal' });
  });

  it('A11 (route): no heal across a dismissal record', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }, { ...WREN_DUP }]);
    writeFileSync(
      audiobook(b, 'cast-id-history.json'),
      JSON.stringify({
        schema: 1,
        supersededBy: {},
        notSamePerson: [{ a: PRIOR_ID, b: 'w2b', at: '2026-11-01T00:00:00.000Z' }],
      }),
    );
    let atStart: Row[] | undefined;
    setPhase0Hook(() => {
      atStart ??= readCast(b.bookDir);
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(wrenRows(atStart!).map((r) => r.id)).toEqual([PRIOR_ID, 'w2b']);
  });

  it('A11 (route): a degraded history still heals, and records no retirement', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN, lines: 40 }, { ...WREN_DUP }]);
    writeFileSync(audiobook(b, 'cast-id-history.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let atStart: Row[] | undefined;
      setPhase0Hook(() => {
        atStart ??= readCast(b.bookDir);
      });
      await run(b.manuscriptId, b.bookDir, 'main');
      expect(wrenRows(atStart!).map((r) => r.id)).toEqual([PRIOR_ID]);
      expect(readFileSync(audiobook(b, 'cast-id-history.json'), 'utf8')).toBe('{ not json');
    } finally {
      warn.mockRestore();
    }
  });

  it('the stale reuse-link prune is written to cast.json at run start', async () => {
    const olga = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', matchedFrom: { bookId: 'not-in-this-series', characterId: 'olga-1' } };
    const b = seed([{ ...NARR }, olga]);
    let atStart: Row[] | undefined;
    setPhase0Hook(() => {
      atStart ??= readCast(b.bookDir);
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    const row = atStart!.find((c) => c.id === 'olga')!;
    expect(row).toBeDefined();
    expect(row.matchedFrom).toBeUndefined();
  });

  it('an unverifiable book dir at run start ends the run in the curated terminal and writes nothing', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN }, { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' }]);
    /* The book path now holds a DIFFERENT book (as after an out-of-process move). */
    const statePath = audiobook(b, 'state.json');
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), manuscriptId: 'some-other-book' }));
    const castBefore = readFileSync(audiobook(b, 'cast.json'), 'utf8');
    let phase0Calls = 0;
    setPhase0Hook(() => {
      phase0Calls += 1;
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const events = await run(b.manuscriptId, b.bookDir, 'main');
      /* It ends AT the run start, before any analyzer work - not later at the persist. */
      expect(phase0Calls).toBe(0);
      expect(events.some((e) => e.kind === 'result')).toBe(false);
      expect(events.find((e) => e.kind === 'error')?.code).toBe('STALE_BOOK_DIR');
      expect(readFileSync(audiobook(b, 'cast.json'), 'utf8')).toBe(castBefore);
      expect(existsSync(audiobook(b, 'cast-id-history.json'))).toBe(false);
    } finally {
      err.mockRestore();
    }
  });

  it('A22 (route): a legacy cache is a miss', async () => {
    const b = seed([]);
    await saveAnalysisCache(b.manuscriptId, {
      chapters: { 1: [{ id: 101, chapterId: 1, characterId: FRESH_ID, confidence: 0.9, text: 'LEGACY-SENTINEL' }] },
      stage1: { characters: [NARR, WREN_FRESH], chapters: [{ id: 1, title: 'Chapter One' }] },
    } as never);
    let phase0Calls = 0;
    setPhase0Hook(() => {
      phase0Calls += 1;
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(phase0Calls).toBeGreaterThan(0);
    const cache = readCache(b.manuscriptId)!;
    expect(cache.version).toBe(2);
    expect(JSON.stringify(cache.chapters)).not.toContain('LEGACY-SENTINEL');
  });

  it('item 9: a first analysis of a new book creates a version-2 cache', async () => {
    const b = seed([]);
    let atStart: { version?: number } | null | undefined;
    setPhase0Hook(() => {
      atStart ??= readCache(b.manuscriptId) ?? null;
    });
    await run(b.manuscriptId, b.bookDir, 'main');
    expect(atStart?.version).toBe(2);
    expect(readCache(b.manuscriptId)!.version).toBe(2);
  });
  /* Task 28 fix round 1 (M4): "no warning frame on a run whose start wrote
     cast.json" was deleted - the phantom merge-base advisory it guarded has no
     emitter any more (the guard's reverse check pins CAST_MERGE_BASE_STALE_CODE
     deleted), and it would fail on an unrelated warning. */
});

/* ---- Plan 291 Task 16 - the main job's Phase 0b plan and snapshots ----------- */

describe('#4031 main job: Phase 0b plans cast identity once', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  /* A descriptor-named row: the preview fold rolls it into the Unknown male bucket,
     the plan-applied snapshot must keep it as its own row. */
  const JOGGER = {
    id: 'the-jogger',
    name: 'The Jogger',
    role: 'minor',
    color: '#222222',
    gender: 'male',
    evidence: [{ quote: 'The Jogger waved' }],
  } as unknown as CharacterOutput;
  const BODY16 = `${BODY}\n\nThe Jogger waved.`;
  const OLGA: Row = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', voiceState: 'generated' };
  const LEAD_WREN: Row = { ...PRIOR_WREN, role: 'lead', color: '#111111' };
  const FRESH = { roster: [NARR, WREN_FRESH, JOGGER], speakerId: FRESH_ID };
  const stopAtPhase1 = async (
    b: HarnessBook,
    fresh: Parameters<typeof run>[3] = FRESH,
    opts?: Parameters<typeof run>[4],
    kind: 'main' | 'subset' = 'main',
  ): Promise<void> => {
    setPhase1Hook(abortAtFirstPhase1());
    await runJob(kind)(b, fresh, opts);
    setPhase1Hook(undefined);
  };
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r.id));
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  /* Plan 291 R14 (Task 26): A14 runs through both jobs; the subset's snapshot is its Phase 0a one. */
  describe.each(['main', 'subset'] as const)('A14a + F14 (%s)', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
  it('A14a: stopped after the Phase-0b snapshot and never resumed, the cast is only extended', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }], undefined, BODY16);
    await stopAtPhase1(b, FRESH, undefined, kind);
    const cast = readCast(b.bookDir);
    /* Every prior row is still there, the joined analyzer row is the prior row, and the
       descriptor-named new row is its own (unfolded) row - not the Unknown male bucket. */
    expect(ids(cast)).toEqual(expect.arrayContaining(['narrator', PRIOR_ID, 'olga', 'the-jogger']));
    expect(ids(cast)).not.toContain(FRESH_ID);
    expect(ids(cast)).not.toContain('unknown-male');
    const wren = cast.find((c) => c.id === PRIOR_ID)!;
    expect(wren).toMatchObject({ name: 'Wren', voiceState: 'locked' });
    expect(wren.aliases).toContain('Wren Ashby');
    expect(cast.find((c) => c.id === 'olga')).toMatchObject(OLGA);
  });

  it('F14: a route-given voice on a new row survives a stopped run', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }], undefined, BODY16);
    const app = mkApp();
    let voice: { status: number } | undefined;
    /* One-shot: several chapters reach this hook, and a later call resuming after
       `run` returned must never touch `getLastJob()` - by then it is the NEXT test's
       job. The first call captures this job before its await, sends the route write
       and stops the run; every call waits for that one stop, then only throws. */
    let stopped: Promise<void> | undefined;
    setPhase1Hook(async () => {
      if (!stopped) {
        const job = getLastJob();
        stopped = (async () => {
          voice = await routeVoice(app, b.bookId, 'the-jogger');
          job?.controller.abort();
        })();
      }
      await stopped;
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    });
    await runJob(kind)(b, FRESH);
    setPhase1Hook(undefined);
    expect(voice?.status).toBe(200);
    const row = readCast(b.bookDir).find((c) => c.id === 'the-jogger')!;
    expect((row.overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('route-voice-the-jogger');
  });
  });

  it("R8/carry 4: a merge's cache re-target landing between Phase 0b's two cache patches survives", async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }], undefined, BODY16);
    /* The window: the snapshot runs after the first patch (the plan is on disk) and
       before the second. Its suggestions read is where the cache half of a
       `performCastMerge` (the-jogger -> olga, cast-merge.ts) is landed - the same
       patch the route sends. */
    const suggestionsPath = castMergeSuggestionsJsonPath(b.bookDir);
    let merged = false;
    const actual = vi.mocked(stateIo.readJson).getMockImplementation()!;
    vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (!merged && path === suggestionsPath && readCache(b.manuscriptId)?.matchPlan) {
        merged = true;
        await mutateAnalysisCache(b.manuscriptId, {
          remapCharacterIds: { 'the-jogger': 'olga' },
          ledger: { 'the-jogger': null },
          transform: (c) =>
            c.matchPlan ? { ...c, matchPlan: retargetPlanForMerge(c.matchPlan, 'the-jogger', 'olga') } : c,
        });
      }
      return actual(path);
    });
    try {
      await stopAtPhase1(b);
    } finally {
      vi.mocked(stateIo.readJson).mockImplementation(actual);
    }
    expect(merged).toBe(true);
    expect(readCache(b.manuscriptId)?.matchPlan?.decisions['the-jogger']).toMatchObject({
      kind: 'join',
      priorId: 'olga',
    });
  });

  it('A7c (#4023 S1): a locked prior row joined by a surname keeps its id, its lock and its lines', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    const cast = readCast(b.bookDir);
    expect(cast.filter((c) => String(c.name).startsWith('Wren')).map((c) => c.id)).toEqual([PRIOR_ID]);
    const row = cast.find((c) => c.id === PRIOR_ID)!;
    expect(row.voiceState).toBe('locked');
    expect(row.voiceId).toBeUndefined();
    const edits = readEdits(b.bookDir);
    expect(edits.some((s) => s.characterId === PRIOR_ID)).toBe(true);
    expect(edits.some((s) => s.characterId === FRESH_ID)).toBe(false);
  });

  /* Two prior rows both match "Wren Ashby" by surname; a dismissal keeps the run-start
     heal from collapsing them. The owner's rule: no guess - a new row, suggestions to both. */
  const twoWrens = (): HarnessBook => {
    const b = seed([
      { ...NARR },
      { ...LEAD_WREN },
      { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' },
    ]);
    writeFileSync(
      join(b.bookDir, '.audiobook', 'cast-id-history.json'),
      JSON.stringify({
        schema: 1,
        supersededBy: {},
        notSamePerson: [{ a: PRIOR_ID, b: 'w2b', at: '2026-11-01T00:00:00.000Z' }],
      }),
    );
    return b;
  };

  it('A7c (#4023 S2, two-row variant): two surname candidates make a new row, not a guess', async () => {
    const b = twoWrens();
    await stopAtPhase1(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
    const cast = readCast(b.bookDir);
    expect(ids(cast)).toEqual(expect.arrayContaining(['narrator', PRIOR_ID, 'w2b', FRESH_ID]));
    const plan = readCache(b.manuscriptId)!.matchPlan!;
    expect(plan.decisions[FRESH_ID]).toMatchObject({ kind: 'new', suggest: [PRIOR_ID, 'w2b'] });
  });

  it('Q3 (route): the Phase-0b snapshot writes the plan suggestions while the run is still in progress', async () => {
    const b = twoWrens();
    await stopAtPhase1(b, { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
    const sug = readSuggestions(b.bookDir);
    expect(sug.map((s) => [s.newRow, s.candidate, s.origin, s.sourceId, s.targetId]).sort()).toEqual([
      [FRESH_ID, PRIOR_ID, 'plan', FRESH_ID, PRIOR_ID],
      [FRESH_ID, 'w2b', 'plan', FRESH_ID, 'w2b'],
    ]);
  });

  it('A7c (#4023 S3): a prior catch-all id is carried forward and the fresh row stays its own new row', async () => {
    const b = seed([
      { ...NARR },
      { id: 'unknown-male', name: 'Timkin', role: 'minor', color: '#555555', voiceState: 'tuned' },
    ]);
    const timkin = {
      id: 'timkin',
      name: 'Timkin',
      role: 'minor',
      color: '#666666',
      evidence: [{ quote: 'Olga nodded' }],
    } as unknown as CharacterOutput;
    await stopAtPhase1(b, { roster: [NARR, timkin], speakerId: 'timkin' });
    const cast = readCast(b.bookDir);
    expect(ids(cast)).toEqual(expect.arrayContaining(['narrator', 'unknown-male', 'timkin']));
    expect(cast.find((c) => c.id === 'unknown-male')).toMatchObject({ voiceState: 'tuned' });
  });

  it('the Phase-1 prompt lists prior ids and names with analyzer names as aliases', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    const prompts: string[] = [];
    const base = phase1(PRIOR_ID);
    const spy: Analyzer = {
      ...base,
      runStage2Chapter: ((m: string, c: number, prompt: string, call: unknown) => {
        prompts.push(prompt);
        return (base.runStage2Chapter as (...a: unknown[]) => unknown)(m, c, prompt, call);
      }) as never,
    };
    const rec = getManuscript(b.manuscriptId)!;
    const { job } = mkJob(b.manuscriptId, b.bookDir, 'main');
    (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(spy, 'phase1-model');
    await runMainAnalyzerJob(job, rec as never, sel(phase0([NARR, WREN_FRESH]), 'phase0-model'), {
      requestedFresh: false,
      allowStage1Shrink: true,
      requestedModel: undefined,
    } as never);
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) {
      expect(p).toContain(`"id": "${PRIOR_ID}"`);
      expect(p).toContain('"name": "Wren"');
      expect(p).not.toContain(FRESH_ID);
      /* ...with the analyzer's own name listed as an alias of that row. */
      expect(p).toContain('Wren Ashby');
    }
    /* The analyzer's own name is kept as an alias of the joined row. */
    expect(readCast(b.bookDir).find((c) => c.id === PRIOR_ID)!.aliases).toContain('Wren Ashby');
  });

  it('Phase 0a writes no cast.json in the main job', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }], undefined, BODY16);
    const before = readFileSync(join(b.bookDir, '.audiobook', 'cast.json'), 'utf8');
    const seen: string[] = [];
    setPhase0Hook(async (id) => {
      /* Let an earlier chapter finish (and snapshot, if it did) first. */
      if (id === 3) await new Promise((r) => setTimeout(r, 250));
      seen.push(readFileSync(join(b.bookDir, '.audiobook', 'cast.json'), 'utf8'));
    });
    await stopAtPhase1(b);
    setPhase0Hook(undefined);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const s of seen) expect(s).toBe(before);
  });

  /** A committed text fixture, with CRLF line endings normalised to LF. */
  const readFixtureText = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const FRAMES_PATH = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'src',
    'test-fixtures',
    'analysis-cast-update-frames.json',
  );

  it("record: the job's cast-update frames are written to src/test-fixtures/analysis-cast-update-frames.json", async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }], undefined, BODY16);
    let rec!: ReturnType<typeof recordCastUpdateFrames>;
    await stopAtPhase1(b, FRESH, {
      onJob: (j) => {
        rec = recordCastUpdateFrames(j);
      },
    });
    const fresh = `${JSON.stringify({ frames: rec.frames.map((characters) => ({ kind: 'cast-update', characters })) }, null, 2)}\n`;
    if (process.env.RECORD_FIXTURES === '1') {
      mkdirSync(dirname(FRAMES_PATH), { recursive: true });
      writeFileSync(FRAMES_PATH, fresh);
    }
    /* Staleness: the committed file must equal a fresh capture (re-record with RECORD_FIXTURES=1).
       Read line-ending-normalised: a Windows checkout under core.autocrlf=true can
       materialise the fixture as CRLF (.gitattributes pins it to LF too). */
    expect(existsSync(FRAMES_PATH)).toBe(true);
    expect(readFixtureText(FRAMES_PATH)).toBe(fresh);
    /* ...and that comparison holds for a CRLF checkout of the same content, which a
       raw byte comparison would fail. */
    const crlfCopy = join(dirname(b.bookDir), 'analysis-cast-update-frames.crlf.json');
    writeFileSync(crlfCopy, fresh.replace(/\n/g, '\r\n'));
    expect(readFileSync(crlfCopy, 'utf8')).not.toBe(fresh);
    expect(readFixtureText(crlfCopy)).toBe(fresh);
    /* The last frame is the Phase-0b one: the plan-applied roster, prior ids. */
    const last = rec.frames[rec.frames.length - 1];
    expect(ids(last)).toContain(PRIOR_ID);
    expect(ids(last)).not.toContain(FRESH_ID);
  });
});

/* ---- Plan 291 Task 16 - the linker runs on `new` rows only ------------------- */

describe('#4031 linkSeriesReuseOnNewRows (Phase 0b linker)', () => {
  const BOOK1 = 'book-1';
  const BOOK2 = 'book-2';
  const LIBRARY: LibraryCharacterRecord[] = [
    {
      bookId: BOOK1,
      bookTitle: 'Book One',
      character: { id: 'wren', name: 'Wren', gender: 'female', ageRange: 'teen', voiceId: 'wren' },
    },
    {
      bookId: BOOK1,
      bookTitle: 'Book One',
      character: { id: 'marlow', name: 'Marlow', gender: 'male', ageRange: 'teen' },
    },
  ];
  const options = (): LinkSeriesReuseOptions => ({
    scanLibrary: async () => LIBRARY,
    resolveAuthorSeries: async () => ({ author: 'A', series: 'S' }),
    positions: async () =>
      new Map<string, number | null>([
        [BOOK1, 1],
        [BOOK2, 2],
      ]),
    isStandaloneBookId: async () => false,
    resolveBookLanguage: async () => 'en',
    castLoader: async () => null,
  });
  const planOf = (decisions: MatchPlan['decisions']): MatchPlan => ({ version: 1, runToken: 'tok', decisions });
  const newD = (id: string, inheritedDeclines: Array<{ bookId?: string; characterId: string }> = []): MatchPlan['decisions'][string] => ({
    kind: 'new',
    rawId: id,
    id,
    minted: false,
    suggest: [],
    inheritedDeclines,
  });

  it("A7c (#4023 S2): a joined row keeps the prior row's link and is not re-linked; a new row is linked", async () => {
    const rows = [
      { id: PRIOR_ID, name: 'Wren', gender: 'female', ageRange: 'teen' },
      { id: 'marlow-x', name: 'Marlow', gender: 'male', ageRange: 'teen' },
    ] as never[];
    const plan = planOf({
      [FRESH_ID]: { kind: 'join', rawId: FRESH_ID, priorId: PRIOR_ID, tier: 'surname' },
      'marlow-x': newD('marlow-x'),
    });
    const linked = await linkSeriesReuseOnNewRows(BOOK2, rows, plan, options(), []);
    expect(linked).toBe(1);
    expect((rows[0] as { matchedFrom?: unknown }).matchedFrom).toBeUndefined();
    expect((rows[1] as { matchedFrom?: { bookId: string } }).matchedFrom?.bookId).toBe(BOOK1);
  });

  it('a new row never takes a series link one of its candidates declined (inheritedDeclines)', async () => {
    const mk = (): never[] => [{ id: 'wren-x', name: 'Wren', gender: 'female', ageRange: 'teen' }] as never[];
    const control = mk();
    expect(await linkSeriesReuseOnNewRows(BOOK2, control, planOf({ 'wren-x': newD('wren-x') }), options(), [])).toBe(1);

    const declined = mk();
    const plan = planOf({ 'wren-x': newD('wren-x', [{ bookId: BOOK1, characterId: 'wren' }]) });
    expect(await linkSeriesReuseOnNewRows(BOOK2, declined, plan, options(), [])).toBe(0);
    expect((declined[0] as { matchedFrom?: unknown }).matchedFrom).toBeUndefined();
    /* The linker does not write the decline onto the row (the persist overlay records the
       cross-book declines on the added row; see the Task 22 A7 route test). */
    expect((declined[0] as { notLinkedTo?: unknown }).notLinkedTo).toBeUndefined();
  });

  it('a voice id the link pass removes is removed from the row, and its own decline keys stay (#6391)', async () => {
    const own = {
      notLinkedTo: [{ bookId: 'book-9', characterId: 'someone' }],
      declinedVoiceFrom: ['book-9'],
      declinedVoiceUuids: ['uuid-9'],
    };
    /* `leftover-uuid` has no voice file, and the source has a voice with no uuid. */
    /* With no voices folder a missing file reads as "cannot tell". The workspace is a temp one. */
    mkdirSync(qwenVoicesDir(), { recursive: true });
    const rows = [
      { id: 'wren-x', name: 'Wren', gender: 'female', ageRange: 'teen', voiceUuid: 'leftover-uuid', ...own },
    ] as never[];
    const source = { id: 'wren', voiceId: 'wren', ttsEngine: 'qwen' as const, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    const withSource = { ...options(), castLoader: async () => [source] };
    expect(await linkSeriesReuseOnNewRows(BOOK2, rows, planOf({ 'wren-x': newD('wren-x') }), withSource, [])).toBe(1);
    expect(rows[0]).toHaveProperty('overrideTtsVoices.qwen.name', 'qwen-wren');
    expect(rows[0]).not.toHaveProperty('voiceUuid');
    expect(rows[0]).toMatchObject(own);
  });
});

/* ---- Plan 291 Task 18 - the main job's resume ------------------------------- */

describe('#4031 main job: resume', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  const JOGGER = {
    id: 'the-jogger',
    name: 'The Jogger',
    role: 'minor',
    color: '#222222',
    gender: 'male',
    evidence: [{ quote: 'The Jogger waved' }],
  } as unknown as CharacterOutput;
  const BODY18 = `${BODY}\n\nThe Jogger waved.`;
  const OLGA: Row = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', voiceState: 'generated' };
  const LEAD_WREN: Row = { ...PRIOR_WREN, role: 'lead', color: '#111111' };
  const FRESH = { roster: [NARR, WREN_FRESH, JOGGER], speakerId: FRESH_ID };
  const PRIORS = (): Row[] => [{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }];
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r.id));
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  /* What a run leaves, for "the resumed result equals an uninterrupted one". */
  const shape = (b: HarnessBook): unknown[] =>
    readCast(b.bookDir).map((c) => [c.id, c.name, c.lines ?? null, c.voiceState ?? null]);
  const decisionsOf = (b: HarnessBook): unknown => {
    const d = readCache(b.manuscriptId)?.matchPlan?.decisions ?? {};
    return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, { ...v }]));
  };
  /* Stop the job the way a user Stop does, in Phase 0a: chapter 1 completes (its cast is cached),
     the first later chapter aborts the job, and every later call only throws. */
  const abortPhase0 = (job: AnalysisJob): void => {
    let stopped = false;
    setPhase0Hook(async (chapterId) => {
      if (chapterId === 1) return;
      if (!stopped) {
        stopped = true;
        /* Chapter 1's cast must be cached before the abort (bounded wait): the tests
           assume a resume replays it, and same-tick ordering is not a guarantee. */
        const ch1Cached = (): boolean => (readCache(job.manuscriptId)?.chapterCast?.[1]?.length ?? 0) > 0;
        for (let i = 0; i < 100 && !ch1Cached(); i++) await new Promise((r) => setTimeout(r, 20));
        job.controller.abort();
      }
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    });
  };
  const stop1 = async (b: HarnessBook, fresh: Parameters<typeof run>[3] = FRESH): Promise<void> => {
    setPhase1Hook(abortAtFirstPhase1());
    await run(b.manuscriptId, b.bookDir, 'main', fresh);
    setPhase1Hook(undefined);
  };
  const straightRun = async (): Promise<HarnessBook> => {
    const b = seed(PRIORS(), undefined, BODY18);
    await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    return b;
  };
  const errCode = (events: Array<{ kind: string; code?: unknown }>): unknown =>
    events.find((e) => e.kind === 'error')?.code;
  const done = (events: Array<{ kind: string }>): boolean => events.some((e) => e.kind === 'result');

  it('F1: cast_incomplete -> subset Retry -> resume_required -> main resume plans and completes', async () => {
    const straight = await straightRun();
    const b = seed(PRIORS(), undefined, BODY18);
    setPhase0Hook((id) => {
      if (id === 3) throw new Error('phase 0 boom');
    });
    const first = await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    setPhase0Hook(undefined);
    expect(errCode(first)).toBe('cast_incomplete');
    const retry = await runSubsetRetry(b, FRESH);
    expect(errCode(retry)).toBe('resume_required');
    /* Flow (b) never plans, so it puts no raw-id row into cast.json (spec :117-119). */
    expect(ids(readCast(b.bookDir))).not.toContain(FRESH_ID);
    expect(ids(readCast(b.bookDir))).not.toContain('the-jogger');
    /* The Retry left the normal "current-unplanned" cache: a roster, no plan. */
    expect(readCache(b.manuscriptId)?.stage1).toBeDefined();
    expect(readCache(b.manuscriptId)?.matchPlan).toBeUndefined();
    const resumed = await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    expect(resumed.some((e) => e.kind === 'result')).toBe(true);
    expect(readCache(b.manuscriptId)?.matchPlan).toBeDefined();
    expect(shape(b)).toEqual(shape(straight));
    expect(decisionsOf(b)).toEqual(decisionsOf(straight));
  });

  it('F1: stopped in Phase 0a and resumed, the result equals an uninterrupted run', async () => {
    const straight = await straightRun();
    const b = seed(PRIORS(), undefined, BODY18);
    await run(b.manuscriptId, b.bookDir, 'main', FRESH, { onJob: abortPhase0 });
    setPhase0Hook(undefined);
    const stopped = readCache(b.manuscriptId)!;
    expect(stopped.stage1).toBeUndefined();
    /* The aborted chapters carry the empty failed marker, not a cast. */
    expect(
      Object.entries(stopped.chapterCast ?? {})
        .filter(([, c]) => c.length > 0)
        .map(([k]) => k),
    ).toEqual(['1']);
    /* Phase 0a writes no cast.json in the main job: no raw-id row on disk. */
    expect(ids(readCast(b.bookDir))).not.toContain(FRESH_ID);
    expect(ids(readCast(b.bookDir))).not.toContain('the-jogger');
    const phase0Chapters: number[] = [];
    setPhase0Hook((id) => {
      phase0Chapters.push(id);
    });
    const resumed = await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    setPhase0Hook(undefined);
    /* The resume replays chapter 1 from the cache and runs only the rest. */
    expect(phase0Chapters.sort()).toEqual([2, 3]);
    expect(resumed.some((e) => e.kind === 'result')).toBe(true);
    expect(shape(b)).toEqual(shape(straight));
    expect(decisionsOf(b)).toEqual(decisionsOf(straight));
  });

  const rowOfB = (b: HarnessBook, id: string): Row | undefined => readCast(b.bookDir).find((c) => c.id === id);
  /* The end state compared across runs: cast.json, line counts (narrator included), history,
     suggestions and the cache ledger. */
  const endState = (b: HarnessBook) => ({
    shape: shape(b),
    lines: linesById(b.bookDir),
    edits: readEdits(b.bookDir).reduce<Record<string, number>>((a, s) => ({ ...a, [String(s.characterId)]: (a[String(s.characterId)] ?? 0) + 1 }), {}),
    history: (readHistory(b.bookDir) as { supersededBy: Record<string, string> }).supersededBy,
    suggestions: readSuggestions(b.bookDir),
    addedRows: readCache(b.manuscriptId)?.addedRows,
  });
  /** A subset run stopped at its first Phase-1 call (after its snapshot), then resumed. */
  const stoppedThenResumedSubset = async (
    b: HarnessBook,
    fresh: { roster: CharacterOutput[]; speakerId: string | string[] } = FRESH,
  ): Promise<Sent[]> => {
    setPhase1Hook(abortAtFirstPhase1());
    await run(b.manuscriptId, b.bookDir, 'subset', fresh);
    setPhase1Hook(undefined);
    expect(ids(readCast(b.bookDir))).toContain('the-jogger'); /* the stop left the snapshot's row */
    expect(readCache(b.manuscriptId)?.addedRows?.['the-jogger']).toMatchObject({ state: 'run-owned' });
    return runSubsetRetry(b, fresh);
  };

  it("R35b (I1): a resumed subset converts the stopped attempt's row it keeps speaking to added-once, as an uninterrupted subset does", async () => {
    const boris = { ...JOGGER, id: 'boris', name: 'Boris Vane', evidence: [{ quote: 'Wren asked' }] } as unknown as CharacterOutput;
    const WITH_BORIS = { roster: [...FRESH.roster, boris], speakerId: ['boris', PRIOR_ID] };
    const straight = seed(PRIORS(), undefined, BODY18);
    expect(done(await run(straight.manuscriptId, straight.bookDir, 'subset', WITH_BORIS))).toBe(true);
    expect(readCache(straight.manuscriptId)?.addedRows?.boris).toEqual({ state: 'added-once', gender: 'male' });
    const b = seed(PRIORS(), undefined, BODY18);
    expect(done(await stoppedThenResumedSubset(b, WITH_BORIS))).toBe(true);
    expect(readCache(b.manuscriptId)?.addedRows?.boris).toEqual(readCache(straight.manuscriptId)?.addedRows?.boris);
    expect(rowOfB(b, 'boris')?.lines).toBe(rowOfB(straight, 'boris')?.lines);
    expect(linesById(b.bookDir).narrator ?? 0).toBe(endState(b).edits.narrator ?? 0);
    expect(endState(b).history).toEqual(endState(straight).history);
    expect(endState(b).suggestions).toEqual(endState(straight).suggestions);
  });

  it("A14b (subset): a resumed subset keeps the stopped attempt's fold-dropped row; the next main run converges on the uninterrupted run", async () => {
    /* R42: invariant 6 outranks acceptance 14 for a subset resuming a stopped subset. */
    const straight = seed(PRIORS(), undefined, BODY18);
    expect(done(await run(straight.manuscriptId, straight.bookDir, 'subset', FRESH))).toBe(true);
    expect(ids(readCast(straight.bookDir))).not.toContain('the-jogger');
    const b = seed(PRIORS(), undefined, BODY18);
    expect(done(await stoppedThenResumedSubset(b))).toBe(true);
    /* (a) The documented divergence: the subset deletes nothing by ledger, so the stopped
       attempt's fold-dropped row is still there, still the run's own (R35a). */
    expect(ids(readCast(b.bookDir))).toContain('the-jogger');
    expect(readCache(b.manuscriptId)?.addedRows?.['the-jogger']).toMatchObject({ state: 'run-owned' });
    /* The run-owned entry still marks it as a known run row: the resume re-minted no duplicate. */
    expect(JSON.stringify(readCast(b.bookDir))).not.toContain('the-jogger-n');
    /* (b) Convergence: the next main run fold-drops the untouched row (rule 11). */
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    expect(ids(readCast(b.bookDir))).not.toContain('the-jogger');
    expect(endState(b)).toEqual(endState(straight));
  });

  it('R35a: a user edit made between runs on such a row survives the next main persist', async () => {
    const b = seed(PRIORS(), undefined, BODY18);
    expect(done(await stoppedThenResumedSubset(b))).toBe(true);
    await withCastLock(b.bookDir, async () => {
      const p = castJsonPath(b.bookDir);
      const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
      for (const c of cast.characters) if (c.id === 'the-jogger') c.name = 'The Morning Jogger';
      writeFileSync(p, JSON.stringify(cast));
    });
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    /* Rule 11's fingerprint compare: the user's edit makes the row theirs. */
    expect(readCast(b.bookDir).find((c) => c.id === 'the-jogger')).toMatchObject({ name: 'The Morning Jogger' });
    expect(readCache(b.manuscriptId)?.addedRows?.['the-jogger']).toEqual({ state: 'added-once', gender: 'male' });
    expect(linesById(b.bookDir)).toMatchObject(endState(b).edits);
    expect((readHistory(b.bookDir) as { supersededBy: Record<string, string> }).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('A14b: stopped after the snapshot and resumed, the result equals an uninterrupted run (a fold-dropped run-added row is gone)', async () => {
    const straight = await straightRun();
    /* The row this run added (a descriptor-named speaker nobody attributes to) is folded away
       by the persist, as in the straight run. */
    expect(ids(readCast(straight.bookDir))).not.toContain('the-jogger');
    const b = seed(PRIORS(), undefined, BODY18);
    await stop1(b);
    expect(ids(readCast(b.bookDir))).toContain('the-jogger'); /* the stop left the snapshot's row */
    expect(Object.keys(readCache(b.manuscriptId)?.addedRows ?? {})).toEqual(['the-jogger']);
    const resumed = await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    expect(resumed.some((e) => e.kind === 'result')).toBe(true);
    /* The resumed snapshot knew the row was the run's own: no re-mint, no duplicate. The
       completed persist then dropped it (un-edited, fold-dropped: rule 11), so its ledger entry
       is gone, and the one row it added and wrote (the fold's bucket) is kept as added-once (R4). */
    expect(readCache(b.manuscriptId)?.addedRows).toEqual({ 'unknown-male': { state: 'added-once', gender: 'male' } });
    expect(JSON.stringify(readCast(b.bookDir))).not.toContain('the-jogger-n');
    expect(shape(b)).toEqual(shape(straight));
    expect(ids(readCast(b.bookDir))).not.toContain('the-jogger');
    expect(decisionsOf(b)).toEqual(decisionsOf(straight));
  });

  it('Q2: a resumed run saves the decisions it adds to a cached plan, and keeps the ones it reuses', async () => {
    const b = seed(PRIORS(), undefined, BODY18);
    await stop1(b);
    const before = readCache(b.manuscriptId)!;
    const kept = JSON.parse(JSON.stringify(before.matchPlan!)) as MatchPlan;
    /* A roster row the plan does not cover (what a Retry's stage 1 can hold). */
    const boris = {
      id: 'boris',
      name: 'Boris Vane',
      role: 'minor',
      color: '#555555',
      gender: 'male',
      evidence: [{ quote: 'Olga nodded' }],
    } as unknown as CharacterOutput;
    await saveAnalysisCache(b.manuscriptId, {
      ...before,
      stage1: { ...before.stage1!, characters: [...before.stage1!.characters, boris] },
    } as never);
    await stop1(b, { roster: [NARR, WREN_FRESH, JOGGER, boris], speakerId: FRESH_ID });
    const after = readCache(b.manuscriptId)!.matchPlan!;
    expect(after.runToken).toBe(kept.runToken);
    for (const [k, d] of Object.entries(kept.decisions)) expect(after.decisions[k]).toEqual(d);
    expect(after.decisions.boris).toMatchObject({ kind: 'new', id: 'boris' });
    expect(ids(readCast(b.bookDir))).toContain('boris');
  });

  it('Q2: a resumed run over an unplanned cache plans and saves before it stops again', async () => {
    const b = seed(PRIORS(), undefined, BODY18);
    await stop1(b);
    const before = readCache(b.manuscriptId)!;
    const { matchPlan: _plan, ...unplanned } = before;
    await saveAnalysisCache(b.manuscriptId, unplanned as never);
    expect(readCache(b.manuscriptId)?.matchPlan).toBeUndefined();
    await stop1(b);
    const plan = readCache(b.manuscriptId)?.matchPlan;
    expect(plan).toBeDefined();
    /* Unreachable in production (a dropped plan keeps its ledger nowhere); the invariant is only
       that a plan is made and saved, and the first run's row is not copied under a minted id. */
    expect(plan!.decisions[FRESH_ID]).toMatchObject({ kind: 'join', priorId: PRIOR_ID });
    expect(JSON.stringify(readCast(b.bookDir))).not.toContain('the-jogger-n');
  });

  /* A completed run keeps its cache (stage 1, the plan, its ledger), so a second, non-fresh
     analysis resumes from it. */
  it('R4: a completed book re-analysed without Start fresh gets no -n1 duplicate of a row the first run added', async () => {
    const boris = {
      id: 'boris',
      name: 'Boris Vane',
      role: 'minor',
      color: '#555555',
      gender: 'male',
      evidence: [{ quote: 'Wren asked' }],
    } as unknown as CharacterOutput;
    const fresh = { roster: [NARR, WREN_FRESH, boris], speakerId: ['boris', FRESH_ID] };
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    await run(b.manuscriptId, b.bookDir, 'main', fresh);
    expect(ids(readCast(b.bookDir))).toContain('boris');
    expect(readCache(b.manuscriptId)?.addedRows?.boris).toBeDefined();
    await run(b.manuscriptId, b.bookDir, 'main', fresh);
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('boris'))).toEqual(['boris']);
    expect(readCache(b.manuscriptId)?.matchPlan?.decisions.boris).toMatchObject({ kind: 'new', id: 'boris', minted: false });
  });

  it('item 20: a resumed drift-refused run removes the pairs its pre-stop snapshot added', async () => {
    /* Two prior candidates for one fresh row: the snapshot's plan suggestions. */
    const b = seed([
      { ...NARR },
      { ...LEAD_WREN },
      { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' },
    ]);
    writeFileSync(
      join(b.bookDir, '.audiobook', 'cast-id-history.json'),
      JSON.stringify({
        schema: 1,
        supersededBy: {},
        notSamePerson: [{ a: PRIOR_ID, b: 'w2b', at: '2026-11-01T00:00:00.000Z' }],
      }),
    );
    const two = { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID };
    await stop1(b, two);
    expect(readSuggestions(b.bookDir).filter((s) => s.origin === 'plan')).toHaveLength(2);
    expect(readCache(b.manuscriptId)?.runAddedPairs).toHaveLength(2);
    /* A run-added pair whose ids are both in the fresh roster survives the drift path's dedup
       prune (`reconcileDedupSuggestions` against characters0), so only the explicit removal
       can take it out. */
    const sugPath = castMergeSuggestionsJsonPath(b.bookDir);
    const stored = JSON.parse(readFileSync(sugPath, 'utf8')) as { suggestions: Row[] };
    stored.suggestions.push({
      ...stored.suggestions[0],
      sourceId: FRESH_ID,
      targetId: 'narrator',
      a: 'narrator',
      b: FRESH_ID,
      newRow: FRESH_ID,
      candidate: 'narrator',
    });
    writeFileSync(sugPath, JSON.stringify(stored));
    const cached = readCache(b.manuscriptId)!;
    await saveAnalysisCache(b.manuscriptId, {
      ...cached,
      runAddedPairs: [...(cached.runAddedPairs ?? []), ['narrator', FRESH_ID]],
    } as never);
    /* Resume with a Phase 1 whose speaker is unknown for every sentence: attribution drift. */
    const rec = getManuscript(b.manuscriptId)!;
    const ghost: Analyzer = {
      ...phase1(FRESH_ID),
      runStage2Chapter: (async (_m: string, chapterId: number) => ({
        sentences: Array.from({ length: 120 }, (_, k) => ({
          id: chapterId * 1000 + k + 1,
          chapterId,
          /* A few real lines keep the fresh row in the roster the drift path prunes against. */
          characterId: k < 10 ? FRESH_ID : 'ghost',
          confidence: 0.9,
          text: `Sure (${k})`,
        })),
      })) as unknown as Analyzer['runStage2Chapter'],
    };
    (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(ghost, 'phase1-model');
    const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'main');
    await runMainAnalyzerJob(job, rec as never, sel(phase0(two.roster), 'phase0-model'), {
      requestedFresh: false,
      allowStage1Shrink: true,
      requestedModel: undefined,
    } as never);
    expect(errCode(events)).toBe('attribution_drift');
    expect(readSuggestions(b.bookDir).filter((s) => s.origin === 'plan')).toEqual([]);
    expect(readSuggestions(b.bookDir).some((s) => s.a === 'narrator' && s.b === FRESH_ID)).toBe(false);
  });
});

describe('#4031 main job: cache saves and rolls are additive (Task 19)', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  const OLGA: Row = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', voiceState: 'generated' };
  const LEAD_WREN: Row = { ...PRIOR_WREN, role: 'lead', color: '#111111' };
  const FRESH = { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const seedWren = (): HarnessBook => seed([{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }]);
  /* Chapter 1 is done once its take is cached and its roll has landed. */
  const chapterOneRolled = (b: HarnessBook): boolean =>
    readCache(b.manuscriptId)?.chapters?.[1] !== undefined &&
    existsSync(join(b.bookDir, '.audiobook', 'manuscript-edits.json')) &&
    readEdits(b.bookDir).some((s) => s.chapterId === 1);
  /* The user merges the prior Wren (the row the run joined) into olga (the route: cast.json, history, edits and cache) once, after chapter 1. */
  const mergeAfterChapterOne = (b: HarnessBook, onMerged?: () => void, targetId = 'olga') => {
    const app = mkApp();
    let merged: Promise<{ status: number }> | undefined;
    return {
      hook: async (chapterId: number): Promise<void> => {
        if (chapterId === 1) return;
        for (let i = 0; i < 300 && !chapterOneRolled(b); i++) await sleep(20);
        merged ??= request(app)
          .post(`/api/books/${b.bookId}/cast/merge`)
          .set('Content-Type', 'application/json')
          .send({ sourceId: PRIOR_ID, targetId })
          .then((r) => {
            onMerged?.();
            return r;
          });
        await merged;
      },
      status: async (): Promise<number | undefined> => (await merged)?.status,
    };
  };
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    rollSpy.isPlanned = undefined;
    rollSpy.after = undefined;
    cacheSpy.beforePatch = undefined;
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  it('F5: a Phase-1 chapter failure after a mid-run merge keeps the merge, plan and failure record', async () => {
    const b = seedWren();
    const m = mergeAfterChapterOne(b);
    setPhase1Hook(async (chapterId) => {
      await m.hook(chapterId);
      if (chapterId !== 3) return;
      /* Chapter 2 finishes after the merge; chapter 3 then fails. */
      for (let i = 0; i < 300 && readCache(b.manuscriptId)?.chapters?.[2] === undefined; i++) await sleep(20);
      throw new Error('boom: the model gave up on this chapter');
    });
    await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    expect(await m.status()).toBe(200);
    const cache = readCache(b.manuscriptId)!;
    /* The merge: the re-target of the plan and the remap of the take chapter 1 made before it. */
    expect(cache.matchPlan?.decisions[FRESH_ID]).toMatchObject({ kind: 'join', priorId: 'olga' });
    expect(new Set(cache.chapters[1].map((s) => s.characterId))).toEqual(new Set(['olga']));
    /* The failure record the failing chapter's own save made. */
    expect(cache.failedChapterIds).toEqual(expect.arrayContaining([3]));
    expect(cache.failedChapterErrors?.['3']).toMatchObject({ phase: 'attribution' });
  });

  /* Task 27 (R18, carry 5): A23 runs through both jobs; the subset leg reaches the subset's own
     take patch and roll resolver. */
  describe.each(['main', 'subset'] as const)('A23 (%s)', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
  const go = runJob(kind);
  /* The test bar (carry 8): cast.json, per-character line counts (narrator included), history
     and suggestions at the end of the run. */
  const endState = (b: HarnessBook) => {
    const edits: Record<string, number> = {};
    for (const s of readEdits(b.bookDir)) edits[String(s.characterId)] = (edits[String(s.characterId)] ?? 0) + 1;
    return {
      cast: readCast(b.bookDir).map((c) => String(c.id)).sort(),
      edits,
      lines: linesById(b.bookDir),
      history: (readHistory(b.bookDir) as { supersededBy: Record<string, string> }).supersededBy,
      suggestions: readSuggestions(b.bookDir),
    };
  };
  it('A23: after a mid-run merge the rolled manuscript-edits.json and the cache carry the survivor id', async () => {
    const b = seedWren();
    let merged = false;
    const m = mergeAfterChapterOne(b, () => {
      merged = true;
    });
    setPhase1Hook(m.hook);
    /* Every roll made once the merge is answered: what the file and the cache say at that moment. */
    const after: Array<{ edits: string[]; takes: string[] }> = [];
    rollSpy.isPlanned = () => merged;
    rollSpy.after = (mergedAtCall) => {
      if (!mergedAtCall) return;
      after.push({
        edits: (readEdits(b.bookDir) as Array<{ characterId: string }>).map((s) => s.characterId),
        takes: Object.values(readCache(b.manuscriptId)!.chapters).flatMap((ss) => ss.map((s) => s.characterId)),
      });
    };
    await go(b, FRESH);
    expect(await m.status()).toBe(200);
    expect(endState(b)).toEqual({
      cast: ['narrator', 'olga'],
      edits: { olga: 3 },
      lines: { narrator: 0, olga: 3 },
      history: { [PRIOR_ID]: 'olga', [FRESH_ID]: 'olga' },
      suggestions: [],
    });
    expect(after.length).toBeGreaterThan(0);
    for (const seen of after) {
      expect(seen.edits).not.toContain(PRIOR_ID);
      expect(seen.edits).toContain('olga');
      expect(seen.takes).not.toContain(PRIOR_ID);
    }
  });

  it('A23: when the raw id is the prior id itself, the cache take and the roll both follow the merge', async () => {
    const b = seedWren();
    let merged = false;
    const m = mergeAfterChapterOne(b, () => {
      merged = true;
    });
    setPhase1Hook(m.hook);
    /* A tier-1 self-join: the analyzer emits the prior id, and the merge re-targets the on-disk
       plan's decision for it to `join -> olga` while the in-memory plan still says `join -> w2`. */
    const SELF = { roster: [NARR, { ...WREN_FRESH, id: PRIOR_ID }], speakerId: PRIOR_ID };
    const after: Array<{ edits: string[]; takes: string[] }> = [];
    rollSpy.isPlanned = () => merged;
    rollSpy.after = (mergedAtCall) => {
      if (!mergedAtCall) return;
      after.push({
        edits: (readEdits(b.bookDir) as Array<{ characterId: string }>).map((s) => s.characterId),
        takes: Object.values(readCache(b.manuscriptId)!.chapters).flatMap((ss) => ss.map((s) => s.characterId)),
      });
    };
    await go(b, SELF);
    expect(await m.status()).toBe(200);
    expect(endState(b)).toEqual({
      cast: ['narrator', 'olga'],
      edits: { olga: 3 },
      lines: { narrator: 0, olga: 3 },
      history: { [PRIOR_ID]: 'olga' },
      suggestions: [],
    });
    expect(after.length).toBeGreaterThan(0);
    for (const seen of after) {
      expect(seen.edits).not.toContain(PRIOR_ID);
      expect(seen.edits).toContain('olga');
      expect(seen.takes).not.toContain(PRIOR_ID);
      expect(seen.takes).toContain('olga');
    }
  });

  it('A23: a merge of the prior id into a row this run added: the cache take and the roll both carry the new row', async () => {
    const b = seedWren();
    const KIT = { ...WREN_FRESH, id: 'kit-marlow', name: 'Kit Marlow', role: 'minor', gender: 'male' } as CharacterOutput;
    let merged = false;
    const m = mergeAfterChapterOne(
      b,
      () => {
        merged = true;
      },
      KIT.id,
    );
    setPhase1Hook(m.hook);
    /* The merge re-targets the on-disk decision for w2 to kit's `new` decision, while the
       in-memory plan still says `join -> w2`. Kit speaks too, so it clears the minor-cast fold. */
    const SELF = { roster: [NARR, { ...WREN_FRESH, id: PRIOR_ID }, KIT], speakerId: [PRIOR_ID, KIT.id] };
    const after: Array<{ edits: string[]; takes: string[] }> = [];
    rollSpy.isPlanned = () => merged;
    rollSpy.after = (mergedAtCall) => {
      if (!mergedAtCall) return;
      after.push({
        edits: (readEdits(b.bookDir) as Array<{ characterId: string }>).map((s) => s.characterId),
        takes: Object.values(readCache(b.manuscriptId)!.chapters).flatMap((ss) => ss.map((s) => s.characterId)),
      });
    };
    await go(b, SELF);
    expect(await m.status()).toBe(200);
    expect(endState(b)).toEqual({
      cast: ['kit-marlow', 'narrator', 'olga'],
      edits: { [KIT.id]: 9 },
      lines: { narrator: 0, [KIT.id]: 9, olga: 0 },
      history: { [PRIOR_ID]: KIT.id },
      suggestions: [],
    });
    expect(readCache(b.manuscriptId)!.matchPlan?.decisions[PRIOR_ID]).toMatchObject({ kind: 'new', id: KIT.id });
    expect(after.length).toBeGreaterThan(0);
    for (const seen of after) {
      expect(seen.edits).not.toContain(PRIOR_ID);
      expect(seen.edits).toContain(KIT.id);
      expect(seen.takes).not.toContain(PRIOR_ID);
      expect(seen.takes).toContain(KIT.id);
    }
  });
  });

  it('item 8: a Phase-1 save after a failure keeps pendingAttributionChapterIds and takesPersisted', async () => {
    const b = seedWren();
    /* An earlier stopped run left chapter 3's take (the prior Wren's) pending and unpersisted. */
    await saveAnalysisCache(b.manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: { 3: [{ id: 301, chapterId: 3, characterId: PRIOR_ID, confidence: 0.9, text: 'Old take.' }] },
      pendingAttributionChapterIds: [3],
      takesPersisted: false,
    } as never);
    /* The user merges that Wren into olga from inside the first failing chapter's call, and it
       finishes before the chapter throws; every chapter then fails. */
    const app = mkApp();
    let merge: Promise<{ status: number }> | undefined;
    setPhase1Hook(async () => {
      merge ??= request(app)
        .post(`/api/books/${b.bookId}/cast/merge`)
        .set('Content-Type', 'application/json')
        .send({ sourceId: PRIOR_ID, targetId: 'olga' })
        .then((r) => r);
      await merge;
      throw new Error('boom: the model gave up on this chapter');
    });
    await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    expect((await merge)?.status).toBe(200);
    const cache = readCache(b.manuscriptId)!;
    expect(cache.failedChapterIds?.length).toBeGreaterThan(0); // a failure save ran
    expect(cache.pendingAttributionChapterIds).toEqual([3]);
    expect(cache.takesPersisted).toBe(false);
    /* The pending take is kept, never deleted, and the failure save did not write it back
       over the merge's remap. */
    expect(cache.chapters[3].map((s) => s.characterId)).toEqual(['olga']);
  });

  it('a take is resolved inside the cache op: a merge that lands before the op still wins', async () => {
    const b = seedWren();
    const app = mkApp();
    let merge: Promise<{ status: number }> | undefined;
    let chapterId: number | undefined;
    /* The window: after the job has read the history for the take and before its patch joins the
       cache op chain, the merge's history write and cache op both land. */
    cacheSpy.beforePatch = async (patch) => {
      if (merge || !patch.chapters) return;
      chapterId = Number(Object.keys(patch.chapters)[0]);
      merge = request(app)
        .post(`/api/books/${b.bookId}/cast/merge`)
        .set('Content-Type', 'application/json')
        .send({ sourceId: PRIOR_ID, targetId: 'olga' })
        .then((r) => r);
      await merge;
    };
    await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    expect((await merge)?.status).toBe(200);
    expect(chapterId).toBeDefined();
    expect(readCache(b.manuscriptId)!.chapters[chapterId!].map((s) => s.characterId)).toEqual(['olga']);
  });

  /* Fix round 1 (M1, I1): the subset's ledger helpers, as units. */
  describe('subset ledger helpers (R35a, R35b)', () => {
    const ro = (fp: string, by?: 'subset') => ({ state: 'run-owned' as const, fp, ...(by ? { by } : {}) });
    it('otherRunsLedger never shares a key with the own ledger (the disjointness the R4 helpers rely on)', () => {
      const cache = { a: ro('1'), b: ro('2', 'subset'), c: { state: 'added-once' as const } };
      const own = { b: ro('9'), d: ro('4') };
      const other = otherRunsLedger(cache, own);
      expect(other).toEqual({ a: ro('1'), c: { state: 'added-once' } });
      expect(Object.keys(other).filter((k) => Object.hasOwn(own, k))).toEqual([]);
    });
    it("subsetCompletedAddedOnce converts written own rows, own rows the overlay made added-once, and a subset's tagged written rows - never a main run's or a carried one", () => {
      const out = subsetCompletedAddedOnce({
        characters: [{ id: 'own-w' }, { id: 'own-c' }, { id: 'sub-w' }, { id: 'sub-c' }, { id: 'main-w' }],
        carriedForward: [{ id: 'own-c' }, { id: 'sub-c' }],
        ledger: { 'own-w': ro('1'), 'own-c': ro('2'), 'own-del': { state: 'added-once' }, 'own-gone': ro('3') },
        mainLedger: { 'sub-w': ro('4', 'subset'), 'sub-c': ro('5', 'subset'), 'main-w': ro('6') },
      });
      expect(out).toEqual({ 'own-w': { state: 'added-once' }, 'own-del': { state: 'added-once' }, 'sub-w': { state: 'added-once' } });
    });
    it('#6889: subsetCompletedAddedOnce keeps the gender each entry records', () => {
      const out = subsetCompletedAddedOnce({
        characters: [{ id: 'own' }, { id: 'sub' }],
        carriedForward: [],
        ledger: { own: { ...ro('1'), gender: 'male' } },
        mainLedger: { sub: { ...ro('2', 'subset'), gender: 'female' } },
      });
      expect(out).toEqual({ own: { state: 'added-once', gender: 'male' }, sub: { state: 'added-once', gender: 'female' } });
    });
    it('refreshLedger keeps the by tag when it refreshes a fingerprint', () => {
      const row = { id: 'x', name: 'X' };
      const next = { id: 'x', name: 'X', aliases: ['Ex'] };
      expect(refreshLedger({ x: ro(userOwnedFingerprint(row), 'subset') }, [row], [next])).toEqual({ x: ro(userOwnedFingerprint(next), 'subset') });
    });
  });

  describe('persistDecisionsTransform (PR #4103 pass 1 O2 c)', () => {
    const plan = (decisions: Record<string, unknown>) =>
      ({ version: ANALYSIS_CACHE_VERSION, chapters: {}, matchPlan: { version: 1, runToken: 't', decisions } }) as never;
    it("never overwrites the file's merge decision; adds and changes the others against the file", () => {
      const onFile = plan({
        boris: { kind: 'join', rawId: 'boris', priorId: 'olga', tier: 'merge' },
        anna: { kind: 'join', rawId: 'anna', priorId: 'anna', tier: 'id' },
      });
      const out = persistDecisionsTransform({
        boris: { kind: 'new', rawId: 'boris', id: 'boris', minted: false, suggest: [], inheritedDeclines: [] },
        anna: { kind: 'join', rawId: 'anna', priorId: 'anna', tier: 'id' },
        kai: { kind: 'new', rawId: 'kai', id: 'kai', minted: false, suggest: [], inheritedDeclines: [] },
      })(onFile) as { matchPlan: { decisions: Record<string, { kind: string; priorId?: string; tier?: string }> } };
      expect(out.matchPlan.decisions.boris).toMatchObject({ kind: 'join', priorId: 'olga', tier: 'merge' });
      expect(out.matchPlan.decisions.anna).toMatchObject({ kind: 'join', priorId: 'anna' });
      expect(out.matchPlan.decisions.kai).toMatchObject({ kind: 'new' });
    });
    it("F3: a dropped run row's new decision goes with it, on file and in the persist's copy", () => {
      const keep = { kind: 'new', rawId: 'kai', id: 'kai', minted: false, suggest: [], inheritedDeclines: [] };
      const boris = { kind: 'new', rawId: 'boris', id: 'boris', minted: false, suggest: [], inheritedDeclines: [] };
      const out = persistDecisionsTransform({ boris, kai: keep } as never, ['boris'])(plan({ boris, kai: keep })) as {
        matchPlan: { decisions: Record<string, unknown> };
      };
      expect(Object.keys(out.matchPlan.decisions)).toEqual(['kai']);
    });
    it('a cache with no plan is left alone', () => {
      const c = { version: ANALYSIS_CACHE_VERSION, chapters: {} } as never;
      expect(persistDecisionsTransform({})(c)).toBe(c);
    });
    it('R54: a decision the run left unchanged and a route deleted from the file stays deleted; an added or changed one is sent', () => {
      const bucket = { kind: 'join', rawId: 'unknown-male', priorId: 'unknown-male', tier: 'id' };
      const anna = { kind: 'join', rawId: 'anna', priorId: 'anna', tier: 'id' };
      const kai = { kind: 'new', rawId: 'kai', id: 'kai', minted: false, suggest: [], inheritedDeclines: [] };
      const kaiMinted = { ...kai, id: 'kai-n1', minted: true };
      const base = { 'unknown-male': bucket, anna, kai } as never;
      /* The merge deleted the bucket's decision and, here, kai's; anna's is still on file. */
      const out = persistDecisionsTransform(
        { 'unknown-male': bucket, anna, kai: kaiMinted, zed: { ...kai, rawId: 'zed', id: 'zed' } } as never,
        [],
        base,
      )(plan({ anna })) as { matchPlan: { decisions: Record<string, unknown> } };
      expect(Object.keys(out.matchPlan.decisions).sort()).toEqual(['anna', 'kai', 'zed']);
      expect(out.matchPlan.decisions.kai).toEqual(kaiMinted);
    });
  });

  describe('resolveCurrentIds', () => {
    const mkDir = (cast: Row[], supersededBy: Record<string, string>): string => {
      const dir = seed([]).bookDir;
      writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: cast }));
      writeFileSync(join(dir, '.audiobook', 'cast-id-history.json'), JSON.stringify({ schema: 1, supersededBy }));
      return dir;
    };
    const take = (characterId: string) => [{ id: 1, chapterId: 1, characterId, confidence: 0.9, text: 't' }];
    const ids = (...v: string[]): ReadonlySet<string> => new Set(v);
    it('a live id that is also a stale history key stays itself; a prior id merged away follows to its live survivor', async () => {
      const dir = mkDir([{ id: 'a' }, { id: 'b' }], { a: 'b', x: 'b' });
      expect((await resolveCurrentIds(dir, {}, take('a'), ids('a', 'b', 'x')))[0].characterId).toBe('a');
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('a', 'b', 'x')))[0].characterId).toBe('b');
    });
    it('a history target that is no longer live resolves nothing', async () => {
      const dir = mkDir([{ id: 'b' }], { x: 'gone' });
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('b', 'x')))[0].characterId).toBe('x');
    });
    it('R33: a raw id that is a separator variant of a live prior row, planned new, stays itself', async () => {
      const dir = mkDir([{ id: 'the_torment' }], {});
      expect((await resolveCurrentIds(dir, {}, take('the-torment'), ids('the_torment')))[0].characterId).toBe(
        'the-torment',
      );
    });
    it('R33: a prior id that is only a separator variant of a live row is not rewritten (the history-tier gate)', async () => {
      const dir = mkDir([{ id: 'p_x' }], {});
      expect((await resolveCurrentIds(dir, {}, take('p-x'), ids('p-x')))[0].characterId).toBe('p-x');
    });
    it('a prior id the plan made new is not rewritten; no decision, or a join of itself, still follows the merge', async () => {
      const dir = mkDir([{ id: 'y' }], { x: 'y' });
      const asNew = { x: { kind: 'new', rawId: 'x', id: 'x-n1' } };
      const asJoin = { x: { kind: 'join', rawId: 'x', priorId: 'x' } };
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), asNew))[0].characterId).toBe('x');
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), asJoin))[0].characterId).toBe('y');
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), {}))[0].characterId).toBe('y');
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), undefined))[0].characterId).toBe('y');
    });
    it('a decision the merge re-targeted to the survivor (join -> y) still follows; a join to another prior does not', async () => {
      const dir = mkDir([{ id: 'y' }, { id: 'z' }], { x: 'y' });
      const retargeted = { x: { kind: 'join', rawId: 'x', priorId: 'y' } };
      const other = { x: { kind: 'join', rawId: 'x', priorId: 'z' } };
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), retargeted))[0].characterId).toBe('y');
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), other))[0].characterId).toBe('x');
    });
    it('a merge into a run-added row (re-targeted to new -> y) follows; a plan-new minted elsewhere does not', async () => {
      const dir = mkDir([{ id: 'y' }], { x: 'y' });
      const retargeted = { x: { kind: 'new', rawId: 'x', id: 'y' } };
      const minted = { x: { kind: 'new', rawId: 'x', id: 'x-n1' } };
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), retargeted))[0].characterId).toBe('y');
      expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), minted))[0].characterId).toBe('x');
    });
    it('R33: a raw analyzer-chain key that is not a prior id stays itself', async () => {
      const dir = mkDir([{ id: 'b' }], { raw: 'b' });
      expect((await resolveCurrentIds(dir, {}, take('raw'), ids('b')))[0].characterId).toBe('raw');
    });
    describe('R34: ids the run added', () => {
      const own = { x: { kind: 'new', rawId: 'x', id: 'x' } };
      it('an added id with no history stays itself', async () => {
        const dir = mkDir([{ id: 'y' }, { id: 'x' }], {});
        expect((await resolveCurrentIds(dir, {}, take('x'), ids(), own, ids('x')))[0].characterId).toBe('x');
      });
      it('a non-prior, non-added analyzer-chain key still stays itself with addedIds passed', async () => {
        const dir = mkDir([{ id: 'b' }], { raw: 'b' });
        expect((await resolveCurrentIds(dir, {}, take('raw'), ids(), {}, ids('x')))[0].characterId).toBe('raw');
      });
      it('an added id with its own new decision and a history entry to a live target is rewritten, prior id or not', async () => {
        const dir = mkDir([{ id: 'y' }], { x: 'y' });
        expect((await resolveCurrentIds(dir, {}, take('x'), ids(), own, ids('x')))[0].characterId).toBe('y');
        expect((await resolveCurrentIds(dir, {}, take('x'), ids('x'), own, ids('x')))[0].characterId).toBe('y');
        /* without the added set it is left alone */
        expect((await resolveCurrentIds(dir, {}, take('x'), ids(), own))[0].characterId).toBe('x');
      });
      it("R49: the run's own fold bucket never follows a user merge of an old bucket", async () => {
        const dir = mkDir([{ id: 'lord-vane' }], { 'unknown-male': 'lord-vane' });
        const bucket = { 'unknown-male': { kind: 'new', rawId: 'unknown-male', id: 'unknown-male' } };
        expect(
          (await resolveCurrentIds(dir, {}, take('unknown-male'), ids(), bucket, ids('unknown-male')))[0].characterId,
        ).toBe('unknown-male');
      });
    });
  });
});

/* ---- Plan 291 Task 20 - the main job persists through persistPlannedCast ---- */

describe('#4031 main job: the planned persist (Task 20)', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const seed = (...a: Parameters<typeof mkBook>): HarnessBook => {
    const b = mkBook(...a);
    books.push(b);
    return b;
  };
  const OLGA: Row = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', voiceState: 'generated' };
  const LEAD_WREN: Row = { ...PRIOR_WREN, role: 'lead', color: '#111111' };
  const PRIORS = (): Row[] => [{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }];
  const BORIS = {
    id: 'boris',
    name: 'Boris Vane',
    role: 'minor',
    color: '#555555',
    gender: 'male',
    evidence: [{ quote: 'Wren asked' }],
  } as unknown as CharacterOutput;
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r.id));
  const errCode = (events: Array<{ kind: string; code?: unknown }>): unknown =>
    events.find((e) => e.kind === 'error')?.code;
  /* Two prior Wrens a dismissal keeps apart: the fresh "Wren Ashby" is a new row with a
     suggestion to each (the run's own suggestion pairs). */
  const twoWrens = (): HarnessBook => {
    const b = seed([
      { ...NARR },
      { ...LEAD_WREN },
      { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' },
    ]);
    writeFileSync(
      join(b.bookDir, '.audiobook', 'cast-id-history.json'),
      JSON.stringify({
        schema: 1,
        supersededBy: {},
        notSamePerson: [{ a: PRIOR_ID, b: 'w2b', at: '2026-11-01T00:00:00.000Z' }],
      }),
    );
    return b;
  };
  type History = { supersededBy: Record<string, string>; supersededByKind?: Record<string, string> };
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    castIoSpy.afterPersist = undefined;
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  it("the result event's characters equal the persisted cast", async () => {
    /* olga is a prior row the fresh run never mentions: carried forward on disk (rule 1),
       so a result built from the fresh roster would omit it. */
    const b = seed(PRIORS());
    const events = await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    const result = events.find((e) => e.kind === 'result')!;
    expect(result).toBeDefined();
    expect(result.response!.characters).toEqual(readCast(b.bookDir));
    expect(ids(result.response!.characters)).toContain('olga');
  });

  it('persist records analyzer-tagged retirements after releasing the lock', async () => {
    const b = seed(PRIORS());
    const actual = await vi.importActual<typeof import('../store/cast-id-history.js')>('../store/cast-id-history.js');
    const seen: Array<{ from: string; to: string; kind?: string; castLockHeld: boolean }> = [];
    vi.mocked(historyStore.retireCharacterId).mockImplementation(async (dir, from, to, kind) => {
      let castLockHeld = false;
      try {
        await withKeyLock(castJsonPath(dir), async () => {}, 200);
      } catch (err) {
        if (!(err instanceof LockAcquisitionTimeoutError)) throw err;
        castLockHeld = true;
      }
      seen.push({ from, to, kind, castLockHeld });
      return actual.retireCharacterId(dir, from, to, kind);
    });
    const events = await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    /* The plan's join (raw "wren-ashby" -> the prior "w2"), recorded once, analyzer-tagged,
       outside the cast lock. The narrator's join records nothing. */
    expect(seen.filter((r) => r.from === FRESH_ID)).toEqual([
      { from: FRESH_ID, to: PRIOR_ID, kind: 'analyzer', castLockHeld: false },
    ]);
    expect(seen.some((r) => r.from === 'narrator')).toBe(false);
    expect(seen.every((r) => !r.castLockHeld)).toBe(true);
    const history = readHistory(b.bookDir) as History;
    expect(history.supersededBy[FRESH_ID]).toBe(PRIOR_ID);
    expect(history.supersededByKind?.[FRESH_ID]).toBe('analyzer');
  });

  it('an analyzer join never replaces a user merge already keyed on the raw id', async () => {
    /* "wren-ashby" was merged into olga by the user; the fresh "Wren Ashby" row still
       carries that id, so the plan follows the merge and the entry is left alone. */
    const b = seed(PRIORS(), { [FRESH_ID]: 'olga' });
    await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    const history = readHistory(b.bookDir) as History;
    expect(history.supersededBy[FRESH_ID]).toBe('olga');
    expect(history.supersededByKind?.[FRESH_ID]).toBeUndefined();
  });

  it('item 13: at a completed persist a new row already on disk keeps its user-owned fields from disk', async () => {
    const b = seed(PRIORS());
    /* After the Phase-0b snapshot wrote boris (a new row), a route-like write changes its
       user-owned fields on disk, under the cast lock. */
    let edited = false;
    setPhase1Hook(async () => {
      if (edited) return;
      edited = true;
      await withCastLock(b.bookDir, async () => {
        const p = castJsonPath(b.bookDir);
        const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
        for (const c of cast.characters) {
          if (c.id === 'boris') Object.assign(c, { gender: 'female', description: 'set by the user mid-run' });
        }
        writeFileSync(p, JSON.stringify(cast));
      });
    });
    const events = await run(b.manuscriptId, b.bookDir, 'main', {
      roster: [NARR, WREN_FRESH, BORIS],
      speakerId: ['boris', PRIOR_ID],
    });
    expect(edited).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    const boris = readCast(b.bookDir).find((c) => c.id === 'boris')!;
    expect(boris).toMatchObject({ gender: 'female', description: 'set by the user mid-run' });
    /* ...and the analysis-owned counts are this run's. */
    expect(boris.lines).toBeGreaterThan(0);
  });

  it('F2 (R4): a completed run leaves no run-owned addedRows and no runAddedPairs; the rows it added stay known as added-once', async () => {
    const b = twoWrens();
    const two = { roster: [NARR, WREN_FRESH], speakerId: [FRESH_ID, PRIOR_ID] };
    const first = await run(b.manuscriptId, b.bookDir, 'main', two);
    expect(first.some((e) => e.kind === 'result')).toBe(true);
    expect(ids(readCast(b.bookDir))).toContain(FRESH_ID);
    const cache = readCache(b.manuscriptId)!;
    expect(cache.runAddedPairs).toBeUndefined();
    expect(Object.values(cache.addedRows ?? {}).filter((e) => e.state === 'run-owned')).toEqual([]);
    expect(cache.addedRows?.[FRESH_ID]).toEqual({ state: 'added-once', gender: 'female' });
    /* A non-fresh re-run over the completed cache knows the row as the run's own: no -n1. */
    const second = await run(b.manuscriptId, b.bookDir, 'main', two);
    expect(second.some((e) => e.kind === 'result')).toBe(true);
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith(FRESH_ID))).toEqual([FRESH_ID]);
    expect(readCache(b.manuscriptId)?.matchPlan?.decisions[FRESH_ID]).toMatchObject({
      kind: 'new',
      id: FRESH_ID,
      minted: false,
    });
  });

  it('item 17: a twin roster whose takes come from edits-derived cache chapters is not demoted', async () => {
    /* Two prior Wrens a dismissal keeps apart, and a cache rebuilt from the book's edits:
       its takes name the twins themselves, and the fresh roster holds one "Wren Ashby"
       (planned new, a suggestion to each twin). */
    const b = twoWrens();
    const take = (chapterId: number, characterId: string) => [
      { id: chapterId * 100 + 1, chapterId, characterId, confidence: 0.9, text: 'Are you sure this will work' },
    ];
    await saveAnalysisCache(b.manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: { 1: take(1, PRIOR_ID), 2: take(2, 'w2b'), 3: take(3, PRIOR_ID) },
      takesPersisted: true,
    } as never);
    const events = await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: FRESH_ID });
    expect(errCode(events)).toBeUndefined();
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    const edits = readEdits(b.bookDir);
    expect(edits.filter((s) => s.characterId === PRIOR_ID).map((s) => s.chapterId)).toEqual([1, 3]);
    expect(edits.filter((s) => s.characterId === 'w2b').map((s) => s.chapterId)).toEqual([2]);
    expect(ids(readCast(b.bookDir))).toEqual(expect.arrayContaining([PRIOR_ID, 'w2b']));
  });

  /* Task 27 (R18): A24 runs through both jobs. */
  describe.each(['main', 'subset'] as const)('A24 (%s)', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
  it('A24 (route): a drift-refused run writes no suggestions', async () => {
    /* Two fresh rows the dedup will not merge (a diminutive: a suggestion, not a merge),
       and a Phase 1 that attributes almost every line to an unknown id. */
    const b = seed([{ ...NARR }]);
    const olga = { id: 'olga', name: 'Olga Petrov', aliases: ['Doc'], role: 'minor', color: '#444444', gender: 'female', evidence: [{ quote: 'Olga nodded' }] } as unknown as CharacterOutput;
    const olya = { id: 'olya', name: 'Mira Stone', aliases: ['Doc'], role: 'minor', color: '#555555', gender: 'female', evidence: [{ quote: 'Olga nodded' }] } as unknown as CharacterOutput;
    /* Precondition (non-vacuous): the dedup refuses to merge these two and suggests the pair. */
    expect(dedupAndPrepare([NARR, olga, olya], [], 'en', EMPTY_DEDUP_CONSTRAINTS).suggestions.map((s) => [s.a, s.b])).toEqual([['olga', 'olya']]);
    const ghost: Analyzer = {
      ...phase1('olga'),
      runStage2Chapter: (async (_m: string, chapterId: number) => ({
        sentences: Array.from({ length: 120 }, (_, k) => ({
          id: chapterId * 1000 + k + 1,
          chapterId,
          characterId: k < 6 ? 'olga' : k < 12 ? 'olya' : 'ghost',
          confidence: 0.9,
          text: `Sure (${k})`,
        })),
      })) as unknown as Analyzer['runStage2Chapter'],
    };
    const events = await runJob(kind)(b, { roster: [NARR, olga, olya], speakerId: 'olga' }, { phase1: ghost });
    expect(errCode(events)).toBe('attribution_drift');
    expect(readSuggestions(b.bookDir)).toEqual([]);
    /* The refused run still writes the edits (disk consistent). */
    expect(readEdits(b.bookDir).length).toBeGreaterThan(0);
    /* The test bar (carry 8). The snapshot's rows are on disk, but the refused persist never flips
       their counts; the ghost's lines are demoted onto the narrator in the edits. */
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', 'olya', 'wren']);
    expect(linesById(b.bookDir)).toEqual({ narrator: undefined, olga: 0, olya: 0, wren: 0 });
    expect(readEdits(b.bookDir).reduce<Record<string, number>>((a, s) => ({ ...a, [String(s.characterId)]: (a[String(s.characterId)] ?? 0) + 1 }), {})).toEqual({
      olga: 18,
      olya: 18,
      narrator: 324,
    });
    expect(existsSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'))).toBe(false);
  });
  });

  it('A7c (#4023 S3, completed): an unvoiced prior row the fresh run omits survives a completed run (rule 1)', async () => {
    const b = seed([
      { ...NARR },
      { ...LEAD_WREN },
      { id: 'brann', name: 'Brann', role: 'minor', color: '#555555', notLinkedTo: ['w2'] },
    ]);
    const events = await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    const cast = readCast(b.bookDir);
    expect(cast.find((c) => c.id === 'brann')).toMatchObject({ name: 'Brann', notLinkedTo: ['w2'] });
    expect(cast.find((c) => c.id === PRIOR_ID)).toMatchObject({ name: 'Wren', voiceState: 'locked' });
  });

  it('a failed edits write after cast.json landed still records the retirements and leaks no path to the client', async () => {
    const b = seed(PRIORS());
    const editsPath = join(b.bookDir, '.audiobook', 'manuscript-edits.json');
    castIoSpy.afterPersist = (outcome) =>
      Object.assign(new Error(`EPERM: operation not permitted, rename '${editsPath}'`), {
        code: 'EPERM',
        syscall: 'rename',
        path: editsPath,
        persistOutcome: outcome,
      });
    const events = await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      const text = JSON.stringify(e);
      expect(text).not.toContain(b.bookDir);
      expect(text).not.toContain(b.bookDir.replace(/\\/g, '\\\\'));
    }
    expect(readHistory(b.bookDir).supersededBy[FRESH_ID]).toBe(PRIOR_ID);
  });

  it("rule 13: a plan target deleted mid-run sends its cached takes to the cache's 'narrator' id", async () => {
    /* The book's narrator row is "char-narrator"; the user deletes the joined w2 mid-run. */
    const b = seed([{ ...NARR, id: 'char-narrator' }, { ...LEAD_WREN }, { ...OLGA }]);
    let deleted = false;
    setPhase1Hook(async () => {
      if (deleted) return;
      deleted = true;
      await withCastLock(b.bookDir, async () => {
        const p = castJsonPath(b.bookDir);
        const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
        writeFileSync(p, JSON.stringify({ characters: cast.characters.filter((c) => c.id !== PRIOR_ID) }));
      });
    });
    const events = await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expect(ids(readCast(b.bookDir))).not.toContain(PRIOR_ID);
    const takeIds = new Set(Object.values(readCache(b.manuscriptId)!.chapters).flat().map((s) => s.characterId));
    expect([...takeIds]).toEqual(['narrator']);
  });

  /** A committed text fixture, with CRLF line endings normalised to LF. */
  const readFixtureText = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const END_OF_RUN_PATH = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'src',
    'test-fixtures',
    'analysis-end-of-run-cast.json',
  );

  it('record: the end-of-run cast fixture is current', async () => {
    /* The scripted run: a joined prior (Wren), a carried-forward prior (olga), a new row
       (boris) and the narrator. Task 21 reads the fixture. */
    const b = seed(PRIORS());
    const events = await run(b.manuscriptId, b.bookDir, 'main', {
      roster: [NARR, WREN_FRESH, BORIS],
      speakerId: ['boris', PRIOR_ID],
    });
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    const fresh = `${JSON.stringify({ characters: readCast(b.bookDir) }, null, 2)}\n`;
    if (process.env.RECORD_FIXTURES === '1') {
      mkdirSync(dirname(END_OF_RUN_PATH), { recursive: true });
      writeFileSync(END_OF_RUN_PATH, fresh);
    }
    /* Staleness: the committed file must equal a fresh capture (re-record with RECORD_FIXTURES=1),
       compared line-ending-normalised (.gitattributes pins it to LF). */
    expect(existsSync(END_OF_RUN_PATH)).toBe(true);
    expect(readFixtureText(END_OF_RUN_PATH)).toBe(fresh);
    expect(ids(JSON.parse(fresh).characters)).toEqual(expect.arrayContaining(['narrator', PRIOR_ID, 'olga', 'boris']));
  });
});

/* ---- Plan 291 Tasks 22 and 26 - re-analysis identity acceptance through both jobs ---- */

describe.each(['main', 'subset'] as const)('#4031 %s job: identity acceptance (Tasks 22, 26)', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
  const go = runJob(kind);
  const orig = {
    retries: process.env.STAGE2_COVERAGE_RETRIES,
    lag: process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS,
  };
  const books: HarnessBook[] = [];
  const siblings: string[] = [];
  let logSpy: ReturnType<typeof vi.spyOn> | undefined;
  /* No "<Name> asked" tag in the body: the roster-coverage guard would otherwise add a "Wren"
     row of its own, and the narrator-line recovery would hand a joined row lines the Phase-1
     mock never gave it. */
  const NEUTRAL = 'The rain fell on the quiet street.\n\nOlga nodded and looked away.';
  const seed = (characters: Row[], supersededBy?: Record<string, string>): HarnessBook => {
    const b = mkBook(characters, supersededBy, NEUTRAL);
    books.push(b);
    return b;
  };
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    for (const [k, v] of [
      ['STAGE2_COVERAGE_RETRIES', orig.retries],
      ['ANALYZER_PHASE1_MIN_LAG_CHAPTERS', orig.lag],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    logSpy?.mockRestore();
    logSpy = undefined;
    try {
      /* Carry 8 (fix round 1, I3): every test's book ends with the narrator's cast count equal to
         its edits count (0 when the narrator speaks none). */
      for (const b of books) expect(linesById(b.bookDir).narrator ?? 0, `narrator lines (${kind})`).toBe(editLinesOrEmpty(b).narrator ?? 0);
    } finally {
      for (const b of books.splice(0)) await cleanupBook(b);
      for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  /** A fresh analyzer row. Its evidence quote is in the body, or the row is dropped. */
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
  /** A prior cast.json row. */
  const pr = (id: string, name: string, extra: Row = {}): Row => ({ id, name, role: 'lead', color: '#222222', ...extra });
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r.id));
  const errCode = (events: Array<{ kind: string; code?: unknown }>): unknown =>
    events.find((e) => e.kind === 'error')?.code;
  const done = (events: Array<{ kind: string }>): boolean => events.some((e) => e.kind === 'result');
  /** manuscript-edits.json sentence count per characterId. */
  const editLines = (b: HarnessBook): Record<string, number> =>
    readEdits(b.bookDir).reduce<Record<string, number>>((acc, s) => {
      const id = String(s.characterId);
      return { ...acc, [id]: (acc[id] ?? 0) + 1 };
    }, {});
  const history = (b: HarnessBook): { supersededBy: Record<string, string>; supersededByKind?: Record<string, string>; displaced?: Record<string, string> } =>
    existsSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'))
      ? (readHistory(b.bookDir) as never)
      : { supersededBy: {} };
  const writeHistory = (b: HarnessBook, h: Record<string, unknown>): void =>
    writeFileSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'), JSON.stringify({ schema: 1, supersededBy: {}, ...h }));
  const pairs = (b: HarnessBook): Array<[unknown, unknown, unknown]> =>
    readSuggestions(b.bookDir)
      .map((s): [unknown, unknown, unknown] => [s.newRow, s.candidate, s.origin])
      .sort((x, y) => (String(x) < String(y) ? -1 : 1));
  /** Three lines per chapter, handed out in turn: the first speaker gets 5, the second 4. */
  const two = (a: string, b: string): string[] => [a, b];
  /** A sibling book earlier in b's series, with the given confirmed cast. */
  const sibling = (b: HarnessBook, characters: Row[]): string => mkSibling(b, characters, siblings);

  it('A1: #3954 - a single-candidate T3 join keeps the prior id; the voice key does not move', async () => {
    const voice = { qwen: { name: 'wren-voice' } };
    const b = seed([
      /* A stale narrator count (fix round 2, I3): the afterEach check needs this run's recount (0). */
      { ...NARR, lines: 7 },
      pr(PRIOR_ID, 'Wren', { voiceState: 'locked', voiceId: 'wren-voice-id', overrideTtsVoices: voice }),
    ]);
    const events = await go(b, {
      roster: [NARR, fr(FRESH_ID, 'Wren Ashby')],
      speakerId: PRIOR_ID,
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', PRIOR_ID]);
    expect(cast.find((c) => c.id === PRIOR_ID)).toMatchObject({
      name: 'Wren',
      voiceState: 'locked',
      voiceId: 'wren-voice-id',
      overrideTtsVoices: voice,
      aliases: ['Wren Ashby'],
    });
    expect(linesById(b.bookDir)[PRIOR_ID]).toBe(3);
    expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
    expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    expect(history(b).supersededByKind).toEqual({ [FRESH_ID]: 'analyzer' });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  }, LOADED_BOX_TIMEOUT_MS);

  /* R53 (PR #4103 pass 4): a legacy `unknown-male -> lord-vane` entry, written by `main` (the
     bucket gone from the cast) or by this branch's earlier commits (the bucket back and live, so
     its run plans `join unknown-male` and the persist overlays that join), is never followed. */
  it.each([
    ['as main left it (the bucket gone)', false],
    ['as an earlier commit of this release left it (the bucket live)', true],
  ] as const)('R53 / M-a: a legacy bucket merge entry %s: the bucket returns on its own id and the entry is displaced', async (_label, bucketLive) => {
    const b = mkBook(
      [
        { ...NARR },
        pr('anna', 'Anna'),
        pr('lord-vane', 'Lord Vane', { voiceState: 'locked', aliases: ['Unknown male'] }),
        ...(bucketLive ? [pr('unknown-male', 'Unknown male', { role: 'minor' })] : []),
      ],
      { 'unknown-male': 'lord-vane' },
      `${NEUTRAL}\n\nThe Jogger waved.`,
    );
    books.push(b);
    /* "The Jogger" is a descriptor name: the fold puts his lines in the male bucket. */
    const jogger = fr('the-jogger', 'The Jogger', { role: 'minor', gender: 'male', evidence: [{ quote: 'The Jogger waved' }] });
    const FRESH = { roster: [NARR, fr('anna', 'Anna'), jogger], speakerId: two('anna', 'the-jogger') };
    const events = await go(b, FRESH);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    if (bucketLive) expect(readCache(b.manuscriptId)?.matchPlan?.decisions['unknown-male']).toMatchObject({ kind: 'join', priorId: 'unknown-male' });
    const expectSettled = (label: string): void => {
      expect(ids(readCast(b.bookDir)).sort(), label).toEqual(['anna', 'lord-vane', 'narrator', 'unknown-male']);
      expect(editLines(b), label).toEqual({ anna: 5, 'unknown-male': 4 });
      expect(linesById(b.bookDir), label).toMatchObject({ anna: 5, 'unknown-male': 4, narrator: 0 });
      const vane = readCast(b.bookDir).find((c) => c.id === 'lord-vane')!;
      expect(vane.aliases, label).toEqual(['Unknown male']);
      expect(vane.lines ?? 0, label).toBe(0);
      /* The live bucket reclaims its id: the entry moves to `displaced`, as on `main`. */
      expect(history(b).supersededBy, label).not.toHaveProperty('unknown-male');
      expect(history(b).displaced?.['unknown-male'], label).toBe('lord-vane');
      expect(readSuggestions(b.bookDir), label).toEqual([]);
    };
    expectSettled('first run');
    /* A second analysis joins the now-live bucket by id: no minted twin, nothing moves. */
    await clearAnalysisCache(b.manuscriptId);
    expect(done(await go(b, FRESH))).toBe(true);
    expectSettled('second run');
  }, LOADED_BOX_TIMEOUT_MS);

  it('A1 (0-line variant): a joined row that gets no lines stays a joined row: this run\'s 0 counts and the analyzer alias', async () => {
    const voice = { qwen: { name: 'wren-voice' } };
    const b = seed([
      { ...NARR },
      pr(PRIOR_ID, 'Wren', {
        role: 'minor',
        voiceState: 'locked',
        voiceId: 'wren-voice-id',
        overrideTtsVoices: voice,
        lines: 40,
        scenes: 3,
      }),
    ]);
    /* Boris is the control: a new minor row with no lines is dropped by the same fold. */
    const boris = fr('boris', 'Boris Vane', { role: 'minor', gender: 'male' });
    const events = await go(b, {
      roster: [NARR, fr(FRESH_ID, 'Wren Ashby', { role: 'minor' }), boris],
      speakerId: 'narrator',
    });
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast)).not.toContain('boris');
    expect(ids(cast)).not.toContain('unknown-male');
    expect(ids(cast).filter((i) => i !== 'narrator')).toEqual([PRIOR_ID]);
    /* The row went through the run as a roster row, not as a carried-forward prior: it has
       this run's line count (0, not the stale 40) and gained the analyzer's name. */
    expect(cast.find((c) => c.id === PRIOR_ID)).toMatchObject({
      name: 'Wren',
      voiceState: 'locked',
      voiceId: 'wren-voice-id',
      overrideTtsVoices: voice,
      aliases: ['Wren Ashby'],
      lines: 0,
      scenes: 0,
    });
    expect(editLines(b)[PRIOR_ID]).toBeUndefined();
    expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  /* The five #4033 twin rosters, each also through the pipelined path (A17b). */
  const TWINS: Array<{ title: string; twins: [string, string]; fresh: [string, string] }> = [
    { title: 'wren-a + wren-9', twins: ['wren-a', 'wren-b'], fresh: ['wren-a', 'wren-9'] },
    { title: 'wren-9 + wren-a', twins: ['wren-a', 'wren-b'], fresh: ['wren-9', 'wren-a'] },
    { title: 'wren-2 + wren-7', twins: ['wren-2', 'wren-7'], fresh: ['wren-2', 'wren-7'] },
    { title: 'wren-a + wren-b', twins: ['wren-a', 'wren-b'], fresh: ['wren-a', 'wren-b'] },
    { title: 'wren + wren-2', twins: ['wren', 'wren-2'], fresh: ['wren', 'wren-2'] },
  ];
  /* A17b is main-only: the subset job builds no Phase-0 watermark, so it has no pipelined path. */
  for (const pipelined of kind === 'main' ? [false, true] : [false]) {
    for (const { title, twins, fresh } of TWINS) {
      it(`A2${pipelined ? '/A17b (pipelined)' : ''}: twin roster ${title} keeps both twins, their declines and their own lines`, async () => {
        if (pipelined) {
          process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS = '0';
          setPipelined(true);
          logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        }
        const [ta, tb] = twins;
        const b = seed([
          { ...NARR },
          pr(ta, 'Wren', { notLinkedTo: [tb] }),
          pr(tb, 'Wren', { notLinkedTo: [ta] }),
        ]);
        const events = await go(b, {
          roster: [NARR, ...fresh.map((id) => fr(id, 'Wren'))],
          speakerId: two(fresh[0], fresh[1]),
        });
        expect(errCode(events)).toBeUndefined();
        expect(done(events)).toBe(true);
        if (logSpy) {
          /* The pipelined path was engaged and held for the plan, not silently the plain one. */
          const line = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).find((l: string) => l.includes('pipelined phase0=')) ?? '';
          expect(line).toContain('held-for-plan');
        }
        const cast = readCast(b.bookDir);
        const planNew = fresh.find((id) => !twins.includes(id));
        /* Neither twin is lost, and a row the plan made new is its own row. */
        expect(ids(cast).sort()).toEqual(['narrator', ta, tb, ...(planNew ? [planNew] : [])].sort());
        /* No row holds a declined link without its decline. */
        expect(cast.find((c) => c.id === ta)!.notLinkedTo).toEqual([tb]);
        expect(cast.find((c) => c.id === tb)!.notLinkedTo).toEqual([ta]);
        if (planNew) {
          const row = cast.find((c) => c.id === planNew)!;
          expect(row).not.toHaveProperty('matchedFrom');
          expect(row.notLinkedTo ?? []).toEqual([]);
        }
        /* Each twin's lines stay on that twin: the first speaker has 5, the second 4. */
        expect(editLines(b)).toEqual({ [fresh[0]]: 5, [fresh[1]]: 4 });
        expect(linesById(b.bookDir)[fresh[0]]).toBe(5);
        expect(linesById(b.bookDir)[fresh[1]]).toBe(4);
        /* The only row the plan made new asks about both twins; a twin join records nothing. */
        expect(pairs(b)).toEqual(planNew ? [[planNew, ta, 'plan'], [planNew, tb, 'plan']] : []);
        expect(history(b).supersededBy).toEqual({});
      });
    }
  }

  it('A3: degraded history - the run completes, every new row gets a minted id, no retirement is written', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const b = seed([{ ...NARR }, pr('a1', 'Anna Kay', { voiceId: 'v1' }), pr('a2', 'Anna Lee')]);
      writeFileSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'), '{ not json');
      const minted = (raw: string): string => {
        const d = readCache(b.manuscriptId)?.matchPlan?.decisions[raw];
        return d?.kind === 'new' ? d.id : raw;
      };
      const events = await go(b, {
        /* "Anna Kay" still joins a1 by name; the join would normally be recorded as a retirement. */
        roster: [NARR, fr('fresh-one', 'Nobody Known'), fr('fresh-two', 'Anna'), fr('ak', 'Anna Kay')],
        speakerId: (chapterId) => (chapterId === 2 ? minted('fresh-two') : minted('fresh-one')),
      });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const token = readCache(b.manuscriptId)!.matchPlan!.runToken;
      expect(readCache(b.manuscriptId)!.matchPlan!.decisions.ak).toMatchObject({ kind: 'join', priorId: 'a1' });
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['a1', 'a2', `fresh-one-r${token}`, `fresh-two-r${token}`, 'narrator'].sort());
      expect(editLines(b)).toEqual({ [`fresh-one-r${token}`]: 6, [`fresh-two-r${token}`]: 3 });
      expect(linesById(b.bookDir)[`fresh-one-r${token}`]).toBe(6);
      /* The unreadable file is left exactly as it was: no retirement, no replacement. */
      expect(readFileSync(join(b.bookDir, '.audiobook', 'cast-id-history.json'), 'utf8')).toBe('{ not json');
      expect(cast.find((c) => c.id === 'a1')).toMatchObject({ name: 'Anna Kay', voiceId: 'v1' });
      /* "Anna" is ambiguous between a1 and a2: a question for each, on the minted row. */
      expect(pairs(b)).toEqual([
        [`fresh-two-r${token}`, 'a1', 'plan'],
        [`fresh-two-r${token}`, 'a2', 'plan'],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('A4 (N2): a merged-away id and a same-name row both join the survivor - no new row, nothing displaced', async () => {
    const b = seed([{ ...NARR }, pr('old-weir', 'Old Weir', { voiceState: 'locked', voiceId: 'ow-voice' })]);
    writeHistory(b, { supersededBy: { 'brann-weir': 'old-weir' }, supersededByKind: { 'brann-weir': 'user' } });
    const events = await go(b, {
      roster: [NARR, fr('brann-weir', 'Brann Weir'), fr('ow2', 'Old Weir')],
      speakerId: 'old-weir',
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', 'old-weir']);
    expect(cast.find((c) => c.id === 'old-weir')).toMatchObject({
      name: 'Old Weir',
      voiceState: 'locked',
      voiceId: 'ow-voice',
      aliases: ['Brann Weir'],
    });
    expect(editLines(b)).toEqual({ 'old-weir': 3 });
    const h = history(b);
    expect(h.supersededBy).toEqual({ 'brann-weir': 'old-weir', ow2: 'old-weir' });
    expect(h.supersededByKind).toEqual({ 'brann-weir': 'user', ow2: 'analyzer' });
    expect(h.displaced ?? {}).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('A5 (P4-2): "John Smith" joins js; "John" is a new row with suggestions to js and jd', async () => {
    const b = seed([{ ...NARR }, pr('js', 'John Smith'), pr('jd', 'John Doe')]);
    const events = await go(b, {
      roster: [NARR, fr('x1', 'John Smith'), fr('x2', 'John')],
      speakerId: two('js', 'x2'),
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['jd', 'js', 'narrator', 'x2']);
    expect(editLines(b)).toEqual({ js: 5, x2: 4 });
    expect(pairs(b)).toEqual([['x2', 'jd', 'plan'], ['x2', 'js', 'plan']]);
    expect(history(b).supersededBy).toEqual({ x1: 'js' });
  });

  it('A6: a T3 name with one voiced and one unvoiced candidate gives a suggestion, not a join', async () => {
    const b = seed([{ ...NARR }, pr('a1', 'Anna Kay', { voiceId: 'v1' }), pr('a2', 'Anna Lee')]);
    const events = await go(b, {
      roster: [NARR, fr('x', 'Anna')],
      speakerId: 'x',
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['a1', 'a2', 'narrator', 'x']);
    expect(cast.find((c) => c.id === 'a1')).toMatchObject({ name: 'Anna Kay', voiceId: 'v1' });
    expect(cast.find((c) => c.id === 'a1')).not.toHaveProperty('aliases');
    expect(editLines(b)).toEqual({ x: 3 });
    expect(pairs(b)).toEqual([['x', 'a1', 'plan'], ['x', 'a2', 'plan']]);
    expect(history(b).supersededBy).toEqual({});
  });

  describe('A7 (P5-2): series links are never inherited across a collapse', () => {
    const wrenS = { id: 'wren-s', name: 'Wren', gender: 'female', ageRange: 'teen', voiceId: 'wren-s' };
    const annaS = { id: 'anna-s', name: 'Anna', gender: 'female', ageRange: 'teen', voiceId: 'anna-s' };

    it('a joined row keeps its own link and gains none from another row that collapsed into it', async () => {
      const b = seed([{ ...NARR }]);
      const sib = sibling(b, [wrenS, annaS]);
      const link = { bookId: sib, characterId: 'wren-s' };
      const quinnLink = { bookId: sib, characterId: 'anna-s' };
      writeFileSync(
        join(b.bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [
            { ...NARR },
            pr('old-weir', 'Old Weir', { matchedFrom: link, notLinkedTo: ['p-x'] }),
            pr('quinn', 'Quinn'),
          ],
        }),
      );
      writeHistory(b, { supersededBy: { 'brann-weir': 'old-weir' }, supersededByKind: { 'brann-weir': 'user' } });
      /* Every fresh row carries a link of its own, to a character the prior rows never chose. */
      const stray = { matchedFrom: quinnLink, notLinkedTo: [{ bookId: sib, characterId: 'wren-s' }] };
      const events = await go(b, {
        roster: [NARR, fr('brann-weir', 'Brann Weir', stray), fr('ow2', 'Old Weir', stray), fr('quinn', 'Quinn', stray)],
        speakerId: two('old-weir', 'quinn'),
      });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['narrator', 'old-weir', 'quinn']);
      const weir = cast.find((c) => c.id === 'old-weir')!;
      expect(weir.matchedFrom).toEqual(link);
      expect(weir.notLinkedTo).toEqual(['p-x']);
      const quinn = cast.find((c) => c.id === 'quinn')!;
      expect(quinn).not.toHaveProperty('matchedFrom');
      expect(quinn).not.toHaveProperty('notLinkedTo');
      expect(editLines(b)).toEqual({ 'old-weir': 5, quinn: 4 });
      expect(linesById(b.bookDir)['old-weir']).toBe(5);
      expect(linesById(b.bookDir).quinn).toBe(4);
      const h = history(b);
      expect(h.supersededBy).toEqual({ 'brann-weir': 'old-weir', ow2: 'old-weir' });
      expect(h.supersededByKind).toEqual({ 'brann-weir': 'user', ow2: 'analyzer' });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('a new row with candidates X and Y takes no link either of them declined', async () => {
      const outcome = async (declined: boolean): Promise<Row> => {
        const b = seed([{ ...NARR }]);
        const sib = sibling(b, [annaS]);
        writeFileSync(
          join(b.bookDir, '.audiobook', 'cast.json'),
          JSON.stringify({
            characters: [
              { ...NARR },
              pr('x-kay', 'Anna Kay', declined ? { notLinkedTo: [{ bookId: sib, characterId: 'anna-s' }] } : {}),
              pr('y-lee', 'Anna Lee'),
            ],
          }),
        );
        const events = await go(b, {
          roster: [NARR, fr('anna', 'Anna', { ageRange: 'teen' })],
          speakerId: 'anna',
        });
        expect(errCode(events)).toBeUndefined();
        expect(done(events)).toBe(true);
        expect(pairs(b)).toEqual([['anna', 'x-kay', 'plan'], ['anna', 'y-lee', 'plan']]);
        expect(editLines(b)).toEqual({ anna: 3 });
        expect(linesById(b.bookDir).anna).toBe(3);
        expect(history(b).supersededBy).toEqual({});
        return readCast(b.bookDir).find((c) => c.id === 'anna')!;
      };
      /* Control: with no decline the linker links the new row to the sibling's Anna. */
      expect((await outcome(false)).matchedFrom).toMatchObject({ characterId: 'anna-s' });
      const row = await outcome(true);
      expect(row).not.toHaveProperty('matchedFrom');
      /* ...and the new row inherits the decline itself, so no later link pass offers it either. */
      expect(row.notLinkedTo).toEqual([expect.objectContaining({ characterId: 'anna-s' })]);
    });

    it('A7c (#4023 S2, completed run): a prior row that carries its own link keeps it when it joins', async () => {
      const b = seed([{ ...NARR }]);
      const sib = sibling(b, [wrenS]);
      const link = { bookId: sib, characterId: 'wren-s' };
      writeFileSync(
        join(b.bookDir, '.audiobook', 'cast.json'),
        JSON.stringify({
          characters: [{ ...NARR }, pr(PRIOR_ID, 'Wren', { voiceState: 'locked', matchedFrom: link })],
        }),
      );
      const events = await go(b, {
        roster: [NARR, fr(FRESH_ID, 'Wren Ashby', { ageRange: 'teen' })],
        speakerId: PRIOR_ID,
      });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['narrator', PRIOR_ID]);
      expect(cast.find((c) => c.id === PRIOR_ID)).toMatchObject({ voiceState: 'locked', matchedFrom: link });
      expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(history(b).supersededByKind).toEqual({ [FRESH_ID]: 'analyzer' });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });
  });

  it('A8 (rule 1): an unvoiced prior row and a decline-only prior row the fresh run omits are both still present with their declines', async () => {
    const quiet = pr('quiet', 'Quiet');
    const decl = pr('decl', 'Decl', { notLinkedTo: [{ bookId: 'book-0', characterId: 'z' }, 'anna'] });
    const b = seed([{ ...NARR }, pr('anna', 'Anna', { voiceId: 'v-anna' }), quiet, decl]);
    const events = await go(b, { roster: [NARR, fr('anna', 'Anna')], speakerId: 'anna' });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['anna', 'decl', 'narrator', 'quiet']);
    /* Carried as they were, but recounted: nothing is attributed to either (#4101). */
    expect(cast.find((c) => c.id === 'quiet')).toEqual({ ...quiet, lines: 0, scenes: 0 });
    expect(cast.find((c) => c.id === 'decl')).toEqual({ ...decl, lines: 0, scenes: 0 });
    expect(editLines(b)).toEqual({ anna: 3 });
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('A9 (rule 2): a by-id join and a name join both keep the prior display name and gain the analyzer name as an alias', async () => {
    const b = seed([
      { ...NARR },
      pr('wren', 'Wren', { aliases: ['Ren'] }),
      pr('brann', 'Brann', { aliases: ['Bran'] }),
    ]);
    const events = await go(b, {
      roster: [NARR, fr('wren', 'Wren Ashby'), fr('b1', 'Brann Weir')],
      speakerId: two('wren', 'brann'),
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['brann', 'narrator', 'wren']);
    expect(cast.find((c) => c.id === 'wren')).toMatchObject({ name: 'Wren', aliases: ['Ren', 'Wren Ashby'] });
    expect(cast.find((c) => c.id === 'brann')).toMatchObject({ name: 'Brann', aliases: ['Bran', 'Brann Weir'] });
    expect(editLines(b)).toEqual({ wren: 5, brann: 4 });
    expect(history(b).supersededBy).toEqual({ b1: 'brann' });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('A10 (rule 3): a fresh row carrying a merged-away id lands on the survivor even when its name matches another row', async () => {
    const b = seed([{ ...NARR }, pr('keep', 'Keeper'), pr('mira', 'Mira')]);
    writeHistory(b, { supersededBy: { gone: 'keep' } });
    const events = await go(b, {
      roster: [NARR, fr('gone', 'Mira')],
      speakerId: 'keep',
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['keep', 'mira', 'narrator']);
    expect(cast.find((c) => c.id === 'keep')).toMatchObject({ name: 'Keeper', aliases: ['Mira'] });
    expect(cast.find((c) => c.id === 'mira')).toEqual(pr('mira', 'Mira', { lines: 0, scenes: 0 }));
    expect(editLines(b)).toEqual({ keep: 3 });
    /* The merge stays a merge: it is not moved to `displaced`, and nothing is added. */
    const h = history(b);
    expect(h.supersededBy).toEqual({ gone: 'keep' });
    expect(h.displaced ?? {}).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('A15: a forced-new row mints an id that is no live, superseded, displaced or raw id, and its sentences carry it', async () => {
    const b = seed([{ ...NARR }, pr('wren', 'Wren Ash'), pr('wren-2', 'Wren')]);
    writeHistory(b, { supersededBy: { 'wren-n1': 'wren-2' }, displaced: { 'wren-n2': 'wren-2' } });
    const events = await go(b, {
      roster: [NARR, fr('wren', 'Wren'), fr('wren-n3', 'Cora Vale')],
      speakerId: two('wren-n4', 'wren-n3'),
    });
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', 'wren', 'wren-2', 'wren-n3', 'wren-n4']);
    expect(cast.find((c) => c.id === 'wren')).toEqual(pr('wren', 'Wren Ash', { lines: 0, scenes: 0 }));
    expect(cast.find((c) => c.id === 'wren-2')).toEqual(pr('wren-2', 'Wren', { lines: 0, scenes: 0 }));
    expect(editLines(b)).toEqual({ 'wren-n4': 5, 'wren-n3': 4 });
    expect(linesById(b.bookDir)['wren-n4']).toBe(5);
    expect(pairs(b)).toEqual([['wren-n4', 'wren', 'plan'], ['wren-n4', 'wren-2', 'plan']]);
    const h = history(b);
    expect(h.supersededBy).toEqual({ 'wren-n1': 'wren-2' });
    expect(h.displaced).toEqual({ 'wren-n2': 'wren-2' });
  });

  it('A18: a book whose narrator row is char-narrator re-analyses without attribution_drift and prose lands on it', async () => {
    const b = seed([{ ...NARR, id: 'char-narrator' }, pr(PRIOR_ID, 'Wren')]);
    /* 120 lines: under 100 the drift gate cannot fire, so the claim would be vacuous. */
    const events = await runLots(b, [NARR, fr(FRESH_ID, 'Wren Ashby')], ['narrator', PRIOR_ID], 40, kind);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['char-narrator', PRIOR_ID]);
    expect(editLines(b)).toEqual({ 'char-narrator': 60, [PRIOR_ID]: 60 });
    expect(linesById(b.bookDir)['char-narrator']).toBe(60);
    expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  /* M8 (item 17): the drift gate's valid ids are the roster plus the ids live on disk, read
     lock-free just before the gate - not a run-start read. */
  it('item 17: a take naming a row added on disk mid-run is kept; a take naming a dead id goes to the narrator', async () => {
    const app = mkApp();
    const b = seed([{ ...NARR }, pr(PRIOR_ID, 'Wren')]);
    const zed = pr('zed', 'Zed');
    let put: number | undefined;
    setPhase1Hook(async () => {
      if (put !== undefined) return;
      put = 0;
      put = (await putCast(app, b.bookId, [...readCast(b.bookDir), zed])).status;
    });
    const events = await go(b, { roster: [NARR, fr(FRESH_ID, 'Wren Ashby')], speakerId: ['zed', 'ghost', PRIOR_ID] });
    setPhase1Hook(undefined);
    expect(put).toBe(200);
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    const cast = readCast(b.bookDir);
    expect(ids(cast).sort()).toEqual(['narrator', PRIOR_ID, 'zed']);
    expect(editLines(b)).toEqual({ zed: 3, narrator: 3, [PRIOR_ID]: 3 });
    /* zed, added by the user mid-run, is carried forward from disk and counted too (#4101). */
    expect(linesById(b.bookDir)).toMatchObject({ zed: 3, narrator: 3, [PRIOR_ID]: 3 });
    expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  describe('A21 (rule 12): history provenance', () => {
    it('an untagged and a user entry are T1: the merged-away ids land on the survivor, not on the name match', async () => {
      const b = seed([{ ...NARR }, pr('survivor', 'Old Name'), pr('other', 'Zed')]);
      writeHistory(b, { supersededBy: { u1: 'survivor', u2: 'survivor' }, supersededByKind: { u2: 'user' } });
      const events = await go(b, {
        roster: [NARR, fr('u1', 'Zed'), fr('u2', 'Zed')],
        speakerId: 'survivor',
      });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['narrator', 'other', 'survivor']);
      expect(cast.find((c) => c.id === 'survivor')).toMatchObject({ name: 'Old Name', aliases: ['Zed'] });
      expect(cast.find((c) => c.id === 'other')).toEqual(pr('other', 'Zed', { lines: 0, scenes: 0 }));
      expect(editLines(b)).toEqual({ survivor: 3 });
      /* Both ids are already supersededBy keys: left exactly as written, nothing re-tagged. */
      expect(history(b).supersededBy).toEqual({ u1: 'survivor', u2: 'survivor' });
      expect(history(b).supersededByKind).toEqual({ u2: 'user' });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('an analyzer entry is not T1: a later ambiguous name gives a suggestion, not a join', async () => {
      const b = seed([{ ...NARR }, pr('survivor', 'Old Name'), pr('z1', 'Zed Kay'), pr('z2', 'Zed Lee')]);
      writeHistory(b, { supersededBy: { 'ana-x': 'survivor' }, supersededByKind: { 'ana-x': 'analyzer' } });
      const events = await go(b, {
        roster: [NARR, fr('ana-x', 'Zed')],
        speakerId: 'ana-x-n1',
      });
      expect(errCode(events)).toBeUndefined();
      expect(done(events)).toBe(true);
      const cast = readCast(b.bookDir);
      expect(ids(cast).sort()).toEqual(['ana-x-n1', 'narrator', 'survivor', 'z1', 'z2']);
      expect(cast.find((c) => c.id === 'survivor')).toEqual(pr('survivor', 'Old Name', { lines: 0, scenes: 0 }));
      expect(editLines(b)).toEqual({ 'ana-x-n1': 3 });
      expect(pairs(b)).toEqual([['ana-x-n1', 'z1', 'plan'], ['ana-x-n1', 'z2', 'plan']]);
      expect(history(b).supersededBy).toEqual({ 'ana-x': 'survivor' });
    });
  });
});

/* R47 (#4031 Task 28 fix round 1): a code-seeded default narrator name is
   analysis-owned. A book first analysed as English keeps "Narrator"; once its
   language is corrected to `ru`, re-analysis re-localises the joined narrator.
   A name the user chose stays. */
describe.each(['main', 'subset'] as const)('R47: the narrator name on re-analysis (%s job)', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
  const books: HarnessBook[] = [];
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
    for (const b of books.splice(0)) await cleanupBook(b);
  });
  const ruBook = (narratorName: string): HarnessBook => {
    const b = mkBook([{ ...NARR, name: narratorName }, { ...PRIOR_WREN }]);
    books.push(b);
    const statePath = join(b.bookDir, '.audiobook', 'state.json');
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), language: 'ru' }));
    return b;
  };
  const narratorName = (b: HarnessBook) => readCast(b.bookDir).find((c) => c.id === 'narrator')?.name;

  it('a default "Narrator" re-localises to the book language', async () => {
    const b = ruBook('Narrator');
    await runJob(kind)(b);
    expect(narratorName(b)).toBe('Рассказчик');
  });

  it('control: a user-renamed narrator keeps its name', async () => {
    const b = ruBook('The Chronicler');
    await runJob(kind)(b);
    expect(narratorName(b)).toBe('The Chronicler');
  });
});
