/* #5703 step 2 - a cloud escalation's reasoning overflow is tagged 'escalation' where
   attributeChapterStage2 chooses the window's analyzer, so the terminal headline names the phase model AND the escalation model.
   Route level, for both the main and the subset route. The harness is analysis.reasoning-overflow.test.ts's
   (kept out of that file: the file-wide GeminiAnalyzer mock below would reach its other cases).

   The untagged quoted line below flags a crossExamine window, which is what sends a chapter to
   escalation; case (a)'s positive control proves the fixture reaches escalation. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Analyzer, AnalyzerSelection, StageCall } from '../analyzer/index.js';
import type { CharacterOutput, Stage1ChapterOutput, Stage2ChapterOutput } from '../handoff/schemas.js';
import type { AnalysisJob } from './analysis.js';

const { detectOllamaDeviceMock, setLastKnownAnalyzerDeviceMock, geminiCtorOptions } = vi.hoisted(() => {
  /* Never read the operator's real settings file (a saved Gemini key would defeat case (c)). */
  process.env.USER_SETTINGS_FILE = `${process.env.TEMP ?? process.env.TMPDIR ?? '.'}/escalation-headline-no-settings-${process.pid}.json`;
  return {
    detectOllamaDeviceMock: vi.fn(async (): Promise<'cuda' | 'cpu' | 'unknown'> => 'cuda'),
    setLastKnownAnalyzerDeviceMock: vi.fn(),
    geminiCtorOptions: [] as Array<{ apiKey: string; model: string }>,
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: detectOllamaDeviceMock,
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: setLastKnownAnalyzerDeviceMock,
}));
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) => {
      const g = globalThis as Record<string, unknown>;
      if (opts.phase === 'phase1' && g.__escalation_headline_test_phase1_selection) {
        return g.__escalation_headline_test_phase1_selection;
      }
      return actual.selectAnalyzerForPhase(opts as Parameters<typeof actual.selectAnalyzerForPhase>[0]);
    },
    isPerPhaseModelSelectionActive: () => false,
  };
});
/* The cloud-escalation analyzer buildCloudEscalationAnalyzer() returns: records its options, and its
   escalation call reports a reasoning overflow through the hook, then returns null (the contract the
   real StageRunner honours). */
vi.mock('../analyzer/gemini.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/gemini.js')>();
  const { AnalyzerReasoningOverflowError } = await import('../analyzer/errors.js');
  class FakeGeminiAnalyzer {
    readonly model: string;
    constructor(opts: { apiKey: string; model: string }) {
      geminiCtorOptions.push({ apiKey: opts.apiKey, model: opts.model });
      this.model = opts.model;
    }
    async runAttributionEscalation(
      _m: string,
      _chapterId: number,
      _w: number,
      _p: string,
      call: StageCall,
    ): Promise<null> {
      call.onReasoningOverflow?.(new AnalyzerReasoningOverflowError('gemini', this.model, 8100));
      return null;
    }
  }
  return { ...actual, GeminiAnalyzer: FakeGeminiAnalyzer };
});

const AUTHOR = 'Escalation Headline Author';
const SERIES = 'Standalones';
const MODEL = 'gemini-3.6-flash';
const CLOUD_MODEL = 'gemini-3.5-flash-lite';
const BODIES: Record<number, string> = {
  1: '"The plan is set." Silence followed.',
  2: '"The plan is set." Nobody moved.',
};
const CHAPTER_TITLES: Record<number, string> = { 1: 'Chapter One', 2: 'Chapter Two' };

let workspaceRoot: string;
const ENV_KEYS = ['ANALYZER_OLLAMA_CONCURRENCY', 'STAGE2_COVERAGE_RETRIES', 'ATTRIBUTION_ESCALATION', 'GEMINI_API_KEY', 'GEMINI_MODEL'] as const;
const originalEnv: Record<string, string | undefined> = {};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeAll(() => {
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k];
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-escalation-headline-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.ANALYZER_OLLAMA_CONCURRENCY = '1';
  process.env.STAGE2_COVERAGE_RETRIES = '0';
});

beforeAll(async () => {
  await import('./analysis.js');
}, 120_000);

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
  for (const k of ENV_KEYS) restoreEnv(k, originalEnv[k]);
});

