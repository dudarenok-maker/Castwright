import { describe, it, expect, vi, afterEach } from 'vitest';
import { engineLabel, engineFallbackMsPerChar, runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';
import { FallbackAnalyzer, RunFallbackSwitch, fallbackSwitchKey, type Analyzer, type AnalyzerSelection } from '../analyzer/index.js';
import { AnalyzerTruncatedError, AnalyzerUnreachableError } from '../analyzer/errors.js';
import { ANALYSIS_CACHE_VERSION, clearAnalysisCache, saveAnalysisCache } from '../store/analysis-cache.js';
import { getManuscript, putManuscript, removeManuscript } from '../store/manuscripts.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';

afterEach(() => _resetUserSettingsCache());

describe('engineLabel (#3084 PR 3d)', () => {
  it('labels an endpoint by its saved name and model', () => {
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab server', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 8192 })],
    });
    expect(engineLabel('openai', 'openai:lab::qwen3:30b')).toBe('Lab server (qwen3:30b)');
  });
  it('falls back to the endpoint id when the endpoint is not saved', () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [] });
    expect(engineLabel('openai', 'openai:lab::qwen3:30b')).toBe('Endpoint lab (qwen3:30b)');
  });
  it('keeps the Ollama and Gemini labels', () => {
    expect(engineLabel('local', 'qwen3.5:4b')).toBe('Ollama (qwen3.5:4b)');
    expect(engineLabel('gemini', 'no-such-model-id')).toBe('no-such-model-id');
  });
});

describe('engineFallbackMsPerChar (#3084 PR 3d)', () => {
  it('an endpoint on a GPU seeds with the local rate; gpu none with the cloud rate', () => {
    expect(engineFallbackMsPerChar('openai', 'cuda', 'cuda:1')).toBe(engineFallbackMsPerChar('local', 'cuda'));
    expect(engineFallbackMsPerChar('openai', 'cuda', 'any')).toBe(engineFallbackMsPerChar('local', 'cuda'));
    expect(engineFallbackMsPerChar('openai', 'cuda', 'none')).toBe(engineFallbackMsPerChar('gemini', 'cuda'));
  });
});

/* #5626 — after a fallback switch the user-facing text names whoever served the request. */
vi.mock('./ollama-health.js', () => ({ detectOllamaDevice: vi.fn(async () => 'unknown'), unloadResidentOllama: vi.fn(async () => {}) }));
const phase1Factory = vi.hoisted(() => ({ build: undefined as undefined | (() => unknown) }));
vi.mock('../analyzer/select-analyzer.js', async () => ({
  ...(await vi.importActual<typeof import('../analyzer/select-analyzer.js')>('../analyzer/select-analyzer.js')),
  selectAnalyzerForPhase: () => phase1Factory.build!(),
  isPerPhaseModelSelectionActive: () => false,
}));

