import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { engineLabel, engineFallbackMsPerChar, runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';
import { FallbackAnalyzer, RunFallbackSwitch, fallbackSwitchKey, type Analyzer, type AnalyzerSelection } from '../analyzer/index.js';
import { AnalyzerInvalidOutputError, AnalyzerReasoningOverflowError, AnalyzerTruncatedError, AnalyzerUnreachableError } from '../analyzer/errors.js';
import { ANALYSIS_CACHE_VERSION, clearAnalysisCache, saveAnalysisCache } from '../store/analysis-cache.js';
import { getManuscript, putManuscript, removeManuscript } from '../store/manuscripts.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';

/* The doubles here have no units method, so stage 2 runs full text. */
beforeEach(() => {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetUserSettingsCache();
});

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
const phase1Factory = vi.hoisted(() => ({ build: undefined as undefined | (() => unknown), pipelined: false }));
vi.mock('../analyzer/select-analyzer.js', async () => ({
  ...(await vi.importActual<typeof import('../analyzer/select-analyzer.js')>('../analyzer/select-analyzer.js')),
  selectAnalyzerForPhase: () => phase1Factory.build!(),
  isPerPhaseModelSelectionActive: () => phase1Factory.pipelined,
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
  type Who = { engine: 'openai' | 'local'; model: string; name: string };
  const ENDPOINT: Who = { engine: 'openai', model: PRIMARY_MODEL, name: PRIMARY };
  function selection(sw: RunFallbackSwitch, primary: Partial<Analyzer>, target: Partial<Analyzer>, who: Who = ENDPOINT): AnalyzerSelection {
    const id = { engine: who.engine, model: who.model };
    return {
      ...id,
      analyzer: new FallbackAnalyzer(analyzerWith(primary), analyzerWith(target), { primary: who.name, target: TARGET }, undefined, {
        switch: sw,
        key: fallbackSwitchKey(id),
      }),
      fallbackModel: 'qwen3.5:4b',
      fallbackEngine: 'local',
    };
  }

  type Pair = [Partial<Analyzer>, Partial<Analyzer>];
  async function run(kind: 'main' | 'subset', over: { phase0?: Pair; phase1?: Pair; who?: [Who, Who]; pipelined?: boolean } = {}) {
    _setUserSettingsCacheForTest({
      analyzerEndpoints: ['lab', 'lab2'].map((id) => analyzerEndpointSchema.parse({ id, name: 'A117 primary', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 })),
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
    const [p0Primary, p0Target] = over.phase0 ?? [{ runStage1Chapter: down }, { runStage1Chapter: castOk }];
    const [p1Primary, p1Target] = over.phase1 ?? [{ runStage2Chapter: down }, { runStage2Chapter: truncates }];
    const phase0 = selection(sw, p0Primary, p0Target, over.who?.[0]);
    const phase1 = selection(sw, p1Primary, p1Target, over.who?.[1]);
    phase1Factory.build = () => phase1;
    phase1Factory.pipelined = over.pipelined ?? false;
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
    const lag = process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    if (over.pipelined) process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS = '0'; // phase 1 starts while phase 0 is still running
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
      if (lag === undefined) delete process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS;
      else process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS = lag;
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

  /* A call already running on the primary can fail after a sibling call tripped the switch: the primary served
     it, so its failure names the primary, not whoever the run has switched to since. Only the main run has two
     calls in flight (the subset run walks its chapters one at a time). */
  const after = (ms: number, make: () => Error) => new Promise<never>((_, reject) => setTimeout(() => reject(make()), ms));
  const downAfter5 = () => after(5, () => new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai'));
  const invalidAfter80 = () => after(80, () => new AnalyzerInvalidOutputError('openai', 'qwen38', 'characters', 'bad shape', 'json'));
  const failedFor = (events: Array<{ kind: string; message?: string }>, chapterId: number, phase: string) =>
    events.find((e) => e.kind === 'chapter-failed' && (e as { chapterId?: number }).chapterId === chapterId && (e as { phase?: string }).phase === phase);

  it('main run: a phase-0 primary call in flight when a sibling trips the switch names the primary', async () => {
    const { events } = await run('main', {
      phase0: [{ runStage1Chapter: ((_m: string, chapterId: number) => (chapterId === 1 ? downAfter5() : invalidAfter80())) as never }, { runStage1Chapter: castOk }],
    });
    const message = failedFor(events, 2, 'cast')?.message;
    expect(message).toContain(PRIMARY);
    expect(message).not.toContain(TARGET);
  }, 60_000);

  it('main run: a phase-1 primary call in flight when a sibling trips the switch names the primary', async () => {
    /* The target's own failure for chapter 1 lands after chapter 2's, so chapter 2 is recorded before the run halts. */
    const slowTruncate = () => after(300, () => new AnalyzerTruncatedError('ollama', 'length', 10));
    const { events } = await run('main', {
      phase0: [{ runStage1Chapter: castOk }, { runStage1Chapter: castOk }],
      phase1: [{ runStage2Chapter: ((_m: string, chapterId: number) => (chapterId === 1 ? downAfter5() : invalidAfter80())) as never }, { runStage2Chapter: slowTruncate as never }],
    });
    const message = failedFor(events, 2, 'attribution')?.message;
    expect(message).toContain(PRIMARY);
    expect(message).not.toContain(TARGET);
    /* Chapter 2's primary failure halts the run, so the terminal error names it too. */
    const terminal = events.find((e) => e.kind === 'error')?.message;
    expect(terminal).toContain(PRIMARY);
    expect(terminal).not.toContain(TARGET);
  }, 60_000);

  it('main run: a reasoning overflow the primary reported after a sibling switched the run still names the primary', async () => {
    /* The overflow is reported through the call's hook (an escalation window) and stored; the terminal error is built
       later, after chapter 2's primary call found the primary unreachable and the target served it. */
    const stage2: Partial<Analyzer> = {
      runStage2Chapter: (async (_m: string, chapterId: number, _p: string, call: { onReasoningOverflow?: (e: Error) => void }) => {
        if (chapterId === 2) return downAfter5();
        await new Promise((r) => setTimeout(r, 30));
        call.onReasoningOverflow?.(new AnalyzerReasoningOverflowError('openai', 'qwen38', 100));
        await new Promise((r) => setTimeout(r, 60));
        return { sentences: [] };
      }) as never,
    };
    const { events } = await run('main', {
      phase0: [{ runStage1Chapter: castOk }, { runStage1Chapter: castOk }],
      phase1: [stage2, { runStage2Chapter: (async () => ({ sentences: [] })) as never }],
    });
    const error = events.find((e) => e.kind === 'error');
    expect(error?.message).toContain(PRIMARY);
    expect(error?.message).not.toContain(TARGET);
  }, 60_000);

  it('main run: the throttle event of a primary call backing off after a sibling switched the run names the primary model', async () => {
    const backsOff = async (_m: string, chapterId: number, _p: string, call: { onThrottle?: (ms: number, reason: string) => void }) => {
      if (chapterId === 1) return downAfter5();
      await new Promise((r) => setTimeout(r, 40));
      call.onThrottle?.(2000, 'retry-after'); // a 429/5xx backoff over 1 s, as transport-retry reports it
      return invalidAfter80();
    };
    const { events } = await run('main', { phase0: [{ runStage1Chapter: backsOff as never }, { runStage1Chapter: castOk }] });
    const throttle = events.find((e) => e.kind === 'throttle') as { model?: string } | undefined;
    expect(throttle?.model).toBe(PRIMARY_MODEL);
  }, 60_000);

  it('main run: the still-waiting line of a primary call a sibling has since switched away from names the primary', async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    try {
      const waitsOnPrimary = async (_m: string, chapterId: number, _p: string, call: { onWaiting?: (ms: number) => void }) => {
        if (chapterId === 1) return downAfter5();
        await new Promise((r) => setTimeout(r, 40));
        skew += 60_000; // past the silence threshold, with the sibling's switch already tripped
        call.onWaiting?.(60_000);
        return invalidAfter80();
      };
      const { events } = await run('main', { phase0: [{ runStage1Chapter: waitsOnPrimary as never }, { runStage1Chapter: castOk }] });
      const waiting = events.find((e) => e.kind === 'log' && /no response from/.test(e.message ?? ''));
      expect(waiting?.message).toContain(PRIMARY);
      expect(waiting?.message).not.toContain(TARGET);
    } finally {
      clock.mockRestore();
    }
  }, 60_000);

  /* The per-chapter failure sites, each pinned on its own: a failure the fallback target served names the target. */
  it.each(['main', 'subset'] as const)('%s run: a phase-0 chapter failure the fallback target served names the target', async (kind) => {
    const targetInvalid = async (): Promise<never> => {
      throw new AnalyzerInvalidOutputError('ollama', 'qwen3.5:4b', 'characters', 'bad shape', 'json');
    };
    const { events } = await run(kind, { phase0: [{ runStage1Chapter: down }, { runStage1Chapter: targetInvalid }] });
    const message = failedFor(events, 1, 'cast')?.message;
    expect(message).toContain(TARGET);
    expect(message).not.toContain(PRIMARY);
  }, 60_000);

  it.each(['main', 'subset'] as const)('%s run: a phase-0 truncation names the stage-1 chunk budget', async (kind) => {
    const { events } = await run(kind, { phase0: [{ runStage1Chapter: down }, { runStage1Chapter: truncates as never }] });
    const message = failedFor(events, 1, 'cast')?.message;
    expect(message).toContain('Lower STAGE1_CHUNK_CHAR_BUDGET');
    expect(message).not.toContain('STAGE2_CHUNK_CHAR_BUDGET');
  }, 60_000);

  it('subset run: a phase-1 chapter failure the fallback target served names the target', async () => {
    const { events } = await run('subset');
    expect(failedFor(events, 1, 'attribution')?.message).toContain(`${TARGET} truncated`);
  }, 60_000);

  /* The announcement is claimed per switch key (#5626): two switches are two lines even when their reason text is
     identical. (The reverse, one switch's two reasons, is pinned in fallback.sticky.test.ts.) */
  it('main run: two Ollama models, one per phase, both in flight when the daemon dies, log the one switch once', async () => {
    const ollamaDownAfter = (ms: number) => () => after(ms, () => new AnalyzerUnreachableError('connect ECONNREFUSED', 'ollama'));
    const { announcements } = await run('main', {
      pipelined: true,
      who: [
        { engine: 'local', model: 'qwen3:8b', name: 'qwen3:8b' },
        { engine: 'local', model: 'qwen3:14b', name: 'qwen3:14b' },
      ],
      phase0: [{ runStage1Chapter: ((_m: string, chapterId: number) => (chapterId === 1 ? castOk() : ollamaDownAfter(400)())) as never }, { runStage1Chapter: castOk }],
      phase1: [{ runStage2Chapter: ollamaDownAfter(100) as never }, { runStage2Chapter: (() => after(700, () => new AnalyzerTruncatedError('ollama', 'length', 10))) as never }],
    });
    expect(announcements).toHaveLength(1);
  }, 60_000);

  it('main run: two endpoints sharing a saved name and model are two switches and are both logged', async () => {
    const { announcements } = await run('main', {
      pipelined: true,
      who: [ENDPOINT, { ...ENDPOINT, model: 'openai:lab2::qwen38' }],
    });
    expect(announcements).toHaveLength(2);
  }, 60_000);

  it.each(['main', 'subset'] as const)('%s run: the switch is logged once although both phases relabel', async (kind) => {
    const { announcements } = await run(kind);
    expect(announcements).toHaveLength(1);
  }, 60_000);
});
