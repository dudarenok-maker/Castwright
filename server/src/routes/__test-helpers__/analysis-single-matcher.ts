/* Shared mocks, fault state and fixtures for the single-matcher tests
   (analysis.single-matcher*.test.ts), on top of analysis-job-harness.ts. Every vi.mock of those
   tests lives here and only here: import this module FIRST in a test file, so the workspace is set
   and the mocks are registered before anything they replace is loaded, and call
   setupSingleMatcher() at the file's top level.
   New cases: put them in the analysis.single-matcher*.test.ts file whose subject they belong to
   (see the header of analysis.single-matcher.test.ts). Add a helper here only when more than one
   file needs it. */

import { vi, afterAll } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  BODY,
  phase1,
  readEdits,
  runJob,
  type HarnessBook,
  type Row,
  type Sent,
} from '../__test-helpers__/analysis-job-harness.js';
import { makeBookId } from '../../workspace/paths.js';
import type { Analyzer } from '../../analyzer/index.js';
import type { CharacterOutput } from '../../handoff/schemas.js';

/* Before any import binds BOOKS_ROOT: the harness books live in this workspace. */
const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-4031-ws-'));
  return process.env.WORKSPACE_DIR;
});

/* #5219 - the budget for the tests that drive whole analysis jobs against real files. It sits on
   every top-level `describe` whose tests call `run(` / `runSubsetRetry(` / `runJob(` (the plain
   #4031 blocks and the `describe.each(['main', 'subset'])` ones alike; nested describes inherit
   it) and on the P3-1 block, plus the individual tests that carry it as their own argument; a
   per-test timeout overrides it.
   Under box load they are slow, not stuck: no single await stalls (traced lock waits peaked at
   412 ms), the time is spread over many gaps of up to a few seconds, and a job run uses a few
   hundred ms of CPU over seconds of wall time. Measured 2026-12-05 on a 16-thread box at ~100%
   CPU (other suites plus three looping runs of the then single test file), against the 15 s default that
   failed them: slowest single test 35,918 ms over ten runs with the timeout raised out of the way,
   and 47,819 ms (main `P2-1`) over twenty runs with this budget. 90 s is 1.9x the larger. */
const LOADED_BOX_TIMEOUT_MS = 90_000;

/* Passthrough by default; the harness installs one-shot failures on top. */
vi.mock('../../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});
/* Passthrough; a test may observe each per-chapter roll (`planned`: was the plan on
   disk when the roll was called). */
const rollSpy = vi.hoisted(() => ({
  isPlanned: undefined as undefined | (() => boolean),
  after: undefined as undefined | ((planned: boolean) => void),
}));
vi.mock('../../workspace/edits-roll.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/edits-roll.js')>();
  return {
    ...actual,
    rollManuscriptEdits: async (...a: Parameters<typeof actual.rollManuscriptEdits>) => {
      const planned = rollSpy.isPlanned?.() ?? false;
      const out = await actual.rollManuscriptEdits(...a);
      rollSpy.after?.(planned);
      return out;
    },
  };
});
/* Passthrough; a test may run something between the job calling a cache patch and the patch
   joining the cache op chain (`beforePatch`). */
const cacheSpy = vi.hoisted(() => ({
  beforePatch: undefined as undefined | ((patch: { chapters?: Record<number, unknown> }) => Promise<void>),
}));
vi.mock('../../store/analysis-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/analysis-cache.js')>();
  return {
    ...actual,
    mutateAnalysisCache: async (...a: Parameters<typeof actual.mutateAnalysisCache>) => {
      await cacheSpy.beforePatch?.(a[1]);
      return actual.mutateAnalysisCache(...a);
    },
  };
});
vi.mock('../../store/cast-id-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/cast-id-history.js')>();
  return { ...actual, retireCharacterId: vi.fn(actual.retireCharacterId) };
});
/* Passthrough; a test may replace what the planned persist returns with the failure
   it documents (`PersistOutcomeError`: the edits write failed after cast.json landed). */
const castIoSpy = vi.hoisted(() => ({
  afterPersist: undefined as undefined | ((outcome: unknown) => unknown),
  /* Throws from the next plan snapshot (`writePlanSnapshot`) while set. */
  failSnapshot: undefined as undefined | (() => Error | undefined),
  /* Called (no throw) once the planned persist has returned. */
  onPersisted: undefined as undefined | (() => void),
  /* Replaces the planned persist's outcome before the job sees it (a shape built directly). */
  mapOutcome: undefined as undefined | ((outcome: unknown) => Promise<unknown>),
  /* Runs before each lock-free cast read analysis.ts makes (`readPriorCastLockFree`). */
  beforePriorRead: undefined as undefined | (() => Promise<void>),
}));
vi.mock('../../workspace/analysis-cast-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/analysis-cast-io.js')>();
  return {
    ...actual,
    writePlanSnapshot: async (...a: Parameters<typeof actual.writePlanSnapshot>) => {
      const err = castIoSpy.failSnapshot?.();
      if (err) throw err;
      return actual.writePlanSnapshot(...a);
    },
    readPriorCastLockFree: async (...a: Parameters<typeof actual.readPriorCastLockFree>) => {
      await castIoSpy.beforePriorRead?.();
      return actual.readPriorCastLockFree(...a);
    },
    persistPlannedCast: async (...a: Parameters<typeof actual.persistPlannedCast>) => {
      const actualOut = await actual.persistPlannedCast(...a);
      const out = castIoSpy.mapOutcome ? ((await castIoSpy.mapOutcome(actualOut)) as typeof actualOut) : actualOut;
      if (castIoSpy.afterPersist) throw castIoSpy.afterPersist(out);
      castIoSpy.onPersisted?.();
      return out;
    },
  };
});

