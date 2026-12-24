/* Phase-event model propagation — regression for "phase events carry the
   resolved analyzer model id."

   The route already emits `model` on throttle events (plan-88 precedent).
   This suite pins the matching contract for plain `phase` events: every
   phase-0 event must carry `model === phase0ModelId` and every phase-1
   event must carry `model === phase1ModelId`.

   Uses the same spy-analyzer + stub-manuscript harness as
   analysis-pipelining.test.ts so no network / Ollama calls are made. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { buildNonStoryClassifier, buildStage1ChapterInbox, combineAnalysisEngines, contextWindowCastTrimmedWarningMessage, contextWindowTooSmallWarningMessage, tpmCastTrimmedWarningMessage, noteReasoningOverflow, runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';
import { ANALYSIS_CACHE_VERSION, clearAnalysisCache, saveAnalysisCache } from '../store/analysis-cache.js';
import type { Analyzer, AnalyzerSelection, StageCall } from '../analyzer/index.js';
import type { Stage1ChapterOutput, Stage1Output, Stage2ChapterOutput } from '../handoff/schemas.js';
import type { ChapterHint } from '../store/manuscripts.js';
import { putManuscript, removeManuscript } from '../store/manuscripts.js';
import { AnalysisAbortedError, AnalyzerReasoningOverflowError, GeminiContentBlockedError, AnalyzerUnreachableError } from '../analyzer/errors.js';
import { LocalUnreachableError } from '../analyzer/ollama.js';
import { FallbackAnalyzer, RunFallbackSwitch, fallbackSwitchKey, targetInputGuard } from '../analyzer/index.js';
import { USER_SETTINGS_PATH, _setUserSettingsCacheForTest, _resetUserSettingsCache } from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { estimateInputTokens } from '../analyzer/runner/prompt.js';
import { resolveCapacity } from '../analyzer/capacity.js';
import { resolveStage1ChunkCharBudget, trimStage1CastToFit, STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS } from '../analyzer/stage1-chunk.js';
import { buildSystemInstruction, loadSkill, estimateInputTokens as estimateStage1Tokens } from '../analyzer/gemini.js';
import { dedupSeriesPrior } from '../workspace/series-prior-dedup.js';
import { resolveStage2ChunkCharBudget } from '../analyzer/stage2-chunk.js';

/* The spy analyzers have no units method, so stage 2 runs full text. */
beforeEach(() => {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/* ── spy analyzer / selection helpers (mirrors analysis-pipelining.test.ts) */

function buildSpyPhase0Analyzer(): Analyzer {
  return {
    async runStage1(): Promise<Stage1Output> {
      throw new Error('runStage1 not used in this suite');
    },
    async runStage1Chapter(_manuscriptId: string, chapterId: number): Promise<Stage1ChapterOutput> {
      return {
        characters: [
          {
            id: 'narrator',
            name: 'Narrator',
            role: 'narrator',
            color: 'narrator',
            evidence: [
              { quote: 'lorem ipsum dolor sit amet' },
              { quote: 'lorem ipsum dolor sit amet' },
              { quote: 'lorem ipsum dolor sit amet' },
            ],
          },
          {
            id: `ch${chapterId}-char`,
            name: `Character_ch${chapterId}`,
            role: 'character',
            color: 'unset',
            evidence: [
              { quote: 'lorem ipsum dolor sit amet' },
              { quote: 'lorem ipsum dolor sit amet' },
              { quote: 'lorem ipsum dolor sit amet' },
            ],
          },
        ],
      };
    },
    async runStage2Chapter(): Promise<Stage2ChapterOutput> {
      throw new Error('Phase-0 analyzer does not run Phase-1 calls');
    },
    async runEmotionChapter() {
      throw new Error('Phase-0 analyzer does not run emotion calls');
    },
    async runScriptReviewChapter() {
      throw new Error('Phase-0 analyzer does not run script review calls');
    },
    async runStage3Chapter() {
      throw new Error('Phase-0 analyzer does not run instruct-annotation calls');
    },
    async runAttributionEscalation() {
      throw new Error('Phase-0 analyzer does not run escalation calls');
    },
  };
}

function buildSpyPhase1Analyzer(): Analyzer {
  return {
    async runStage1(): Promise<Stage1Output> {
      throw new Error('runStage1 not used in this suite');
    },
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      throw new Error('Phase-1 analyzer does not run Phase-0 calls');
    },
    async runStage2Chapter(
      _manuscriptId: string,
      chapterId: number,
      _prompt: string,
      _call: StageCall,
    ): Promise<Stage2ChapterOutput> {
      return {
        sentences: [
          {
            id: chapterId * 100 + 1,
            chapterId,
            characterId: 'narrator',
            text: 'Lorem ipsum.',
          },
        ],
      };
    },
    async runEmotionChapter() {
      throw new Error('Phase-1 analyzer does not run emotion calls');
    },
    async runScriptReviewChapter() {
      throw new Error('Phase-1 analyzer does not run script review calls');
    },
    async runStage3Chapter() {
      throw new Error('Phase-1 analyzer does not run instruct-annotation calls');
    },
    async runAttributionEscalation() {
      throw new Error('Phase-1 analyzer does not run escalation calls');
    },
  };
}

function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
  return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
}

function buildStubJob(manuscriptId: string): AnalysisJob {
  return {
    controller: new AbortController(),
    subscribers: new Set(),
    manuscriptId,
    kind: 'main',
    bookDir: null,
    engine: 'gemini',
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
  };
}

function buildStubChapters(count: number): ChapterHint[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    title: `Chapter ${i + 1}`,
    body: `Chapter ${i + 1} body. ` + 'lorem ipsum dolor sit amet '.repeat(50),
  }));
}

function registerStubManuscript(id: string, count: number): void {
  const chapterHints = buildStubChapters(count);
  putManuscript({
    manuscriptId: id,
    format: 'plaintext',
    title: `Stub ${id}`,
    wordCount: chapterHints.length * 100,
    byteSize: 100_000,
    uploadedAt: new Date().toISOString(),
    sourceText: chapterHints.map((c) => c.body).join('\n\n'),
    chapterHints,
  });
}

/* #5801 pass 3 — the series prior a book carries in comes from the library scan; a test hands it records. */
const { seriesScanRecords } = vi.hoisted(() => ({ seriesScanRecords: { value: [] as unknown[] } }));
vi.mock('../workspace/series-cast-scan.js', async () => {
  const actual = await vi.importActual<typeof import('../workspace/series-cast-scan.js')>('../workspace/series-cast-scan.js');
  return { ...actual, scanSeriesCharactersForBookId: vi.fn(async () => seriesScanRecords.value) };
});

/* #3084 wave 3d — the end-of-run Ollama evict is observed through this mock; detectOllamaDevice is
   called by any job whose selection is local. */
const { unloadResidentOllamaMock } = vi.hoisted(() => ({ unloadResidentOllamaMock: vi.fn(async () => {}) }));
vi.mock('./ollama-health.js', () => ({ detectOllamaDevice: vi.fn(async () => 'unknown'), unloadResidentOllama: unloadResidentOllamaMock }));
/* ── vi.mock for select-analyzer so the route picks our spy analyzers. ── */

/* #3141 step 4 — the route-level suite below also needs a Phase 0 override
   (so the POST route never constructs a real Ollama/Gemini analyzer) and a
   record of every call's opts, so a test can assert what the route parsed
   out of req.body without re-implementing the parsing itself. */
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1'; phaseModel?: string; model?: string; fallbackSwitch?: unknown }) => {
      const g = globalThis as Record<string, unknown>;
      (g.__phase_model_test_calls as unknown[] | undefined)?.push({ ...opts });
      /* #3084 wave 3d — builds the phase-1 selection from what the job passed, like the real selector. */
      if (opts.phase === 'phase1' && g.__phase_model_test_phase1_factory) {
        return (g.__phase_model_test_phase1_factory as (o: unknown) => unknown)(opts);
      }
      if (opts.phase === 'phase1' && g.__phase_model_test_phase1_selection) {
        return g.__phase_model_test_phase1_selection;
      }
      if (opts.phase === 'phase0' && g.__phase_model_test_phase0_selection) {
        return g.__phase_model_test_phase0_selection;
      }
      return actual.selectAnalyzerForPhase(
        opts as Parameters<typeof actual.selectAnalyzerForPhase>[0],
      );
    },
    isPerPhaseModelSelectionActive: (_hasPerRunPhasePick?: boolean) => {
      /* Always return false (sequential mode) — keeps Phase 1 simple and
         deterministic without needing to fiddle with lag semaphores. */
      return false;
    },
  };
});

function setPhase1Selection(sel: AnalyzerSelection): void {
  (globalThis as Record<string, unknown>).__phase_model_test_phase1_selection = sel;
}

function clearPhase1Selection(): void {
  delete (globalThis as Record<string, unknown>).__phase_model_test_phase1_selection;
  delete (globalThis as Record<string, unknown>).__phase_model_test_phase1_factory;
}

function setPhase1Factory(factory: (opts: { fallbackSwitch?: RunFallbackSwitch }) => AnalyzerSelection): void {
  (globalThis as Record<string, unknown>).__phase_model_test_phase1_factory = factory;
}

function setPhase0Selection(sel: AnalyzerSelection): void {
  (globalThis as Record<string, unknown>).__phase_model_test_phase0_selection = sel;
}

function clearPhase0Selection(): void {
  delete (globalThis as Record<string, unknown>).__phase_model_test_phase0_selection;
}

interface CapturedSelectorCall {
  phase: 'phase0' | 'phase1';
  phaseModel?: string;
  model?: string;
}

function startCapturingSelectorCalls(): CapturedSelectorCall[] {
  const calls: CapturedSelectorCall[] = [];
  (globalThis as Record<string, unknown>).__phase_model_test_calls = calls;
  return calls;
}

function stopCapturingSelectorCalls(): void {
  delete (globalThis as Record<string, unknown>).__phase_model_test_calls;
}

afterEach(() => {
  clearPhase1Selection();
  clearPhase0Selection();
  stopCapturingSelectorCalls();
});

/* ── captured-events helper ── */

interface CapturedEvent {
  kind: string;
  [k: string]: unknown;
}

function attachEventCapture(job: AnalysisJob): CapturedEvent[] {
  const events: CapturedEvent[] = [];
  const sub = {
    send: (payload: unknown) => {
      if (payload && typeof payload === 'object') {
        events.push(payload as CapturedEvent);
      }
    },
    res: { end: () => {} } as unknown as import('express').Response,
    keepAlive: setInterval(() => {}, 100_000) as NodeJS.Timeout,
  };
  /* Clear the keepAlive so the test process doesn't hang. */
  clearInterval(sub.keepAlive);
  job.subscribers.add(sub);
  return events;
}

/* ── Suite: phase events carry the resolved model id ─────────────────── */

describe('phase events carry the resolved model id', () => {
  it('phase-0 events have model===phase0ModelId; phase-1 events have model===phase1ModelId', async () => {
    const PHASE0_MODEL = 'gemma-phase0-test-model';
    const PHASE1_MODEL = 'gemini-phase1-test-model';

    const manuscriptId = `test-phase-model-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);

    /* Disable the stage-2 coverage guard (plan 181): stub responses are
         intentionally minimal and would fail coverage, tripling call counts.
         This is the same pattern as analysis-pipelining.test.ts. */
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';

    const phase0Analyzer = buildSpyPhase0Analyzer();
    const phase1Analyzer = buildSpyPhase1Analyzer();
    const phase0Selection = buildSelection(phase0Analyzer, PHASE0_MODEL);
    const phase1Selection = buildSelection(phase1Analyzer, PHASE1_MODEL);
    setPhase1Selection(phase1Selection);

    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);

    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      const phaseEvents = events.filter((e) => e.kind === 'phase') as Array<
        CapturedEvent & { phaseId: number; model?: string }
      >;

      /* Must have emitted at least one phase-0 and one phase-1 event. */
      const phase0Events = phaseEvents.filter((e) => e.phaseId === 0);
      const phase1Events = phaseEvents.filter((e) => e.phaseId === 1);
      expect(phase0Events.length).toBeGreaterThan(0);
      expect(phase1Events.length).toBeGreaterThan(0);

      /* Every phase-0 event must carry the resolved phase-0 model id. */
      for (const ev of phase0Events) {
        expect(ev.model, `phase-0 event missing model: ${JSON.stringify(ev)}`).toBe(PHASE0_MODEL);
      }

      /* Every phase-1 event must carry the resolved phase-1 model id. */
      for (const ev of phase1Events) {
        expect(ev.model, `phase-1 event missing model: ${JSON.stringify(ev)}`).toBe(PHASE1_MODEL);
      }
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);
});

/* ── Suite: a Gemini content-block fails fast with a terminal error ────── */

function buildContentBlockedPhase0Analyzer(model: string): Analyzer {
  return {
    ...buildSpyPhase0Analyzer(),
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      /* Deterministic, whole-book-fatal filter block — must NOT be swallowed
         into a per-chapter chapter-failed + empty roster (the "0%, no error"
         symptom). It must reach the route's terminal error handler. */
      throw new GeminiContentBlockedError(model, 'RECITATION');
    },
  };
}

describe('a Gemini content-block surfaces a terminal error', () => {
  it('phase-0 per-chapter content-block → terminal analyzer-content-blocked error, not a silent empty roster', async () => {
    const MODEL = 'gemini-3.1-flash-lite';
    const manuscriptId = `test-content-blocked-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';

    const phase0Selection = buildSelection(buildContentBlockedPhase0Analyzer(MODEL), MODEL);
    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);

    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      const errorEvent = events.find((e) => e.kind === 'error') as
        | (CapturedEvent & { code?: string; message?: string })
        | undefined;
      expect(errorEvent, 'a terminal error event must be emitted, not a silent all-chapters-failed run').toBeDefined();
      expect(errorEvent?.code).toBe('analyzer-content-blocked');
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);
});

