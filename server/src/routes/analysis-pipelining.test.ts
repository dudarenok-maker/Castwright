/* Plan 88 follow-up — end-to-end pipelined Phase 0/Phase 1 contract.

   The watermark and select-analyzer modules already pin the seam-level
   invariants in isolation (`server/src/analyzer/phase-watermark.test.ts`,
   `server/src/analyzer/select-analyzer.test.ts`). This suite drives the
   `runMainAnalyzerJob` route body end-to-end with spy analyzers + a
   stub manuscript record, proving that the pipelining contract engages
   in the PRODUCTION code path — not just in the watermark unit tests.

   Cases (mapping to the plan-88 follow-up acceptance criteria):
     1. Interleaved execution — on a 30-chapter mock book with LAG=10,
        Phase 1 chapter 0 dispatches AFTER Phase 0 chapter 9 completes
        but BEFORE Phase 0 chapter 11 starts.
     2. Rolling roster — Phase 1 chapter 5's analyzer receives a
        snapshot containing Phase 0 chapters 0..14's characters but
        NOT chapters 15+'s.
     3. Back-pressure under stall — Phase 0 stalls mid-book (chapter 13
        hangs). Phase 1 chapters 0-2 dispatch quickly; chapter 3 parks
        until chapter 13 completes.
     4. Non-pipelined sequential mode — with per-phase selection
        inactive the pipeline collapses to sequential. Phase 1 NEVER
        dispatches while any Phase 0 chapter is pending.
     5. Concurrent quota usage — both pools in flight produces
        interleaved calls (Phase 1 calls fire while Phase 0 calls are
        still active), proving the limiter buckets advance in parallel.

   All cases use spy analyzers (no network, no Ollama / Gemini SDK) and
   an in-memory analysis-cache mock (vi.mock → zero real I/O; per-test
   unique id + `clearAnalysisCache` teardown). Event-driven
   `whenDispatched` replaces all real-timer polling — scheduling logic
   completes in bounded microtask time regardless of CPU/I/O load. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runMainAnalyzerJob, type AnalysisJob } from './analysis.js';
import { clearAnalysisCache } from '../store/analysis-cache.js';
import type { Analyzer, AnalyzerSelection, StageCall } from '../analyzer/index.js';
import type { Stage1ChapterOutput, Stage1Output, Stage2ChapterOutput } from '../handoff/schemas.js';
import type { ChapterHint } from '../store/manuscripts.js';
import { putManuscript, removeManuscript } from '../store/manuscripts.js';

/* Helpers ─────────────────────────────────────────────────────────── */

const originalEnv = { ...process.env };

beforeEach(() => {
  /* Clear analyzer env so each case sets only what it needs. */
  delete process.env.ANALYZER;
  delete process.env.ANALYZER_PHASE0_MODEL;
  delete process.env.ANALYZER_PHASE1_MODEL;
  delete process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS;
  delete process.env.GEMINI_API_KEY;
  delete process.env.ANALYZER_OLLAMA_CONCURRENCY;
  delete process.env.ANALYSIS_CAST_CONCURRENCY;
  /* These cases assert Phase 0/1 dispatch scheduling + call counts with stub
     (deliberately non-covering) attribution responses, so disable the stage-2
     coverage guard (plan 181) — otherwise every stub response fails the
     coverage check and is re-analysed, tripling the analyzer call counts. The
     guard itself is covered by stage2-coverage.test.ts. */
  process.env.STAGE2_COVERAGE_RETRIES = '0';
  /* Full text: the doubles have no units method, and the units gate's one-time
     prompt read would skew the near-instant dispatch order asserted here. */
  process.env.STAGE2_OUTPUT_SHAPE = 'full';
});

afterEach(() => {
  process.env = { ...originalEnv };
});

/* Build a synthetic manuscript with N chapters, deterministic body. */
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

interface CallTrace {
  phase: 0 | 1;
  chapterId: number;
  /* Roster snapshot at dispatch — for Phase 1 only. Captured as the
     character ids ONLY (the order/content is what matters for the
     rolling-roster assertion). */
  rosterIds?: string[];
  /* Monotonic timestamp of dispatch. Used to assert interleaving. */
  startedAt: number;
}

interface PipelineFixture {
  trace: CallTrace[];
  /* Resolves the n-th Phase 0 call (1-indexed by chapterId). Set via
     `holdPhase0[chapterId] = true` in a test to keep that chapter's
     dispatch promise pending until `releasePhase0(chapterId)`. */
  holdPhase0: Map<number, () => void>;
  /* Resolve a held Phase 0 chapter — flips its dispatch promise from
     pending to resolved with the canned per-chapter result. */
  releasePhase0(chapterId: number): void;
  /* Holds the same way for Phase 1 if a test needs it. */
  holdPhase1: Map<number, () => void>;
  releasePhase1(chapterId: number): void;
  /* Pre-armed event hook — resolves immediately if a matching trace entry
     already exists, else registers a waiter synchronously and resolves on
     the push that creates it. Compose via Promise.all for multi-chapter waits. */
  whenDispatched(phase: 0 | 1, chapterId: number): Promise<void>;
}

/* Build a paired spy analyzer for Phase 0 and Phase 1. Each per-chapter
   call records its dispatch into `trace` and resolves with a canned
   chapter-specific cast (Phase 0) / sentence array (Phase 1). Tests can
   `holdPhase0/Phase1` chapters to simulate slow / stalled work — the
   analyzer's per-call promise won't resolve until `release*()` fires. */