/* Passthrough; a test may run something inside each `readUserSettings` call, before it reads. */
const settingsSpy = vi.hoisted(() => ({ before: undefined as undefined | (() => Promise<void>) }));
vi.mock('../../workspace/user-settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/user-settings.js')>();
  return {
    ...actual,
    readUserSettings: async (...a: Parameters<typeof actual.readUserSettings>) => {
      await settingsSpy.before?.();
      return actual.readUserSettings(...a);
    },
  };
});

/* Passthrough; a test may make the next `updateStateAtDir` throw (`failNext`, one-shot). */
const stateSpy = vi.hoisted(() => ({ failNext: undefined as undefined | Error }));
vi.mock('../../workspace/book-state-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/book-state-update.js')>();
  return {
    ...actual,
    updateStateAtDir: async (...a: Parameters<typeof actual.updateStateAtDir>) => {
      const err = stateSpy.failNext;
      stateSpy.failNext = undefined;
      if (err) throw err;
      return actual.updateStateAtDir(...a);
    },
  };
});

const { detectOllamaDeviceMock, setLastKnownAnalyzerDeviceMock } = vi.hoisted(() => ({
  detectOllamaDeviceMock: vi.fn(async (): Promise<'cuda' | 'cpu' | 'unknown'> => 'cuda'),
  setLastKnownAnalyzerDeviceMock: vi.fn(),
}));
vi.mock('../ollama-health.js', () => ({
  detectOllamaDevice: detectOllamaDeviceMock,
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: setLastKnownAnalyzerDeviceMock,
}));
vi.mock('../../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../../analyzer/select-analyzer.js')>(
    '../../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) => {
      const g = globalThis as Record<string, unknown>;
      if (opts.phase === 'phase1' && g.__single_matcher_phase1) return g.__single_matcher_phase1;
      return actual.selectAnalyzerForPhase(
        opts as Parameters<typeof actual.selectAnalyzerForPhase>[0],
      );
    },
    isPerPhaseModelSelectionActive: () =>
      Boolean((globalThis as Record<string, unknown>).__single_matcher_pipelined),
  };
});

/** manuscript-edits.json sentence count per characterId (`{}` when the file is absent). */
function editLinesOrEmpty(b: HarnessBook): Record<string, number> {
  if (!existsSync(join(b.bookDir, '.audiobook', 'manuscript-edits.json'))) return {};
  const out: Record<string, number> = {};
  for (const s of readEdits(b.bookDir)) out[String(s.characterId)] = (out[String(s.characterId)] ?? 0) + 1;
  return out;
}

/** A sibling book earlier in b's series, with the given confirmed cast; its dir is pushed onto
    `cleanup` for the caller's afterEach. */
function mkSibling(
  b: HarnessBook,
  characters: Row[],
  cleanup: string[],
  { title = 'Book One', position = 1 }: { title?: string; position?: number } = {},
): string {
  const seriesDir = dirname(b.bookDir);
  const series = basename(seriesDir);
  const dir = join(seriesDir, title);
  const sibId = makeBookId('Author', series, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: sibId,
      manuscriptId: `sib-${sibId}`,
      title,
      author: 'Author',
      language: 'en',
      series,
      seriesPosition: position,
      isStandalone: false,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.md'), BODY);
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
  cleanup.push(dir);
  return sibId;
}

/** A main run whose Phase 1 attributes `perChapter` lines per chapter, handed out in turn to
    `speakers`. Three chapters of 40 clear the drift gate's 100-sentence floor
    (`attributionDriftExceeded`), under which the gate cannot fire at all. Runs the harness's
    Phase-1 hook first, so `setPhase1Hook` / `midRun` still apply. */
async function runLots(
  b: HarnessBook,
  rosterRows: CharacterOutput[],
  speakers: string[],
  perChapter = 40,
  kind: 'main' | 'subset' = 'main',
): Promise<Sent[]> {
  const base = phase1(speakers[0]);
  const lots: Analyzer = {
    ...base,
    runStage2Chapter: (async (m: string, chapterId: number, ...rest: unknown[]) => {
      await (base.runStage2Chapter as unknown as (...a: unknown[]) => Promise<unknown>)(m, chapterId, ...rest);
      return {
        sentences: Array.from({ length: perChapter }, (_, k) => ({
          id: chapterId * 1000 + k + 1,
          chapterId,
          characterId: speakers[k % speakers.length],
          confidence: 0.9,
          text: `Sure (${k})`,
        })),
      };
    }) as unknown as Analyzer['runStage2Chapter'],
  };
  return runJob(kind)(b, { roster: rosterRows, speakerId: speakers[0] }, { phase1: lots });
}

/* Call at the file's top level: removes the file's workspace when its tests are done. */
function setupSingleMatcher(): void {
  afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
}

export {
  LOADED_BOX_TIMEOUT_MS,
  cacheSpy,
  castIoSpy,
  editLinesOrEmpty,
  mkSibling,
  rollSpy,
  runLots,
  settingsSpy,
  setupSingleMatcher,
  stateSpy,
};