describe('the run names the serving engine after a fallback switch (#5626)', () => {
  const PRIMARY_MODEL = 'openai:lab::qwen38';
  const PRIMARY = 'A117 primary (qwen38)';
  const TARGET = 'Ollama (qwen3.5:4b)';
  const evidence = [1, 2, 3].map(() => ({ quote: 'lorem ipsum dolor sit amet' }));
  const characters = [
    { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator', evidence },
    { id: 'anna', name: 'Anna', role: 'character', color: 'unset', evidence },
  ];
  const down = async (): Promise<never> => {
    throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
  };
  const analyzerWith = (over: Partial<Analyzer>): Analyzer => ({ ...({} as Analyzer), ...over });
  const castOk = async () => ({ characters }) as never;
  const truncates = async (): Promise<never> => {
    throw new AnalyzerTruncatedError('ollama', 'length', 10);
  };

  /* Both phases' primaries are the same dead endpoint, sharing the run's switch as the real selector wires it. */
  function selection(sw: RunFallbackSwitch, primary: Partial<Analyzer>, target: Partial<Analyzer>): AnalyzerSelection {
    const id = { engine: 'openai' as const, model: PRIMARY_MODEL };
    return {
      ...id,
      analyzer: new FallbackAnalyzer(analyzerWith(primary), analyzerWith(target), { primary: PRIMARY, target: TARGET }, undefined, {
        switch: sw,
        key: fallbackSwitchKey(id),
      }),
      fallbackModel: 'qwen3.5:4b',
      fallbackEngine: 'local',
    };
  }

  async function run(kind: 'main' | 'subset') {
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [analyzerEndpointSchema.parse({ id: 'lab', name: 'A117 primary', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 })],
    });
    const manuscriptId = `test-5626-${kind}-${Date.now()}`;
    const chapterHints = [1, 2].map((id) => ({ id, title: `Chapter ${id}`, body: 'lorem ipsum dolor sit amet '.repeat(50) }));
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: manuscriptId,
      wordCount: 200,
      byteSize: 100_000,
      uploadedAt: new Date().toISOString(),
      sourceText: chapterHints.map((c) => c.body).join('\n\n'),
      chapterHints,
    });
    const sw = new RunFallbackSwitch();
    const phase0 = selection(sw, { runStage1Chapter: down }, { runStage1Chapter: castOk });
    const phase1 = selection(sw, { runStage2Chapter: down }, { runStage2Chapter: truncates });
    phase1Factory.build = () => phase1;
    const events: Array<{ kind: string; message?: string }> = [];
    const job = {
      controller: new AbortController(),
      subscribers: new Set([{ send: (p: unknown) => events.push(p as never), res: { end: () => {} }, keepAlive: undefined }]),
      manuscriptId,
      kind,
      bookDir: null,
      engine: 'openai',
      fallbackSwitch: sw,
      replay: { logs: [], lastPhase: null, lastEta: null, lastCastUpdate: null, failedByChapterId: new Map(), lastSeriesPrior: null, warnings: new Map() },
      lastDiskWriteAt: 0,
      ended: false,
      halting: false,
      left: false,
      liveWork: 0,
      ...(kind === 'subset' ? { subsetChapterIds: [1, 2] } : {}),
    } as unknown as AnalysisJob;
    const retries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const logged = vi.spyOn(console, 'log');
    try {
      const record = getManuscript(manuscriptId) as never;
      if (kind === 'main') {
        await runMainAnalyzerJob(job, record, phase0, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      } else {
        /* The subset run casts its chapters again (phase 0 switches), then attributes them. */
        await saveAnalysisCache(manuscriptId, { version: ANALYSIS_CACHE_VERSION, chapters: {}, stage1: { characters, chapters: chapterHints.map(({ id, title }) => ({ id, title })) } } as never);
        await runSubsetAnalyzerJob(job, record, phase0, phase1, chapterHints as never, true);
      }
      const text = JSON.stringify(events);
      const announcements = logged.mock.calls.filter((c) => String(c[0]).includes('switched to'));
      return { events, text, announcements };
    } finally {
      logged.mockRestore();
      if (retries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
      else process.env.STAGE2_COVERAGE_RETRIES = retries;
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  }

  it('main run: the phase-1 chapter lines and the terminal error name the fallback target', async () => {
    const { events, text } = await run('main');
    /* Phase 0 has switched the run, phase 1 has not made a call yet: its first chapter line already names the target. */
    expect(text).toMatch(/Chapter 1\/2 — Chapter 1 \([^)]*\) via Ollama \(qwen3\.5:4b\)/);
    const error = events.find((e) => e.kind === 'error');
    expect(error?.message).toContain(`${TARGET} truncated the response`);
    expect(error?.message).toContain('fallback target');
    expect(events.find((e) => e.kind === 'chapter-failed')?.message).toContain(`${TARGET} truncated`);
  }, 60_000);

  it('subset run: the attribution line and the terminal error name the fallback target', async () => {
    const { events, text } = await run('subset');
    expect(text).toContain(`attributing sentences via ${TARGET}`);
    const error = events.find((e) => e.kind === 'error');
    expect(error?.message).toContain(`${TARGET} truncated the response`);
  }, 60_000);

  it.each(['main', 'subset'] as const)('%s run: the switch is logged once although both phases relabel', async (kind) => {
    const { announcements } = await run(kind);
    expect(announcements).toHaveLength(1);
  }, 60_000);
});