/* ── Suite: the pill shows the EFFECTIVE model after a local→gemini fallback ── */

describe('phase events name the effective model after a silent local→gemini fallback (Bug 2)', () => {
  it('phase-0 events switch from the dead local primary to the Gemini fallback model', async () => {
    const LOCAL_MODEL = 'qwen-local-test';
    const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
    const manuscriptId = `test-fallback-model-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';

    /* Primary (local) is unreachable on every chapter; the Gemini fallback works.
       The FallbackAnalyzer must ANNOUNCE the switch (call.onFallback) so the route
       re-labels the pill — otherwise it keeps naming the local model that isn't
       running (the "wrong model in the pill" bug). */
    const primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new LocalUnreachableError('Ollama down');
      },
    };
    const selection: AnalyzerSelection = {
      analyzer: new FallbackAnalyzer(primary, buildSpyPhase0Analyzer()),
      engine: 'local',
      model: LOCAL_MODEL,
      fallbackModel: FALLBACK_MODEL,
      fallbackEngine: 'gemini',
    };
    /* phase-1 uses a plain working spy so the test never touches a real backend. */
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));

    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runMainAnalyzerJob(job, recordRef as never, selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      const phase0Models = (
        events.filter((e) => e.kind === 'phase' && e.phaseId === 0) as Array<
          CapturedEvent & { model?: string }
        >
      ).map((e) => e.model);
      expect(phase0Models, 'phase-0 events must name the effective Gemini fallback model').toContain(
        FALLBACK_MODEL,
      );
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);

  async function getManuscriptForTest(id: string) {
    return (await import('../store/manuscripts.js')).getManuscript(id) as never;
  }

  it('#3084 P30 — after a switch to a local target, phase-0 events name the Ollama model with engine local, not gemini', async () => {
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] }); // resolveCapacity({engine:'openai',...}) needs the endpoint saved
    const manuscriptId = `test-fallback-local-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    const selection: AnalyzerSelection = {
      analyzer: new FallbackAnalyzer(primary, buildSpyPhase0Analyzer()),
      engine: 'openai',
      model: 'openai:lab::qwen3-30b',
      fallbackModel: 'qwen3.5:4b', fallbackEngine: 'local',
    };
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const switched = (events as Array<CapturedEvent & { model?: string; engine?: string }>).filter((e) => e.kind === 'phase' && e.phaseId === 0 && e.model === 'qwen3.5:4b');
      expect(switched.length).toBeGreaterThan(0);
      expect(switched.every((e) => e.engine === undefined || e.engine === 'local')).toBe(true);
      expect(switched.some((e) => e.engine === 'local')).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('#3084 P30 — two chapters sized for a large-context endpoint, dispatched together (analyzer.ollama.concurrency 2), reach the Ollama target split to its stage-1 budget, and none above it', async () => {
    const big = analyzerEndpointSchema.parse({ id: 'big', name: 'Big', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 262144 });
    /* Explicit values, so the preconditions hold on any box: `analyzer.stage1.chunkCharBudget` has no registry `max`. */
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [big],
      configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768, 'analyzer.ollama.concurrency': 2 },
    });
    const tokens = (text: string) => estimateInputTokens('', [{ role: 'user', parts: [{ text }] }]);
    const localCapacity = resolveCapacity({ engine: 'local', model: 'qwen3.5:4b' });
    const localContext = localCapacity.contextTokens;
    const targetBudget = resolveStage1ChunkCharBudget(localCapacity, 'x', []); // 45,875 chars: 32,768 × 0.7 × 2, under the 200,000 ceiling
    const sentence = 'The lamp guttered and the room went quiet. ';
    /* About 1.6× the target's stage-1 budget: over that budget, under Ollama's raw context. */
    const body = sentence.repeat(2 * Math.floor((0.8 * targetBudget) / sentence.length));
    const endpointBudget = resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'openai', model: 'openai:big::qwen3-30b' }), body, []);
    /* Preconditions: the endpoint sizes each chapter as one chunk; that chunk is over the target's stage-1
       budget, but a raw-context check (estimateInputTokens ≤ contextTokens) would let it through unsplit. */
    expect(endpointBudget).toBeGreaterThanOrEqual(body.length);
    expect(body.length).toBeGreaterThan(targetBudget);
    expect(tokens(body)).toBeLessThan(localContext);

    const manuscriptId = `test-fallback-capacity-${Date.now()}`;
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Capacity', wordCount: 1, byteSize: body.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: body + body,
      chapterHints: [{ id: 1, title: 'One', body }, { id: 2, title: 'Two', body }] as unknown as ChapterHint[],
    });
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const primaryCalls: number[] = [];
    const targetCalls: Array<{ chapterId: number; bodyChars: number | undefined }> = [];
    /* Hold every primary call until both chapters have reached the primary, so both were sized for
       the endpoint before any switch lands (what two workers do in production). */
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const spy = buildSpyPhase0Analyzer();
    const primary: Analyzer = {
      ...spy,
      async runStage1Chapter(_m: string, chapterId: number): Promise<Stage1ChapterOutput> {
        primaryCalls.push(chapterId);
        if (new Set(primaryCalls).size === 2) openGate();
        await gate;
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    const target: Analyzer = {
      ...spy,
      async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
        targetCalls.push({ chapterId, bodyChars: call.inputBody?.length });
        return spy.runStage1Chapter(m, chapterId, p, call);
      },
    };
    const selection: AnalyzerSelection = {
      analyzer: new FallbackAnalyzer(primary, target, undefined, targetInputGuard({ engine: 'local', model: 'qwen3.5:4b' })),
      engine: 'openai',
      model: 'openai:big::qwen3-30b',
      fallbackModel: 'qwen3.5:4b', fallbackEngine: 'local',
    };
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, await getManuscriptForTest(manuscriptId), selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      /* Both chapters reached the primary, sized for the endpoint, before the switch. */
      expect(new Set(primaryCalls.slice(0, 2))).toEqual(new Set([1, 2]));
      /* Every chunk that reached the target carried its body (the main job's stage-1 call site sets
         StageCall.inputBody), and none was above the target's stage-1 budget. */
      expect(targetCalls.length).toBeGreaterThan(0);
      expect(targetCalls.every((c) => c.bodyChars !== undefined && c.bodyChars <= targetBudget)).toBe(true);
      /* Both in-flight chapters were split for the target. */
      expect(targetCalls.filter((c) => c.chapterId === 1).length).toBeGreaterThanOrEqual(2);
      expect(targetCalls.filter((c) => c.chapterId === 2).length).toBeGreaterThanOrEqual(2);
      expect(job.engine).toBe('local');
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('#3084 P30 — a chapter started after the switch is sized for the target by its chunk budget, with no pre-send check (concurrency 1)', async () => {
    const big = analyzerEndpointSchema.parse({ id: 'big', name: 'Big', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 262144 });
    /* Explicit values, so the preconditions hold on any box: `analyzer.stage1.chunkCharBudget` has no registry `max`. */
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [big],
      configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768, 'analyzer.ollama.concurrency': 1 },
    });
    const tokens = (text: string) => estimateInputTokens('', [{ role: 'user', parts: [{ text }] }]);
    const localContext = resolveCapacity({ engine: 'local', model: 'qwen3.5:4b' }).contextTokens;
    const sentence = 'The lamp guttered and the room went quiet. ';
    const paragraph = sentence.repeat(20);
    /* Paragraph-separated (unlike a single run-on string) so splitBodyIntoChunks — which only
       cuts on blank-line boundaries — can actually divide this body once it is over budget. */
    const body = Array.from({ length: Math.ceil(((localContext - 1_000) * 1.2 * 4) / paragraph.length) }, () => paragraph).join('\n\n');
    expect(resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'openai', model: 'openai:big::qwen3-30b' }), body, [])).toBeGreaterThanOrEqual(body.length);
    expect(tokens(body)).toBeGreaterThan(localContext);

    const manuscriptId = `test-fallback-capacity-later-${Date.now()}`;
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Capacity later', wordCount: 1, byteSize: body.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: body + body,
      chapterHints: [{ id: 1, title: 'One', body }, { id: 2, title: 'Two', body }] as unknown as ChapterHint[],
    });
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const targetCalls: Array<{ chapterId: number; tokens: number }> = [];
    const spy = buildSpyPhase0Analyzer();
    const primary: Analyzer = {
      ...spy,
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    const target: Analyzer = {
      ...spy,
      async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
        targetCalls.push({ chapterId, tokens: tokens(p) });
        return spy.runStage1Chapter(m, chapterId, p, call);
      },
    };
    /* No guard: chapter 1 reaches the target oversized (it was sized before the switch); chapter 2,
       started after it, must be sized for Ollama by the chunk budget alone. */
    const selection: AnalyzerSelection = { analyzer: new FallbackAnalyzer(primary, target), engine: 'openai', model: 'openai:big::qwen3-30b', fallbackModel: 'qwen3.5:4b', fallbackEngine: 'local' };
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, await getManuscriptForTest(manuscriptId), selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const chapter2 = targetCalls.filter((c) => c.chapterId === 2);
      expect(chapter2.length).toBeGreaterThanOrEqual(2);
      expect(chapter2.every((c) => c.tokens <= localContext)).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('#3084 wave 3d — a primary that recovers after the switch never receives a later chapter: it goes, sized for the target, to the target', async () => {
    const small = analyzerEndpointSchema.parse({ id: 'small', name: 'Small', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 8192 });
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [small],
      configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768, 'analyzer.ollama.concurrency': 1 },
    });
    const primaryBudget = resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'openai', model: 'openai:small::m' }), 'x', []);
    const targetBudget = resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: 'qwen3.5:4b' }), 'x', []);
    expect(targetBudget).toBeGreaterThan(primaryBudget);
    const paragraph = 'The lamp guttered and the room went quiet. '.repeat(20);
    /* Paragraph-separated so a chunker can divide it; over the primary's budget, under the target's. */
    const body = Array.from({ length: Math.ceil((1.6 * primaryBudget) / paragraph.length) }, () => paragraph).join('\n\n');
    expect(body.length).toBeGreaterThan(primaryBudget);
    expect(body.length).toBeLessThan(targetBudget);

    const manuscriptId = `test-fallback-sticky-${Date.now()}`;
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Sticky', wordCount: 1, byteSize: body.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: body + body,
      chapterHints: [{ id: 1, title: 'One', body }, { id: 2, title: 'Two', body }] as unknown as ChapterHint[],
    });
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const primaryCalls: Array<{ chapterId: number; bodyChars: number | undefined }> = [];
    const targetCalls: Array<{ chapterId: number; bodyChars: number | undefined }> = [];
    const spy = buildSpyPhase0Analyzer();
    /* A blip: the first call is unreachable, every later one would succeed (the primary recovered). */
    const primary: Analyzer = {
      ...spy,
      async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
        primaryCalls.push({ chapterId, bodyChars: call.inputBody?.length });
        if (primaryCalls.length === 1) throw new AnalyzerUnreachableError('connect ETIMEDOUT', 'openai');
        return spy.runStage1Chapter(m, chapterId, p, call);
      },
    };
    const target: Analyzer = {
      ...spy,
      async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
        targetCalls.push({ chapterId, bodyChars: call.inputBody?.length });
        return spy.runStage1Chapter(m, chapterId, p, call);
      },
    };
    const selection: AnalyzerSelection = { analyzer: new FallbackAnalyzer(primary, target), engine: 'openai', model: 'openai:small::m', fallbackModel: 'qwen3.5:4b', fallbackEngine: 'local' };
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, await getManuscriptForTest(manuscriptId), selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      /* Only the chunk that blipped ever went to the primary, and it fit the primary. */
      expect(primaryCalls.length).toBe(1);
      expect(primaryCalls[0].bodyChars!).toBeLessThanOrEqual(primaryBudget);
      /* Chapter 2 went whole (over the primary's budget) to the target, never to the primary. */
      expect(primaryCalls.some((c) => c.chapterId === 2)).toBe(false);
      expect(targetCalls.some((c) => c.chapterId === 2 && c.bodyChars! > primaryBudget && c.bodyChars! <= targetBudget)).toBe(true);
      expect(job.engine).toBe('local');
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('#3084 wave 3d review pass 2 — a phase-0 switch is the switch of the whole run: phase-1 calls go to the target, the recovered primary gets none, and the job names the engine serving', async () => {
    const manuscriptId = `test-fallback-run-sticky-${Date.now()}`;
    registerStubManuscript(manuscriptId, 3);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const phase0Primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new LocalUnreachableError('connect ECONNREFUSED');
      },
    };
    const phase1PrimaryCalls: number[] = [];
    const phase1TargetCalls: number[] = [];
    const p1 = buildSpyPhase1Analyzer();
    const phase1Primary: Analyzer = {
      ...p1,
      async runStage2Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage2ChapterOutput> {
        phase1PrimaryCalls.push(chapterId);
        return p1.runStage2Chapter(m, chapterId, p, call);
      },
    };
    const phase1Target: Analyzer = {
      ...p1,
      async runStage2Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage2ChapterOutput> {
        phase1TargetCalls.push(chapterId);
        return p1.runStage2Chapter(m, chapterId, p, call);
      },
    };
    const job = buildStubJob(manuscriptId);
    job.engine = 'local';
    job.fallbackSwitch = new RunFallbackSwitch();
    const phase0: AnalyzerSelection = {
      analyzer: new FallbackAnalyzer(phase0Primary, buildSpyPhase0Analyzer(), undefined, undefined, { switch: job.fallbackSwitch, key: fallbackSwitchKey({ engine: 'local', model: 'qwen3.5:4b' }) }),
      engine: 'local',
      model: 'qwen3.5:4b',
      fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini',
    };
    /* What the real selector does with the switch the job hands it. */
    setPhase1Factory((o) => ({
      analyzer: new FallbackAnalyzer(phase1Primary, phase1Target, undefined, undefined, { switch: o.fallbackSwitch ?? new RunFallbackSwitch(), key: fallbackSwitchKey({ engine: 'local', model: 'qwen3.5:9b' }) }),
      engine: 'local',
      model: 'qwen3.5:9b',
      fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini',
    }));
    const events = attachEventCapture(job);
    try {
      await runMainAnalyzerJob(job, await getManuscriptForTest(manuscriptId), phase0, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      expect(phase1PrimaryCalls).toEqual([]);
      expect(phase1TargetCalls.length).toBeGreaterThan(0);
      /* The cold-boot snapshot reads job.engine: it names who is serving. */
      expect(job.engine).toBe('gemini');
      const phase1Events = (events as Array<CapturedEvent & { model?: string; engine?: string }>).filter((e) => e.kind === 'phase' && e.phaseId === 1 && e.model);
      expect(phase1Events.some((e) => e.model === 'gemini-3.6-flash' && e.engine === 'gemini')).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('#3084 wave 3d — an Ollama primary that fell back to Gemini is still evicted when the run ends (job.engine no longer reads local)', async () => {
    const manuscriptId = `test-fallback-evict-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    unloadResidentOllamaMock.mockClear();
    const spy = buildSpyPhase0Analyzer();
    const primary: Analyzer = {
      ...spy,
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new LocalUnreachableError('connect ECONNREFUSED');
      },
    };
    const selection: AnalyzerSelection = { analyzer: new FallbackAnalyzer(primary, spy), engine: 'local', model: 'qwen3.5:4b', fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini' };
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    job.engine = 'local';
    try {
      await runMainAnalyzerJob(job, await getManuscriptForTest(manuscriptId), selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      expect(job.engine).toBe('gemini');
      await vi.waitFor(() => expect(unloadResidentOllamaMock).toHaveBeenCalledTimes(1));
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);
  it('#3084 P30 — after a phase-1 switch, phase-1 events carry the target engine', async () => {
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] }); // resolveCapacity({engine:'openai',...}) needs the endpoint saved
    const manuscriptId = `test-fallback-phase1-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const phase1Primary: Analyzer = {
      ...buildSpyPhase1Analyzer(),
      async runStage2Chapter(): Promise<Stage2ChapterOutput> {
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    setPhase1Selection({ analyzer: new FallbackAnalyzer(phase1Primary, buildSpyPhase1Analyzer()), engine: 'openai', model: 'openai:lab::qwen3-30b', fallbackModel: 'qwen3.5:4b', fallbackEngine: 'local' });
    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);
    try {
      await runMainAnalyzerJob(job, await getManuscriptForTest(manuscriptId), buildSelection(buildSpyPhase0Analyzer(), 'phase0-test-model'), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const switched = (events as Array<CapturedEvent & { model?: string; engine?: string }>).filter((e) => e.kind === 'phase' && e.phaseId === 1 && e.model === 'qwen3.5:4b');
      expect(switched.length).toBeGreaterThan(0);
      expect(switched.every((e) => e.engine === 'local')).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);
});

/* ── Suite: the route honours a per-run phase1Model from the request body
   (#3141 step 4) ──────────────────────────────────────────────────────── */

describe('POST /:id/analysis honours a per-run phase1Model (#3141 step 4)', () => {
  it('routes req.body.phase1Model into the Phase 1 selector as phaseModel, and never touches user-settings.json', async () => {
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const { analysisRouter } = await import('./analysis.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);

    const manuscriptId = `test-route-phase1model-${Date.now()}-${Math.random()}`;
    registerStubManuscript(manuscriptId, 1);

    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';

    setPhase0Selection(buildSelection(buildSpyPhase0Analyzer(), 'phase0-route-test-model'));
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-route-test-model'));
    const calls = startCapturingSelectorCalls();

    const settingsBefore = existsSync(USER_SETTINGS_PATH) ? readFileSync(USER_SETTINGS_PATH) : null;

    try {
      const res = await supertest(app)
        .post(`/api/manuscripts/${manuscriptId}/analysis`)
        .send({ fresh: true, phase1Model: 'route-test-phase1-override' })
        .buffer(true);
      expect(res.status).toBe(200);

      const phase0Call = calls.find((c) => c.phase === 'phase0');
      const phase1Call = calls.find((c) => c.phase === 'phase1');
      expect(phase0Call, 'route must call selectAnalyzerForPhase for phase0').toBeDefined();
      expect(phase0Call?.phaseModel, 'no phase0Model was sent, so opts.phaseModel must be undefined').toBeUndefined();
      expect(phase1Call, 'route must call selectAnalyzerForPhase for phase1').toBeDefined();
      expect(phase1Call?.phaseModel).toBe('route-test-phase1-override');
      /* #3084 wave 3d — both of the run's selections get the SAME switch, so a phase-0 fallback is the run's. */
      const switchOf = (c: unknown) => (c as { fallbackSwitch?: unknown }).fallbackSwitch;
      expect(switchOf(phase0Call)).toBeInstanceOf(RunFallbackSwitch);
      expect(switchOf(phase1Call)).toBe(switchOf(phase0Call));

      const settingsAfter = existsSync(USER_SETTINGS_PATH) ? readFileSync(USER_SETTINGS_PATH) : null;
      expect(
        settingsAfter,
        'a per-run phase1Model must never be written to user-settings.json',
      ).toEqual(settingsBefore);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);
});

/* ── Suite: the subset route shares one fallback switch across its two selections
   (#3084 wave 3d) ─────────────────────────────────────────────────────────── */

describe('POST /:id/analysis/chapters shares one fallback switch per run (#3084 wave 3d)', () => {
  it('hands phase 0 and phase 1 the same RunFallbackSwitch, and a second request a different one', async () => {
    const express = (await import('express')).default;
    const supertest = (await import('supertest')).default;
    const { analysisRouter } = await import('./analysis.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);

    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';

    setPhase0Selection(buildSelection(buildSpyPhase0Analyzer(), 'phase0-subset-route-model'));
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-subset-route-model'));
    const calls = startCapturingSelectorCalls();
    const switchOf = (c: unknown) => (c as { fallbackSwitch?: unknown }).fallbackSwitch;

    const ids = [1, 2].map((n) => `test-subset-route-switch-${n}-${Date.now()}-${Math.random()}`);
    for (const id of ids) registerStubManuscript(id, 1);

    try {
      for (const id of ids) {
        const res = await supertest(app).post(`/api/manuscripts/${id}/analysis/chapters`).send({ chapterIds: [1] }).buffer(true);
        expect(res.status).toBe(200);
      }

      const phase0Calls = calls.filter((c) => c.phase === 'phase0');
      const phase1Calls = calls.filter((c) => c.phase === 'phase1');
      expect(phase0Calls).toHaveLength(2);
      expect(phase1Calls).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        expect(switchOf(phase0Calls[i])).toBeInstanceOf(RunFallbackSwitch);
        expect(switchOf(phase1Calls[i])).toBe(switchOf(phase0Calls[i]));
      }
      expect(switchOf(phase0Calls[1])).not.toBe(switchOf(phase0Calls[0]));
    } finally {
      for (const id of ids) {
        removeManuscript(id);
        await clearAnalysisCache(id);
      }
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);
});

/* ── Suite: a reasoning overflow ends the run (#3084 P20) ─────────────── */

describe('a reasoning overflow ends the analysis run (#3084 P20)', () => {
  const MODEL = 'gemini-3.6-flash';
  const overflow = () => new AnalyzerReasoningOverflowError('gemini', MODEL, 8100);

  function overflowingPhase0Analyzer(): Analyzer {
    return {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        /* Same engine settings, same overflow on every chapter — must reach the
           terminal handler, not a per-chapter chapter-failed. */
        throw overflow();
      },
    };
  }

  function terminalError(events: CapturedEvent[]) {
    return events.find((e) => e.kind === 'error') as (CapturedEvent & { code?: string; message?: string }) | undefined;
  }

  it('stage 1 (Phase 0 cast detection, main route) → terminal analyzer-reasoning-overflow, not a per-chapter grind', async () => {
    const manuscriptId = `test-overflow-stage1-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);

    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runMainAnalyzerJob(job, recordRef as never, buildSelection(overflowingPhase0Analyzer(), MODEL), {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      const errorEvent = terminalError(events);
      expect(errorEvent?.code).toBe('analyzer-reasoning-overflow');
      /* The plan's own copies of these two cases (2026-09-11-…-w2.md
         P3765/P3807) assert the message names 'Gemini max output tokens', but
         the plan's userMessage copy (P4969) does not, and its taxonomy tests
         are explicit that the setting name lives in the remediation, not the
         userMessage (P3661 `expect(r.userMessage).not.toContain(…)`, P3663
         `expect(r.remediation).toContain(…)`). Assert the branch-only prose
         instead ("reasoning on <chapter>"): the static signature-row copy in
         failure-remediations.ts also says "spent its whole output budget
         reasoning" (without "on"), so only this phrase proves the classifier
         matched AnalyzerReasoningOverflowError rather than falling through to
         the signature row (mutation row 10). */
      expect(errorEvent?.message).toContain('spent its whole output budget reasoning on');
      expect(job.reasoningOverflowed).toBe(true); // P20: the first rethrow marks the job
      expect(job.controller.signal.aborted).toBe(true); // #3435 decision E: every ending aborts the job (N4 superseded)
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);

  it('stage 2 (Phase 1 attribution) → terminal analyzer-reasoning-overflow', async () => {
    const manuscriptId = `test-overflow-stage2-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    setPhase1Selection(
      buildSelection(
        {
          ...buildSpyPhase1Analyzer(),
          async runStage2Chapter(): Promise<Stage2ChapterOutput> {
            throw overflow();
          },
        },
        MODEL,
      ),
    );
    const job = buildStubJob(manuscriptId);
    const events = attachEventCapture(job);

    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runMainAnalyzerJob(job, recordRef as never, buildSelection(buildSpyPhase0Analyzer(), 'gemma-phase0-test-model'), {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      const errorEvent = terminalError(events);
      expect(errorEvent?.code).toBe('analyzer-reasoning-overflow');
      /* Same deviation, same reason as the stage-1 case above. */
      expect(errorEvent?.message).toContain('spent its whole output budget reasoning on');
      expect(job.reasoningOverflowed).toBe(true); // P20: the first rethrow marks the job
      expect(job.controller.signal.aborted).toBe(true); // #3435 decision E: every ending aborts the job (N4 superseded)
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
    }
  }, 60_000);

  it('stage 1 on the subset (Retry) route → terminal analyzer-reasoning-overflow', async () => {
    const manuscriptId = `test-overflow-subset-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    /* No cached stage 1, so the subset route runs Phase 0 (cast detection)
       through its own per-chapter catch (routes/analysis.ts:7194-7205). */
    await clearAnalysisCache(manuscriptId);
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
    const events = attachEventCapture(job);

    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript not found');

      await runSubsetAnalyzerJob(
        job,
        recordRef as never,
        buildSelection(overflowingPhase0Analyzer(), MODEL),
        buildSelection(buildSpyPhase1Analyzer(), 'gemini-phase1-test-model'),
        recordRef.chapterHints,
        false,
      );

      expect(terminalError(events)?.code).toBe('analyzer-reasoning-overflow');
      expect(job.reasoningOverflowed).toBe(true); // P20: the subset Phase-0 catch marks the job
      expect(job.controller.signal.aborted).toBe(true); // #3435 decision E: every ending aborts the job (N4 superseded)
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  }, 60_000);
});

/* ── Suite: "stop new spend" helpers (#3084 P20) ─────────────────────── */

describe('noteReasoningOverflow (#3084 P20)', () => {
  it('marks the job and empties the book escalation budget for a reasoning overflow only', () => {
    const job = buildStubJob('m-note-overflow');
    const budget = { remainingWindows: 600 };
    expect(noteReasoningOverflow(job, budget, new Error('503'), undefined, 0)).toBe(false);
    expect(job.reasoningOverflowed).toBeUndefined();
    expect(budget.remainingWindows).toBe(600);
    expect(noteReasoningOverflow(job, budget, new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100), undefined, 0)).toBe(true);
    expect(job.reasoningOverflowed).toBe(true);
    expect(budget.remainingWindows).toBe(0);
  });

  it('records the chapter it was told about (#3084 F7)', () => {
    const job = buildStubJob('m-note-overflow-chapter');
    const budget = { remainingWindows: 600 };
    noteReasoningOverflow(
      job,
      budget,
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100),
      { id: 4, title: 'The Long Night' },
      0,
    );
    expect(job.reasoningOverflowChapter).toEqual({ id: 4, title: 'The Long Night' });
  });

  it('records the phase it was told about, and keeps the FIRST overflow phase (#3435)', () => {
    const job = buildStubJob('m-note-overflow-phase');
    const budget = { remainingWindows: 600 };
    noteReasoningOverflow(job, budget, new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100), undefined, 1);
    noteReasoningOverflow(job, budget, new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 4200), undefined, 0);
    expect(job.reasoningOverflowPhase).toBe(1);
  });

  it('keeps the FIRST overflow chapter, like reasoningOverflowError, even when a later call names a different one', () => {
    const job = buildStubJob('m-note-overflow-first-wins');
    const budget = { remainingWindows: 600 };
    noteReasoningOverflow(
      job,
      budget,
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100),
      { id: 4, title: 'The Long Night' },
      0,
    );
    noteReasoningOverflow(
      job,
      budget,
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 4200),
      { id: 5, title: 'The Fen' },
      0,
    );
    expect(job.reasoningOverflowChapter).toEqual({ id: 4, title: 'The Long Night' });
  });

  it('leaves reasoningOverflowChapter undefined when no chapter is passed', () => {
    const job = buildStubJob('m-note-overflow-no-chapter');
    const budget = { remainingWindows: 600 };
    noteReasoningOverflow(job, budget, new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', undefined), undefined, 0);
    expect(job.reasoningOverflowChapter).toBeUndefined();
  });
});

describe('buildNonStoryClassifier — no non-story call after a reasoning overflow (#3084 P20)', () => {
  const chapter = (id: number) => ({ id, title: `Chapter ${id}`, body: 'An essay on the author.' });
  type NonStoryFn = NonNullable<Analyzer['runNonStoryClassification']>;
  const build = (job: AnalysisJob, budget: { remainingWindows: number }, run: ReturnType<typeof vi.fn>) =>
    buildNonStoryClassifier({
      job,
      structureBudget: budget,
      analyzer: { ...buildSpyPhase1Analyzer(), runNonStoryClassification: run as unknown as NonStoryFn },
      manuscriptId: job.manuscriptId,
      bookTitle: null,
      bookLanguage: 'en',
    })!;

  it('a classification call that overflows marks the job, reads as story, and no later chapter is classified', async () => {
    const run = vi.fn(async () => {
      throw new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100);
    });
    const job = buildStubJob('m-nonstory-overflow');
    const budget = { remainingWindows: 600 };
    const classify = build(job, budget, run);
    await expect(classify(chapter(1))).resolves.toBe(false);
    await expect(classify(chapter(2))).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(job.reasoningOverflowed).toBe(true);
    expect(budget.remainingWindows).toBe(0);
    // #3084 F7 — the classifier knows which chapter it was calling for (chapter 1's run).
    expect(job.reasoningOverflowChapter).toEqual({ id: 1, title: 'Chapter 1' });
  });

  it('a job already marked by an overflow elsewhere makes no classification call', async () => {
    const run = vi.fn(async () => ({ nonStory: true }));
    const job: AnalysisJob = { ...buildStubJob('m-nonstory-marked'), reasoningOverflowed: true };
    await expect(build(job, { remainingWindows: 0 }, run)(chapter(1))).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('with no overflow it classifies each chapter, and any other failure still reads as story (unchanged behaviour)', async () => {
    const run = vi.fn().mockResolvedValueOnce({ nonStory: true }).mockRejectedValueOnce(new Error('503'));
    const job = buildStubJob('m-nonstory-plain');
    const classify = build(job, { remainingWindows: 600 }, run);
    await expect(classify(chapter(1))).resolves.toBe(true);
    await expect(classify(chapter(2))).resolves.toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
    expect(job.reasoningOverflowed).toBeUndefined();
  });

  it('#3084 wave 3d — the classification call announces a fallback switch through the caller\'s onFallback, so it is never silent', async () => {
    const onFallback = vi.fn();
    const run = vi.fn(async (_m: string, _c: number, _p: string, call: StageCall) => {
      call.onFallback?.({ reason: 'Ollama unreachable (qwen3.5:4b) — switched to Gemini (gemini-3.6-flash)' });
      return { nonStory: false };
    });
    const job = buildStubJob('m-nonstory-fallback');
    const classify = buildNonStoryClassifier({
      job,
      structureBudget: { remainingWindows: 600 },
      analyzer: { ...buildSpyPhase1Analyzer(), runNonStoryClassification: run as unknown as NonNullable<Analyzer['runNonStoryClassification']> },
      manuscriptId: job.manuscriptId,
      bookTitle: null,
      bookLanguage: 'en',
      onFallback,
    })!;
    await classify(chapter(1));
    expect(onFallback).toHaveBeenCalledWith({ reason: 'Ollama unreachable (qwen3.5:4b) — switched to Gemini (gemini-3.6-flash)' });
  });
  it('an abort still propagates', async () => {
    const run = vi.fn(async () => {
      throw new AnalysisAbortedError('paused');
    });
    await expect(build(buildStubJob('m-nonstory-abort'), { remainingWindows: 600 }, run)(chapter(1))).rejects.toBeInstanceOf(
      AnalysisAbortedError,
    );
  });

  it('is undefined for an analyzer with no non-story classification', () => {
    expect(
      buildNonStoryClassifier({
        job: buildStubJob('m-nonstory-none'),
        structureBudget: { remainingWindows: 600 },
        analyzer: buildSpyPhase1Analyzer(),
        manuscriptId: 'm-nonstory-none',
        bookTitle: null,
        bookLanguage: 'en',
      }),
    ).toBeUndefined();
  });
});

/* #3084 wave 3d review pass 2 (D) — the JOBS' wiring of the fixes above: removing `onFallback` from a job's
   buildNonStoryClassifier call, or the subset job's `job.ollamaServed = true`, left the suite green. These drive
   the real jobs (not buildNonStoryClassifier with a handler of the test's own). */
describe('the main and subset jobs wire the sticky-fallback fixes (#3084 wave 3d)', () => {
  /* The stage-1 spy names `ch1-char` / `ch2-char`; one line from `ch1-char` in chapter 1 (a front-region
     chapter whose body never names it) makes it a Signal-2 candidate, so the job consults the classifier. */
  const phase1WithOneLine: Analyzer = {
    ...buildSpyPhase1Analyzer(),
    async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
      return {
        sentences: [{ id: chapterId * 100 + 1, chapterId, characterId: chapterId === 1 ? 'ch1-char' : 'narrator', text: chapterId === 1 ? '"Hello," he said.' : 'Lorem ipsum.' }],
      };
    },
  };

  /* The subset route reaches the third-party guard only for a book whose stage 1 is already cached
     (without it, it ends at resume_required after Phase 0). */
  async function seedCachedStage1(manuscriptId: string): Promise<void> {
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION, // #4031: an unversioned cache is legacy, which the subset job refuses
      chapters: {},
      stage1: {
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          { id: 'ch1-char', name: 'Character_ch1', role: 'character', color: 'unset', evidence: [{ quote: 'lorem ipsum dolor sit amet' }, { quote: 'lorem ipsum dolor sit amet' }, { quote: 'lorem ipsum dolor sit amet' }] },
        ],
        chapters: [{ id: 1, title: 'Chapter 1' }, { id: 2, title: 'Chapter 2' }],
      },
    } as never);
  }

  /* Stage 1 and the rest work on the primary; only the non-story check finds it unreachable. */
  function nonStoryBlip(): { selection: AnalyzerSelection; primaryNonStoryCalls: () => number } {
    let primaryCalls = 0;
    const primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runNonStoryClassification() {
        primaryCalls += 1;
        throw new LocalUnreachableError('connect ECONNREFUSED');
      },
    };
    const target: Analyzer = { ...buildSpyPhase0Analyzer(), async runNonStoryClassification() { return { nonStory: false }; } };
    return {
      selection: { analyzer: new FallbackAnalyzer(primary, target), engine: 'local', model: 'qwen3.5:4b', fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini' },
      primaryNonStoryCalls: () => primaryCalls,
    };
  }

  it('main: a switch made by the non-story check relabels the job (job.engine) and marks the target', async () => {
    const manuscriptId = `test-nonstory-fallback-main-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const { selection, primaryNonStoryCalls } = nonStoryBlip();
    setPhase1Selection(buildSelection(phase1WithOneLine, 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    job.engine = 'local';
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      expect(primaryNonStoryCalls(), 'precondition: the job consulted the non-story classifier').toBe(1);
      expect(job.engine).toBe('gemini');
      expect(job.fallbackMarked?.has('gemini-3.6-flash')).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('subset: a switch made by the non-story check relabels the job (job.engine) and marks the target', async () => {
    const manuscriptId = `test-nonstory-fallback-subset-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    await seedCachedStage1(manuscriptId);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const { selection, primaryNonStoryCalls } = nonStoryBlip();
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
    job.engine = 'local';
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId) as never as { chapterHints: ChapterHint[] };
      await runSubsetAnalyzerJob(job, recordRef as never, selection, buildSelection(phase1WithOneLine, 'phase1-test-model'), recordRef.chapterHints as never, true);
      expect(primaryNonStoryCalls(), 'precondition: the job consulted the non-story classifier').toBe(1);
      expect(job.engine).toBe('gemini');
      expect(job.fallbackMarked?.has('gemini-3.6-flash')).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('subset: an Ollama primary that fell back to Gemini is still evicted when the run ends (job.ollamaServed)', async () => {
    const manuscriptId = `test-subset-evict-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    await seedCachedStage1(manuscriptId);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    unloadResidentOllamaMock.mockClear();
    const p1 = buildSpyPhase1Analyzer();
    const phase1Primary: Analyzer = {
      ...p1,
      async runStage2Chapter(): Promise<Stage2ChapterOutput> {
        throw new LocalUnreachableError('connect ECONNREFUSED');
      },
    };
    const phase1Selection: AnalyzerSelection = { analyzer: new FallbackAnalyzer(phase1Primary, p1), engine: 'local', model: 'qwen3.5:4b', fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini' };
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
    job.engine = 'local';
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId) as never as { chapterHints: ChapterHint[] };
      await runSubsetAnalyzerJob(job, recordRef as never, buildSelection(buildSpyPhase0Analyzer(), 'phase0-test-model'), phase1Selection, recordRef.chapterHints as never, true);
      expect(job.engine, 'precondition: the job relabelled to the target').toBe('gemini');
      await vi.waitFor(() => expect(unloadResidentOllamaMock).toHaveBeenCalledTimes(1));
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);
  /* #3084 wave 3d review pass 3 (G) — job.engine names who holds a card across BOTH phases
     (Ollama > endpoint > Gemini), the rule the frontend snapshot uses. A phase-0 switch must not
     relabel the job to the target while phase 1 still runs on a healthy, different primary. */
  describe('job.engine across split primaries', () => {
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
    type Primary = 'local' | 'openai';
    const modelOf = (e: Primary): string => (e === 'local' ? 'qwen3.5:4b' : ENDPOINT_MODEL);
    function downPhase0(e: Primary): AnalyzerSelection {
      const err = e === 'local' ? new LocalUnreachableError('connect ECONNREFUSED') : new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      const primary: Analyzer = {
        ...buildSpyPhase0Analyzer(),
        async runNonStoryClassification() {
          throw err;
        },
      };
      const target: Analyzer = { ...buildSpyPhase0Analyzer(), async runNonStoryClassification() { return { nonStory: false }; } };
      return { analyzer: new FallbackAnalyzer(primary, target), engine: e, model: modelOf(e), fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini' };
    }
    function healthyPhase1(e: Primary): AnalyzerSelection {
      return { analyzer: new FallbackAnalyzer(phase1WithOneLine, phase1WithOneLine), engine: e, model: modelOf(e) === 'qwen3.5:4b' ? 'qwen3.5:9b' : ENDPOINT_MODEL, fallbackModel: 'gemini-3.6-flash', fallbackEngine: 'gemini' };
    }
    const shapes: Array<[Primary, Primary, 'local' | 'openai']> = [
      ['openai', 'local', 'local'],
      ['local', 'openai', 'openai'],
    ];
    for (const [p0, p1, expected] of shapes) {
      it(`main: phase 0 on ${p0} (down, switched to Gemini) + phase 1 on a healthy ${p1} reads ${expected}`, async () => {
        _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
        const manuscriptId = `test-engine-split-main-${p0}-${Date.now()}`;
        registerStubManuscript(manuscriptId, 2);
        const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
        process.env.STAGE2_COVERAGE_RETRIES = '0';
        setPhase1Selection(healthyPhase1(p1));
        const job = buildStubJob(manuscriptId);
        job.engine = p0;
        try {
          const { getManuscript } = await import('../store/manuscripts.js');
          await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, downPhase0(p0), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
          expect(job.fallbackMarked?.has('gemini-3.6-flash'), 'precondition: phase 0 switched').toBe(true);
          expect(job.engine).toBe(expected);
        } finally {
          removeManuscript(manuscriptId);
          await clearAnalysisCache(manuscriptId);
          process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
          _resetUserSettingsCache();
        }
      }, 60_000);

      it(`subset: phase 0 on ${p0} (down, switched to Gemini) + phase 1 on a healthy ${p1} reads ${expected}`, async () => {
        _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
        const manuscriptId = `test-engine-split-subset-${p0}-${Date.now()}`;
        registerStubManuscript(manuscriptId, 2);
        await seedCachedStage1(manuscriptId);
        const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
        process.env.STAGE2_COVERAGE_RETRIES = '0';
        const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
        job.engine = p0;
        try {
          const { getManuscript } = await import('../store/manuscripts.js');
          const recordRef = getManuscript(manuscriptId) as never as { chapterHints: ChapterHint[] };
          await runSubsetAnalyzerJob(job, recordRef as never, downPhase0(p0), healthyPhase1(p1), recordRef.chapterHints as never, true);
          expect(job.fallbackMarked?.has('gemini-3.6-flash'), 'precondition: phase 0 switched').toBe(true);
          expect(job.engine).toBe(expected);
        } finally {
          removeManuscript(manuscriptId);
          await clearAnalysisCache(manuscriptId);
          process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
          _resetUserSettingsCache();
        }
      }, 60_000);
    }
  });
});

/* #3084 wave 3d review pass 4 (K) — a fallback target's engine is the one the selection built it with
   (`fallbackEngine`), never inferred from its model id: a tagless Ollama model ("llama3", the
   analyzer.ollama.model knob is a free string) reads as Gemini to the id rule. */
describe('a tagless Ollama fallback target is Ollama (#3084 wave 3d review pass 4, K)', () => {
  const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
  const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
  const phase1WithOneLine: Analyzer = {
    ...buildSpyPhase1Analyzer(),
    async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
      return {
        sentences: [{ id: chapterId * 100 + 1, chapterId, characterId: chapterId === 1 ? 'ch1-char' : 'narrator', text: chapterId === 1 ? '"Hello," he said.' : 'Lorem ipsum.' }],
      };
    },
  };
  /* The endpoint primary works for stage 1 and the rest; only the non-story check finds it down. */
  function endpointDownTaglessLocal(): AnalyzerSelection {
    const primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runNonStoryClassification() {
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    const target: Analyzer = { ...buildSpyPhase0Analyzer(), async runNonStoryClassification() { return { nonStory: false }; } };
    return { analyzer: new FallbackAnalyzer(primary, target), engine: 'openai', model: ENDPOINT_MODEL, fallbackModel: 'llama3', fallbackEngine: 'local' };
  }
  async function seedCachedStage1(manuscriptId: string): Promise<void> {
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION, // #4031: an unversioned cache is legacy, which the subset job refuses
      chapters: {},
      stage1: {
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          { id: 'ch1-char', name: 'Character_ch1', role: 'character', color: 'unset', evidence: [{ quote: 'lorem ipsum dolor sit amet' }, { quote: 'lorem ipsum dolor sit amet' }, { quote: 'lorem ipsum dolor sit amet' }] },
        ],
        chapters: [{ id: 1, title: 'Chapter 1' }, { id: 2, title: 'Chapter 2' }],
      },
    } as never);
  }

  it('main: job.engine reads local after the switch, and the end-of-run Ollama evict happens', async () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
    const manuscriptId = `test-tagless-local-main-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    unloadResidentOllamaMock.mockClear();
    setPhase1Selection(buildSelection(phase1WithOneLine, 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    job.engine = 'openai';
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, endpointDownTaglessLocal(), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      expect(job.fallbackMarked?.has('llama3'), 'precondition: the run switched to the target').toBe(true);
      expect(job.engine).toBe('local');
      await vi.waitFor(() => expect(unloadResidentOllamaMock).toHaveBeenCalledTimes(1));
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);

  it('subset: job.engine reads local after the switch, and the end-of-run Ollama evict happens', async () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
    const manuscriptId = `test-tagless-local-subset-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    await seedCachedStage1(manuscriptId);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    unloadResidentOllamaMock.mockClear();
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
    job.engine = 'openai';
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      const recordRef = getManuscript(manuscriptId) as never as { chapterHints: ChapterHint[] };
      await runSubsetAnalyzerJob(job, recordRef as never, endpointDownTaglessLocal(), buildSelection(phase1WithOneLine, 'phase1-test-model'), recordRef.chapterHints as never, true);
      expect(job.fallbackMarked?.has('llama3'), 'precondition: the run switched to the target').toBe(true);
      expect(job.engine).toBe('local');
      await vi.waitFor(() => expect(unloadResidentOllamaMock).toHaveBeenCalledTimes(1));
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);
});

/* #3084 wave 3d review pass 4 (J) — the frontend's live snapshot learns of a fallback switch from the
   phase events: once a switch has happened they carry the run's combined engine (`analysisEngine`, the
   same value job.engine holds) and the card an endpoint target holds (`analysisGpu`). */
describe('phase events name the run engine and card after a fallback switch (#3084 wave 3d review pass 4, J)', () => {
  const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://192.168.1.50:8080/v1', gpu: 'none', contextTokens: 32768 });
  const spare = analyzerEndpointSchema.parse({ id: 'spare', name: 'Spare', baseUrl: 'http://127.0.0.1:8081/v1', gpu: 'cuda:0', contextTokens: 32768 });
  type RunPhaseEvent = CapturedEvent & { analysisEngine?: string; analysisGpu?: string };

  async function runWithEndpointDown(target: Pick<AnalyzerSelection, 'fallbackModel' | 'fallbackEngine'>): Promise<RunPhaseEvent[]> {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab, spare] });
    const manuscriptId = `test-run-engine-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    const selection: AnalyzerSelection = { analyzer: new FallbackAnalyzer(primary, buildSpyPhase0Analyzer()), engine: 'openai', model: 'openai:lab::m', ...target };
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    job.engine = 'openai';
    const events = attachEventCapture(job);
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      return events.filter((e) => e.kind === 'phase') as RunPhaseEvent[];
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }

  it('a switch to a tagless Ollama target stamps analysisEngine local on the events that follow it', async () => {
    const phases = await runWithEndpointDown({ fallbackModel: 'llama3', fallbackEngine: 'local' });
    const switched = phases.filter((e) => e.model === 'llama3');
    expect(switched.length).toBeGreaterThan(0);
    expect(switched.every((e) => e.analysisEngine === 'local')).toBe(true);
    /* An Ollama target holds no endpoint card. */
    expect(phases.some((e) => e.analysisGpu !== undefined)).toBe(false);
    /* Nothing before the switch claims a run engine. */
    expect(phases[0].analysisEngine).toBeUndefined();
  }, 60_000);

  it('a switch to an endpoint on a card stamps that card, with analysisEngine openai', async () => {
    const phases = await runWithEndpointDown({ fallbackModel: 'openai:spare::m', fallbackEngine: 'openai' });
    const switched = phases.filter((e) => e.model === 'openai:spare::m');
    expect(switched.length).toBeGreaterThan(0);
    expect(switched.every((e) => e.analysisEngine === 'openai' && e.analysisGpu === 'cuda:0')).toBe(true);
  }, 60_000);

  /* Review pass 5 (N) — the contract the client relies on in a mixed split: the stamp names the
     switched-to targets' card ONLY. Phase 1 stays on its own healthy endpoint primary (cuda:1), which the
     stamp does not mention, so the frontend must combine it with the card the snapshot already holds
     (analysis-slice applyAnalysisSnapshotTick) rather than take the stamp as-is. */
  it('mixed split: phase 0 switches to an off-card target while phase 1 stays on a card; the stamp carries the target card only', async () => {
    const heldByPhase1 = analyzerEndpointSchema.parse({ id: 'held', name: 'Held', baseUrl: 'http://127.0.0.1:8082/v1', gpu: 'cuda:1', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab, spare, heldByPhase1] });
    const manuscriptId = `test-run-engine-mixed-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const primary: Analyzer = {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(): Promise<Stage1ChapterOutput> {
        throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
      },
    };
    const phase0: AnalyzerSelection = { analyzer: new FallbackAnalyzer(primary, buildSpyPhase0Analyzer()), engine: 'openai', model: 'openai:spare::m', fallbackModel: 'openai:lab::m', fallbackEngine: 'openai' };
    setPhase1Selection({ analyzer: buildSpyPhase1Analyzer(), engine: 'openai', model: 'openai:held::m', fallbackModel: null, fallbackEngine: null });
    const job = buildStubJob(manuscriptId);
    job.engine = 'openai';
    const events = attachEventCapture(job);
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, phase0, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      expect(job.fallbackMarked?.has('openai:lab::m'), 'precondition: phase 0 switched').toBe(true);
      const stamped = (events.filter((e) => e.kind === 'phase') as RunPhaseEvent[]).filter((e) => e.analysisEngine !== undefined);
      expect(stamped.length).toBeGreaterThan(0);
      expect(stamped.every((e) => e.analysisEngine === 'openai' && e.analysisGpu === 'none')).toBe(true);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }, 60_000);
});

/* #3084 wave 3d review pass 4 (L) — job.engine names who holds a card across BOTH phases, and every
   place the jobs record or relabel a phase must keep that true. The pass-3 tests tripped only at the
   non-story check; these drive the other sites, in the main job and the subset job alike: the stage-1
   switch (phase 0), the stage-2 switch (phase 1), and the two initial records (no switch at all). */
describe('job.engine at every relabel and record site (#3084 wave 3d review pass 4, L)', () => {
  const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
  const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
  const down = () => new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');

  const healthy0 = (engine: 'local' | 'gemini'): AnalyzerSelection =>
    ({ analyzer: buildSpyPhase0Analyzer(), engine, model: engine === 'local' ? 'qwen3.5:4b' : 'gemini-3.6-flash', fallbackModel: null, fallbackEngine: null });
  const healthy1 = (engine: 'local' | 'gemini'): AnalyzerSelection =>
    ({ analyzer: buildSpyPhase1Analyzer(), engine, model: engine === 'local' ? 'qwen3.5:9b' : 'gemini-3.6-flash', fallbackModel: null, fallbackEngine: null });
  /* An endpoint primary that is down at its first stage-1 call; the Gemini target works. */
  const endpointDownAtStage1 = (target: { model: string; engine: 'local' | 'gemini' } = { model: 'gemini-3.6-flash', engine: 'gemini' }): AnalyzerSelection => {
    const primary: Analyzer = { ...buildSpyPhase0Analyzer(), async runStage1Chapter(): Promise<Stage1ChapterOutput> { throw down(); } };
    return { analyzer: new FallbackAnalyzer(primary, buildSpyPhase0Analyzer()), engine: 'openai', model: ENDPOINT_MODEL, fallbackModel: target.model, fallbackEngine: target.engine };
  };
  /* An endpoint primary that is down at its first stage-2 call; the Gemini target works. */
  const endpointDownAtStage2 = (target: { model: string; engine: 'local' | 'gemini' } = { model: 'gemini-3.6-flash', engine: 'gemini' }): AnalyzerSelection => {
    const primary: Analyzer = { ...buildSpyPhase1Analyzer(), async runStage2Chapter(): Promise<Stage2ChapterOutput> { throw down(); } };
    return { analyzer: new FallbackAnalyzer(primary, buildSpyPhase1Analyzer()), engine: 'openai', model: ENDPOINT_MODEL, fallbackModel: target.model, fallbackEngine: target.engine };
  };
  /* Review pass 5 (P) — a TAGLESS Ollama target: its model id reads as Gemini, so a site that infers
     the engine from the id (instead of taking the target analyzer's own) mislabels the run. */
  const TAGLESS_LOCAL = { model: 'llama3', engine: 'local' } as const;

  async function seedCachedStage1(manuscriptId: string): Promise<void> {
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION, // #4031: an unversioned cache is legacy, which the subset job refuses
      chapters: {},
      stage1: {
        characters: [
          { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
          { id: 'ch1-char', name: 'Character_ch1', role: 'character', color: 'unset', evidence: [{ quote: 'lorem ipsum dolor sit amet' }, { quote: 'lorem ipsum dolor sit amet' }, { quote: 'lorem ipsum dolor sit amet' }] },
        ],
        chapters: [{ id: 1, title: 'Chapter 1' }, { id: 2, title: 'Chapter 2' }],
      },
    } as never);
  }

  /* Runs the job to its end and returns job.engine; the initial value is the one that would be
     right if nothing recorded or relabelled anything ('gemini' is never the expected answer here). */
  async function engineAfter(kind: 'main' | 'subset', phase0: AnalyzerSelection, phase1: AnalyzerSelection): Promise<AnalysisJob> {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
    const manuscriptId = `test-engine-sites-${kind}-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    if (kind === 'subset') await seedCachedStage1(manuscriptId);
    const origCovRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    const job = kind === 'main' ? buildStubJob(manuscriptId) : ({ ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob);
    try {
      const { getManuscript } = await import('../store/manuscripts.js');
      if (kind === 'main') {
        setPhase1Selection(phase1);
        await runMainAnalyzerJob(job, getManuscript(manuscriptId) as never, phase0, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      } else {
        const recordRef = getManuscript(manuscriptId) as never as { chapterHints: ChapterHint[] };
        await runSubsetAnalyzerJob(job, recordRef as never, phase0, phase1, recordRef.chapterHints as never, true);
      }
      return job;
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = origCovRetries;
      _resetUserSettingsCache();
    }
  }

  for (const kind of ['main', 'subset'] as const) {
    it(`${kind}: phase 0 on a healthy Ollama + phase 1 on an endpoint that is down at stage 2 (switched to Gemini) reads local`, async () => {
      const job = await engineAfter(kind, healthy0('local'), endpointDownAtStage2());
      expect(job.fallbackMarked?.has('gemini-3.6-flash'), 'precondition: phase 1 switched').toBe(true);
      expect(job.engine).toBe('local');
    }, 60_000);

    it(`${kind}: phase 0 on an endpoint that is down at stage 1 (switched to Gemini) + phase 1 on a healthy Ollama reads local`, async () => {
      const job = await engineAfter(kind, endpointDownAtStage1(), healthy1('local'));
      expect(job.fallbackMarked?.has('gemini-3.6-flash'), 'precondition: phase 0 switched').toBe(true);
      expect(job.engine).toBe('local');
    }, 60_000);

    it(`${kind}: a tagless Ollama target at stage 1 (phase 0) labels the run local, not Gemini`, async () => {
      const job = await engineAfter(kind, endpointDownAtStage1(TAGLESS_LOCAL), healthy1('gemini'));
      expect(job.fallbackMarked?.has('llama3'), 'precondition: phase 0 switched to the target').toBe(true);
      expect(job.phaseEngines?.[0]).toBe('local');
      expect(job.engine).toBe('local');
    }, 60_000);

    it(`${kind}: a tagless Ollama target at stage 2 (phase 1) labels the run local, not Gemini`, async () => {
      const job = await engineAfter(kind, healthy0('gemini'), endpointDownAtStage2(TAGLESS_LOCAL));
      expect(job.fallbackMarked?.has('llama3'), 'precondition: phase 1 switched to the target').toBe(true);
      expect(job.phaseEngines?.[1]).toBe('local');
      expect(job.engine).toBe('local');
    }, 60_000);

    it(`${kind}: Ollama in phase 0 and Gemini in phase 1, no switch at all, reads local`, async () => {
      const job = await engineAfter(kind, healthy0('local'), healthy1('gemini'));
      expect(job.fallbackMarked?.size ?? 0, 'precondition: nothing switched').toBe(0);
      expect(job.engine).toBe('local');
    }, 60_000);

    it(`${kind}: Gemini in phase 0 and Ollama in phase 1, no switch at all, reads local`, async () => {
      const job = await engineAfter(kind, healthy0('gemini'), healthy1('local'));
      expect(job.fallbackMarked?.size ?? 0, 'precondition: nothing switched').toBe(0);
      expect(job.engine).toBe('local');
    }, 60_000);
  }
});

describe('combineAnalysisEngines (#3084 wave 3d review pass 4, L)', () => {
  it.each([
    [['local', 'openai'], 'local'],
    [['openai', 'local'], 'local'],
    [['local', 'gemini'], 'local'],
    [['openai', 'gemini'], 'openai'],
    [['gemini', 'openai'], 'openai'],
    [['gemini', 'gemini'], 'gemini'],
    [['openai', 'openai'], 'openai'],
    [['openai', undefined], 'openai'],
    [[undefined, 'gemini'], 'gemini'],
    [[undefined, undefined], 'gemini'],
  ] as const)('%j reads %s (Ollama over an endpoint over Gemini; absent entries skipped)', (engines, expected) => {
    expect(combineAnalysisEngines([...engines])).toBe(expected);
  });
});

/* #5801 step 4 — the served context is learned BEFORE the first stage-1 section of a run is sized. The spy
   analyzer is a local gemma2:2b whose /api/show (mocked) answers 8192, or fails. */
describe('the first stage-1 section is sized from the served window (#5801)', () => {
  const MODEL = 'gemma2:2b';
  const paragraph = 'The lamp guttered and the room went quiet. '.repeat(20);
  const body = Array.from({ length: 80 }, () => paragraph).join('\n\n'); // ~70k chars: splits at either budget
  const stage1Bodies: number[] = [];
  const localSelection = (): AnalyzerSelection => ({
    analyzer: {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
        stage1Bodies.push(call.inputBody?.length ?? -1);
        return buildSpyPhase0Analyzer().runStage1Chapter(m, chapterId, p, call);
      },
    },
    engine: 'local',
    model: MODEL,
    fallbackModel: null,
    fallbackEngine: null,
  });
  const stubShow = (answer: 'ok' | 'fail') => {
    const showCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        showCalls.push(String(url));
        if (!String(url).endsWith('/api/show')) throw new Error(`unmocked fetch ${url}`);
        return answer === 'ok'
          ? new Response(JSON.stringify({ model_info: { 'gemma2.context_length': 8192 } }), { status: 200 })
          : new Response('down', { status: 500 });
      }),
    );
    return showCalls;
  };
  const seed = async (manuscriptId: string) => {
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Served', wordCount: 1, byteSize: body.length, uploadedAt: new Date().toISOString(),
      sourceText: body,
      chapterHints: [{ id: 1, title: 'One', body }] as unknown as ChapterHint[],
    });
    return (await import('../store/manuscripts.js')).getManuscript(manuscriptId) as never;
  };
  const cleanup = async (manuscriptId: string, origRetries: string | undefined) => {
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
    process.env.STAGE2_COVERAGE_RETRIES = origRetries;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    _resetUserSettingsCache();
    const { _resetOllamaNativeContextForTest } = await import('../analyzer/ollama-native-context.js');
    _resetOllamaNativeContextForTest();
  };
  const setup = async () => {
    const { _resetOllamaNativeContextForTest } = await import('../analyzer/ollama-native-context.js');
    _resetOllamaNativeContextForTest();
    stage1Bodies.length = 0;
    _setUserSettingsCacheForTest({ configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768 } });
    const origRetries = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    return origRetries;
  };
  const todayBudget = () => resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }), body, []);

  /* Phase 1 (stage 2) on a LOCAL selection: its own warm must land before the first stage-2 chunk is sized
     (review pass 1: deleting it left every other test green). Phase 0 stays on Gemini so the phase-1 warm is
     the only one that can teach the served window. */
  const stage2Bodies: number[] = [];
  const localPhase1 = (): AnalyzerSelection => ({
    analyzer: {
      ...buildSpyPhase1Analyzer(),
      async runStage2Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage2ChapterOutput> {
        stage2Bodies.push(call.inputBody?.length ?? -1);
        return buildSpyPhase1Analyzer().runStage2Chapter(m, chapterId, p, call);
      },
    },
    engine: 'local',
    model: MODEL,
    fallbackModel: null,
    fallbackEngine: null,
  });
  const todayStage2Budget = () => resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }), body);

  it('main job: phase 1 on a local selection learns the served window before the FIRST stage-2 chunk is sized', async () => {
    const origRetries = await setup();
    stage2Bodies.length = 0;
    const today = todayStage2Budget();
    const showCalls = stubShow('ok');
    const manuscriptId = `test-served-p1-main-${Date.now()}`;
    const record = await seed(manuscriptId);
    setPhase1Selection(localPhase1());
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, record, buildSelection(buildSpyPhase0Analyzer(), 'phase0-test-model'), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const clamped = resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }), body);
      expect(showCalls.length).toBeGreaterThan(0);
      expect(clamped).toBeLessThan(today);
      expect(stage2Bodies[0]).toBeGreaterThan(0);
      expect(stage2Bodies[0]).toBeLessThanOrEqual(clamped);
    } finally {
      await cleanup(manuscriptId, origRetries);
    }
  }, 60_000);

  it('subset job: phase 1 on a local selection learns the served window before the FIRST stage-2 chunk is sized', async () => {
    const origRetries = await setup();
    stage2Bodies.length = 0;
    const today = todayStage2Budget();
    const showCalls = stubShow('ok');
    const manuscriptId = `test-served-p1-subset-${Date.now()}`;
    const record = (await seed(manuscriptId)) as unknown as { chapterHints: ChapterHint[] };
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      stage1: {
        characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
        chapters: [{ id: 1, title: 'One' }],
      },
    } as never);
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    try {
      await runSubsetAnalyzerJob(job, record as never, buildSelection(buildSpyPhase0Analyzer(), 'phase0-test-model'), localPhase1(), record.chapterHints as never, true);
      const clamped = resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }), body);
      expect(showCalls.length).toBeGreaterThan(0);
      expect(clamped).toBeLessThan(today);
      expect(stage2Bodies[0]).toBeGreaterThan(0);
      expect(stage2Bodies[0]).toBeLessThanOrEqual(clamped);
    } finally {
      await cleanup(manuscriptId, origRetries);
    }
  }, 60_000);
  it('main job: show 8192 → the FIRST section is within the clamped budget, not today\'s', async () => {
    const origRetries = await setup();
    const today = todayBudget();
    const showCalls = stubShow('ok');
    const manuscriptId = `test-served-main-${Date.now()}`;
    const record = await seed(manuscriptId);
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, record, localSelection(), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const clamped = resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }), body, []);
      expect(showCalls.length).toBeGreaterThan(0);
      expect(clamped).toBeLessThan(today);
      expect(stage1Bodies[0]).toBeGreaterThan(0);
      expect(stage1Bodies[0]).toBeLessThanOrEqual(clamped);
    } finally {
      await cleanup(manuscriptId, origRetries);
    }
  }, 60_000);

  it('main job: show fails → the first section is sized at today\'s budget and the fallback is logged', async () => {
    const origRetries = await setup();
    const today = todayBudget();
    stubShow('fail');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-served-main-fail-${Date.now()}`;
    const record = await seed(manuscriptId);
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, record, localSelection(), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      expect(stage1Bodies[0]).toBeGreaterThan(2384);
      expect(stage1Bodies[0]).toBeLessThanOrEqual(today);
      expect(warn.mock.calls.some((c) => String(c[0]).includes('falling back to the configured num_ctx'))).toBe(true);
    } finally {
      await cleanup(manuscriptId, origRetries);
    }
  }, 60_000);

  it('subset job: show 8192 → the first section is within the clamped budget', async () => {
    const origRetries = await setup();
    const today = todayBudget();
    const showCalls = stubShow('ok');
    const manuscriptId = `test-served-subset-${Date.now()}`;
    const record = (await seed(manuscriptId)) as unknown as { chapterHints: ChapterHint[] };
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      stage1: {
        characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
        chapters: [{ id: 1, title: 'One' }],
      },
    } as never);
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    try {
      await runSubsetAnalyzerJob(job, record as never, localSelection(), buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      const clamped = resolveStage1ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }), body, []);
      expect(showCalls.length).toBeGreaterThan(0);
      expect(clamped).toBeLessThan(today);
      expect(stage1Bodies[0]).toBeGreaterThan(0);
      expect(stage1Bodies[0]).toBeLessThanOrEqual(clamped);
    } finally {
      await cleanup(manuscriptId, origRetries);
    }
  }, 60_000);
});

/* #5801 step 5 — a served window too small for the stage-1 prompt PROCEEDS and is surfaced as a `warning` frame. */
describe('a too-small served context window is surfaced as a run warning (#5801)', () => {
  const paragraph = 'The lamp guttered and the room went quiet. '.repeat(20);
  const chapterBody = Array.from({ length: 6 }, () => paragraph).join('\n\n'); // ~5k chars: several 2000-char sections
  const CODE = 'context-window-too-small';
  const stage1Bodies: number[] = [];
  const selectionFor = (model: string): AnalyzerSelection => ({
    analyzer: {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
        stage1Bodies.push(call.inputBody?.length ?? -1);
        return buildSpyPhase0Analyzer().runStage1Chapter(m, chapterId, p, call);
      },
    },
    engine: 'local',
    model,
    fallbackModel: null,
    fallbackEngine: null,
  });
  const stubShow = (ctx: number | 'fail') => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!String(url).endsWith('/api/show')) throw new Error(`unmocked fetch ${url}`);
        return ctx === 'fail'
          ? new Response('down', { status: 500 })
          : new Response(JSON.stringify({ model_info: { 'phi3.context_length': ctx } }), { status: 200 });
      }),
    );
  };
  const hints = [
    { id: 1, title: 'One', body: chapterBody },
    { id: 2, title: 'Two', body: chapterBody },
  ];
  const seed = async (manuscriptId: string) => {
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Tiny', wordCount: 1, byteSize: chapterBody.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: chapterBody + '\n\n' + chapterBody,
      chapterHints: hints as unknown as ChapterHint[],
    });
    return (await import('../store/manuscripts.js')).getManuscript(manuscriptId) as never;
  };
  const setup = async () => {
    const { _resetOllamaNativeContextForTest } = await import('../analyzer/ollama-native-context.js');
    _resetOllamaNativeContextForTest();
    stage1Bodies.length = 0;
    _setUserSettingsCacheForTest({ configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768 } });
    const orig = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    return orig;
  };
  const cleanup = async (manuscriptId: string, orig: string | undefined) => {
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
    process.env.STAGE2_COVERAGE_RETRIES = orig;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    _resetUserSettingsCache();
    const { _resetOllamaNativeContextForTest } = await import('../analyzer/ollama-native-context.js');
    _resetOllamaNativeContextForTest();
  };
  const listen = (job: AnalysisJob) => {
    const events: Array<{ kind: string; code?: string; message?: string }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({ send: (p: unknown) => events.push(p as (typeof events)[number]), res: { end: () => {} } as never, keepAlive });
    return events;
  };
  const runMain = async (ctx: number | 'fail', model: string) => {
    const orig = await setup();
    stubShow(ctx);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-toosmall-main-${ctx}-${Date.now()}`;
    const record = await seed(manuscriptId);
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    const events = listen(job);
    try {
      await runMainAnalyzerJob(job, record, selectionFor(model), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
    } finally {
      await cleanup(manuscriptId, orig);
    }
    return { events, job };
  };

  it('main job: 4096 → exactly one warning naming the model and 4096; the run is not refused', async () => {
    const { events, job } = await runMain(4096, 'phi3:3.8b-mini-4k');
    const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
    expect(warnings).toHaveLength(1); // (c) two chapters, one frame per model per run
    expect(warnings[0].message).toContain('phi3:3.8b-mini-4k');
    expect(warnings[0].message).toContain('4096');
    expect(stage1Bodies.length).toBeGreaterThan(0); // the stage-1 call is still made
    expect(Math.max(...stage1Bodies)).toBeLessThanOrEqual(2000);
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    expect(job.replay.warnings.get(CODE)?.code).toBe(CODE); // a reconnecting subscriber replays it once
    expect(Array.from(job.replay.warnings.keys()).filter((k) => k === CODE)).toHaveLength(1);
  }, 60_000);

  it('main job: 8192, 32768 and a failed /api/show send no such warning', async () => {
    for (const ctx of [8192, 32768, 'fail'] as const) {
      const { events } = await runMain(ctx, 'phi3:3.8b-mini-4k');
      expect(events.filter((e) => e.code === CODE)).toHaveLength(0);
    }
  }, 120_000);

  it('subset job: 4096 → one warning, run not refused', async () => {
    const orig = await setup();
    stubShow(4096);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-toosmall-subset-${Date.now()}`;
    const record = (await seed(manuscriptId)) as unknown as { chapterHints: ChapterHint[] };
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      stage1: {
        characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
        chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }],
      },
    } as never);
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
    const events = listen(job);
    try {
      await runSubsetAnalyzerJob(job, record as never, selectionFor('phi3:3.8b-mini-4k'), buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('4096');
      expect(stage1Bodies.length).toBeGreaterThan(0);
      expect(Math.max(...stage1Bodies)).toBeLessThanOrEqual(2000);
      expect(events.some((e) => e.kind === 'error')).toBe(false);
    } finally {
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);

  /* Owner decision 2026-12-13: a small served window carries only the part of the running roster that fits. The prompt
     the model is sent holds the trimmed roster, and the user is told the roster was trimmed. */
  it('subset job: 8192 with a 70-character roster → the sent prompt carries a trimmed roster and one trimmed-roster warning', async () => {
    const orig = await setup();
    stubShow(8192);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-trimmed-subset-${Date.now()}`;
    const record = (await seed(manuscriptId)) as unknown as { chapterHints: ChapterHint[] };
    const bigCast = Array.from({ length: 70 }, (_, i) => ({ id: `side-character-${i}`, name: `Firstname Lastname ${i}`, role: 'supporting', color: 'unset' }));
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      chapterCast: { 2: bigCast },
      stage1: {
        characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
        chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }],
      },
    } as never);
    const prompts: string[] = [];
    const selection: AnalyzerSelection = {
      ...selectionFor('phi3:3.8b-mini-4k'),
      analyzer: {
        ...buildSpyPhase0Analyzer(),
        async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          prompts.push(p);
          return buildSpyPhase0Analyzer().runStage1Chapter(m, chapterId, p, call);
        },
      },
    };
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    const events = listen(job);
    try {
      await runSubsetAnalyzerJob(job, record as never, selection, buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      expect(prompts.length).toBeGreaterThan(0);
      const sent = (prompts[0].match(/"id":/g) ?? []).length; // every roster entry the prompt carries
      expect(sent).toBeGreaterThan(0);
      expect(sent).toBeLessThan(70);
      const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('trimmed to fit');
      expect(warnings[0].message, `sent=${sent}`).toContain(`${sent} of 70`);
      expect(events.some((e) => e.kind === 'error')).toBe(false);
      // The console log carries the same, correct figures (and is not the too-small claim).
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('roster characters'));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(`${sent} of the 70`);
    } finally {
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);

  it('main job: 8192 with a roster grown by chapter 1 → chapter 2\u2019s prompt carries a trimmed roster and one trimmed-roster warning', async () => {
    const orig = await setup();
    // One chapter at a time, so chapter 2 is sized after chapter 1's cast has joined the roster.
    _setUserSettingsCacheForTest({ configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768, 'analyzer.ollama.concurrency': 1 } });
    stubShow(8192);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-trimmed-main-${Date.now()}`;
    const record = await seed(manuscriptId);
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const prompts: Array<{ chapterId: number; prompt: string }> = [];
    const selection: AnalyzerSelection = {
      ...selectionFor('phi3:3.8b-mini-4k'),
      analyzer: {
        ...buildSpyPhase0Analyzer(),
        async runStage1Chapter(_m: string, chapterId: number, p: string): Promise<Stage1ChapterOutput> {
          prompts.push({ chapterId, prompt: p });
          return {
            characters: Array.from({ length: 70 }, (_, i) => ({ id: `side-character-${chapterId}-${i}`, name: `Firstname Lastname ${chapterId} ${i}`, role: 'supporting', color: 'unset' })),
            chapters: [{ id: chapterId, title: `Chapter ${chapterId}` }],
          } as unknown as Stage1ChapterOutput;
        },
      },
    };
    const job = buildStubJob(manuscriptId);
    const events = listen(job);
    try {
      await runMainAnalyzerJob(job, record, selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const second = prompts.filter((p) => p.chapterId === 2);
      expect(second.length).toBeGreaterThan(0);
      const sent = (second[0].prompt.match(/"id":/g) ?? []).length;
      expect(sent).toBeGreaterThan(0);
      expect(sent).toBeLessThan(70);
      const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('trimmed to fit');
      expect(warnings[0].message).toContain(`${sent} of 70`);
    } finally {
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);
  /* Owner decision 2026-12-13 (follow-up): the running roster and the series prior share ONE budget. Both routes send
     what the sizing assumed, every request fits the 8192 window with the answer reserve, and the warning says how
     many of each list were sent. */
  const seriesRecords = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      bookId: 'night-watch',
      bookTitle: 'Night Watch',
      character: { id: `series-regular-${i}`, name: `Svetlana Zavulon ${i}`, aliases: [`Sveta ${i}`, `Svetlana ${i}`] },
    }));
  const countIn = (prompt: string) => ({
    roster: (prompt.match(/"role":/g) ?? []).length, // only roster entries carry a role
    prior: (prompt.match(/"fromBookTitles":/g) ?? []).length,
  });
  const requestFitsWithReserve = async (prompt: string) => {
    const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), 'en', 'per_chapter_stage1');
    return estimateStage1Tokens(system, [{ role: 'user', parts: [{ text: prompt }] }]) - 1000 + STAGE1_CLAMPED_ANSWER_RESERVE_TOKENS;
  };
  const castOf = (tag: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `side-character-${tag}-${i}`, name: `Firstname Lastname ${tag} ${i}`, role: 'supporting', color: 'unset' }));
  const model = 'phi3:3.8b-mini-4k';

  it('main job: 8192, 30 running characters and 40 series entries → chapter 2\u2019s prompt carries what the shared budget sizes, fits, and the warning counts both lists', async () => {
    const orig = await setup();
    _setUserSettingsCacheForTest({ configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768, 'analyzer.ollama.concurrency': 1 } });
    stubShow(8192);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    seriesScanRecords.value = seriesRecords(40);
    const manuscriptId = `test-shared-main-${Date.now()}`;
    const record = { ...((await seed(manuscriptId)) as object), bookId: 'book-5801-shared-main' } as never;
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const prompts: Array<{ chapterId: number; prompt: string }> = [];
    const selection: AnalyzerSelection = {
      ...selectionFor(model),
      analyzer: {
        ...buildSpyPhase0Analyzer(),
        async runStage1Chapter(_m: string, chapterId: number, p: string): Promise<Stage1ChapterOutput> {
          prompts.push({ chapterId, prompt: p });
          return { characters: castOf(String(chapterId), 30), chapters: [{ id: chapterId, title: `Chapter ${chapterId}` }] } as unknown as Stage1ChapterOutput;
        },
      },
    };
    const job = buildStubJob(manuscriptId);
    const events = listen(job);
    try {
      await runMainAnalyzerJob(job, record, selection, { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const second = prompts.find((p) => p.chapterId === 2)!;
      const sent = countIn(second.prompt);
      const priorList = dedupSeriesPrior(seriesRecords(40) as never);
      const expected = trimStage1CastToFit(resolveCapacity({ engine: 'local', model }), castOf('1', 30) as never, chapterBody, { seriesPrior: priorList });
      expect(sent).toEqual({ roster: expected.roster.length, prior: expected.seriesPrior.length });
      expect(sent.roster).toBeGreaterThan(0);
      expect(sent.roster + sent.prior).toBeLessThan(70); // trimmed
      expect(await requestFitsWithReserve(second.prompt)).toBeLessThanOrEqual(8192);
      const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('of 40 characters from earlier books in the series');
      expect(warnings[0].message).not.toContain('rarely seen');
    } finally {
      seriesScanRecords.value = [];
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);

  /* #5801 pass 4 — at 8192 the 2000-char floor hides the section sizing; at 16384 a dropped prior shows up as a longer
     section. Both routes size the section from the prior the request carries. */
  const bigBody = Array.from({ length: 40 }, () => paragraph).join('\n\n'); // ~34k chars
  const seedBig = async (manuscriptId: string, bookId: string) => {
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Tiny', wordCount: 1, byteSize: bigBody.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: bigBody + '\n\n' + bigBody,
      chapterHints: [{ id: 1, title: 'One', body: bigBody }, { id: 2, title: 'Two', body: bigBody }] as unknown as ChapterHint[],
    });
    return { ...((await import('../store/manuscripts.js')).getManuscript(manuscriptId) as object), bookId } as never;
  };
  const budgets = () => {
    const capacity = resolveCapacity({ engine: 'local', model });
    const seriesPrior = dedupSeriesPrior(seriesRecords(40) as never);
    return {
      withPrior: resolveStage1ChunkCharBudget(capacity, bigBody, [], 'stage-1', { seriesPrior }),
      withoutPrior: resolveStage1ChunkCharBudget(capacity, bigBody, []),
    };
  };

  it('main job: 16384 and 40 series entries → every section is sized for the prior the request carries', async () => {
    const orig = await setup();
    stubShow(16384);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    seriesScanRecords.value = seriesRecords(40);
    const manuscriptId = `test-prior-size-main-${Date.now()}`;
    const record = await seedBig(manuscriptId, 'book-5801-size-main');
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const job = buildStubJob(manuscriptId);
    try {
      await runMainAnalyzerJob(job, record, selectionFor(model), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
      const { withPrior, withoutPrior } = budgets();
      expect(withoutPrior - withPrior).toBeGreaterThan(2000); // the prior is a real part of the request at this window
      expect(stage1Bodies.length).toBeGreaterThan(0);
      expect(Math.max(...stage1Bodies)).toBeLessThanOrEqual(withPrior);
    } finally {
      seriesScanRecords.value = [];
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);

  it('subset job: 16384 and 40 series entries → every section is sized for the prior the request carries', async () => {
    const orig = await setup();
    stubShow(16384);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    seriesScanRecords.value = seriesRecords(40);
    const manuscriptId = `test-prior-size-subset-${Date.now()}`;
    const record = (await seedBig(manuscriptId, 'book-5801-size-subset')) as unknown as { chapterHints: ChapterHint[] };
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      stage1: { characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }], chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] },
    } as never);
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    try {
      await runSubsetAnalyzerJob(job, record as never, selectionFor(model), buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      const { withPrior, withoutPrior } = budgets();
      expect(withoutPrior - withPrior).toBeGreaterThan(2000);
      expect(stage1Bodies.length).toBeGreaterThan(0);
      expect(Math.max(...stage1Bodies)).toBeLessThanOrEqual(withPrior);
    } finally {
      seriesScanRecords.value = [];
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);

  /* #5801 pass 4 — the route feeds the trim where the analysed chapter sits: a Retry of chapter 1 keeps the characters
     chapter 1 introduced, not chapter 2's 70 newcomers. */
  it('subset job: 8192, a Retry of chapter 1 keeps what chapter 1 introduced over chapter 2’s newcomers', async () => {
    const orig = await setup();
    stubShow(8192);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-recency-subset-${Date.now()}`;
    const record = (await seed(manuscriptId)) as unknown as { chapterHints: ChapterHint[] };
    const cast = (tag: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${tag}-${i}`, name: `Firstname Lastname ${tag} ${i}`, role: 'supporting', color: 'unset' }));
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      chapterCast: { 1: cast('early', 5), 2: cast('late', 70) },
      stage1: { characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }], chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] },
    } as never);
    const prompts: string[] = [];
    const selection: AnalyzerSelection = {
      ...selectionFor(model),
      analyzer: {
        ...buildSpyPhase0Analyzer(),
        async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          prompts.push(p);
          return buildSpyPhase0Analyzer().runStage1Chapter(m, chapterId, p, call);
        },
      },
    };
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    try {
      await runSubsetAnalyzerJob(job, record as never, selection, buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      expect(prompts.length).toBeGreaterThan(0);
      const lateSent = (prompts[0].match(/"id": "late-/g) ?? []).length;
      expect(lateSent).toBeGreaterThan(0);
      expect(lateSent).toBeLessThan(70); // trimmed
      for (let i = 0; i < 5; i += 1) expect(prompts[0]).toContain(`"id": "early-${i}"`);
    } finally {
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);

  it('subset job: 8192, 30 running characters and 40 series entries → the sent prompt carries what the shared budget sizes and fits', async () => {
    const orig = await setup();
    stubShow(8192);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    seriesScanRecords.value = seriesRecords(40);
    const manuscriptId = `test-shared-subset-${Date.now()}`;
    const record = { ...((await seed(manuscriptId)) as unknown as { chapterHints: ChapterHint[] }), bookId: 'book-5801-shared-subset' };
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      chapterCast: { 2: castOf('2', 30) },
      stage1: { characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }], chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] },
    } as never);
    const prompts: string[] = [];
    const selection: AnalyzerSelection = {
      ...selectionFor(model),
      analyzer: {
        ...buildSpyPhase0Analyzer(),
        async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          prompts.push(p);
          return buildSpyPhase0Analyzer().runStage1Chapter(m, chapterId, p, call);
        },
      },
    };
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    const events = listen(job);
    try {
      await runSubsetAnalyzerJob(job, record as never, selection, buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      const sent = countIn(prompts[0]);
      const priorList = dedupSeriesPrior(seriesRecords(40) as never);
      const expected = trimStage1CastToFit(resolveCapacity({ engine: 'local', model }), castOf('2', 30) as never, chapterBody, { seriesPrior: priorList });
      expect(sent).toEqual({ roster: expected.roster.length, prior: expected.seriesPrior.length });
      expect(sent.roster + sent.prior).toBeLessThan(70);
      expect(await requestFitsWithReserve(prompts[0])).toBeLessThanOrEqual(8192);
      const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain('of 40 characters from earlier books in the series');
    } finally {
      seriesScanRecords.value = [];
      await cleanup(manuscriptId, orig);
    }
  }, 60_000);
});

