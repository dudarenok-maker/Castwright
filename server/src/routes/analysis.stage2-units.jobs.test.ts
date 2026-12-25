/* #6180 — both analysis jobs (whole book and chosen chapters) hand their own
   phase-1 engine to the units gate. Each case lists `en` for that engine alone,
   so a job passing another engine, or none, makes no units call. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalUnreachableError } from '../analyzer/errors.js';
import {
  FallbackAnalyzer,
  RunFallbackSwitch,
  type Analyzer,
  type AnalyzerSelection,
} from '../analyzer/index.js';
import type { AnalysisEngine } from '../analyzer/model-id.js';
import { UNIT_LANGUAGES } from '../analyzer/stage2-units.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { clearAnalysisCache, saveAnalysisCache, ANALYSIS_CACHE_VERSION } from '../store/analysis-cache.js';
import { getManuscript, putManuscript, removeManuscript } from '../store/manuscripts.js';
import { runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';

const picked = vi.hoisted(() => ({ phase1: undefined as unknown }));

vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/select-analyzer.js')>();
  return {
    ...actual,
    selectAnalyzerForPhase: () => picked.phase1,
    isPerPhaseModelSelectionActive: () => false,
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'unknown'),
  unloadResidentOllama: vi.fn(async () => {}),
}));

const table = { ...UNIT_LANGUAGES };

beforeEach(() => {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
  vi.stubEnv('STAGE2_COVERAGE_RETRIES', '0');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  Object.assign(UNIT_LANGUAGES, table);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const EVIDENCE = Array(3).fill({ quote: 'lorem ipsum dolor sit amet' });
const CHARACTERS = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator', evidence: EVIDENCE },
  { id: 'wren', name: 'Wren', role: 'character', color: 'unset', evidence: EVIDENCE },
];

function doubles() {
  const units = vi.fn<NonNullable<Analyzer['runStage2ChapterUnits']>>(async (_m, _c, _p, call) => ({
    u: call
      .inputBody!.split('\n')
      .filter(Boolean)
      .map((line): [number, string, string] => [
        Number(/^(\d+): /.exec(line)![1]),
        cutTags(line.replace(/^\d+: /, '')).match(WORD_TOKEN_RE)?.[0] ?? '',
        'narrator',
      ]),
  }));
  const full = vi.fn(async (_m: string, chapterId: number) => ({
    sentences: [{ id: 1, chapterId, characterId: 'narrator', text: 'He walked home.' }],
  }));
  const analyzer = {
    runStage1Chapter: async () => ({ characters: CHARACTERS }),
    runStage2Chapter: full,
    runStage2ChapterUnits: units,
    runAttributionEscalation: async () => null,
  } as unknown as Analyzer;
  return { analyzer, units, full };
}

const selection = (analyzer: Analyzer, engine: AnalysisEngine): AnalyzerSelection => ({
  analyzer,
  engine,
  model: engine === 'gemini' ? 'gemini-3.6-flash' : 'qwen3.5:4b',
  fallbackModel: null,
  fallbackEngine: null,
});

async function runJob(
  kind: 'main' | 'subset',
  phase0: AnalyzerSelection,
  phase1: AnalyzerSelection,
  { chapters = 1, fallbackSwitch }: { chapters?: number; fallbackSwitch?: RunFallbackSwitch } = {},
) {
  const manuscriptId = `test-units-engine-${kind}-${phase1.engine}-${Date.now()}`;
  const chapterHints = Array.from({ length: chapters }, (_, i) => ({
    id: i + 1,
    title: `Chapter ${i + 1}`,
    body: 'He walked home. '.repeat(20),
  }));
  putManuscript({
    manuscriptId,
    format: 'plaintext',
    title: 'Stub',
    wordCount: 60,
    byteSize: 1000,
    uploadedAt: new Date().toISOString(),
    sourceText: chapterHints[0].body,
    chapterHints,
  });
  const job = {
    controller: new AbortController(),
    subscribers: new Set(),
    manuscriptId,
    kind,
    ...(kind === 'subset' ? { subsetChapterIds: chapterHints.map((c) => c.id) } : {}),
    fallbackSwitch,
    bookDir: null,
    engine: phase0.engine,
    replay: {
      logs: [],
      lastPhase: null,
      lastEta: null,
      lastCastUpdate: null,
      failedByChapterId: new Map(),
      lastSeriesPrior: null,
      warnings: new Map(),
    },
    lastDiskWriteAt: 0,
    ended: false,
    halting: false,
    left: false,
    liveWork: 0,
  } as unknown as AnalysisJob;
  try {
    const record = getManuscript(manuscriptId) as never;
    if (kind === 'main') {
      picked.phase1 = phase1;
      await runMainAnalyzerJob(job, record, phase0, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      /* The subset job starts from a cached cast. */
      await saveAnalysisCache(manuscriptId, {
        version: ANALYSIS_CACHE_VERSION,
        chapters: {},
        stage1: {
          characters: CHARACTERS,
          chapters: chapterHints.map(({ id, title }) => ({ id, title })),
        },
      } as never);
      await runSubsetAnalyzerJob(job, record, phase0, phase1, chapterHints as never, true);
    }
  } finally {
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
  }
}