afterEach(async () => {
  delete (globalThis as Record<string, unknown>).__escalation_headline_test_phase1_selection;
  for (const k of ['ATTRIBUTION_ESCALATION', 'GEMINI_API_KEY', 'GEMINI_MODEL'] as const) restoreEnv(k, originalEnv[k]);
  geminiCtorOptions.length = 0;
  const { _resetUserSettingsCache } = await import('../workspace/user-settings.js');
  _resetUserSettingsCache();
});

function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
  return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
}

function stage2For(chapterId: number): Stage2ChapterOutput {
  return {
    sentences: [{ id: chapterId * 100 + 1, chapterId, characterId: 'nova', confidence: 0.9, text: BODIES[chapterId] }],
  };
}

/** The roster the Phase-0 stub returns and the seeded cache below carries. Its
    evidence quote appears verbatim in every BODIES entry, so Phase 0b's
    verifyEvidenceAgainstSource / dropEvidencelessCast keep it. */
function novaCharacter(): CharacterOutput {
  return { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] };
}

function stubAnalyzer(over: Partial<Analyzer>): Analyzer {
  return {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
      return stage2For(chapterId);
    },
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
    ...over,
  };
}

/** A workspace book, its ManuscriptRecord, a main job and the Phase-0 selection.

    `opts.fullCache` additionally seeds a cache that already carries Phase 0's
    stage1. Without it the SUBSET cases never reach their Phase-1 loop —
    runSubsetAnalyzerJob bails at `!stage1Existed`, so `toRun` is never
    dispatched. The main-route cases build their own cache state. Mirrors the
    subset fixture in analysis.merge-base-detect.test.ts:646-650, which seeds
    stage1 for the same branch. */
async function seedBook(
  label: string,
  chapterIds: readonly number[] = [1, 2],
  opts: { fullCache?: boolean; unconfirmed?: boolean } = {},
): Promise<{
  manuscriptId: string;
  bookDir: string;
  job: AnalysisJob;
  phase0Selection: AnalyzerSelection;
}> {
  const manuscriptId = `test-escalation-headline-${label}-${Date.now()}-${Math.random()}`;
  const title = `Escalation Headline ${label}`;
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });

  const { makeBookId } = await import('../workspace/paths.js');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: makeBookId(AUTHOR, SERIES, title),
      manuscriptId,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      /* `unconfirmed`: a book that has not reached Confirm (#3435 decision F),
         so the subset result gate S14 is not relaxed for it (O2). */
      castConfirmed: !opts.unconfirmed,
      language: 'en',
      chapters: chapterIds.map((id) => ({
        id,
        title: CHAPTER_TITLES[id],
        slug: `0${id}-${CHAPTER_TITLES[id].toLowerCase().replace(' ', '-')}`,
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    join(bookDir, 'manuscript.md'),
    chapterIds.map((id) => `# ${CHAPTER_TITLES[id]}\n\n${BODIES[id]}\n`).join('\n'),
  );

  const { putManuscript } = await import('../store/manuscripts.js');
  putManuscript({
    manuscriptId,
    format: 'plaintext',
    title,
    wordCount: 12,
    byteSize: 100,
    uploadedAt: new Date().toISOString(),
    sourceText: chapterIds.map((id) => BODIES[id]).join('\n\n'),
    chapterHints: chapterIds.map((id) => ({ id, title: CHAPTER_TITLES[id], body: BODIES[id] })),
    bookDir,
  });

  if (opts.fullCache) {
    /* The subset (Retry) route only reaches Phase 1 on a book whose cache
       already looks like a finished main run: `stage1Existed = !!cache.stage1`
       is the clean signal that picks flow (a) — attribute the new chapters —
       over flow (b), which ends after Phase 0a (analysis.ts:7104-7119). Seeding
       `{ chapters: {}, stage1 }` is exactly what analysis.merge-base-detect.test.ts
       seeds for the same route (:650). Phase 0a still runs for every toRun
       chapter and fills chapterCast, so the coverage gate past it passes. */
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(manuscriptId, {
      version: 2,
      chapters: {},
      stage1: {
        characters: [novaCharacter()],
        chapters: chapterIds.map((id) => ({ id, title: CHAPTER_TITLES[id] })),
      },
    });
  }

  const phase0Analyzer = stubAnalyzer({
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      return { characters: [novaCharacter()] };
    },
    runStage2Chapter: () => Promise.reject(new Error('Phase-0 analyzer does not run Phase-1 calls')),
  });

  const job = {
    controller: new AbortController(),
    subscribers: new Set(),
    manuscriptId,
    kind: 'main',
    bookDir,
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
  } as unknown as AnalysisJob;

  return { manuscriptId, bookDir, job, phase0Selection: buildSelection(phase0Analyzer, 'phase0-model') };
}