/* #5860 step 2 — a capped cloud model (gemma-4-31b-it, 16000 TPM) trims the stage-1 cast lists; both routes send the
   trimmed lists and say so once per model per run, with the existing frame and code. */
describe("a capped cloud model's trimmed cast lists are sent and surfaced (#5860)", () => {
  const CODE = 'context-window-too-small';
  const GEMMA = 'gemma-4-31b-it';
  const FLASH_LITE = 'gemini-3.5-flash-lite';
  const PRIOR_SIZE = 200; // past the ~165-entry shape where the untrimmed request crosses 16000
  const paragraph = 'The lamp guttered and the room went quiet. '.repeat(20);
  const chapterBody = Array.from({ length: 6 }, () => paragraph).join('\n\n');
  const hints = [
    { id: 1, title: 'One', body: chapterBody },
    { id: 2, title: 'Two', body: chapterBody },
  ];
  const seriesRecords = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      bookId: 'night-watch',
      bookTitle: 'Night Watch',
      character: { id: `series-regular-${i}`, name: `Svetlana Zavulon ${i}`, aliases: [`Sveta ${i}`, `Svetlana ${i}`] },
    }));
  const castOf = (tag: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `side-character-${tag}-${i}`, name: `Anton Gorodetsky ${tag} ${i}`, role: 'a supporting character', color: '#ffffff' }));
  const countPrior = (prompt: string) => (prompt.match(/"fromBookTitles":/g) ?? []).length;
  const requestTokens = async (prompt: string) => {
    const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), 'en', 'per_chapter_stage1');
    return estimateStage1Tokens(system, [{ role: 'user', parts: [{ text: prompt }] }]);
  };
  const listen = (job: AnalysisJob) => {
    const events: Array<{ kind: string; code?: string; message?: string }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({ send: (p: unknown) => events.push(p as (typeof events)[number]), res: { end: () => {} } as never, keepAlive });
    return events;
  };
  const seed = async (manuscriptId: string, bookId: string) => {
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Tiny', wordCount: 1, byteSize: chapterBody.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: chapterBody + '\n\n' + chapterBody,
      chapterHints: hints as unknown as ChapterHint[],
    });
    return { ...((await import('../store/manuscripts.js')).getManuscript(manuscriptId) as object), bookId } as unknown as { chapterHints: ChapterHint[] };
  };
  const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
  const setup = (endpoint = false) => {
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'none', contextTokens: 131072 });
    _setUserSettingsCacheForTest({
      configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000 },
      ...(endpoint ? { analyzerEndpoints: [lab], analyzerRateLimitsByModel: { [ENDPOINT_MODEL]: { tpm: 16_000 } } } : {}),
    });
    const orig = process.env.STAGE2_COVERAGE_RETRIES;
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    seriesScanRecords.value = seriesRecords(PRIOR_SIZE);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    return orig;
  };
  const cleanup = async (manuscriptId: string, orig: string | undefined) => {
    seriesScanRecords.value = [];
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
    process.env.STAGE2_COVERAGE_RETRIES = orig;
    vi.restoreAllMocks();
    _resetUserSettingsCache();
  };
  const spySelection = (model: string, prompts: string[], rosterTag: string, engine: 'gemini' | 'openai' = 'gemini'): AnalyzerSelection => ({
    analyzer: {
      ...buildSpyPhase0Analyzer(),
      async runStage1Chapter(_m: string, chapterId: number, p: string): Promise<Stage1ChapterOutput> {
        prompts.push(p);
        return { characters: castOf(`${rosterTag}${chapterId}`, 20), chapters: [{ id: chapterId, title: `Chapter ${chapterId}` }] } as unknown as Stage1ChapterOutput;
      },
    },
    engine,
    model,
    fallbackModel: null,
    fallbackEngine: null,
  });
  const runMain = async (model: string, engine: 'gemini' | 'openai' = 'gemini') => {
    const orig = setup(engine === 'openai');
    const manuscriptId = `test-cloudtrim-main-${model.replace(/\W/g, '_')}-${Date.now()}`;
    const record = await seed(manuscriptId, 'book-5860-main');
    setPhase1Selection(buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'));
    const prompts: string[] = [];
    const job = buildStubJob(manuscriptId);
    const events = listen(job);
    try {
      await runMainAnalyzerJob(job, record as never, spySelection(model, prompts, 'm', engine), { requestedFresh: true, allowStage1Shrink: true, requestedModel: undefined });
    } finally {
      await cleanup(manuscriptId, orig);
    }
    return { events, prompts };
  };
  const runSubset = async (model: string, engine: 'gemini' | 'openai' = 'gemini') => {
    const orig = setup(engine === 'openai');
    const manuscriptId = `test-cloudtrim-subset-${model.replace(/\W/g, '_')}-${Date.now()}`;
    const record = await seed(manuscriptId, 'book-5860-subset');
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      chapterCast: { 2: castOf('cached', 20) },
      stage1: { characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }], chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] },
    } as never);
    const prompts: string[] = [];
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
    const events = listen(job);
    try {
      await runSubsetAnalyzerJob(job, record as never, spySelection(model, prompts, 's', engine), buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
    } finally {
      await cleanup(manuscriptId, orig);
    }
    return { events, prompts };
  };
  const expectTrimmedAndWarned = async ({ events, prompts }: { events: Array<{ kind: string; code?: string; message?: string }>; prompts: string[] }, label = GEMMA) => {
    expect(prompts.length).toBeGreaterThan(1); // the stage-1 call is made for every chapter, none dropped
    for (const p of prompts) expect(await requestTokens(p)).toBeLessThanOrEqual(16_000);
    expect(Math.max(...prompts.map(countPrior))).toBeLessThan(PRIOR_SIZE); // the series list really was trimmed
    /* The spy stage-2 flags every chapter attribution-incomplete; that is not a stage-1 drop. */
    expect(events.filter((e) => e.kind === 'error' || (e.kind === 'chapter-failed' && e.code !== 'attribution-incomplete'))).toEqual([]);
    expect(events.some((e) => /RequestExceedsTpm|exceeds/i.test(e.message ?? ''))).toBe(false);
    const warnings = events.filter((e) => e.kind === 'warning' && e.code === CODE);
    expect(warnings).toHaveLength(1); // several chapters ran, one frame per model per run
    /* The user reads the endpoint's name, never the internal composite id; Gemini keeps its model id. */
    expect(warnings[0].message).toContain(`The model ${label} allows 16000`);
    expect(warnings[0].message).not.toContain('openai:lab::');
    expect(warnings[0].message).toContain('16000');
    expect(warnings[0].message).toContain('tokens per minute');
  };

  it('main job: gemma-4-31b-it sends trimmed lists that fit 16000 and warns exactly once', async () => {
    await expectTrimmedAndWarned(await runMain(GEMMA));
  }, 60_000);

  it('subset job: gemma-4-31b-it sends trimmed lists that fit 16000 and warns exactly once', async () => {
    await expectTrimmedAndWarned(await runSubset(GEMMA));
  }, 60_000);

  it('main and subset jobs: an endpoint with a saved 16000 TPM sends trimmed lists that fit and warns exactly once', async () => {
    await expectTrimmedAndWarned(await runMain(ENDPOINT_MODEL, 'openai'), 'Lab (qwen3-30b)');
    await expectTrimmedAndWarned(await runSubset(ENDPOINT_MODEL, 'openai'), 'Lab (qwen3-30b)');
  }, 120_000);

  it('the endpoint and Ollama warning texts stay distinct: the TPM one names the limit, the window one is byte-identical', () => {
    const sent = { roster: 3, seriesPrior: 4 };
    const total = { roster: 5, seriesPrior: 9 };
    expect(tpmCastTrimmedWarningMessage(ENDPOINT_MODEL, 16_000, sent, total)).toContain('allows 16000 tokens per minute');
    expect(contextWindowCastTrimmedWarningMessage('qwen3.5:4b', 4096, sent, total)).toBe(
      'The model qwen3.5:4b serves a 4096-token context window, so the character lists sent with each analysis call were trimmed to fit. When this first happened a call carried 3 of 5 characters from this book (the most frequent and most recent first) and 4 of 9 characters from earlier books in the series (the ones seen in the most books first); later chapters may carry fewer as the cast grows. On a small model, some characters may not be linked to their earlier names. Use a model with a larger context window to send every character.',
    );
  });

  it('flash-lite (250000 TPM) with the same lists: no warning and every series entry is sent', async () => {
    for (const run of [runMain, runSubset]) {
      const { events, prompts } = await run(FLASH_LITE);
      expect(prompts.length).toBeGreaterThan(0);
      expect(events.filter((e) => e.kind === 'warning')).toHaveLength(0);
      for (const p of prompts) expect(countPrior(p)).toBe(PRIOR_SIZE);
    }
  }, 120_000);
});