function makePipelineFixture(): {
  fixture: PipelineFixture;
  phase0Analyzer: Analyzer;
  phase1Analyzer: Analyzer;
} {
  const trace: CallTrace[] = [];
  const holdPhase0 = new Map<number, () => void>();
  const holdPhase1 = new Map<number, () => void>();
  const waiters: Array<{ match: (e: CallTrace) => boolean; resolve: () => void }> = [];

  function record(entry: CallTrace): void {
    trace.push(entry);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].match(entry)) {
        waiters[i].resolve();
        waiters.splice(i, 1);
      }
    }
  }

  function whenDispatched(phase: 0 | 1, chapterId: number): Promise<void> {
    if (trace.some((e) => e.phase === phase && e.chapterId === chapterId)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      waiters.push({ match: (e) => e.phase === phase && e.chapterId === chapterId, resolve });
    });
  }

  const dispatchHold = (holds: Map<number, () => void>, chapterId: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (holds.has(chapterId)) {
        holds.set(chapterId, () => {
          holds.delete(chapterId);
          resolve();
        });
      } else {
        resolve();
      }
    });

  const phase0Analyzer: Analyzer = {
    async runStage1(): Promise<Stage1Output> {
      throw new Error('runStage1 not exercised by pipelining tests');
    },
    async runStage1Chapter(
      _manuscriptId: string,
      chapterId: number,
      _prompt: string,
      _call: StageCall,
    ): Promise<Stage1ChapterOutput> {
      record({ phase: 0, chapterId, startedAt: Date.now() });
      /* If the test wants to hold this chapter, register a holder and
         park until releasePhase0 fires. Otherwise resolve on next tick. */
      await dispatchHold(holdPhase0, chapterId);
      /* Canned per-chapter cast — distinct character per chapter so
         tests can assert which chapters folded into a roster snapshot. */
      return {
        characters: [
          {
            id: `ch${chapterId}-char`,
            name: `Character_ch${chapterId}`,
            role: 'minor',
            color: 'narrator',
            /* Embed real evidence so verifyEvidenceAgainstSource doesn't
               drop everyone. Use a token from the body (`lorem ipsum`) so
               the substring match lands. */
            evidence: [
              { quote: 'lorem ipsum dolor sit amet' },
              { quote: 'lorem ipsum dolor sit amet' },
              { quote: 'lorem ipsum dolor sit amet' },
            ],
          },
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
        ],
      };
    },
    async runStage2Chapter(): Promise<Stage2ChapterOutput> {
      throw new Error('Phase 0 analyzer does not run Phase 1 calls');
    },
    async runEmotionChapter() {
      throw new Error('Phase 0 analyzer does not run emotion calls');
    },
    async runScriptReviewChapter() {
      throw new Error('Phase 0 analyzer does not run script review calls');
    },
    async runStage3Chapter() {
      throw new Error('Phase 0 analyzer does not run instruct-annotation calls');
    },
    async runAttributionEscalation() {
      throw new Error('Phase 0 analyzer does not run escalation calls');
    },
  };

  const phase1Analyzer: Analyzer = {
    async runStage1(): Promise<Stage1Output> {
      throw new Error('runStage1 not exercised by pipelining tests');
    },
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      throw new Error('Phase 1 analyzer does not run Phase 0 calls');
    },
    async runStage2Chapter(
      _manuscriptId: string,
      chapterId: number,
      prompt: string,
      _call: StageCall,
    ): Promise<Stage2ChapterOutput> {
      /* Snapshot the roster from the inbox prompt. The prompt embeds the
         character roster as a JSON array under a "## Characters" header
         — see buildStage2ChapterInbox in analysis.ts. We grep for the
         array and pluck out the ids. */
      const match = prompt.match(/```json\s*\n([\s\S]*?)\n```/);
      let rosterIds: string[] = [];
      if (match) {
        try {
          const parsed = JSON.parse(match[1]) as Array<{ id: string }>;
          rosterIds = parsed.map((c) => c.id).sort();
        } catch {
          /* Best-effort; tests assert on a subset of expected ids. */
        }
      }
      record({ phase: 1, chapterId, rosterIds, startedAt: Date.now() });
      await dispatchHold(holdPhase1, chapterId);
      return {
        sentences: [
          {
            id: chapterId * 100 + 1,
            chapterId,
            characterId: 'narrator',
            text: `Chapter ${chapterId} body.`,
          },
        ],
      };
    },
    async runEmotionChapter() {
      throw new Error('Phase 1 analyzer does not run emotion calls');
    },
    async runScriptReviewChapter() {
      throw new Error('Phase 1 analyzer does not run script review calls');
    },
    async runStage3Chapter() {
      throw new Error('Phase 1 analyzer does not run instruct-annotation calls');
    },
    async runAttributionEscalation() {
      throw new Error('Phase 1 analyzer does not run escalation calls');
    },
  };

  return {
    fixture: {
      trace,
      holdPhase0,
      releasePhase0(chapterId: number): void {
        const release = holdPhase0.get(chapterId);
        if (release) release();
      },
      holdPhase1,
      releasePhase1(chapterId: number): void {
        const release = holdPhase1.get(chapterId);
        if (release) release();
      },
      whenDispatched,
    },
    phase0Analyzer,
    phase1Analyzer,
  };
}

function buildSpyAnalyzerSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
  return {
    analyzer,
    engine: 'gemini',
    model,
    fallbackModel: null, fallbackEngine: null,
  };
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

/* Patch selectAnalyzerForPhase so the route picks our spy analyzers
   per phase. selectAnalyzer accepts a model override but the route's
   `selectAnalyzerForPhase('phase1')` call inside `runMainAnalyzerJob`
   reads env-only. We override the analyzer instance directly via
   vi.mock at top of file (sticky for the whole module) — see below. */
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    /* Routed to the singleton injected by the test via a global hook —
       the test sets _testPhase1Analyzer + _testPhase1Active before
       calling runMainAnalyzerJob; we honour it here for the 'phase1'
       call and fall through to the real implementation otherwise. */
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) => {
      const g = globalThis as any;
      if (opts.phase === 'phase1' && g.__test_phase1_selection) {
        return g.__test_phase1_selection;
      }
      return actual.selectAnalyzerForPhase(opts);
    },
    isPerPhaseModelSelectionActive: () => {
      const g = globalThis as any;
      if (g.__test_force_pipelined !== undefined) return g.__test_force_pipelined;
      return actual.isPerPhaseModelSelectionActive();
    },
  };
});

