/* #6868 -- a DAMAGED cast-reuse-carryover.json (the voices a Re-parse left waiting) once counted
   as "none": the analysis wrote a cast without them. The run now stops first, and goes on only
   for the user's choice, for that one run, keeping the file. Driven through the real main and
   subset jobs. The mock blocks are the ones `__test-helpers__/analysis-job-harness.ts` requires. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';

/* Before any import binds BOOKS_ROOT: the harness books live in this workspace. */
const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-6868-ws-'));
  return process.env.WORKSPACE_DIR;
});
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/* While `code` is set, every read of the waiting file fails with it. */
const waitingReads = vi.hoisted(() => ({ code: '', count: 0, onRead: undefined as undefined | ((n: number) => void) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = async (...a: Parameters<typeof actual.readFile>) => {
    if (String(a[0]).endsWith('cast-reuse-carryover.json')) {
      waitingReads.count += 1;
      waitingReads.onRead?.(waitingReads.count);
      const { code } = waitingReads;
      if (code) throw Object.assign(new Error(`${code}: injected, open '${String(a[0])}'`), { code });
    }
    return actual.readFile(...a);
  };
  return { ...actual, readFile, default: { ...actual, readFile } };
});

import {
  FRESH_ID,
  cleanupBook,
  mkBook,
  phase0,
  phase1,
  readCache,
  readCast,
  resetHarness,
  roster,
  runJob,
  sel,
  setPhase0Hook,
  setPhase1Hook,
  type HarnessBook,
  type RunOpts,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import { analysisRouter } from './analysis.js';
import { FAILURE_REMEDIATIONS } from './failure-remediations.js';
import { beginRunEpoch } from '../store/analysis-run-epoch.js';
import { ANALYSIS_CACHE_VERSION, saveAnalysisCache } from '../store/analysis-cache.js';
import {
  PRIOR_VOICES_DAMAGED_MESSAGE,
  PRIOR_VOICES_UNREADABLE_MESSAGE,
} from '../workspace/prior-cast-error.js';

/* Passthroughs; the harness installs one-shot failures on top. */
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});
vi.mock('../store/cast-id-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/cast-id-history.js')>();
  return { ...actual, retireCharacterId: vi.fn(actual.retireCharacterId),
    dropSupersededIdsReclaimedByLiveCast: vi.fn(actual.dropSupersededIdsReclaimedByLiveCast),
    dropSupersededTargetsNoLongerLive: vi.fn(actual.dropSupersededTargetsNoLongerLive),
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/select-analyzer.js')>();
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: Parameters<typeof actual.selectAnalyzerForPhase>[0]) =>
      (globalThis as Record<string, unknown>)[
        opts.phase === 'phase1' ? '__single_matcher_phase1' : '__damaged_voices_phase0'
      ] ||
      actual.selectAnalyzerForPhase(opts),
    isPerPhaseModelSelectionActive: () => false,
  };
});

const CAST = 'cast.json';
const WAITING = 'cast-reuse-carryover.json';
const EDITS = 'manuscript-edits.json';
const KEPT = /^cast-reuse-carryover\.damaged-.+\.json$/;
const GOOD = JSON.stringify({ characters: [{ id: 'w2', name: 'Wren', voiceId: 'v_w2', voiceState: 'locked' }] });

const DAMAGED: Array<[string, string]> = [
  ['not JSON', GOOD.slice(0, -9)],
  ['empty', ''],
  ['no characters', '{}'],
  ['characters not a list', '{"characters":{}}'],
  ['a row without an id', '{"characters":[{"name":"Wren","voiceId":"v_w2"}]}'],
];

const books: HarnessBook[] = [];
const origRetries = process.env.STAGE2_COVERAGE_RETRIES;
const path = (b: HarnessBook, file: string): string => join(b.bookDir, '.audiobook', file);
const kept = (b: HarnessBook): string[] => readdirSync(join(b.bookDir, '.audiobook')).filter((f) => KEPT.test(f));
/** A book as a Re-parse leaves it (no cast.json), with `bytes` in the waiting file. */
const waiting = (bytes: string): HarnessBook => {
  const b = mkBook([]);
  books.push(b);
  rmSync(path(b, CAST));
  writeFileSync(path(b, WAITING), bytes);
  return b;
};
const finished = (events: Sent[]): boolean => events.some((e) => e.kind === 'result');
const errorsOf = (events: Sent[]): Sent[] => events.filter((e) => e.kind === 'error');
const DAMAGED_ERROR = {
  code: 'saved-voices-damaged',
  message: PRIOR_VOICES_DAMAGED_MESSAGE,
  remediation: FAILURE_REMEDIATIONS['saved-voices-damaged'].remediation,
};