/* #5801 pass 4 — the warning texts and the empty-roster line say what is true. */
describe('#5801 pass 4 — warning and inbox wording', () => {
  it('the too-small toast claims truncation only when the prompt itself does not fit', () => {
    const truncated = contextWindowTooSmallWarningMessage('phi3:3.8b-mini-4k', 4096, true);
    expect(truncated).toContain('prompts will be cut short');
    const answerOnly = contextWindowTooSmallWarningMessage('gemma2:2b', 8192, false);
    expect(answerOnly).toContain('8192');
    expect(answerOnly).toContain('answer');
    expect(answerOnly).not.toContain('prompts will be cut short');
  });

  it('the trimmed toast ranks the series list by prior books, and never reads "0 of 0 characters from this book"', () => {
    const first = contextWindowCastTrimmedWarningMessage('m', 8192, { roster: 0, seriesPrior: 7 }, { roster: 0, seriesPrior: 40 });
    expect(first).not.toContain('0 of 0');
    expect(first).not.toContain('from this book');
    expect(first).toContain('7 of 40 characters from earlier books in the series');
    expect(first).toContain('most books');
    const both = contextWindowCastTrimmedWarningMessage('m', 8192, { roster: 11, seriesPrior: 0 }, { roster: 20, seriesPrior: 40 });
    expect(both).toContain('11 of 20 characters from this book (the most frequent and most recent first)');
    expect(both).toContain('0 of 40 characters from earlier books in the series (the ones seen in the most books first)');
    const rosterOnly = contextWindowCastTrimmedWarningMessage('m', 8192, { roster: 11, seriesPrior: 0 }, { roster: 20, seriesPrior: 0 });
    expect(rosterOnly).not.toContain('series');
  });

  it('an inbox whose roster was all trimmed away does not say it is the first chapter', () => {
    const chapter = { id: 3, title: 'Three', body: 'text' };
    expect(buildStage1ChapterInbox('m', 'T', chapter, [], [], 'A')).toContain('first chapter being processed');
    const trimmed = buildStage1ChapterInbox('m', 'T', chapter, [], [], 'A', 12);
    expect(trimmed).not.toContain('first chapter being processed');
    expect(trimmed).toContain('omitted');
    expect(trimmed).toContain('Do not assume');
  });

  it('subset job: 4096 drops the whole roster, and the sent prompt says characters were omitted, not that this is the first chapter', async () => {
    const orig = await (async () => {
      const { _resetOllamaNativeContextForTest } = await import('../analyzer/ollama-native-context.js');
      _resetOllamaNativeContextForTest();
      _setUserSettingsCacheForTest({ configOverrides: { 'analyzer.stage1.chunkCharBudget': 200_000, 'analyzer.ollama.numCtx': 32_768 } });
      const o = process.env.STAGE2_COVERAGE_RETRIES;
      process.env.STAGE2_COVERAGE_RETRIES = '0';
      return o;
    })();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!String(url).endsWith('/api/show')) throw new Error(`unmocked fetch ${url}`);
      return new Response(JSON.stringify({ model_info: { 'phi3.context_length': 4096 } }), { status: 200 });
    }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manuscriptId = `test-omitted-subset-${Date.now()}`;
    const body = 'The lamp guttered and the room went quiet. '.repeat(20);
    putManuscript({
      manuscriptId, format: 'plaintext', title: 'Tiny', wordCount: 1, byteSize: body.length * 2, uploadedAt: new Date().toISOString(),
      sourceText: body + '\n\n' + body,
      chapterHints: [{ id: 1, title: 'One', body }, { id: 2, title: 'Two', body }] as unknown as ChapterHint[],
    });
    const record = (await import('../store/manuscripts.js')).getManuscript(manuscriptId) as unknown as { chapterHints: ChapterHint[] };
    await saveAnalysisCache(manuscriptId, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      chapterCast: { 2: [{ id: 'earlier-one', name: 'Earlier One', role: 'supporting', color: 'unset' }] },
      stage1: { characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }], chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }] },
    } as never);
    const prompts: string[] = [];
    const selection: AnalyzerSelection = {
      analyzer: {
        ...buildSpyPhase0Analyzer(),
        async runStage1Chapter(m: string, chapterId: number, p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          prompts.push(p);
          return buildSpyPhase0Analyzer().runStage1Chapter(m, chapterId, p, call);
        },
      },
      engine: 'local',
      model: 'phi3:3.8b-mini-4k',
      fallbackModel: null,
      fallbackEngine: null,
    };
    const job = { ...buildStubJob(manuscriptId), kind: 'subset', subsetChapterIds: [1] } as unknown as AnalysisJob;
    try {
      await runSubsetAnalyzerJob(job, record as never, selection, buildSelection(buildSpyPhase1Analyzer(), 'phase1-test-model'), record.chapterHints as never, true);
      expect(prompts.length).toBeGreaterThan(0);
      expect(prompts[0]).not.toContain('"id": "earlier-one"'); // the whole roster was trimmed away
      expect(prompts[0]).not.toContain('first chapter being processed');
      expect(prompts[0]).toContain('omitted');
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
      process.env.STAGE2_COVERAGE_RETRIES = orig;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      _resetUserSettingsCache();
      const { _resetOllamaNativeContextForTest } = await import('../analyzer/ollama-native-context.js');
      _resetOllamaNativeContextForTest();
    }
  }, 60_000);
});