describe.each(['main', 'subset'] as const)('%s job: the units gate reads its own engine', (kind) => {
  it.each([
    ['gemini', 'local'],
    ['local', 'gemini'],
  ] as const)('phase 1 on %s (phase 0 on %s)', async (engine, other) => {
    Object.assign(UNIT_LANGUAGES, { local: [], gemini: [], openai: [], [engine]: ['en'] });
    const phase1 = doubles();
    await runJob(kind, selection(doubles().analyzer, other), selection(phase1.analyzer, engine));

    expect(phase1.units).toHaveBeenCalled();
  }, 60_000);

  /* The shipped language table and the knob's default (compact). */
  it.each([
    ['gemini', false],
    ['local', true],
  ] as const)('English on %s makes a units call: %s', async (engine, short) => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', undefined);
    const phase1 = doubles();
    await runJob(kind, selection(doubles().analyzer, engine), selection(phase1.analyzer, engine));

    expect(phase1.units.mock.calls.length > 0).toBe(short);
    expect(phase1.full.mock.calls.length > 0).toBe(!short);
  }, 60_000);
});

/* #2366 — a local run that falls back to Gemini: the format follows the engine
   in use when a chapter starts. One chapter at a time, so the order is fixed. */
describe.each(['main', 'subset'] as const)('%s job: the units gate after a fallback', (kind) => {
  /* Local wrapped as `withFallback` wraps it; the daemon is down for every units
     call, so the target is a Gemini double. */
  function localWithGeminiFallback() {
    const fallbackSwitch = new RunFallbackSwitch();
    const primary = doubles();
    primary.units.mockImplementation(async () => {
      throw new LocalUnreachableError('daemon down');
    });
    const gemini = doubles();
    const phase1: AnalyzerSelection = {
      analyzer: new FallbackAnalyzer(primary.analyzer, gemini.analyzer, undefined, undefined, {
        switch: fallbackSwitch,
        key: 'local',
      }),
      engine: 'local',
      model: 'qwen3.5:4b',
      fallbackModel: 'gemini-3.6-flash',
      fallbackEngine: 'gemini',
    };
    return { fallbackSwitch, primary, gemini, phase1 };
  }
  const chapterIds = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map((c) => c[1]);

  beforeEach(() => {
    vi.stubEnv('ANALYZER_OLLAMA_CONCURRENCY', '1');
  });

  it('asks Gemini for full text from the chapter after the switch', async () => {
    const { fallbackSwitch, primary, gemini, phase1 } = localWithGeminiFallback();
    await runJob(kind, selection(doubles().analyzer, 'local'), phase1, {
      chapters: 3,
      fallbackSwitch,
    });

    /* Chapter 1 was already under way, so it keeps the short format. */
    expect(chapterIds(primary.units)).toEqual([1]);
    expect(chapterIds(gemini.units)).toEqual([1]);
    expect(chapterIds(gemini.full)).toEqual([2, 3]);
  }, 60_000);

  it('asks Gemini for full text when phase 0 had already switched', async () => {
    const { fallbackSwitch, primary, gemini, phase1 } = localWithGeminiFallback();
    fallbackSwitch.trip('local', 'Ollama unreachable');
    await runJob(kind, selection(doubles().analyzer, 'local'), phase1, {
      chapters: 3,
      fallbackSwitch,
    });

    expect(primary.units).not.toHaveBeenCalled();
    expect(gemini.units).not.toHaveBeenCalled();
    expect(chapterIds(gemini.full)).toEqual([1, 2, 3]);
  }, 60_000);
});