beforeEach(() => {
  process.env.STAGE2_COVERAGE_RETRIES = '0';
  Object.assign(waitingReads, { code: '', count: 0, onRead: undefined });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetHarness();
  if (origRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
  else process.env.STAGE2_COVERAGE_RETRIES = origRetries;
  for (const b of books.splice(0)) await cleanupBook(b);
});

describe.each(['main', 'subset'] as const)('#6868 - damaged saved voices (%s job)', { timeout: 90_000 }, (kind) => {
  /** The job with a run epoch, which both routes set when they register one. */
  const run = (b: HarnessBook, opts: RunOpts = {}): Promise<Sent[]> =>
    runJob(kind)(b, undefined, { ...opts, onJob: (job) => void (job.runEpoch = beginRunEpoch(b.manuscriptId)) });
  const choose = (b: HarnessBook): Promise<Sent[]> => run(b, { analyseWithoutSavedVoices: true });

  it.each(DAMAGED)('%s: without the choice the run stops, writes no cast and leaves the file', async (_name, bytes) => {
    const b = waiting(bytes);
    const analysed = vi.fn();
    setPhase0Hook(analysed);

    const events = await run(b);

    expect(finished(events)).toBe(false);
    expect(errorsOf(events)).toMatchObject([DAMAGED_ERROR]);
    expect(JSON.stringify(errorsOf(events))).not.toMatch(/\.audiobook|audiobook-6868|carryover/);
    expect(analysed).not.toHaveBeenCalled();
    expect(existsSync(path(b, CAST))).toBe(false);
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe(bytes);
    expect(kept(b)).toEqual([]);
  });

  it.each(DAMAGED)('%s: with the choice the run finishes and the file is kept under another name', async (_name, bytes) => {
    const b = waiting(bytes);
    const events = await choose(b);
    expect(errorsOf(events)).toEqual([]);
    expect(finished(events)).toBe(true);
    expect(readCast(b.bookDir).some((c) => c.id === FRESH_ID)).toBe(true);
    expect(existsSync(path(b, WAITING))).toBe(false);
    expect(kept(b)).toHaveLength(1);
    expect(readFileSync(path(b, kept(b)[0]!), 'utf8')).toBe(bytes);
  });

  it('the choice counts for that run only', async () => {
    const b = waiting('{ broken');
    /* Stopped at its second read, before a cast was written: the file is still where it was. */
    waitingReads.onRead = (n) => void (n > 1 && (waitingReads.code = 'EBUSY'));
    expect(finished(await choose(b))).toBe(false);
    Object.assign(waitingReads, { code: '', onRead: undefined });
    expect(existsSync(path(b, CAST))).toBe(false);
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe('{ broken');

    expect(errorsOf(await run(b))).toMatchObject([DAMAGED_ERROR]);
    expect(existsSync(path(b, CAST))).toBe(false);

    /* A later damaged file is asked about again, and is kept beside the first. */
    expect(finished(await choose(b))).toBe(true);
    rmSync(path(b, CAST));
    writeFileSync(path(b, WAITING), '{ broken again');
    expect(errorsOf(await run(b))).toMatchObject([DAMAGED_ERROR]);
    expect(finished(await choose(b))).toBe(true);
    expect(kept(b).map((f) => readFileSync(path(b, f), 'utf8')).sort()).toEqual(['{ broken', '{ broken again']);
  });

  it('once the cast is written, the next run needs no choice', async () => {
    const b = waiting('{ broken');
    await choose(b);
    expect(finished(await run(b))).toBe(true);
    expect(kept(b)).toHaveLength(1);
  });

  /* The cast is written before the long attribution phase, so most stopped runs stop after it. */
  it('a run stopped in attribution: the next run finishes without asking, and keeps the file', async () => {
    const b = waiting('{ broken');
    setPhase1Hook(() => Promise.reject(new Error('stopped')));
    expect(finished(await choose(b))).toBe(false);
    setPhase1Hook(undefined);
    expect(readCast(b.bookDir).length).toBeGreaterThan(0);
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe('{ broken');

    expect(finished(await run(b))).toBe(true);
    expect(existsSync(path(b, WAITING))).toBe(false);
    expect(kept(b).map((f) => readFileSync(path(b, f), 'utf8'))).toEqual(['{ broken']);
  });

  it('the choice does not cover a busy file: the run stops with the busy message', async () => {
    const b = waiting('{ broken');
    waitingReads.code = 'EBUSY';
    const events = await choose(b);
    expect(errorsOf(events)).toMatchObject([{ code: 'cast-unreadable', message: PRIOR_VOICES_UNREADABLE_MESSAGE }]);
    expect(existsSync(path(b, CAST))).toBe(false);
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe('{ broken');
  });

  it('a file restored before the run is used, whatever the user chose', async () => {
    const b = waiting(GOOD);
    expect(finished(await choose(b))).toBe(true);
    expect(readCast(b.bookDir).find((c) => c.id === 'w2')).toMatchObject({ voiceId: 'v_w2' });
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe(GOOD);
    expect(kept(b)).toEqual([]);
  });

  /* The run start reads the file twice. The choice was made about another file than this one. */
  it('voices the run has read, then damaged: the run stops even with the choice', async () => {
    const b = waiting(GOOD);
    waitingReads.onRead = (n) => void (n === 2 && writeFileSync(path(b, WAITING), '{ broken'));
    expect(errorsOf(await choose(b))).toMatchObject([DAMAGED_ERROR]);
    expect(existsSync(path(b, CAST))).toBe(false);
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe('{ broken');
  });

  it('a waiting file with no characters in it is no reason to ask', async () => {
    const b = waiting('{"characters":[]}');
    expect(finished(await run(b))).toBe(true);
  });

  it('a damaged waiting file beside a cast with characters is no reason to ask, and is kept under another name', async () => {
    const b = mkBook([{ id: 'w2', name: 'Wren', voiceId: 'v_w2' }]);
    books.push(b);
    writeFileSync(path(b, WAITING), '{ broken');
    expect(finished(await run(b))).toBe(true);
    expect(readCast(b.bookDir).find((c) => c.id === 'w2')).toMatchObject({ voiceId: 'v_w2' });
    expect(kept(b).map((f) => readFileSync(path(b, f), 'utf8'))).toEqual(['{ broken']);
  });
});

describe('#6868 - Start fresh and the request', { timeout: 90_000 }, () => {
  it('a Start fresh stops before it clears anything', async () => {
    const b = waiting('{ broken');
    await saveAnalysisCache(b.manuscriptId, { version: ANALYSIS_CACHE_VERSION, chapters: {}, chapterCast: { 1: [] } } as never);
    writeFileSync(path(b, EDITS), '{"sentences":[]}');
    const before = JSON.stringify(readCache(b.manuscriptId));
    const events = await runJob('main')(b, undefined, {
      requestedFresh: true,
      onJob: (job) => void (job.runEpoch = beginRunEpoch(b.manuscriptId)),
    });
    expect(errorsOf(events)).toMatchObject([DAMAGED_ERROR]);
    expect(JSON.stringify(readCache(b.manuscriptId))).toBe(before);
    expect(readFileSync(path(b, EDITS), 'utf8')).toBe('{"sentences":[]}');
    expect(readFileSync(path(b, WAITING), 'utf8')).toBe('{ broken');
  });

  const app = express().use(express.json()).use('/api/manuscripts', analysisRouter);
  const g = globalThis as Record<string, unknown>;
  afterEach(() => {
    delete g.__damaged_voices_phase0;
  });
  it.each(['main', 'subset'] as const)('the %s request asks for it with a real `true` only', async (kind) => {
    const b = waiting('{ broken');
    if (kind === 'subset') {
      await saveAnalysisCache(b.manuscriptId, {
        version: ANALYSIS_CACHE_VERSION,
        chapters: {},
        stage1: { characters: roster, chapters: [1, 2, 3].map((id) => ({ id, title: `Chapter ${id}` })) },
      } as never);
    }
    const post = (flag: unknown): Promise<string> => {
      g.__damaged_voices_phase0 = sel(phase0(roster), 'phase0-model');
      g.__single_matcher_phase1 = sel(phase1(FRESH_ID), 'phase1-model');
      return request(app)
        .post(`/api/manuscripts/${encodeURIComponent(b.manuscriptId)}/analysis${kind === 'subset' ? '/chapters' : ''}`)
        .send({ chapterIds: [1, 2, 3], analyseWithoutSavedVoices: flag })
        .then((r) => r.text);
    };
    for (const flag of [undefined, 'true', 1]) {
      expect(await post(flag)).toContain('"code":"saved-voices-damaged"');
      expect(existsSync(path(b, CAST))).toBe(false);
    }
    expect(await post(true)).toContain('"kind":"result"');
    expect(kept(b)).toHaveLength(1);
  });
});
