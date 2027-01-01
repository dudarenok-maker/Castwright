/* #7007 step 1 -- the `voicesWaiting` note goes once an analysis has written cast.json from the
   waiting voices, and stays after one that failed or was stopped. The mock blocks are the ones
   `__test-helpers__/analysis-job-harness.ts` requires. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* Before any import binds BOOKS_ROOT: the harness books live in this workspace. */
const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-7007-ws-'));
  return process.env.WORKSPACE_DIR;
});
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

import {
  abortAtFirstPhase1,
  cleanupBook,
  mkBook,
  readCast,
  resetHarness,
  runJob,
  setPhase0Hook,
  setPhase1Hook,
  type HarnessBook,
  type RunOpts,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import { beginRunEpoch } from '../store/analysis-run-epoch.js';
import { readJson } from '../workspace/state-io.js';

vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});
vi.mock('../store/cast-id-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/cast-id-history.js')>();
  return { ...actual, retireCharacterId: vi.fn(actual.retireCharacterId) };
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
      (opts.phase === 'phase1' && (globalThis as Record<string, unknown>).__single_matcher_phase1) ||
      actual.selectAnalyzerForPhase(opts),
    isPerPhaseModelSelectionActive: () => false,
  };
});

const VOICES = [{ id: 'w2', name: 'Wren', voiceId: 'v_w2', voiceState: 'locked' }];

describe.each(['main', 'subset'] as const)('#7007 - the note and the analysis (%s job)', { timeout: 90_000 }, (kind) => {
  const books: HarnessBook[] = [];
  const origRetries = process.env.STAGE2_COVERAGE_RETRIES;
  const file = (b: HarnessBook, name: string): string => join(b.bookDir, '.audiobook', name);
  const state = (b: HarnessBook): Record<string, unknown> =>
    JSON.parse(readFileSync(file(b, 'state.json'), 'utf8')) as Record<string, unknown>;
  /** A book as a Re-parse leaves it: no cast.json, the voices waiting, the note. */
  const reparsed = (waiting = JSON.stringify({ characters: VOICES })): HarnessBook => {
    const b = mkBook([]);
    books.push(b);
    rmSync(file(b, 'cast.json'));
    writeFileSync(file(b, 'cast-reuse-carryover.json'), waiting);
    writeFileSync(
      file(b, 'state.json'),
      JSON.stringify({ ...state(b), castConfirmed: false, voicesWaiting: true }),
    );
    return b;
  };
  const run = (b: HarnessBook, opts: RunOpts = {}): Promise<Sent[]> =>
    runJob(kind)(b, undefined, {
      onJob: (job) => void (job.runEpoch = beginRunEpoch(b.manuscriptId)),
      ...opts,
    });
  const finished = (events: Sent[]): boolean => events.some((e) => e.kind === 'result');

  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    resetHarness();
    if (origRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = origRetries;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  it('a finished run removes the note, with the voices in cast.json', async () => {
    const b = reparsed();
    expect(finished(await run(b))).toBe(true);
    expect(readCast(b.bookDir).find((c) => c.id === 'w2')).toMatchObject(VOICES[0]!);
    expect(state(b)).not.toHaveProperty('voicesWaiting');
  });

  /* The waiting file is still there, so a cast that cannot be seen is the one the note covers. */
  it('a finished run keeps the note while the cast.json it wrote cannot be read', async () => {
    const b = reparsed();
    const { readJson: real } = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    vi.mocked(readJson).mockImplementation((path: string) =>
      path.endsWith('cast.json') && new Error().stack!.includes('hasCastRows')
        ? Promise.reject(Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' }))
        : real(path),
    );
    try {
      expect(finished(await run(b))).toBe(true);
    } finally {
      vi.mocked(readJson).mockImplementation(real);
    }
    expect(readCast(b.bookDir).length).toBeGreaterThan(0);
    expect(state(b).voicesWaiting).toBe(true);
  });

  it('a run that fails leaves the note', async () => {
    const b = reparsed();
    setPhase1Hook(() => {
      throw new Error('injected');
    });
    expect(finished(await run(b))).toBe(false);
    expect(state(b).voicesWaiting).toBe(true);
  });

  it('a run that fails before it has a roster leaves the note', async () => {
    const b = reparsed();
    setPhase0Hook(() => {
      throw new Error('injected');
    });
    expect(finished(await run(b))).toBe(false);
    expect(state(b).voicesWaiting).toBe(true);
  });

  it('a run that is stopped leaves the note', async () => {
    const b = reparsed();
    setPhase1Hook(abortAtFirstPhase1());
    expect(finished(await run(b))).toBe(false);
    expect(state(b).voicesWaiting).toBe(true);
  });

  it('"Analyse without the saved voices" removes the note once its cast is written', async () => {
    const b = reparsed('{ broken');
    expect(finished(await run(b, { analyseWithoutSavedVoices: true }))).toBe(true);
    expect(readCast(b.bookDir).length).toBeGreaterThan(0);
    expect(state(b)).not.toHaveProperty('voicesWaiting');
  });

  it.runIf(kind === 'main')('a Start fresh keeps the note until its cast is written', async () => {
    const b = reparsed();
    setPhase1Hook(() => {
      throw new Error('injected');
    });
    await run(b, { requestedFresh: true });
    expect(state(b).voicesWaiting).toBe(true);
    setPhase1Hook(undefined);
    expect(finished(await run(b, { requestedFresh: true }))).toBe(true);
    expect(state(b)).not.toHaveProperty('voicesWaiting');
  });
});