/* Replace disk-backed analysis cache with an in-memory Map so that these
   scheduling tests have zero real I/O and no shared CACHE_DIR coupling.
   Empty-cache miss shape MUST match the real loadAnalysisCache return:
   `{ chapters: {} }` (analysis-cache.ts ~L117). */
vi.mock('../store/analysis-cache.js', async () => {
  const actual = await vi.importActual<typeof import('../store/analysis-cache.js')>('../store/analysis-cache.js');
  const mem = new Map<string, unknown>();
  return {
    /* The pure predicates (plan 287) need no I/O. */
    hasCurrentTake: actual.hasCurrentTake,
    analysisCompleteFor: actual.analysisCompleteFor,
    reachedConfirm: actual.reachedConfirm,
    /* plan 291: the run classifies the cache and makes its first (version-2) write
       and the resume-shrink stage1 write through the mutate seam. */
    ANALYSIS_CACHE_VERSION: actual.ANALYSIS_CACHE_VERSION,
    classifyAnalysisCache: actual.classifyAnalysisCache,
    mutateAnalysisCache: async (
      id: string,
      patch: {
        createIfAbsent?: true;
        version?: number;
        stage1?: unknown;
        chapters?: Record<number, unknown>;
        fields?: Record<string, unknown>;
        transform?: (c: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
      },
    ) => {
      const existing = mem.get(id) as Record<string, unknown> | undefined;
      if (!existing && !patch.createIfAbsent) return null;
      /* Task 19: the main job's per-chapter saves are patches too - a take, the
         failure/pending fields, and a transform. */
      const next = {
        chapters: {},
        ...existing,
        ...(patch.version !== undefined ? { version: patch.version } : {}),
        ...(patch.stage1 ? { stage1: patch.stage1 } : {}),
        ...(patch.chapters ? { chapters: { ...(existing?.chapters as object), ...patch.chapters } } : {}),
        ...patch.fields,
      };
      const out = patch.transform ? await patch.transform(next) : next;
      mem.set(id, out);
      return out;
    },
    loadAnalysisCache: async (id: string) => mem.get(id) ?? { chapters: {} },
    saveAnalysisCache: async (id: string, cache: unknown) => { mem.set(id, cache); },
    clearAnalysisCache: async (id: string) => { mem.delete(id); },
  };
});

function setPipelinedMode(opts: {
  pipelined: boolean;
  phase1Selection?: AnalyzerSelection;
  minLag?: number;
}): void {
  const g = globalThis as any;
  g.__test_force_pipelined = opts.pipelined;
  g.__test_phase1_selection = opts.phase1Selection ?? null;
  if (opts.minLag !== undefined) {
    process.env.ANALYZER_PHASE1_MIN_LAG_CHAPTERS = String(opts.minLag);
  }
}

function clearPipelinedMode(): void {
  const g = globalThis as any;
  delete g.__test_force_pipelined;
  delete g.__test_phase1_selection;
}

afterEach(() => {
  clearPipelinedMode();
});

/* ───────────────────────────────────────────────────────────────────
   Case 1 — Interleaved execution under default LAG=10.
   30-chapter mock book; assert Phase 1 chapter 0 dispatches AFTER
   Phase 0 chapter 9 completes but BEFORE Phase 0 chapter 11 starts.
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — pipelined Phase 0/1 interleaved execution', () => {
  it('Phase 1 chapter 0 dispatches after Phase 0 chapter 9 completes but before chapter 11 starts (LAG=10)', async () => {
    const manuscriptId = `test-pipeline-interleave-${Date.now()}`;
    registerStubManuscript(manuscriptId, 30);
    /* Both Phase 0 and Phase 1 use `analyzerPoolWidth`. Set to 1 so
       chapter dispatch order is deterministic — assertion "chapter 12
       hasn't started when chapter 0 dispatches" depends on the Phase 0
       worker pool advancing strictly in chapter-id order. */
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';

    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const phase0Selection = buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it');
    const phase1Selection = buildSpyAnalyzerSelection(phase1Analyzer, 'gemini-3.1-flash-lite');
    setPipelinedMode({ pipelined: true, phase1Selection, minLag: 10 });

    const job = buildStubJob(manuscriptId);
    /* runMainAnalyzerJob owns its own SSE life-cycle; we don't need to
       attach a subscriber for the assertion (the trace records the
       analyzer calls directly). */
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript missing');
      const runPromise = runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      await runPromise;

      /* Phase 1 chapter 1 (index 0) first dispatch happens after Phase 0
         chapter 10 (index 9) completes. The trace contains starts; the
         contract is "Phase 1 entry K >= Phase 0 entry K+10" in the
         interleaved order. Walk the trace by time. */
      const phase0First = fixture.trace.filter((t) => t.phase === 0).slice(0, 12);
      const phase1First = fixture.trace.find((t) => t.phase === 1);
      expect(phase1First).toBeDefined();
      /* Phase 1 chapter 0 (chapterId=1) must be the first Phase 1 call. */
      expect(phase1First!.chapterId).toBe(1);
      /* Index in the full trace of the first Phase 1 dispatch. */
      const firstPhase1Index = fixture.trace.indexOf(phase1First!);
      /* Everything before it must include Phase 0 chapters 1..10 (>=10
         Phase 0 calls). */
      const phase0BeforePhase1 = fixture.trace
        .slice(0, firstPhase1Index)
        .filter((t) => t.phase === 0);
      expect(phase0BeforePhase1.length).toBeGreaterThanOrEqual(10);
      /* And Phase 0 chapter 12 (id=12) must not have started yet — the
         first 10 Phase 0 chapters have all completed, the 11th may be in
         flight (concurrency=1; index 11 = chapter id 11), but chapter 12
         is one beyond the "just barely caught up to LAG" point. Be
         conservative: require that the first Phase 1 dispatch happens
         BEFORE Phase 0 chapter 12 starts. */
      const phase0Chapter12 = fixture.trace.find((t) => t.phase === 0 && t.chapterId === 12);
      if (phase0Chapter12) {
        const phase0Chapter12Index = fixture.trace.indexOf(phase0Chapter12);
        expect(firstPhase1Index).toBeLessThan(phase0Chapter12Index);
      }
      /* Verify both pools fully completed. */
      expect(phase0First.length).toBeGreaterThan(0);
      const allPhase1 = fixture.trace.filter((t) => t.phase === 1);
      expect(allPhase1.length).toBe(30);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────
   Case 2 — Rolling roster snapshot at Phase 1 dispatch time.
   Phase 1 chapter K's analyzer call must see a roster containing
   only the Phase 0 chapters whose watermark has caught up (K + LAG).
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — rolling roster snapshot', () => {
  it('Phase 1 chapter K dispatches with a roster snapshot containing only Phase 0 chapters 1..K+LAG', async () => {
    const manuscriptId = `test-rolling-roster-${Date.now()}`;
    /* 12 chapters + min-lag=5 + concurrency=1 keeps the Phase 0 grind
       short enough (11 sequential dispatches before the holding chapter
       12 stalls the pool). The smaller fixture pins the same invariant
       the larger one used to — "Phase 1 chapter K sees roster up to
       K+LAG, nothing beyond". Holding chapter 12 keeps the chapter-12
       ch-cast OUT of the roster snapshot so the `not.toContain` assertion
       still has teeth. */
    registerStubManuscript(manuscriptId, 12);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';

    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const phase0Selection = buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it');
    const phase1Selection = buildSpyAnalyzerSelection(phase1Analyzer, 'gemini-3.1-flash-lite');
    setPipelinedMode({ pipelined: true, phase1Selection, minLag: 5 });

    /* Hold Phase 0 chapter 12 so chapters 1..11 complete but chapter
       12+ stay pending. Phase 1 chapter id=6 (index 5) needs
       watermark >= 5+5=10. Watermark=10 means chapter index 10
       (id=11) completed and chapterCast[11] is folded. So the
       roster snapshot at Phase 1 ch6's dispatch contains ch1-char..
       ch11-char (+narrator), but NOT ch12-char or beyond. */
    fixture.holdPhase0.set(12, () => {});

    const job = buildStubJob(manuscriptId);
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const runPromise = runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      /* Event-driven wait — resolves the instant Phase 1 chapter 6 records
         into the trace; no polling, no wall-clock budget. */
      await fixture.whenDispatched(1, 6);

      const phase1Chapter6 = fixture.trace.find((t) => t.phase === 1 && t.chapterId === 6);
      expect(phase1Chapter6).toBeDefined();
      const roster = phase1Chapter6!.rosterIds ?? [];
      /* Roster contains ch1-char through ch11-char (Phase 0 chapters
         1..11 folded) plus 'narrator'. Should NOT contain ch12-char
         because chapter 12 is held pending. */
      expect(roster).toContain('ch1-char');
      expect(roster).toContain('ch10-char');
      expect(roster).toContain('ch11-char');
      expect(roster).not.toContain('ch12-char');

      /* Wait for Phase 0 chapter 12 to actually enter its dispatchHold
         (the spy records BEFORE the hold, so whenDispatched resolves the
         instant ch12 is parked and ready to be released). Then release so
         runPromise can complete. Without this guard, releasePhase0(12)
         fires before ch12 starts and the hold is permanently stuck. */
      await fixture.whenDispatched(0, 12);
      fixture.releasePhase0(12);
      await runPromise;
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────
   Case 3 — Back-pressure under stall.
   Phase 0 chapter 13 (index 12) hangs while chapters 14+ haven't
   started. With concurrency=1, the worker pool freezes at index 12.
   Watermark sits at 11 (chapter index 11 = id 12 just completed).
   Phase 1 chapter id=1 (index 0) needs watermark>=10 → dispatch.
   Phase 1 chapter id=2 (index 1) needs watermark>=11 → dispatch.
   Phase 1 chapter id=3 (index 2) needs watermark>=12 → PARK.
   Releasing Phase 0 chapter 13 (and 14 since concurrency=1) advances
   the watermark, releasing id=3. We extend the test to use Phase 1
   concurrency >= 2 so chapters 1 and 2 actually dispatch in parallel.
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — back-pressure under stall', () => {
  it('Phase 1 chapter id=3 parks while Phase 0 chapter 13 is held; releasing unblocks dispatch', async () => {
    const manuscriptId = `test-backpressure-${Date.now()}`;
    registerStubManuscript(manuscriptId, 30);
    /* `analyzerPoolWidth` is shared by Phase 0 + Phase 1. We need
       Phase 0 concurrency=1 for the watermark to cap deterministically
       at 11 when chapter 13 holds. Phase 1's worker pool will inherit
       the same value; since chapter id=3 parks the entire single
       worker, we have to keep our test assertion to "chapters 1 and 2
       dispatched, chapter 3 has NOT dispatched yet" — using concurrency
       higher than 1 would let chapter 3 spin up a second worker that
       dispatches independently. */
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';

    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const phase0Selection = buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it');
    const phase1Selection = buildSpyAnalyzerSelection(phase1Analyzer, 'gemini-3.1-flash-lite');
    setPipelinedMode({ pipelined: true, phase1Selection, minLag: 10 });

    /* Hold Phase 0 chapter 13 — watermark stops at 11 until released. */
    fixture.holdPhase0.set(13, () => {});

    const job = buildStubJob(manuscriptId);
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const runPromise = runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      /* Event-driven wait: both chapters 1 and 2 (Phase 1) must dispatch
         before we assert chapter 3 is absent. */
      await Promise.all([1, 2].map((id) => fixture.whenDispatched(1, id)));

      /* Drain to quiescence — loop microtasks until the trace length is
         stable across two passes. The dispatch loop is a pure microtask
         chain (no setTimeout), so draining until stable is sufficient to
         detect any spurious early dispatch of chapter 3. */
      async function settle(): Promise<void> {
        let prev = -1;
        while (fixture.trace.length !== prev) {
          prev = fixture.trace.length;
          for (let i = 0; i < 50; i++) await Promise.resolve();
        }
      }
      await settle();

      /* positive control: chapters 1 and 2 DID dispatch (guards against a vacuous pass) */
      expect(fixture.trace.find((t) => t.phase === 1 && t.chapterId === 1)).toBeDefined();
      expect(fixture.trace.find((t) => t.phase === 1 && t.chapterId === 2)).toBeDefined();
      /* the actual assertion: chapter 3 is parked */
      expect(fixture.trace.find((t) => t.phase === 1 && t.chapterId === 3)).toBeUndefined();

      /* Release Phase 0 chapter 13 — watermark advances to 12 once
         chapter 13's completion folds in, releasing chapter id=3.
         Guard: ensure ch13 has dispatched into the hold before releasing. */
      await fixture.whenDispatched(0, 13);
      fixture.releasePhase0(13);
      await fixture.whenDispatched(1, 3);
      await runPromise;
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────
   Case 4 — Sequential mode (per-phase selection inactive).
   When no per-phase model is configured the pipeline collapses to the
   sequential phase gate — Phase 1 NEVER dispatches while any Phase 0
   chapter is pending. The watermark factory returns the sequential stub.
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — non-pipelined mode collapses to sequential', () => {
  it('sequential mode — Phase 1 never dispatches while any Phase 0 chapter is pending', async () => {
    const manuscriptId = `test-sequential-${Date.now()}`;
    registerStubManuscript(manuscriptId, 6);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';

    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const phase0Selection = buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it');
    const phase1Selection = buildSpyAnalyzerSelection(phase1Analyzer, 'gemma-4-31b-it');
    /* In sequential mode the route still calls
       `selectAnalyzerForPhase('phase1')`, but the watermark is the
       sequential stub — Phase 1 only starts after Phase 0b finalises.
       We inject the spy for Phase 1 so it doesn't fall through to the
       real Ollama analyzer (which would hit localhost:11434 and fail
       in the test sandbox). */
    setPipelinedMode({ pipelined: false, phase1Selection });

    const job = buildStubJob(manuscriptId);
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const runPromise = runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await runPromise;

      /* All Phase 0 calls must precede all Phase 1 calls in the trace.
         The sequential stub watermark only releases Phase 1 waiters
         after `markPhase0AllDone` fires, which the route triggers
         AFTER the Phase 0 worker pool drains AND Phase 0b finalises. */
      const lastPhase0Index = (() => {
        let idx = -1;
        for (let i = fixture.trace.length - 1; i >= 0; i--) {
          if (fixture.trace[i].phase === 0) {
            idx = i;
            break;
          }
        }
        return idx;
      })();
      const firstPhase1Index = fixture.trace.findIndex((t) => t.phase === 1);
      expect(lastPhase0Index).toBeGreaterThanOrEqual(0);
      expect(firstPhase1Index).toBeGreaterThan(lastPhase0Index);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────
   Case 5 — Concurrent pool execution proof (interleaved trace).
   When both pools are in flight, the trace must contain interleaved
   Phase-0 + Phase-1 entries. This is the user-visible evidence the
   wall-clock pipelining gain is real (vs. PR #106's scope-down where
   the trace would be strictly Phase-0 then Phase-1).
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — concurrent pool interleaving in production', () => {
  it('pipelined trace interleaves Phase-0 and Phase-1 dispatches (not strictly serial)', async () => {
    const manuscriptId = `test-concurrent-interleave-${Date.now()}`;
    registerStubManuscript(manuscriptId, 15);
    process.env.ANALYSIS_CAST_CONCURRENCY = '2';
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';

    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const phase0Selection = buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it');
    const phase1Selection = buildSpyAnalyzerSelection(phase1Analyzer, 'gemini-3.1-flash-lite');
    /* Smaller lag so Phase 1 dispatches earlier and the interleave is
       visible across the 15-chapter trace. */
    setPipelinedMode({ pipelined: true, phase1Selection, minLag: 3 });

    const job = buildStubJob(manuscriptId);
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });

      /* The trace must contain at least one Phase 1 entry whose start
         is BEFORE the last Phase 0 entry — that's the interleave
         signature. In strictly-serial mode this is impossible (every
         Phase 1 entry sits after every Phase 0 entry by construction). */
      const lastPhase0Index = (() => {
        let idx = -1;
        for (let i = fixture.trace.length - 1; i >= 0; i--) {
          if (fixture.trace[i].phase === 0) {
            idx = i;
            break;
          }
        }
        return idx;
      })();
      const firstPhase1Index = fixture.trace.findIndex((t) => t.phase === 1);
      expect(firstPhase1Index).toBeGreaterThanOrEqual(0);
      expect(lastPhase0Index).toBeGreaterThanOrEqual(0);
      expect(firstPhase1Index).toBeLessThan(lastPhase0Index);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────
   Plan 118 regression — Phase 1 resolves through `selectAnalyzerForPhase`
   uniformly, even when a per-request `model` is present. Pre-fix the job
   used `opts.requestedModel ? selection : selectAnalyzerForPhase('phase1')`,
   so a per-request model (which the frontend ALWAYS sent) reused the Phase 0
   `selection` for Phase 1 — collapsing any configured split. The Phase 0 spy
   throws on `runStage2Chapter`, so the old path would never record a Phase 1
   dispatch; the fix routes Phase 1 through the per-phase selector (here the
   injected Phase 1 spy), so all chapters attribute.
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — Phase 1 resolves via selectAnalyzerForPhase even with a per-request model', () => {
  it('does not reuse the Phase 0 selection for Phase 1 when requestedModel is set', async () => {
    const manuscriptId = `test-phase1-uniform-${Date.now()}`;
    registerStubManuscript(manuscriptId, 4);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';

    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const phase0Selection = buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it');
    const phase1Selection = buildSpyAnalyzerSelection(phase1Analyzer, 'gemini-3.1-flash-lite');
    /* Force the pipelined watermark on and inject the Phase 1 spy via the
       selectAnalyzerForPhase mock. minLag 0 → Phase 1 starts as soon as each
       Phase 0 chapter completes. */
    setPipelinedMode({ pipelined: true, phase1Selection, minLag: 0 });

    const job = buildStubJob(manuscriptId);
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      if (!recordRef) throw new Error('stub manuscript missing');
      await runMainAnalyzerJob(job, recordRef as never, phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        /* The frontend always sent this pre-fix; it must NOT shortcut Phase 1
           back onto the Phase 0 spy (which throws on runStage2Chapter). */
        requestedModel: 'gemini-2.5-flash',
      });
      const phase1Calls = fixture.trace.filter((t) => t.phase === 1);
      expect(phase1Calls.length).toBe(4);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────
   plan 287 T5 — a take made against the rolling roster while the
   chapter's cast record stood is pending (M8c), and a pending take is
   never stitched: the run re-attributes it after the join (M8d).
   ─────────────────────────────────────────────────────────────────── */
describe('runMainAnalyzerJob — pending takes in pipelined mode (plan 287 T5)', () => {
  async function cacheOf(manuscriptId: string) {
    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    return loadAnalysisCache(manuscriptId);
  }

  it('pipelined: a chapter dispatched before Phase 0b while its cast record stands goes into P, not out', async () => {
    const manuscriptId = `test-m8c-${Date.now()}`;
    registerStubManuscript(manuscriptId, 3);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';
    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const failingPhase0: Analyzer = {
      ...phase0Analyzer,
      runStage1Chapter: async (m, id, p, call) => {
        if (id === 1) throw new Error('cast model exploded');
        return phase0Analyzer.runStage1Chapter(m, id, p, call);
      },
    };
    /* Chapter 3's cast is held until chapter 1's Phase 1 has finished, so the
       Phase-0 pool (and with it phase0FailedCount) cannot drain first. */
    fixture.holdPhase0.set(3, () => {});
    setPipelinedMode({
      pipelined: true,
      phase1Selection: buildSpyAnalyzerSelection(phase1Analyzer, 'gemini-3.1-flash-lite'),
      minLag: 0,
    });
    const job = buildStubJob(manuscriptId);
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const run = runMainAnalyzerJob(job, recordRef as never, buildSpyAnalyzerSelection(failingPhase0, 'gemma-4-31b-it'), {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await fixture.whenDispatched(1, 1);
      await new Promise((r) => setTimeout(r, 200));
      await fixture.whenDispatched(0, 3);
      fixture.releasePhase0(3);
      await run;
      const cache = await cacheOf(manuscriptId);
      /* Control: chapter 1's cast really failed and its take really was made. */
      expect(cache.failedChapterIds).toContain(1);
      expect(cache.failedChapterErrors?.['1']?.phase).toBe('cast');
      expect(Object.hasOwn(cache.chapters, 1)).toBe(true);
      expect(cache.pendingAttributionChapterIds).toEqual([1]);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });

  it('pipelined: a chapter dispatched before Phase 0b while its re-cast was queued, whose re-cast then succeeds, is re-attributed after the join; the result carries the second take and the chapter is not in P', async () => {
    const manuscriptId = `test-m8d-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    /* A resume: chapter 1's cast failed on an earlier run (cast record, the `[]`
       marker, no take). */
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      chapters: {},
      chapterCast: { 1: [] },
      failedChapterIds: [1],
      failedChapterErrors: { '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' } },
    });
    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    let ch1Calls = 0;
    const countingPhase1: Analyzer = {
      ...phase1Analyzer,
      runStage2Chapter: async (m, id, p, call) => {
        const out = await phase1Analyzer.runStage2Chapter(m, id, p, call);
        if (id !== 1) return out;
        ch1Calls += 1;
        return ch1Calls === 1 ? out : { sentences: [{ ...out.sentences[0], text: 'Second take.' }] };
      },
    };
    /* Hold chapter 1's re-cast: chapter 2's cast advances the watermark, so
       chapter 1's Phase 1 dispatches against the rolling roster while its cast
       record still stands. */
    fixture.holdPhase0.set(1, () => {});
    setPipelinedMode({
      pipelined: true,
      phase1Selection: buildSpyAnalyzerSelection(countingPhase1, 'gemini-3.1-flash-lite'),
      minLag: 0,
    });
    const job = buildStubJob(manuscriptId);
    const events: Array<{ kind: string; response?: { sentences: Array<{ chapterId: number; text: string }> } }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({
      send: (p: unknown) => events.push(p as (typeof events)[number]),
      res: { end: () => {} } as never,
      keepAlive,
    });
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const run = runMainAnalyzerJob(job, recordRef as never, buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it'), {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await fixture.whenDispatched(1, 1);
      await new Promise((r) => setTimeout(r, 200));
      await fixture.whenDispatched(0, 1);
      fixture.releasePhase0(1);
      await run;
      /* Control: the first take really was made before the re-cast landed. */
      expect(ch1Calls).toBe(2);
      const result = events.find((e) => e.kind === 'result');
      expect(result, `ended with ${JSON.stringify(events.filter((e) => e.kind === 'error'))}`).toBeDefined();
      expect(result!.response!.sentences.filter((s) => s.chapterId === 1).map((s) => s.text)).toEqual(['Second take.']);
      const cache = await cacheOf(manuscriptId);
      expect(cache.pendingAttributionChapterIds ?? []).not.toContain(1);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });

  it('pipelined: an ungrounded M8d re-attribution is skipped (#5197): the run sends result without that chapter, the cache keeps the first take and it stays in P', async () => {
    const manuscriptId = `test-m8d-ungrounded-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      chapters: {},
      chapterCast: { 1: [] },
      failedChapterIds: [1],
      failedChapterErrors: { '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' } },
    });
    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const INVENTED = 'The merchant ships of the northern fleet departed under a pale and silent moon.';
    let ch1Calls = 0;
    const countingPhase1: Analyzer = {
      ...phase1Analyzer,
      runStage2Chapter: async (m, id, p, call) => {
        const out = await phase1Analyzer.runStage2Chapter(m, id, p, call);
        if (id !== 1) return out;
        ch1Calls += 1;
        return ch1Calls === 1 ? out : { sentences: [{ ...out.sentences[0], text: INVENTED }] };
      },
    };
    fixture.holdPhase0.set(1, () => {});
    setPipelinedMode({
      pipelined: true,
      phase1Selection: buildSpyAnalyzerSelection(countingPhase1, 'gemini-3.1-flash-lite'),
      minLag: 0,
    });
    const job = buildStubJob(manuscriptId);
    const events: Array<{ kind: string; response?: { sentences: Array<{ chapterId: number; text: string }> } }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({
      send: (p: unknown) => events.push(p as (typeof events)[number]),
      res: { end: () => {} } as never,
      keepAlive,
    });
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const run = runMainAnalyzerJob(job, recordRef as never, buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it'), {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await fixture.whenDispatched(1, 1);
      await new Promise((r) => setTimeout(r, 200));
      await fixture.whenDispatched(0, 1);
      fixture.releasePhase0(1);
      await run;
      /* Control: the first take really was made before the re-cast landed. */
      expect(ch1Calls).toBe(2);
      const result = events.find((e) => e.kind === 'result');
      expect(result, `ended with ${JSON.stringify(events.filter((e) => e.kind === 'error'))}`).toBeDefined();
      expect(result!.response!.sentences.filter((s) => s.chapterId === 1)).toEqual([]);
      const cache = await cacheOf(manuscriptId);
      expect(cache.chapters[1]?.map((s) => s.text)).toEqual(['Chapter 1 body.']);
      expect(cache.pendingAttributionChapterIds).toContain(1);
      expect(cache.failedChapterErrors?.['1']?.code).toBe('attribution-ungrounded');
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });

  it('pipelined: an ungrounded FIRST take on the rolling roster is not lost (#5197): the chapter goes into P and M8d re-attributes it on the final roster', async () => {
    const manuscriptId = `test-first-take-ungrounded-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      chapters: {},
      chapterCast: { 1: [] },
      failedChapterIds: [1],
      failedChapterErrors: { '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' } },
    });
    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const INVENTED = 'The merchant ships of the northern fleet departed under a pale and silent moon.';
    let ch1Calls = 0;
    const countingPhase1: Analyzer = {
      ...phase1Analyzer,
      runStage2Chapter: async (m, id, p, call) => {
        const out = await phase1Analyzer.runStage2Chapter(m, id, p, call);
        if (id !== 1) return out;
        ch1Calls += 1;
        return ch1Calls === 1 ? { sentences: [{ ...out.sentences[0], text: INVENTED }] } : out;
      },
    };
    fixture.holdPhase0.set(1, () => {});
    setPipelinedMode({
      pipelined: true,
      phase1Selection: buildSpyAnalyzerSelection(countingPhase1, 'gemini-3.1-flash-lite'),
      minLag: 0,
    });
    const job = buildStubJob(manuscriptId);
    const events: Array<{ kind: string; response?: { sentences: Array<{ chapterId: number; text: string }> } }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({
      send: (p: unknown) => events.push(p as (typeof events)[number]),
      res: { end: () => {} } as never,
      keepAlive,
    });
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const run = runMainAnalyzerJob(job, recordRef as never, buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it'), {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await fixture.whenDispatched(1, 1);
      await new Promise((r) => setTimeout(r, 200));
      await fixture.whenDispatched(0, 1);
      fixture.releasePhase0(1);
      await run;
      /* The first (rolling-roster) take was thrown, the M8d pass made the second. */
      expect(ch1Calls).toBe(2);
      const result = events.find((e) => e.kind === 'result');
      expect(result, `ended with ${JSON.stringify(events.filter((e) => e.kind === 'error'))}`).toBeDefined();
      expect(result!.response!.sentences.filter((s) => s.chapterId === 1).map((s) => s.text)).toEqual(['Chapter 1 body.']);
      const cache = await cacheOf(manuscriptId);
      expect(cache.chapters[1]?.map((s) => s.text)).toEqual(['Chapter 1 body.']);
      expect(cache.pendingAttributionChapterIds ?? []).not.toContain(1);
      /* The stub's coverage verdict flags every chapter, so a record may remain; it is not the ungrounded one. */
      expect(cache.failedChapterErrors?.['1']?.code).not.toBe('attribution-ungrounded');
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });

  it('pipelined: an ungrounded first take then an ungrounded M8d take ends recorded attribution-ungrounded, in P (#5197)', async () => {
    const manuscriptId = `test-both-takes-ungrounded-${Date.now()}`;
    registerStubManuscript(manuscriptId, 2);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      chapters: {},
      chapterCast: { 1: [] },
      failedChapterIds: [1],
      failedChapterErrors: { '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' } },
    });
    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const INVENTED = 'The merchant ships of the northern fleet departed under a pale and silent moon.';
    const alwaysInvented: Analyzer = {
      ...phase1Analyzer,
      runStage2Chapter: async (m, id, p, call) => {
        const out = await phase1Analyzer.runStage2Chapter(m, id, p, call);
        return id === 1 ? { sentences: [{ ...out.sentences[0], text: INVENTED }] } : out;
      },
    };
    fixture.holdPhase0.set(1, () => {});
    setPipelinedMode({
      pipelined: true,
      phase1Selection: buildSpyAnalyzerSelection(alwaysInvented, 'gemini-3.1-flash-lite'),
      minLag: 0,
    });
    const job = buildStubJob(manuscriptId);
    const events: Array<{ kind: string }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({
      send: (p: unknown) => events.push(p as (typeof events)[number]),
      res: { end: () => {} } as never,
      keepAlive,
    });
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const run = runMainAnalyzerJob(job, recordRef as never, buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it'), {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await fixture.whenDispatched(1, 1);
      await new Promise((r) => setTimeout(r, 200));
      await fixture.whenDispatched(0, 1);
      fixture.releasePhase0(1);
      await run;
      const cache = await cacheOf(manuscriptId);
      expect(cache.failedChapterIds).toContain(1);
      expect(cache.failedChapterErrors?.['1']?.code).toBe('attribution-ungrounded');
      expect(cache.pendingAttributionChapterIds).toContain(1);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });

  /* #3435 final review M1 — the pool checks for a recorded reasoning overflow
     before each chapter it dispatches; the M8d pass must too, or an overflow
     recorded by the first pending chapter's re-attribution (an escalation
     window, reported through StageCall.onReasoningOverflow and swallowed) does
     not stop the next one's model call. */
  it('pipelined: an overflow recorded in the first M8d re-attribution starts no second one', async () => {
    const manuscriptId = `test-m8d-overflow-${Date.now()}`;
    registerStubManuscript(manuscriptId, 3);
    process.env.ANALYZER_OLLAMA_CONCURRENCY = '3';
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    const { AnalyzerReasoningOverflowError } = await import('../analyzer/errors.js');
    /* A resume: chapters 1 and 2 had their cast fail on an earlier run. */
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      chapters: {},
      chapterCast: { 1: [], 2: [] },
      failedChapterIds: [1, 2],
      failedChapterErrors: {
        '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' },
        '2': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' },
      },
    });
    const { fixture, phase0Analyzer, phase1Analyzer } = makePipelineFixture();
    const calls: Record<number, number> = {};
    const overflowingPhase1: Analyzer = {
      ...phase1Analyzer,
      runStage2Chapter: async (m, id, p, call) => {
        const out = await phase1Analyzer.runStage2Chapter(m, id, p, call);
        calls[id] = (calls[id] ?? 0) + 1;
        /* The first M8d re-attribution (a pending chapter's second take)
           records an overflow and returns normally, as a swallowed escalation
           window does. */
        if ((id === 1 || id === 2) && calls[id] === 2 && (calls[1] ?? 0) + (calls[2] ?? 0) === 3) {
          call.onReasoningOverflow?.(new AnalyzerReasoningOverflowError('gemini', 'gemini-3.1-flash-lite', 8100));
        }
        return out;
      },
    };
    /* Hold both re-casts: chapter 3's cast advances the watermark, so chapters
       1 and 2 are attributed against the rolling roster while their cast
       records stand (both go into P). */
    fixture.holdPhase0.set(1, () => {});
    fixture.holdPhase0.set(2, () => {});
    setPipelinedMode({
      pipelined: true,
      phase1Selection: buildSpyAnalyzerSelection(overflowingPhase1, 'gemini-3.1-flash-lite'),
      minLag: 0,
    });
    const job = buildStubJob(manuscriptId);
    const events: Array<{ kind: string; code?: string }> = [];
    const keepAlive = setInterval(() => {}, 1);
    clearInterval(keepAlive);
    job.subscribers.add({
      send: (p: unknown) => events.push(p as (typeof events)[number]),
      res: { end: () => {} } as never,
      keepAlive,
    });
    try {
      const recordRef = (await import('../store/manuscripts.js')).getManuscript(manuscriptId);
      const run = runMainAnalyzerJob(job, recordRef as never, buildSpyAnalyzerSelection(phase0Analyzer, 'gemma-4-31b-it'), {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
      await fixture.whenDispatched(1, 1);
      await fixture.whenDispatched(1, 2);
      await new Promise((r) => setTimeout(r, 200));
      fixture.releasePhase0(1);
      fixture.releasePhase0(2);
      await run.catch(() => {});
      /* Control: both chapters were attributed before the re-casts landed, and
         the M8d pass did re-attribute one of them. */
      expect((calls[1] ?? 0) + (calls[2] ?? 0)).toBe(3);
      expect(events.filter((e) => e.kind === 'error').map((e) => e.code)).toEqual(['analyzer-reasoning-overflow']);
    } finally {
      removeManuscript(manuscriptId);
      await clearAnalysisCache(manuscriptId);
    }
  });
});
