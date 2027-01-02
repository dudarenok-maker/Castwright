/* Plan 291 (#4031) - route-level acceptance tests of the single cast matcher in the subset job:
   classification, run start, Phase 0a, finalise and the subset persist. New cases about the subset
   job go here; see the header of analysis.single-matcher.test.ts for the rest.
   Shared mocks and fixtures: __test-helpers__/analysis-single-matcher.ts. */
import {
  LOADED_BOX_TIMEOUT_MS,
  cacheSpy,
  castIoSpy,
  setupSingleMatcher,
} from './__test-helpers__/analysis-single-matcher.js';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  cleanupBook,
  getLastJob,
  linesById,
  mergeMidRun,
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
  resetHarness,
  routeVoice,
  run,
  runSubsetRetry,
  sel,
  setPhase0Hook,
  setPhase1Hook,
  type HarnessBook,
  type Row,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import * as historyStore from '../store/cast-id-history.js';
import * as stateIo from '../workspace/state-io.js';
import request from 'supertest';
import {
  ANALYSIS_CACHE_VERSION,
  cachePath,
  clearAnalysisCache,
  mutateAnalysisCache,
  saveAnalysisCache,
} from '../store/analysis-cache.js';
import { userOwnedFingerprint } from '../store/plan-overlay.js';
import { castJsonPath, castMergeSuggestionsJsonPath } from '../workspace/paths.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { LockAcquisitionTimeoutError, withKeyLock } from '../workspace/file-lock.js';
import { runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';
import { AnalysisAbortedError } from '../analyzer/errors.js';
import { getManuscript } from '../store/manuscripts.js';
import type { Analyzer } from '../analyzer/index.js';
import type { CharacterOutput } from '../handoff/schemas.js';

setupSingleMatcher();

describe('#4031 subset job: classification, run start, Phase 0a and finalise (Task 24)', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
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

  const audiobook = (b: HarnessBook, file: string): string => join(b.bookDir, '.audiobook', file);
  const bytes = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);
  const JOGGER = {
    id: 'the-jogger',
    name: 'The Jogger',
    role: 'minor',
    color: '#222222',
    gender: 'male',
    evidence: [{ quote: 'The Jogger waved' }],
  } as unknown as CharacterOutput;
  const BORIS = {
    id: 'boris',
    name: 'Boris Vane',
    role: 'minor',
    color: '#555555',
    gender: 'male',
    evidence: [{ quote: 'Wren asked' }],
  } as unknown as CharacterOutput;
  const BODY18 = `${BODY}\n\nThe Jogger waved.`;
  const OLGA: Row = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', voiceState: 'generated' };
  const LEAD_WREN: Row = { ...PRIOR_WREN, role: 'lead', color: '#111111' };
  const WREN_DUP: Row = { id: 'w2b', name: 'Wren', role: 'minor', color: '#333333', voiceState: 'generated' };
  const FRESH = { roster: [NARR, WREN_FRESH, JOGGER], speakerId: FRESH_ID };
  const PRIORS = (): Row[] => [{ ...NARR }, { ...LEAD_WREN }, { ...OLGA }];
  const ids = (rows: Row[]): string[] => rows.map((r) => String(r.id));
  const errCode = (events: Array<{ kind: string; code?: unknown }>): unknown =>
    events.find((e) => e.kind === 'error')?.code;
  const done = (events: Array<{ kind: string }>): boolean => events.some((e) => e.kind === 'result');
  const history = (b: HarnessBook): { supersededBy: Record<string, string>; supersededByKind?: Record<string, string> } =>
    existsSync(audiobook(b, 'cast-id-history.json')) ? (readHistory(b.bookDir) as never) : { supersededBy: {} };
  const editLines = (b: HarnessBook): Record<string, number> =>
    readEdits(b.bookDir).reduce<Record<string, number>>((acc, s) => {
      const id = String(s.characterId);
      return { ...acc, [id]: (acc[id] ?? 0) + 1 };
    }, {});
  const decisionsOf = (b: HarnessBook): Record<string, unknown> =>
    JSON.parse(JSON.stringify(readCache(b.manuscriptId)?.matchPlan?.decisions ?? {}));

  it('A22 subset: a legacy cache ends analysis_cache_legacy before any write; cast.json and history stay byte-identical', async () => {
    /* A same-name prior pair: a run start that ran would heal it (cast.json and history). */
    const b = seed([{ ...NARR }, { ...PRIOR_WREN, lines: 40 }, { ...WREN_DUP, lines: 2 }]);
    writeFileSync(audiobook(b, 'cast-id-history.json'), JSON.stringify({ schema: 1, supersededBy: { w9: PRIOR_ID } }));
    writeFileSync(
      castMergeSuggestionsJsonPath(b.bookDir),
      JSON.stringify({ suggestions: [{ sourceId: 'w2b', targetId: PRIOR_ID, a: PRIOR_ID, b: 'w2b', reason: 'x', origin: 'dedup' }] }),
    );
    /* No `version`: a cache an older build wrote. */
    await saveAnalysisCache(b.manuscriptId, {
      chapters: { 1: [{ id: 101, chapterId: 1, characterId: FRESH_ID, confidence: 0.9, text: 'LEGACY-SENTINEL' }] },
      stage1: { characters: [NARR, WREN_FRESH], chapters: [{ id: 1, title: 'Chapter One' }] },
    } as never);
    const before = {
      cast: bytes(audiobook(b, 'cast.json')),
      history: bytes(audiobook(b, 'cast-id-history.json')),
      suggestions: bytes(castMergeSuggestionsJsonPath(b.bookDir)),
      edits: bytes(audiobook(b, 'manuscript-edits.json')),
      cache: bytes(cachePath(b.manuscriptId)),
      state: bytes(audiobook(b, 'state.json')),
    };
    let phase0Calls = 0;
    setPhase0Hook(() => {
      phase0Calls += 1;
    });
    const events = await runSubsetRetry(b, FRESH);
    expect(errCode(events)).toBe('analysis_cache_legacy');
    expect(String(events.find((e) => e.kind === 'error')?.message)).toMatch(/older version/);
    expect(done(events)).toBe(false);
    expect(phase0Calls).toBe(0);
    expect(bytes(audiobook(b, 'cast.json'))).toBe(before.cast);
    expect(linesById(b.bookDir)).toEqual({ narrator: undefined, [PRIOR_ID]: 40, w2b: 2 });
    expect(bytes(audiobook(b, 'cast-id-history.json'))).toBe(before.history);
    expect(bytes(castMergeSuggestionsJsonPath(b.bookDir))).toBe(before.suggestions);
    expect(bytes(audiobook(b, 'manuscript-edits.json'))).toBe(before.edits);
    expect(bytes(cachePath(b.manuscriptId))).toBe(before.cache);
    expect(bytes(audiobook(b, 'state.json'))).toBe(before.state);
  });

  it('A11 subset: identical names heal at the subset run start, in cast.json and in the history as a heal', async () => {
    const b = seed([{ ...NARR }, { ...PRIOR_WREN, lines: 40 }, { ...WREN_DUP }]);
    let atStart: { cast: Row[]; history: Record<string, unknown> } | undefined;
    setPhase0Hook(() => {
      atStart ??= { cast: readCast(b.bookDir), history: readJson(b.bookDir, 'cast-id-history.json') };
    });
    /* The narrator speaks too, so the narrator-inclusive count check below can fail (M4). */
    const events = await run(b.manuscriptId, b.bookDir, 'subset', { roster: [NARR, WREN_FRESH], speakerId: [PRIOR_ID, 'narrator'] });
    expect(done(events)).toBe(true);
    expect(atStart!.cast.filter((r) => r.name === 'Wren').map((r) => r.id)).toEqual([PRIOR_ID]);
    expect(atStart!.history.supersededBy).toEqual({ w2b: PRIOR_ID });
    expect(atStart!.history.supersededByKind).toEqual({ w2b: 'heal' });
    /* ...and it stays healed through the persist. */
    expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', PRIOR_ID]);
    expect(editLines(b)).toEqual({ [PRIOR_ID]: 5, narrator: 4 }); // three lines a chapter, handed out in turn
    expect(linesById(b.bookDir)).toMatchObject(editLines(b)); // cast.json counts match the edits, narrator included (Task 25 carry 5)
    /* The heal, and the persist's record of the plan's join (raw -> prior). */
    expect(history(b).supersededBy).toEqual({ w2b: PRIOR_ID, [FRESH_ID]: PRIOR_ID });
    expect(history(b).supersededByKind).toEqual({ w2b: 'heal', [FRESH_ID]: 'analyzer' });
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('subset flow (b) on a v2 cache writes stage1 with no plan', async () => {
    const b = seed(PRIORS(), undefined, BODY18);
    setPhase0Hook((id) => {
      if (id === 3) throw new Error('phase 0 boom');
    });
    expect(errCode(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe('cast_incomplete');
    setPhase0Hook(undefined);
    expect(readCache(b.manuscriptId)?.version).toBe(2);
    const castBefore = bytes(audiobook(b, 'cast.json'));
    const historyBefore = bytes(audiobook(b, 'cast-id-history.json'));
    /* Every Phase-0a snapshot the Retry makes: none may put a raw analyzer id on disk. */
    const seen: string[][] = [];
    setPhase0Hook(() => {
      seen.push(ids(readCast(b.bookDir)));
    });
    const retry = await runSubsetRetry(b, FRESH);
    expect(errCode(retry)).toBe('resume_required');
    const cache = readCache(b.manuscriptId)!;
    expect(cache.version).toBe(2);
    expect(cache.stage1?.characters.map((c) => c.id).sort()).toEqual(['narrator', 'the-jogger', FRESH_ID]);
    expect(cache.matchPlan).toBeUndefined();
    /* No raw-id row on disk: cast.json is what the stopped run left (spec :117-119). */
    for (const s of [...seen, ids(readCast(b.bookDir))]) {
      expect(s).not.toContain(FRESH_ID);
      expect(s).not.toContain('the-jogger');
    }
    expect(bytes(audiobook(b, 'cast.json'))).toBe(castBefore);
    expect(linesById(b.bookDir)).toEqual({ narrator: undefined, [PRIOR_ID]: undefined, olga: undefined });
    expect(bytes(audiobook(b, 'cast-id-history.json'))).toBe(historyBefore);
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('Q2: subset flow (a) saves its extension decisions', async () => {
    const b = seed(PRIORS(), undefined, BODY18);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    const kept = readCache(b.manuscriptId)!.matchPlan!;
    expect(Object.keys(kept.decisions)).toEqual(expect.arrayContaining(['narrator', FRESH_ID]));
    /* The Jogger folded into the bucket and his run row was dropped: his decision went with it (F3). */
    expect(kept.decisions['the-jogger']).toBeUndefined();
    expect(kept.decisions.boris).toBeUndefined();
    const historyAfterMain = history(b).supersededBy;
    /* The Retry's roster has a row the cached plan does not cover. */
    let atPhase1: { cast: Row[]; decisions: Record<string, unknown> } | undefined;
    setPhase1Hook(() => {
      atPhase1 ??= { cast: readCast(b.bookDir), decisions: decisionsOf(b) };
    });
    const events = await runSubsetRetry(b, { roster: [NARR, WREN_FRESH, JOGGER, BORIS], speakerId: ['boris', FRESH_ID] });
    expect(done(events)).toBe(true);
    /* Saved before Phase 1: same token, the reused decisions as they were, Boris added. */
    const after = readCache(b.manuscriptId)!.matchPlan!;
    expect(after.runToken).toBe(kept.runToken);
    for (const [k, d] of Object.entries(kept.decisions)) expect(after.decisions[k]).toEqual(d);
    expect(after.decisions.boris).toMatchObject({ kind: 'new', id: 'boris', minted: false });
    expect(atPhase1!.decisions.boris).toMatchObject({ kind: 'new', id: 'boris' });
    expect(ids(atPhase1!.cast)).toContain('boris');
    const cast = ids(readCast(b.bookDir));
    expect(cast.filter((id) => id.startsWith('boris'))).toEqual(['boris']);
    expect(cast).toContain(PRIOR_ID);
    expect(cast).not.toContain(FRESH_ID);
    expect(editLines(b).boris).toBeGreaterThan(0);
    expect(editLines(b)[FRESH_ID]).toBeUndefined();
    expect(linesById(b.bookDir)).toMatchObject(editLines(b)); // cast.json counts match the edits, narrator included (Task 25 carry 5)
    /* The subset run retires nothing beyond what the main run already recorded. */
    expect(history(b).supersededBy).toEqual(historyAfterMain);
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('subset: one analyzer row never gets two cast rows', async () => {
    const fresh = { roster: [NARR, WREN_FRESH, BORIS], speakerId: ['boris', FRESH_ID] };
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', fresh))).toBe(true);
    expect(ids(readCast(b.bookDir))).toContain('boris');
    const plan = decisionsOf(b);
    const linesAfterMain = editLines(b);
    const borisLinesAfterMain = linesById(b.bookDir).boris;
    expect(borisLinesAfterMain).toBeGreaterThan(0);
    const historyAfterMain = history(b).supersededBy;
    expect(historyAfterMain).toEqual({ [FRESH_ID]: PRIOR_ID }); // the main run's analyzer join
    const events = await runSubsetRetry(b, fresh);
    expect(done(events)).toBe(true);
    /* The cached plan is reused as it was: Boris is the row the main run added, not a second one. */
    expect(decisionsOf(b)).toEqual(plan);
    const cast = ids(readCast(b.bookDir));
    expect(cast.filter((id) => id.startsWith('boris'))).toEqual(['boris']);
    expect(cast.filter((id) => id.startsWith('w2') || id === FRESH_ID)).toEqual([PRIOR_ID]);
    expect(editLines(b)).toEqual(linesAfterMain);
    expect(linesById(b.bookDir)).toMatchObject(editLines(b)); // cast.json counts match the edits, narrator included (Task 25 carry 5)
    expect(linesById(b.bookDir).boris).toBe(borisLinesAfterMain);
    expect(history(b).supersededBy).toEqual(historyAfterMain);
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('Task 9 carry: a subset Retry after a stop in Phase 1 reuses the surviving stage1 and its plan', async () => {
    const straight = seed(PRIORS(), undefined, BODY18);
    expect(done(await run(straight.manuscriptId, straight.bookDir, 'main', FRESH))).toBe(true);
    const b = seed(PRIORS(), undefined, BODY18);
    setPhase1Hook(abortAtFirstPhase1());
    await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    setPhase1Hook(undefined);
    const stopped = readCache(b.manuscriptId)!;
    expect(stopped.stage1).toBeDefined();
    expect(stopped.matchPlan).toBeDefined();
    const plan = decisionsOf(b);
    const events = await runSubsetRetry(b, FRESH);
    /* stage1 existed: flow (a) attributes the chapters (no resume_required) on the stopped plan. */
    expect(errCode(events)).toBeUndefined();
    expect(done(events)).toBe(true);
    expect(readCache(b.manuscriptId)!.matchPlan!.runToken).toBe(stopped.matchPlan!.runToken);
    /* Every stopped-run decision is reused as it was; the persist adds exactly one, for
       the fold's bucket it planned (Q2: every post-0b decision is saved), as the
       uninterrupted run's persist does. */
    const after = decisionsOf(b);
    for (const [k, d] of Object.entries(plan)) expect(after[k]).toEqual(d);
    expect(Object.keys(after).filter((k) => !Object.hasOwn(plan, k))).toEqual(['unknown-male']);
    expect(after['unknown-male']).toEqual(decisionsOf(straight)['unknown-male']);
    const cast = ids(readCast(b.bookDir));
    expect(cast).toContain(PRIOR_ID);
    expect(cast).not.toContain(FRESH_ID);
    expect(JSON.stringify(cast)).not.toContain('-n1');
    /* Carry 5: the narrator's lines are counted too (the old persist wrote 0). */
    expect(editLines(b)).toEqual(editLines(straight));
    expect(editLines(b)[PRIOR_ID]).toBe(3); // one line in each of three chapters
    expect(linesById(b.bookDir)).toMatchObject(editLines(b)); // cast.json counts match the edits, narrator included
    /* The rows the uninterrupted run persisted, with the same counts. */
    expect(cast).toEqual(expect.arrayContaining(['narrator', 'unknown-male', PRIOR_ID, 'olga']));
    expect(ids(readCast(straight.bookDir)).sort()).toEqual(['narrator', 'olga', 'unknown-male', PRIOR_ID]);
    /* The stopped main run's own row the fold took is NOT deleted by the subset (it never
       deletes by `addedRows`, invariant 6): it stays, carried forward, still that run's
       `run-owned` row with the fingerprint of what is on disk. */
    const jogger = readCast(b.bookDir).find((c) => c.id === 'the-jogger')!;
    expect(jogger).toBeDefined();
    expect(readCache(b.manuscriptId)!.addedRows?.['the-jogger']).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(jogger), gender: 'male' });
    /* M7: the history equals the uninterrupted run's exactly - the plan's join only; the
       fold's bucket retires nothing. */
    expect(history(straight).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
    expect(history(b).supersededBy).toEqual(history(straight).supersededBy);
    expect(readSuggestions(b.bookDir)).toEqual([]);
    /* ...and the next main run's persist ends that run's ledger: the untouched row is
       fold-dropped, leaving the uninterrupted run's cast. */
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
    expect(ids(readCast(b.bookDir)).sort()).toEqual(ids(readCast(straight.bookDir)).sort());
    expect(history(b).supersededBy).toEqual(history(straight).supersededBy);
  });

  /* ---- Fix round 1 ---- */

  const ONE_ROW = { roster: [NARR, WREN_FRESH, BORIS], speakerId: ['boris', FRESH_ID] };
  const countsOf = (b: HarnessBook, id: string): { lines: unknown; scenes: unknown } => {
    const r = readCast(b.bookDir).find((c) => c.id === id);
    return { lines: r?.lines, scenes: r?.scenes };
  };

  it("I1: a subset Retry that stops in Phase 1 leaves a completed run's row with its line and scene counts", async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW))).toBe(true);
    const before = countsOf(b, 'boris');
    expect(before.lines).toBeGreaterThan(0);
    const historyBefore = history(b).supersededBy;
    setPhase1Hook(abortAtFirstPhase1());
    const events = await runSubsetRetry(b, ONE_ROW);
    expect(done(events)).toBe(false);
    /* The finalise snapshot wrote no placeholder over the row the main run persisted. */
    expect(countsOf(b, 'boris')).toEqual(before);
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('boris'))).toEqual(['boris']);
    expect(history(b).supersededBy).toEqual(historyBefore);
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it("I1 (drift-refused): a subset persist that refuses to flip cast.json leaves a completed run's row with its counts", async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW))).toBe(true);
    const before = countsOf(b, 'boris');
    expect(before.lines).toBeGreaterThan(0);
    /* A Phase 1 whose speaker is unknown for almost every sentence: attribution drift. */
    const ghost: Analyzer = {
      ...phase1(FRESH_ID),
      runStage2Chapter: (async (_m: string, chapterId: number) => ({
        sentences: Array.from({ length: 120 }, (_, k) => ({
          id: chapterId * 1000 + k + 1,
          chapterId,
          characterId: k < 10 ? 'boris' : 'ghost',
          confidence: 0.9,
          text: `Sure (${k})`,
        })),
      })) as unknown as Analyzer['runStage2Chapter'],
    };
    const rec = getManuscript(b.manuscriptId)!;
    const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'subset');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runSubsetAnalyzerJob(job, rec as never, sel(phase0(ONE_ROW.roster), 'phase0-model'), sel(ghost, 'phase1-model'), rec.chapterHints, true);
    } finally {
      warn.mockRestore();
    }
    expect(events.some((e) => e.kind === 'log' && String(e.message).includes('Attribution drift exceeded'))).toBe(true);
    expect(countsOf(b, 'boris')).toEqual(before);
  });

  it('M8a: a cache-patch fault after a landed Phase-0a snapshot does not record the chapter as a cast failure', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    /* Task 25 fix round 1 (M5) — a ledger patch now carries only what changed, so the
       Phase-0a snapshot must change an entry: a STOPPED main run's run-owned boris, given
       an alias the snapshot writes (its fingerprint is refreshed). The run start refreshes
       nothing (the row is untouched), so the first ledger patch is the Phase-0a
       snapshot's. (Was: a completed main run, whose added-once entries the snapshot
       re-sent unchanged.) */
    setPhase1Hook(abortAtFirstPhase1());
    await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW);
    setPhase1Hook(undefined);
    expect((readCache(b.manuscriptId)?.addedRows?.boris as { state: string }).state).toBe('run-owned');
    const withAlias = { roster: [NARR, WREN_FRESH, { ...BORIS, aliases: ['Bo'] } as unknown as CharacterOutput], speakerId: ['boris', FRESH_ID] };
    let faulted = 0;
    cacheSpy.beforePatch = async (p) => {
      if (faulted === 0 && 'ledger' in (p as Record<string, unknown>)) {
        faulted += 1;
        throw Object.assign(new Error('EPERM: cache write'), { code: 'EPERM' });
      }
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let events: Sent[];
    let warned: string[];
    try {
      events = await runSubsetRetry(b, withAlias);
    } finally {
      warned = warn.mock.calls.map((c) => String(c[0]));
      cacheSpy.beforePatch = undefined;
      warn.mockRestore();
    }
    expect(faulted).toBe(1);
    expect(errCode(events)).toBeUndefined();
    expect(warned.filter((m) => m.includes('cache patch failed'))).toEqual([
      expect.stringContaining('subset Phase-0a cache patch failed'),
    ]);
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
    expect(done(events)).toBe(true);
    expect(readCache(b.manuscriptId)?.failedChapterIds ?? []).toEqual([]);
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('boris'))).toEqual(['boris']);
    expect(linesById(b.bookDir)).toMatchObject(editLines(b));
  });

  it('N1: a reused new row that never reached disk is added by the subset finalise with counts', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    /* The main run's Phase-0b snapshot fails (swallowed, #2292) and the run stops in
       Phase 1: the plan decides `boris`, but no boris row is on disk. */
    castIoSpy.failSnapshot = () => new Error('EPERM: snapshot');
    setPhase1Hook(abortAtFirstPhase1());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW);
    } finally {
      castIoSpy.failSnapshot = undefined;
      warn.mockRestore();
    }
    expect(readCache(b.manuscriptId)?.matchPlan?.decisions.boris).toMatchObject({ kind: 'new', id: 'boris' });
    expect(ids(readCast(b.bookDir))).not.toContain('boris');
    /* A Retry reuses that decision (not a placeholder id), stops in Phase 1: its
       finalise snapshot is boris's first write. */
    setPhase1Hook(abortAtFirstPhase1());
    expect(done(await runSubsetRetry(b, ONE_ROW))).toBe(false);
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('boris'))).toEqual(['boris']);
    expect(countsOf(b, 'boris')).toEqual({ lines: 0, scenes: 0 });
    expect(history(b).supersededBy).toEqual({});
    expect(readSuggestions(b.bookDir)).toEqual([]);
  });

  it('N2: a Phase-0a re-mint whose cache patch faulted reaches the cache before an early exit', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW))).toBe(true);
    /* `boris` is live but in no ledger (as a row a previous subset run added): the
       Phase-0a snapshot re-mints the plan's `new` boris. */
    const cached = readCache(b.manuscriptId)!;
    const { addedRows: _drop, ...unledgered } = cached;
    await saveAnalysisCache(b.manuscriptId, unledgered as never);
    let faulted = 0;
    cacheSpy.beforePatch = async (p) => {
      if (faulted === 0 && 'remapCharacterIds' in (p as Record<string, unknown>)) {
        faulted += 1;
        throw Object.assign(new Error('EPERM: cache write'), { code: 'EPERM' });
      }
    };
    /* Chapters 2 and 3 fail their cast: the run ends right after Phase 0a, with no
       later snapshot and no finalise. */
    setPhase0Hook((id) => {
      if (id >= 2) throw new Error('phase 0 boom');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let events: Sent[];
    try {
      events = await runSubsetRetry(b, ONE_ROW);
    } finally {
      cacheSpy.beforePatch = undefined;
      warn.mockRestore();
    }
    expect(faulted).toBe(1);
    expect(done(events)).toBe(false);
    const castIds = ids(readCast(b.bookDir));
    expect(castIds).toContain('boris-n1');
    const cache = readCache(b.manuscriptId)!;
    /* The cache names the id cast.json holds: the decision and every take. */
    expect(cache.matchPlan?.decisions.boris).toMatchObject({ kind: 'new', id: 'boris-n1' });
    const takeIds = Object.values(cache.chapters).flat().map((s) => s.characterId);
    expect(takeIds).toContain('boris-n1');
    expect(takeIds).not.toContain('boris');
    expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
  });

  it('N2 (pause): a Phase-0a re-mint whose cache patch faulted reaches the cache when the run is paused in Phase 0a', async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW))).toBe(true);
    const { addedRows: _drop, ...unledgered } = readCache(b.manuscriptId)!;
    await saveAnalysisCache(b.manuscriptId, unledgered as never);
    let faulted = 0;
    cacheSpy.beforePatch = async (p) => {
      if (faulted === 0 && 'remapCharacterIds' in (p as Record<string, unknown>)) {
        faulted += 1;
        throw Object.assign(new Error('EPERM: cache write'), { code: 'EPERM' });
      }
    };
    /* The user pauses during chapter 2's cast detection. */
    const pauseAtChapter2 = (job: AnalysisJob): void => {
      setPhase0Hook((id) => {
        if (id < 2) return;
        job.controller.abort();
        throw new AnalysisAbortedError('paused');
      });
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let events: Sent[];
    try {
      events = await runSubsetRetry(b, ONE_ROW, { onJob: pauseAtChapter2 });
    } finally {
      cacheSpy.beforePatch = undefined;
      warn.mockRestore();
    }
    expect(faulted).toBe(1);
    expect(errCode(events)).toBe('aborted');
    expect(ids(readCast(b.bookDir))).toContain('boris-n1');
    const cache = readCache(b.manuscriptId)!;
    expect(cache.matchPlan?.decisions.boris).toMatchObject({ kind: 'new', id: 'boris-n1' });
    const takeIds = Object.values(cache.chapters).flat().map((s) => s.characterId);
    expect(takeIds).toContain('boris-n1');
    expect(takeIds).not.toContain('boris');
  });

  it('R3-1: a faulted Phase-0a patch is re-sent before the next snapshot, so its older ledger never rolls back a newer one', async () => {
    /* A stopped main run leaves `the-jogger` run-owned in addedRows. */
    const b = seed(PRIORS(), undefined, BODY18);
    setPhase1Hook(abortAtFirstPhase1());
    await run(b.manuscriptId, b.bookDir, 'main', FRESH);
    setPhase1Hook(undefined);
    const fpStopped = (readCache(b.manuscriptId)?.addedRows?.['the-jogger'] as { state: string; fp?: string }) ?? {};
    expect(fpStopped.state).toBe('run-owned');
    /* Chapter 1's snapshot patch faults; chapter 2 gives the row a new alias, so its
       snapshot refreshes the row's fingerprint (a newer ledger); chapter 3's cast fails,
       so the run ends after Phase 0a with no whole-cache save to paper over the order. */
    const roster = (id: number): CharacterOutput[] =>
      id === 1 ? [NARR, WREN_FRESH, JOGGER] : [NARR, WREN_FRESH, { ...JOGGER, aliases: ['Runner'] } as unknown as CharacterOutput];
    const phase0ByChapter: Analyzer = {
      ...phase0(FRESH.roster),
      async runStage1Chapter(_m: string, chapterId: number) {
        if (chapterId === 3) throw new Error('phase 0 boom');
        return { characters: roster(chapterId) };
      },
    } as Analyzer;
    let faulted = 0;
    let ledgerPatches = 0;
    cacheSpy.beforePatch = async (p) => {
      if (!('ledger' in (p as Record<string, unknown>))) return;
      ledgerPatches += 1;
      if (faulted === 0) {
        faulted += 1;
        throw Object.assign(new Error('EPERM: cache write'), { code: 'EPERM' });
      }
    };
    const rec = getManuscript(b.manuscriptId)!;
    const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'subset');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runSubsetAnalyzerJob(job, rec as never, sel(phase0ByChapter, 'phase0-model'), sel(phase1(FRESH_ID), 'phase1-model'), rec.chapterHints, true);
    } finally {
      cacheSpy.beforePatch = undefined;
      warn.mockRestore();
    }
    expect(faulted).toBe(1);
    expect(ledgerPatches).toBeGreaterThanOrEqual(2); // the faulted one, then chapter 2's
    expect(done(events)).toBe(false);
    const row = readCast(b.bookDir).find((c) => c.id === 'the-jogger')!;
    expect(row.aliases).toEqual(expect.arrayContaining(['Runner']));
    /* The cache's entry is the fingerprint of the job's LAST write of the row (chapter 2's),
       not the faulted chapter-1 patch's older one landing after it. */
    const entry = readCache(b.manuscriptId)?.addedRows?.['the-jogger'] as { state: string; fp?: string };
    expect(entry).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(row), gender: 'male' });
    expect(entry.fp).not.toBe(fpStopped.fp);
  });

  it("M8b: the Phase-0a snapshot writes a covered joined row's new alias before the finalise", async () => {
    const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
    expect(done(await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW))).toBe(true);
    expect(JSON.stringify(readCast(b.bookDir))).not.toContain('Wrennie');
    let atChapter2: Row | undefined;
    setPhase0Hook((id) => {
      if (id === 2) atChapter2 = readCast(b.bookDir).find((c) => c.id === PRIOR_ID);
    });
    const withAlias = { ...WREN_FRESH, aliases: ['Wrennie'] } as unknown as CharacterOutput;
    expect(done(await runSubsetRetry(b, { roster: [NARR, withAlias, BORIS], speakerId: ['boris', FRESH_ID] }))).toBe(true);
    expect(atChapter2?.aliases).toEqual(expect.arrayContaining(['Wrennie']));
    /* Only the covered row: no raw id, no second Boris. */
    expect(ids(readCast(b.bookDir))).not.toContain(FRESH_ID);
    expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('boris'))).toEqual(['boris']);
  });

  /* Regression pins: a real Stop ends `aborted` in both jobs (the controller aborts and the
     in-flight call rejects with `AnalysisAbortedError`, as the transports throw it). */
  for (const kind of ['main', 'subset'] as const) {
    it(`a Stop during ${kind} Phase 1 ends the run with code aborted`, async () => {
      const b = seed(PRIORS());
      if (kind === 'subset') expect(done(await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID }))).toBe(true);
      const castBefore = readFileSync(join(b.bookDir, '.audiobook', 'cast.json'), 'utf8');
      /* As a real transport does on a Stop: the controller aborts, the call rejects. */
      setPhase1Hook(async () => {
        getLastJob()?.controller.abort();
        throw new AnalysisAbortedError('Endpoint call aborted (paused or client disconnected).');
      });
      const events = await run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
      setPhase1Hook(undefined);
      expect(errCode(events)).toBe('aborted');
      expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
      expect(done(events)).toBe(false);
      if (kind === 'subset') {
        /* Nothing the Stop interrupted was persisted; no failure recorded for the chapter. */
        expect(readFileSync(join(b.bookDir, '.audiobook', 'cast.json'), 'utf8')).toBe(castBefore);
        expect(readCache(b.manuscriptId)?.failedChapterIds ?? []).toEqual([]);
      }
    });
  }

  /* Task 25 fix round 1 (I2): the cache op right after a landed persist (its decisions,
     re-mints and ledger) can throw an fs error. It must not skip the retirements or
     state.json - the job would emit `result` over a stale state.json with the plan's
     joins never recorded. */
  describe.each(['main', 'subset'] as const)('I2 (%s): a cache-patch fault at persist', { timeout: LOADED_BOX_TIMEOUT_MS }, (kind) => {
    const app = mkApp();
    afterEach(() => {
      castIoSpy.onPersisted = undefined;
      cacheSpy.beforePatch = undefined;
    });
    it('no longer skips the retirements and state.json', async () => {
      const b = seed(PRIORS());
      let persisted = false;
      let faulted = 0;
      castIoSpy.onPersisted = () => {
        persisted = true;
      };
      cacheSpy.beforePatch = async (patch) => {
        if (persisted && faulted === 0 && Object.hasOwn(patch as object, 'ledger')) {
          faulted += 1;
          throw Object.assign(new Error('EPERM: operation not permitted, rename analysis cache'), { code: 'EPERM' });
        }
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      let events: Sent[];
      try {
        events = await run(b.manuscriptId, b.bookDir, kind, { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
      } finally {
        warn.mockRestore();
        err.mockRestore();
      }
      expect(faulted).toBe(1);
      expect(done(events)).toBe(true);
      const h = readHistory(b.bookDir) as { supersededBy: Record<string, string>; supersededByKind?: Record<string, string> };
      expect(h.supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(h.supersededByKind).toEqual({ [FRESH_ID]: 'analyzer' });
      const state = readJson(b.bookDir, 'state.json') as { analysisProvenance?: { model?: string } };
      expect(state.analysisProvenance?.model).toBe('phase1-model');
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', PRIOR_ID]);
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    /* Fix round 2 (N2): the faulted patch carried the persist's ledger (the fold bucket's
       entry, which only the persist records) and its decisions. They must still reach the
       cache before the run ends. The user-visible loss without them (fix round 3, F3) is
       R4: the bucket is no longer known as the run's own row, so a user delete of it does
       not stick - the next run re-plans it as a fresh row and re-adds it. (The main job's
       completion op rewrites the ledger, so there only the decision was at risk.) */
    it("is re-sent: the cache keeps that persist's ledger and decisions, so a user delete of the row it added sticks (R4)", async () => {
      const b = seed(PRIORS(), undefined, BODY18);
      /* The subset's fold bucket is new at ITS persist: the main run before it has no
         jogger, so no bucket. */
      if (kind === 'subset') {
        expect(done(await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID }))).toBe(true);
        expect(ids(readCast(b.bookDir))).not.toContain('unknown-male');
      }
      let persisted = false;
      let faulted = 0;
      castIoSpy.onPersisted = () => {
        persisted = true;
      };
      cacheSpy.beforePatch = async (patch) => {
        if (persisted && faulted === 0 && Object.hasOwn(patch as object, 'ledger')) {
          faulted += 1;
          throw Object.assign(new Error('EPERM: operation not permitted, rename analysis cache'), { code: 'EPERM' });
        }
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let events: Sent[];
      try {
        events = await run(b.manuscriptId, b.bookDir, kind, FRESH);
      } finally {
        warn.mockRestore();
        castIoSpy.onPersisted = undefined;
        cacheSpy.beforePatch = undefined;
      }
      expect(faulted).toBe(1);
      expect(done(events)).toBe(true);
      expect(ids(readCast(b.bookDir))).toContain('unknown-male');
      /* The persist's ledger and its bucket decision reached the cache after all. */
      expect(readCache(b.manuscriptId)?.addedRows?.['unknown-male']).toEqual({ state: 'added-once', gender: 'male' });
      expect(readCache(b.manuscriptId)?.matchPlan?.decisions['unknown-male']).toMatchObject({ kind: 'new', id: 'unknown-male' });
      /* R4: the user deletes the bucket through the cast route; the next main run, which
         produces the bucket again, must not re-add it. */
      expect((await putCast(app, b.bookId, readCast(b.bookDir).filter((c) => c.id !== 'unknown-male'))).status).toBe(200);
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('unknown-male'))).toEqual([]);
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', PRIOR_ID]);
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });
  });

  /* ---- Task 25: the subset's Phase 1 and its planned persist ---- */

  describe('Task 25: the subset persist (persistPlannedCast)', () => {
    afterEach(() => {
      castIoSpy.afterPersist = undefined;
      castIoSpy.failSnapshot = undefined;
      cacheSpy.beforePatch = undefined;
      /* M6 — the retirement probe's mockImplementation never outlives its test. */
      vi.mocked(historyStore.retireCharacterId).mockReset();
    });
    type History = { supersededBy: Record<string, string>; supersededByKind?: Record<string, string> };
    const app = mkApp();
    /** A subset run over `chapterIds` only, on the cache the last run left. */
    const runSubsetOn = async (
      b: HarnessBook,
      fresh: { roster: CharacterOutput[]; speakerId: string | string[] | ((chapterId: number) => string) },
      chapterIds: number[],
    ): Promise<Sent[]> => {
      const rec = getManuscript(b.manuscriptId)!;
      const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'subset');
      await runSubsetAnalyzerJob(
        job,
        rec as never,
        sel(phase0(fresh.roster), 'phase0-model'),
        sel(phase1(fresh.speakerId), 'phase1-model'),
        rec.chapterHints.filter((h) => chapterIds.includes(h.id)),
        true,
      );
      return events;
    };
    const entryOf = (b: HarnessBook, id: string): unknown => readCache(b.manuscriptId)?.addedRows?.[id];
    const rowOf = (b: HarnessBook, id: string): Row | undefined => readCast(b.bookDir).find((c) => c.id === id);
    /** A main run stopped after its Phase-0b snapshot (its rows are on disk, run-owned). */
    const stoppedMain = async (b: HarnessBook, fresh: typeof FRESH): Promise<void> => {
      setPhase1Hook(abortAtFirstPhase1());
      await run(b.manuscriptId, b.bookDir, 'main', fresh);
      setPhase1Hook(undefined);
    };

    it('subset persist records analyzer-tagged retirements after the lock', async () => {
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
      const events = await run(b.manuscriptId, b.bookDir, 'subset', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
      expect(done(events)).toBe(true);
      /* The plan's join (raw "wren-ashby" -> the prior "w2"), recorded once, analyzer-tagged,
         outside the cast lock. The narrator's join records nothing. */
      expect(seen.filter((r) => r.from === FRESH_ID)).toEqual([
        { from: FRESH_ID, to: PRIOR_ID, kind: 'analyzer', castLockHeld: false },
      ]);
      expect(seen.some((r) => r.from === 'narrator')).toBe(false);
      expect(seen.every((r) => !r.castLockHeld)).toBe(true);
      const h = readHistory(b.bookDir) as History;
      expect(h.supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(h.supersededByKind).toEqual({ [FRESH_ID]: 'analyzer' });
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', PRIOR_ID]);
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('subset result characters equal the persisted cast', async () => {
      /* olga is a prior row the fresh run never mentions: carried forward on disk (rule 1),
         so a result built from the fresh roster would omit it. The narrator speaks too. */
      const b = seed(PRIORS());
      const events = await run(b.manuscriptId, b.bookDir, 'subset', { roster: [NARR, WREN_FRESH], speakerId: [PRIOR_ID, 'narrator'] });
      const result = events.find((e) => e.kind === 'result')!;
      expect(result).toBeDefined();
      expect(result.response!.characters).toEqual(readCast(b.bookDir));
      expect(ids(result.response!.characters)).toContain('olga');
      /* Carry 5: every row's count matches the edits, the narrator's included (never 0). */
      expect(editLines(b).narrator).toBeGreaterThan(0);
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(result.response!.sentences).toEqual(readEdits(b.bookDir));
      expect((readHistory(b.bookDir) as History).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    for (const routeEdit of [true, false]) {
      it(`subset: a row it added and ${routeEdit ? 'a voice route then changed is kept' : 'nothing changed is removed'} at its fold-drop`, async () => {
        const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
        expect(done(await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID }))).toBe(true);
        const historyAfterMain = (readHistory(b.bookDir) as History).supersededBy;
        /* The Retry's roster adds boris (planned new by the subset's finalise, written by its
           snapshot) but never attributes a line to him: the fold drops him as silent. */
        let routed = false;
        setPhase1Hook(async () => {
          if (!routeEdit || routed) return;
          routed = true;
          expect(rowOf(b, 'boris')).toBeDefined();
          expect((await routeVoice(app, b.bookId, 'boris')).status).toBe(200);
        });
        const events = await runSubsetRetry(b, { roster: [NARR, WREN_FRESH, BORIS], speakerId: PRIOR_ID });
        expect(done(events)).toBe(true);
        expect(routed).toBe(routeEdit);
        if (routeEdit) {
          /* Rule 11 on the subset's own ledger: a user change keeps the row; it is now
             added-once in the cache too (R35a: the completed persist's R4 for a row it keeps). */
          expect(rowOf(b, 'boris')).toMatchObject({ overrideTtsVoices: expect.anything() });
          expect(entryOf(b, 'boris')).toEqual({ state: 'added-once', gender: 'male' });
        } else {
          expect(rowOf(b, 'boris')).toBeUndefined();
          /* The entry its snapshot recorded goes with the row (a later run may add it again). */
          expect(entryOf(b, 'boris')).toBeUndefined();
        }
        expect(linesById(b.bookDir)).toMatchObject(editLines(b));
        expect(editLines(b)).toEqual({ [PRIOR_ID]: 3 });
        expect((readHistory(b.bookDir) as History).supersededBy).toEqual(historyAfterMain);
        expect(readSuggestions(b.bookDir)).toEqual([]);
      });
    }

    /* Covers the subset's snapshot write (an alias) and its persist's own analysis (the
       tone it fills); the run-start stale-link prune has its own test below. The linker
       stamp and notLinkedTo writes are carried to Task 27's F2 (they need series fixtures). */
    it("item 10: a subset alias (its snapshots) and its persist's own write (tone) on a stopped main run's row refresh that row's addedRows fingerprint", async () => {
      /* A main run stopped after its Phase-0b snapshot: boris is its run-owned row on disk. */
      const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
      await stoppedMain(b, ONE_ROW as never);
      const stopped = entryOf(b, 'boris') as { state: string; fp: string };
      expect(stopped.state).toBe('run-owned');
      expect(stopped.fp).toBe(userOwnedFingerprint(rowOf(b, 'boris')!));
      /* The subset writes the row: a new alias (its snapshots), and the persist's own
         analysis of it (the tone it fills). */
      const withAlias = { ...BORIS, aliases: ['Bo'] } as unknown as CharacterOutput;
      const events = await runSubsetRetry(b, { roster: [NARR, WREN_FRESH, withAlias], speakerId: ['boris', PRIOR_ID] });
      expect(done(events)).toBe(true);
      const row = rowOf(b, 'boris')!;
      expect(row.aliases).toEqual(expect.arrayContaining(['Bo']));
      expect(row.tone).toBeDefined();
      /* Compare-then-refresh: still the main run's row, with the fingerprint of the
         subset's last write of it. */
      expect(entryOf(b, 'boris')).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(row), gender: 'male' });
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect((readHistory(b.bookDir) as History).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it("item 10: a subset persist's refresh of a stopped main run's row it wrote lets a later main persist still fold-drop it", async () => {
      /* Fix round 2 (Step-5 chain): a main run stops; subset A completes with boris
         speaking, so A's persist WRITES his row (counts and tone); subset B re-attributes
         him silent, so B's fold takes him and he is carried; a main run follows. Every run
         start compares disk with the entry's fp (refreshLedger), so A's persist must
         have refreshed it or B turns the row added-once and the main run keeps it. */
      const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
      await stoppedMain(b, ONE_ROW as never);
      expect((entryOf(b, 'boris') as { state: string }).state).toBe('run-owned');
      /* A: boris speaks, so A's persist writes his row (counts and the tone it fills). */
      expect(done(await runSubsetRetry(b, { roster: ONE_ROW.roster, speakerId: ['boris', PRIOR_ID] }))).toBe(true);
      expect(rowOf(b, 'boris')!.lines).toBeGreaterThan(0);
      expect(rowOf(b, 'boris')!.tone).toBeDefined();
      /* B: boris is silent; B's fold drops him and he is carried forward. */
      expect(done(await runSubsetRetry(b, { roster: ONE_ROW.roster, speakerId: PRIOR_ID }))).toBe(true);
      expect(rowOf(b, 'boris')).toBeDefined(); // the subset never deletes by addedRows
      expect((entryOf(b, 'boris') as { state: string }).state).toBe('run-owned');
      /* The main run (B's takes are current) fold-drops the untouched row. */
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', ONE_ROW as never))).toBe(true);
      expect(rowOf(b, 'boris')).toBeUndefined();
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it("item 10: the subset run start's stale-link prune on a stopped main run's row refreshes its fingerprint, and the next main persist still fold-drops it", async () => {
      const b = seed(PRIORS(), undefined, BODY18);
      await stoppedMain(b, FRESH);
      /* As t:632 seeds it: the stopped run's own last write of the-jogger carried a reuse
         link to a book outside this series (a linker stamp), and its ledger fingerprint is
         of that write. */
      await withCastLock(b.bookDir, async () => {
        const p = castJsonPath(b.bookDir);
        const cast = JSON.parse(readFileSync(p, 'utf8')) as { characters: Row[] };
        for (const c of cast.characters) {
          if (c.id === 'the-jogger') c.matchedFrom = { bookId: 'not-in-this-series', characterId: 'x' };
        }
        writeFileSync(p, JSON.stringify(cast));
      });
      const stamped = rowOf(b, 'the-jogger')!;
      await mutateAnalysisCache(b.manuscriptId, { ledger: { 'the-jogger': { state: 'run-owned', fp: userOwnedFingerprint(stamped) } } });
      let atStart: { row?: Row; entry?: unknown } | undefined;
      setPhase0Hook(() => {
        atStart ??= { row: rowOf(b, 'the-jogger'), entry: entryOf(b, 'the-jogger') };
      });
      expect(done(await runSubsetRetry(b, FRESH))).toBe(true);
      setPhase0Hook(undefined);
      /* The run start pruned the stale link and refreshed the stopped run's entry. */
      expect(atStart!.row).toBeDefined();
      expect(atStart!.row!.matchedFrom).toBeUndefined();
      expect(atStart!.entry).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(atStart!.row!) });
      expect(entryOf(b, 'the-jogger')).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(rowOf(b, 'the-jogger')!) });
      /* ...so the next main persist still fold-drops it as untouched. */
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect(rowOf(b, 'the-jogger')).toBeUndefined();
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('item 10: … and the resumed main persist still fold-drops those rows when their user-owned fields are otherwise untouched', async () => {
      const straight = seed(PRIORS(), undefined, BODY18);
      expect(done(await run(straight.manuscriptId, straight.bookDir, 'main', FRESH))).toBe(true);
      const b = seed(PRIORS(), undefined, BODY18);
      await stoppedMain(b, FRESH);
      expect((entryOf(b, 'the-jogger') as { state: string }).state).toBe('run-owned');
      /* A subset Retry gives the stopped run's row an alias (its snapshots) and is paused
         in Phase 1: no persist. */
      const runner = { ...JOGGER, aliases: ['Runner'] } as unknown as CharacterOutput;
      setPhase1Hook(abortAtFirstPhase1());
      const retry = await runSubsetRetry(b, { roster: [NARR, WREN_FRESH, runner], speakerId: PRIOR_ID });
      setPhase1Hook(undefined);
      expect(done(retry)).toBe(false);
      const written = rowOf(b, 'the-jogger')!;
      expect(written.aliases).toEqual(expect.arrayContaining(['Runner']));
      expect(entryOf(b, 'the-jogger')).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(written), gender: 'male' });
      /* The resumed main run's persist fold-drops the untouched row: the uninterrupted cast. */
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect(rowOf(b, 'the-jogger')).toBeUndefined();
      expect(ids(readCast(b.bookDir)).sort()).toEqual(ids(readCast(straight.bookDir)).sort());
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual(history(straight).supersededBy);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('item 10: a route-given voice on such a row between the stop and the subset run IS a user change: the row becomes added-once and survives', async () => {
      const b = seed(PRIORS(), undefined, BODY18);
      await stoppedMain(b, FRESH);
      expect((entryOf(b, 'the-jogger') as { state: string }).state).toBe('run-owned');
      expect((await routeVoice(app, b.bookId, 'the-jogger')).status).toBe(200);
      const events = await runSubsetRetry(b, FRESH);
      expect(done(events)).toBe(true);
      expect(entryOf(b, 'the-jogger')).toEqual({ state: 'added-once', gender: 'male' });
      expect(rowOf(b, 'the-jogger')).toMatchObject({ overrideTtsVoices: expect.anything() });
      /* A later main run's persist keeps it: the user owns it now. */
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      expect(rowOf(b, 'the-jogger')).toMatchObject({ overrideTtsVoices: expect.anything() });
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('R39: a manuscript PUT to an untouched chapter mid-subset survives the next roll', async () => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID }))).toBe(true);
      const castBefore = readFileSync(join(b.bookDir, '.audiobook', 'cast.json'), 'utf8');
      /* A Retry of chapters 1 and 2. While chapter 1 is attributed the user edits chapter
         3's text (a manuscript PUT is allowed mid-run); chapter 1's roll follows. The run is
         then stopped in chapter 2, so no persist rewrites the file afterwards. */
      let put: number | undefined;
      setPhase1Hook(async (chapterId) => {
        if (chapterId === 1) {
          const sentences = readEdits(b.bookDir).map((s) => (s.chapterId === 3 ? { ...s, text: 'EDITED BY THE USER' } : s));
          put = (await request(app).put(`/api/books/${b.bookId}/state`).send({ slice: 'manuscript', patch: { sentences } })).status;
        }
        if (chapterId === 2) throw new AnalysisAbortedError('paused in chapter 2');
      });
      const events = await runSubsetOn(b, { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID }, [1, 2]);
      setPhase1Hook(undefined);
      expect(put).toBe(200);
      expect(errCode(events)).toBe('aborted');
      const ch3 = readEdits(b.bookDir).filter((s) => s.chapterId === 3);
      expect(ch3.length).toBeGreaterThan(0);
      expect(ch3.every((s) => s.text === 'EDITED BY THE USER')).toBe(true);
      /* Chapter 1's own roll did land. */
      expect(readEdits(b.bookDir).filter((s) => s.chapterId === 1).map((s) => s.characterId)).toEqual([PRIOR_ID]);
      expect(readFileSync(join(b.bookDir, '.audiobook', 'cast.json'), 'utf8')).toBe(castBefore);
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it("#5214: a chapter re-analysis keeps a manuscript edit made to another chapter after the main run", async () => {
      const b = seed(PRIORS());
      const OLGA_FRESH = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', gender: 'female', evidence: [{ quote: 'Olga nodded' }] } as unknown as CharacterOutput;
      const roster = [NARR, WREN_FRESH, OLGA_FRESH];
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', { roster, speakerId: (c: number) => (c === 1 ? 'olga' : PRIOR_ID) }))).toBe(true);
      /* The analysis cache holds chapter 3's take as the main run made it; a manuscript PUT never updates it. */
      const sentences = readEdits(b.bookDir).map((s) => (s.chapterId === 3 ? { ...s, text: 'EDITED BY THE USER' } : s));
      const put = await request(app).put(`/api/books/${b.bookId}/state`).send({ slice: 'manuscript', patch: { sentences } });
      expect(put.status).toBe(200);
      /* A re-analysis of chapter 1 only, which now attributes it to the lead. */
      expect(done(await runSubsetOn(b, { roster, speakerId: () => PRIOR_ID }, [1]))).toBe(true);
      const after = readEdits(b.bookDir);
      const ch3 = after.filter((s) => s.chapterId === 3);
      expect(ch3.length).toBeGreaterThan(0);
      expect(ch3.every((s) => s.text === 'EDITED BY THE USER')).toBe(true);
      const ch1 = after.filter((s) => s.chapterId === 1);
      expect(ch1.length).toBeGreaterThan(0);
      expect(ch1.every((s) => s.characterId === PRIOR_ID)).toBe(true);
      expect(after.filter((s) => s.chapterId === 2).length).toBeGreaterThan(0);
    });

    /** A book whose saved edits (chapters 1-3, all `olga`, from an earlier analysis) outlived its cache:
        the cache now holds takes for chapters 1-2 only (stage1 kept). */
    const bookWithEditsAheadOfCache = async (patchState: (state: Record<string, unknown>) => void, confirmReached: boolean) => {
      const b = seed(PRIORS());
      const OLGA_FRESH = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', gender: 'female', evidence: [{ quote: 'Olga nodded' }] } as unknown as CharacterOutput;
      const fresh = { roster: [NARR, WREN_FRESH, OLGA_FRESH], speakerId: () => 'olga' };
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', fresh))).toBe(true);
      const cache = readCache(b.manuscriptId)!;
      delete cache.chapters[3];
      if (confirmReached) cache.confirmReached = true;
      else delete cache.confirmReached;
      await saveAnalysisCache(b.manuscriptId, cache);
      const statePath = join(b.bookDir, '.audiobook', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      patchState(state);
      writeFileSync(statePath, JSON.stringify(state));
      return { b, fresh: { roster: fresh.roster, speakerId: PRIOR_ID } };
    };
    const chapterKeys = (b: HarnessBook): string[] => Object.keys(readCache(b.manuscriptId)?.chapters ?? {}).sort();

    it('#5214 F: before Confirm, saved edits from an earlier analysis are not copied into the cache, so S14 still demands chapter 3', async () => {
      const { b, fresh } = await bookWithEditsAheadOfCache((s) => { s.castConfirmed = false; }, false);
      expect(chapterKeys(b)).toEqual(['1', '2']);
      const events = await runSubsetOn(b, fresh, [2]);
      expect(errCode(events)).toBe('resume_required');
      expect(done(events)).toBe(false);
      expect(chapterKeys(b)).toEqual(['1', '2']);
    });

    it('#5214 F: a confirmed book whose cache lost confirmReached (reinstall) still copies the saved edits, so chapter 3 survives a subset of chapter 2', async () => {
      const { b, fresh } = await bookWithEditsAheadOfCache((s) => { s.castConfirmed = true; }, false);
      expect(chapterKeys(b)).toEqual(['1', '2']);
      const events = await runSubsetOn(b, fresh, [2]);
      expect(errCode(events)).not.toBe('resume_required');
      expect(done(events)).toBe(true);
      const ch3 = readEdits(b.bookDir).filter((s) => s.chapterId === 3);
      expect(ch3.length).toBeGreaterThan(0);
      expect(ch3.every((s) => s.characterId === 'olga')).toBe(true);
    });

    it('#5214 F guard: with no stage1 (flow b) the saved edits are not copied into the cache', async () => {
      const { b, fresh } = await bookWithEditsAheadOfCache(() => {}, true);
      const cache = readCache(b.manuscriptId)!;
      delete cache.stage1;
      await saveAnalysisCache(b.manuscriptId, cache);
      const events = await runSubsetOn(b, fresh, [2]);
      expect(errCode(events)).toBe('resume_required');
      expect(chapterKeys(b)).not.toContain('3');
    });

    it("#5214 F: a state.json of another manuscript is refused before any copy of the saved edits (nor into that manuscript's cache)", async () => {
      const otherId = `${'other'}-${Date.now()}-${Math.random()}`;
      const { b, fresh } = await bookWithEditsAheadOfCache((s) => { s.manuscriptId = otherId; }, true);
      try {
        /* A cache of that other manuscript, which a copy keyed off its state.json would fill from this book's edits. */
        await saveAnalysisCache(otherId, { version: ANALYSIS_CACHE_VERSION, chapters: {} } as never);
        const evs = await runSubsetOn(b, fresh, [2]);
        /* The run-start identity check refuses such a book first, so the copy's own manuscript-id guard
           is a second line behind it that no whole-job test can reach; this pins the outcome. */
        expect(errCode(evs)).toBe('STALE_BOOK_DIR');
        expect(chapterKeys(b)).not.toContain('3');
        expect(readCache(otherId)?.chapters).toEqual({});
      } finally {
        await clearAnalysisCache(otherId);
      }
    });

    /* The main job copies BEFORE its run-start identity check, so the copy's own manuscript-id guard is
       the only thing between this book's edits and the other manuscript's cache (#5232 pass 1). */
    it("#5232: a main run on a state.json of another manuscript copies nothing into that manuscript's cache", async () => {
      const otherId = `${'other'}-${Date.now()}-${Math.random()}`;
      const { b, fresh } = await bookWithEditsAheadOfCache((s) => { s.manuscriptId = otherId; }, true);
      try {
        await saveAnalysisCache(otherId, { version: ANALYSIS_CACHE_VERSION, chapters: {} } as never);
        const evs = await run(b.manuscriptId, b.bookDir, 'main', fresh);
        expect(errCode(evs)).toBe('STALE_BOOK_DIR');
        expect(chapterKeys(b)).toEqual(['1', '2']);
        expect(readCache(otherId)?.chapters).toEqual({});
      } finally {
        await clearAnalysisCache(otherId);
      }
    });

    /* ---- #5232: the whole-book resume, and the pre-Confirm rule ---- */

    const EDITED = 'EDITED BY THE USER';
    const OLGA_ROW = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', gender: 'female', evidence: [{ quote: 'Olga nodded' }] } as unknown as CharacterOutput;
    const OLGA_ROSTER = { roster: [NARR, WREN_FRESH, OLGA_ROW], speakerId: 'olga' };
    /** A manuscript PUT of `text` over the saved sentences of `chapterId`, through the real route. */
    const editChapter = async (b: HarnessBook, chapterId: number, text: string): Promise<void> => {
      const sentences = readEdits(b.bookDir).map((s) => (s.chapterId === chapterId ? { ...s, text } : s));
      expect((await request(app).put(`/api/books/${b.bookId}/state`).send({ slice: 'manuscript', patch: { sentences } })).status).toBe(200);
    };
    const textsOf = (b: HarnessBook, chapterId: number): unknown[] => readEdits(b.bookDir).filter((s) => s.chapterId === chapterId).map((s) => s.text);
    /** The chapters whose Phase-1 attribution the run called. */
    const phase1Calls = (): number[] => {
      const calls: number[] = [];
      setPhase1Hook(async (chapterId) => { calls.push(chapterId); });
      return calls;
    };
    const markUnconfirmed = (b: HarnessBook): void => {
      const statePath = join(b.bookDir, '.audiobook', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      state.castConfirmed = false;
      writeFileSync(statePath, JSON.stringify(state));
    };
    /** A book analysed by one main run, then un-confirmed (the cache loses `confirmReached` too). */
    const analysedUnconfirmed = async (): Promise<HarnessBook> => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      markUnconfirmed(b);
      const cache = readCache(b.manuscriptId)!;
      delete cache.confirmReached;
      await saveAnalysisCache(b.manuscriptId, cache);
      return b;
    };

    it('#5232: a non-fresh whole-book run keeps a manuscript edit made since the last run, and does not re-attribute the chapter', async () => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      await editChapter(b, 3, EDITED);
      const calls = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      expect(calls).toEqual([]);
      const ch3 = textsOf(b, 3);
      expect(ch3.length).toBeGreaterThan(0);
      expect(ch3.every((t) => t === EDITED)).toBe(true);
      expect(textsOf(b, 1)).not.toContain(EDITED);
    });

    /* #6933: the overlay takes the run's one read, so there is no second read to fail or to miss. */
    it('#5197/#6933: the overlay refresh reads the edits no second time, and keeps the edit', async () => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      await editChapter(b, 3, EDITED);
      const actual = vi.mocked(stateIo.readJson).getMockImplementation()!;
      let thrown = 0;
      vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
        if (thrown === 0 && /manuscript-edits\.json$/.test(path) && new Error().stack?.includes('refreshCacheFromEdits')) {
          thrown += 1;
          throw Object.assign(new Error('EBUSY: injected edits read fault'), { code: 'EBUSY', syscall: 'open' });
        }
        return actual(path);
      });
      try {
        const events = await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER);
        expect(thrown).toBe(0);
        expect(done(events)).toBe(true);
      } finally {
        vi.mocked(stateIo.readJson).mockImplementation(actual);
      }
      expect(textsOf(b, 3).every((t) => t === EDITED)).toBe(true);
    });

    it('#5232: Start fresh copies nothing: the old edit does not come back and every chapter is attributed', async () => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      await editChapter(b, 3, EDITED);
      const calls = phase1Calls();
      const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'main');
      (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(phase1(OLGA_ROSTER.speakerId), 'phase1-model');
      await runMainAnalyzerJob(job, getManuscript(b.manuscriptId) as never, sel(phase0(OLGA_ROSTER.roster), 'phase0-model'), {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      } as never);
      expect(done(events)).toBe(true);
      expect([...calls].sort()).toEqual([1, 2, 3]);
      expect(textsOf(b, 3)).not.toContain(EDITED);
    });

    /** A manuscript PUT that removes every sentence of `chapterId` (the user emptied it), through the real route. */
    const emptyChapter = async (b: HarnessBook, chapterId: number): Promise<void> => {
      const sentences = readEdits(b.bookDir).filter((s) => s.chapterId !== chapterId);
      expect((await request(app).put(`/api/books/${b.bookId}/state`).send({ slice: 'manuscript', patch: { sentences } })).status).toBe(200);
    };

    /** The saved edits file as written, mark included. */
    const rawEdits = (b: HarnessBook): { emptiedChapterIds?: number[] } =>
      JSON.parse(readFileSync(join(b.bookDir, '.audiobook', 'manuscript-edits.json'), 'utf8')) as { emptiedChapterIds?: number[] };
    /** A book analysed by one main run, whose chapter 3 the user then emptied. */
    const analysedWithEmptiedChapter = async (): Promise<HarnessBook> => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      await emptyChapter(b, 3);
      return b;
    };

    it('#5232/#5319: a chapter the user emptied stays empty for a subset run and for a non-fresh whole-book run', async () => {
      const b = seed(PRIORS());
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      await emptyChapter(b, 3);
      expect(textsOf(b, 3)).toEqual([]);
      expect(rawEdits(b).emptiedChapterIds).toEqual([3]);
      expect(done(await runSubsetOn(b, { roster: OLGA_ROSTER.roster, speakerId: 'olga' }, [1]))).toBe(true);
      expect(textsOf(b, 3)).toEqual([]);
      const calls = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      expect(calls).toEqual([]);
      expect(textsOf(b, 3)).toEqual([]);
      /* No `[]` take: that reads as a chapter with no text. */
      expect(chapterKeys(b)).not.toContain('3');
      expect(rawEdits(b).emptiedChapterIds).toEqual([3]);
      const again = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      expect(again).toEqual([]);
      expect(textsOf(b, 3)).toEqual([]);
    });

    it('#5319: Start fresh analyses an emptied chapter again', async () => {
      const b = await analysedWithEmptiedChapter();
      const calls = phase1Calls();
      const { job, events } = mkJob(b.manuscriptId, b.bookDir, 'main');
      (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(phase1(OLGA_ROSTER.speakerId), 'phase1-model');
      await runMainAnalyzerJob(job, getManuscript(b.manuscriptId) as never, sel(phase0(OLGA_ROSTER.roster), 'phase0-model'), {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      } as never);
      expect(done(events)).toBe(true);
      expect([...calls].sort()).toEqual([1, 2, 3]);
      expect(textsOf(b, 3).length).toBeGreaterThan(0);
      expect(rawEdits(b)).not.toHaveProperty('emptiedChapterIds');
    });

    it('#5319: re-analysing the emptied chapter itself brings it back and clears the mark', async () => {
      const b = await analysedWithEmptiedChapter();
      expect(done(await runSubsetOn(b, { roster: OLGA_ROSTER.roster, speakerId: 'olga' }, [3]))).toBe(true);
      expect(textsOf(b, 3).length).toBeGreaterThan(0);
      expect(rawEdits(b)).not.toHaveProperty('emptiedChapterIds');
    });

    it('#5319: the mark is ignored while the saved edits predate the chapter list', async () => {
      const b = await analysedWithEmptiedChapter();
      const cache = readCache(b.manuscriptId)!;
      delete cache.chapters[3];
      await saveAnalysisCache(b.manuscriptId, cache);
      const statePath = join(b.bookDir, '.audiobook', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      state.sentencesPredateChapters = true;
      writeFileSync(statePath, JSON.stringify(state));
      const calls = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      expect(calls).toEqual([3]);
    });

    it('#5319: an emptied chapter left pending is not re-attributed', async () => {
      const b = await analysedWithEmptiedChapter();
      const cache = readCache(b.manuscriptId)!;
      cache.pendingAttributionChapterIds = [...(cache.pendingAttributionChapterIds ?? []), 3];
      await saveAnalysisCache(b.manuscriptId, cache);
      const calls = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      expect(calls).toEqual([]);
      expect(textsOf(b, 3)).toEqual([]);
    });

    it('#5319: before Confirm, a pending chapter the user emptied is still re-attributed', async () => {
      const b = await analysedUnconfirmed();
      await emptyChapter(b, 3);
      expect(rawEdits(b).emptiedChapterIds).toEqual([3]);
      const cache = readCache(b.manuscriptId)!;
      cache.pendingAttributionChapterIds = [...(cache.pendingAttributionChapterIds ?? []), 3];
      await saveAnalysisCache(b.manuscriptId, cache);
      const calls = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      expect(calls).toEqual([3]);
      expect(textsOf(b, 3).length).toBeGreaterThan(0);
      expect(readCache(b.manuscriptId)?.pendingAttributionChapterIds ?? []).not.toContain(3);
    });

    it('#5232: before Confirm, a subset run keeps an edit to a chapter the cache holds', async () => {
      const b = await analysedUnconfirmed();
      await editChapter(b, 3, EDITED);
      expect(done(await runSubsetOn(b, { roster: OLGA_ROSTER.roster, speakerId: 'olga' }, [1]))).toBe(true);
      const ch3 = textsOf(b, 3);
      expect(ch3.length).toBeGreaterThan(0);
      expect(ch3.every((t) => t === EDITED)).toBe(true);
    });

    it('#5232: before Confirm, a resumed whole-book run keeps an edit to a cached chapter and attributes a chapter the cache does not hold', async () => {
      /* The cache holds takes for chapters 1-2 (stage1 kept); the saved edits outlived it and still carry chapter 3. */
      const { b } = await bookWithEditsAheadOfCache((s) => { s.castConfirmed = false; }, false);
      await editChapter(b, 1, EDITED);
      const stale = readEdits(b.bookDir).map((s) => (s.chapterId === 3 ? { ...s, text: 'STALE CHAPTER THREE' } : s));
      writeFileSync(join(b.bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: stale }));
      expect(chapterKeys(b)).toEqual(['1', '2']);
      const calls = phase1Calls();
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', OLGA_ROSTER))).toBe(true);
      /* Chapter 3 was attributed by this run, not given a take by the stale edits; chapters 1-2 were replayed. */
      expect(calls).toEqual([3]);
      expect(textsOf(b, 3)).not.toContain('STALE CHAPTER THREE');
      expect(textsOf(b, 3).length).toBeGreaterThan(0);
      expect(textsOf(b, 1).every((t) => t === EDITED)).toBe(true);
    });

    it("M5: a mid-subset merge of a stopped main run's row leaves no addedRows entry for the source", async () => {
      const b = seed([{ ...NARR }, { ...LEAD_WREN }]);
      await stoppedMain(b, ONE_ROW as never);
      expect((entryOf(b, 'boris') as { state: string }).state).toBe('run-owned');
      /* The user merges boris into Wren while the subset is in Phase 1; the merge drops
         boris's ledger entry from the cache. No later patch of this run may bring it back. */
      const merge = mergeMidRun(app, b.bookId, 'boris', PRIOR_ID, 'phase1');
      const events = await runSubsetRetry(b, ONE_ROW);
      expect((await merge.done)?.status).toBe(200);
      expect(done(events)).toBe(true);
      expect(Object.keys(readCache(b.manuscriptId)?.addedRows ?? {})).not.toContain('boris');
      expect(rowOf(b, 'boris')).toBeUndefined();
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', PRIOR_ID]);
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toMatchObject({ boris: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('subset never deletes by addedRows', async () => {
      /* The stopped main run's the-jogger is untouched and the subset's fold takes it: it
         stays on disk (carried forward) and keeps its run-owned entry. */
      const b = seed(PRIORS(), undefined, BODY18);
      await stoppedMain(b, FRESH);
      expect((entryOf(b, 'the-jogger') as { state: string }).state).toBe('run-owned');
      const castBefore = rowOf(b, 'the-jogger');
      expect(castBefore).toBeDefined();
      expect(done(await runSubsetRetry(b, FRESH))).toBe(true);
      /* Still there with everything it had (the subset's snapshots may add to it). */
      const after = rowOf(b, 'the-jogger')!;
      expect(after).toMatchObject(castBefore!);
      expect(entryOf(b, 'the-jogger')).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(after), gender: 'male' });
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('R35: a main resume after a subset run makes no -n1 duplicate; nor does a second subset run reusing the plan', async () => {
      const b = seed(PRIORS(), undefined, BODY18);
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', FRESH))).toBe(true);
      /* The subset adds boris (its own row, planned new into the cached plan). */
      const withBoris = { roster: [NARR, WREN_FRESH, JOGGER, BORIS], speakerId: ['boris', PRIOR_ID] };
      expect(done(await runSubsetRetry(b, withBoris))).toBe(true);
      expect(entryOf(b, 'boris')).toEqual({ state: 'added-once', gender: 'male' });
      const borisLines = rowOf(b, 'boris')!.lines;
      expect(borisLines).toBeGreaterThan(0);
      for (const again of ['subset', 'main'] as const) {
        const events = again === 'subset' ? await runSubsetRetry(b, withBoris) : await run(b.manuscriptId, b.bookDir, 'main', withBoris);
        expect(done(events)).toBe(true);
        expect(ids(readCast(b.bookDir)).filter((id) => id.startsWith('boris'))).toEqual(['boris']);
        expect(readCache(b.manuscriptId)!.matchPlan!.decisions.boris).toMatchObject({ kind: 'new', id: 'boris', minted: false });
        expect(rowOf(b, 'boris')!.lines).toBe(borisLines);
        expect(linesById(b.bookDir)).toMatchObject(editLines(b));
        expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
        expect(readSuggestions(b.bookDir)).toEqual([]);
      }
    });

    it('Task 8 carry: the subset persists the full sentence set - a row speaking only in an untouched chapter keeps its counts', async () => {
      const b = seed(PRIORS());
      /* The main run: olga speaks only in chapter 3. */
      const byChapter = (c: number): string => (c === 3 ? 'olga' : PRIOR_ID);
      const OLGA_FRESH = { id: 'olga', name: 'Olga', role: 'minor', color: '#444444', gender: 'female', evidence: [{ quote: 'Olga nodded' }] } as unknown as CharacterOutput;
      expect(done(await run(b.manuscriptId, b.bookDir, 'main', { roster: [NARR, WREN_FRESH, OLGA_FRESH], speakerId: byChapter }))).toBe(true);
      const olgaBefore = { lines: rowOf(b, 'olga')!.lines, scenes: rowOf(b, 'olga')!.scenes };
      expect(olgaBefore).toEqual({ lines: 3, scenes: 1 });
      /* A Retry of chapter 1 only. */
      const events = await runSubsetOn(b, { roster: [NARR, WREN_FRESH, OLGA_FRESH], speakerId: () => PRIOR_ID }, [1]);
      expect(done(events)).toBe(true);
      expect({ lines: rowOf(b, 'olga')!.lines, scenes: rowOf(b, 'olga')!.scenes }).toEqual(olgaBefore);
      expect(readEdits(b.bookDir).filter((s) => s.characterId === 'olga').map((s) => s.chapterId)).toEqual([3, 3, 3]);
      expect(linesById(b.bookDir)).toMatchObject(editLines(b));
      expect(history(b).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('carry 10: a failed edits write after cast.json landed still records the retirements and leaks no path to the client', async () => {
      const b = seed(PRIORS());
      const editsPath = join(b.bookDir, '.audiobook', 'manuscript-edits.json');
      castIoSpy.afterPersist = (outcome) =>
        Object.assign(new Error(`EPERM: operation not permitted, rename '${editsPath}'`), {
          code: 'EPERM',
          syscall: 'rename',
          path: editsPath,
          persistOutcome: outcome,
        });
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      let events: Sent[];
      try {
        events = await run(b.manuscriptId, b.bookDir, 'subset', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
      } finally {
        err.mockRestore();
      }
      expect(events.length).toBeGreaterThan(0);
      for (const e of events) {
        const text = JSON.stringify(e);
        expect(text).not.toContain(b.bookDir);
        expect(text).not.toContain(b.bookDir.replace(/\\/g, '\\\\'));
      }
      expect((readHistory(b.bookDir) as History).supersededBy).toEqual({ [FRESH_ID]: PRIOR_ID });
      expect(ids(readCast(b.bookDir)).sort()).toEqual(['narrator', 'olga', PRIOR_ID]);
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });

    it('carry 10: a persist cast-lock timeout parks - state.json is still written (no provenance stamp), then the job fails curated', async () => {
      const b = seed(PRIORS());
      const statePath = join(b.bookDir, '.audiobook', 'state.json');
      const stateBefore = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      castIoSpy.afterPersist = () => new LockAcquisitionTimeoutError(`cast:${b.bookDir}`, 10);
      const events = await run(b.manuscriptId, b.bookDir, 'subset', { roster: [NARR, WREN_FRESH], speakerId: PRIOR_ID });
      expect(done(events)).toBe(false);
      const error = events.find((e) => e.kind === 'error')!;
      expect(error).toBeDefined();
      const text = JSON.stringify(error);
      expect(text).not.toContain(b.bookDir);
      expect(text).not.toContain(b.bookDir.replace(/\\/g, '\\\\'));
      const stateAfter = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      expect(stateAfter.updatedAt).not.toBe(stateBefore.updatedAt);
      expect(stateAfter.analysisProvenance).toBeUndefined();
      /* Nothing the timed-out persist "returned" was recorded: no retirement. */
      expect(history(b).supersededBy).toEqual({});
      expect(readSuggestions(b.bookDir)).toEqual([]);
    });
  });
});