interface CapturedEvent {
  kind: string;
  code?: string;
  [k: string]: unknown;
}

function captureEvents(job: AnalysisJob, onError?: () => void): CapturedEvent[] {
  const events: CapturedEvent[] = [];
  const keepAlive = setInterval(() => {}, 100_000);
  clearInterval(keepAlive);
  job.subscribers.add({
    send: (payload: unknown) => {
      const ev = payload as CapturedEvent;
      events.push(ev);
      if (ev.kind === 'error') onError?.();
    },
    res: { end: () => {} } as unknown as import('express').Response,
    keepAlive,
  });
  return events;
}

/* The two `-to-` modes flip the live ATTRIBUTION_ESCALATION knob inside the phase's first stage-2 call,
   i.e. after the route built (or did not build) its job-start escalation analyzer. */
type Mode = 'local' | 'cloud' | 'cloud-nokey' | 'cloud-to-local' | 'local-to-cloud';

async function runCase(route: 'main' | 'subset', mode: Mode) {
  const { AnalyzerReasoningOverflowError, servedByOf } = await import('../analyzer/errors.js');
  const seed = await seedBook(`${route}-${mode}`, [1, 2], { fullCache: route === 'subset' });
  const { _resetUserSettingsCache } = await import('../workspace/user-settings.js');
  if (mode === 'local' || mode === 'local-to-cloud') delete process.env.ATTRIBUTION_ESCALATION;
  else process.env.ATTRIBUTION_ESCALATION = 'cloud';
  if (mode === 'cloud' || mode === 'cloud-to-local') process.env.GEMINI_API_KEY = 'test-key';
  else delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_MODEL = CLOUD_MODEL;
  _resetUserSettingsCache();
  /* In local mode the phase's own analyzer reports the overflow; in cloud mode it must NOT be called. */
  const escalate = vi.fn(async (_m: string, _chapterId: number, _w: number, _p: string, call: StageCall) => {
    if (mode === 'local') call.onReasoningOverflow?.(new AnalyzerReasoningOverflowError('gemini', MODEL, 8100));
    if (mode === 'cloud-to-local') call.onReasoningOverflow?.(new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', 8100));
    return null;
  });
  let flipped = false;
  const phase1Selection = buildSelection(
    stubAnalyzer({
      runAttributionEscalation: escalate,
      async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
        if (!flipped && (mode === 'cloud-to-local' || mode === 'local-to-cloud')) {
          flipped = true;
          if (mode === 'cloud-to-local') delete process.env.ATTRIBUTION_ESCALATION;
          else {
            process.env.ATTRIBUTION_ESCALATION = 'cloud';
            process.env.GEMINI_API_KEY = 'test-key';
          }
          _resetUserSettingsCache();
        }
        return stage2For(chapterId);
      },
    }),
    MODEL,
  );
  const { runMainAnalyzerJob, runSubsetAnalyzerJob } = await import('./analysis.js');
  const { getManuscript, removeManuscript } = await import('../store/manuscripts.js');
  const { clearAnalysisCache } = await import('../store/analysis-cache.js');
  try {
    const record = getManuscript(seed.manuscriptId)!;
    let job: AnalysisJob;
    let events: CapturedEvent[];
    if (route === 'main') {
      (globalThis as Record<string, unknown>).__escalation_headline_test_phase1_selection = phase1Selection;
      job = seed.job;
      events = captureEvents(job);
      await runMainAnalyzerJob(job, record as never, seed.phase0Selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      job = { ...seed.job, kind: 'subset', subsetChapterIds: [1, 2] } as unknown as AnalysisJob;
      events = captureEvents(job);
      await runSubsetAnalyzerJob(job, record as never, seed.phase0Selection, phase1Selection, record.chapterHints, false);
    }
    return { escalate, job, events, bookDir: seed.bookDir, servedBy: servedByOf(job.reasoningOverflowError) };
  } finally {
    removeManuscript(seed.manuscriptId);
    await clearAnalysisCache(seed.manuscriptId);
  }
}

describe("a cloud escalation's reasoning overflow names the escalation in the headline (#5703)", () => {
  for (const route of ['main', 'subset'] as const) {
    it(`${route} route (a) local escalation: the headline names the phase model only, and no tag is set`, async () => {
      const r = await runCase(route, 'local');
      /* Positive control: this fixture reaches escalation, and the overflow came from it. */
      expect(r.escalate).toHaveBeenCalled();
      const err = r.events.find((e) => e.kind === 'error')!;
      expect(err.code).toBe('analyzer-reasoning-overflow');
      expect(err.message).toContain('Gemini 3.6 Flash spent its whole output budget reasoning on chapter');
      expect(err.message).not.toContain('escalated to');
      expect(r.servedBy).toBeUndefined();
      expect(geminiCtorOptions).toEqual([]);
    }, 60_000);

    it(`${route} route (b) cloud escalation: the headline names the phase model AND the escalation model`, async () => {
      const r = await runCase(route, 'cloud');
      expect(geminiCtorOptions).toEqual([{ apiKey: 'test-key', model: CLOUD_MODEL }]);
      /* The escalation really ran on the cloud analyzer, not the phase's own. */
      expect(r.escalate).not.toHaveBeenCalled();
      const err = r.events.find((e) => e.kind === 'error')!;
      expect(err.code).toBe('analyzer-reasoning-overflow');
      expect(err.message).toContain(
        `Gemini 3.6 Flash escalated to Gemini (${CLOUD_MODEL}), which spent its whole output budget reasoning on chapter`,
      );
      expect(err.detail).toContain(`transport=gemini model=${CLOUD_MODEL}`);
      expect(r.servedBy).toBe('escalation');
      const { analysisStateJsonPath } = await import('../workspace/paths.js');
      await vi.waitFor(
        () =>
          expect(JSON.parse(readFileSync(analysisStateJsonPath(r.bookDir), 'utf8'))).toMatchObject({
            state: 'halted',
            haltCode: 'analyzer-reasoning-overflow',
          }),
        { timeout: 5_000, interval: 50 },
      );
    }, 60_000);

    it(`${route} route (c) cloud mode with no key: no escalation call, no overflow, no error`, async () => {
      const r = await runCase(route, 'cloud-nokey');
      expect(geminiCtorOptions).toEqual([]);
      expect(r.escalate).not.toHaveBeenCalled();
      expect(r.job.reasoningOverflowed).toBeUndefined();
      expect(r.events.filter((e) => e.kind === 'error')).toEqual([]);
    }, 60_000);

    it(`${route} route (d) knob flipped cloud -> local mid-run: the window ran on the phase analyzer, so no escalation is named`, async () => {
      const r = await runCase(route, 'cloud-to-local');
      expect(r.escalate).toHaveBeenCalled();
      const err = r.events.find((e) => e.kind === 'error')!;
      expect(err.code).toBe('analyzer-reasoning-overflow');
      expect(err.message).toContain('Gemini 3.6 Flash spent its whole output budget reasoning on chapter');
      expect(err.message).not.toContain('escalated to');
      expect(err.detail).toContain('transport=ollama model=qwen3.5:4b');
      expect(r.servedBy).toBeUndefined();
    }, 60_000);

    it(`${route} route (e) knob flipped local -> cloud mid-run: the window ran on the cloud analyzer, so the escalation is named`, async () => {
      const r = await runCase(route, 'local-to-cloud');
      expect(r.escalate).not.toHaveBeenCalled();
      const err = r.events.find((e) => e.kind === 'error')!;
      expect(err.code).toBe('analyzer-reasoning-overflow');
      expect(err.message).toContain(
        `Gemini 3.6 Flash escalated to Gemini (${CLOUD_MODEL}), which spent its whole output budget reasoning on chapter`,
      );
      expect(err.detail).toContain(`transport=gemini model=${CLOUD_MODEL}`);
      expect(r.servedBy).toBe('escalation');
    }, 60_000);
  }
});
