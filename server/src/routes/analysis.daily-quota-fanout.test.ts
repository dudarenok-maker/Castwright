/* #5530 step 2 — job-level pin: a daily-quota 429 on one chapter fails EVERY
   chapter of that model promptly and the analysis job reaches its terminal
   event. Step 1's unit tests prove the limiter; this proves the route-level
   outcome the on-box run (E9) observed as a hang (the other in-flight chapters
   logged "no response ... still waiting" for 25-50 min).

   Drives the real runMainAnalyzerJob against a tmpdir workspace (harness of
   analysis.reasoning-overflow.test.ts) with a stub Analyzer whose
   runStage1Chapter goes through the REAL withTransportRetry and the REAL
   geminiRateLimiter singleton. ANALYZER_OLLAMA_CONCURRENCY=2 puts both chapters
   of the two-chapter book in flight at once (Phase-0 cast pool).

   CONTROL (case 1) — both chapters fail with a plain non-quota error. Observed
   terminal shape: two `chapter-failed` events, then one terminal `error` event
   (the job emits an error because no chapter produced a roster), and
   runMainAnalyzerJob RESOLVES. The quota cases must reach the same shape,
   differing only in code and message. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Analyzer, AnalyzerSelection, StageCall } from '../analyzer/index.js';
import type { Stage1ChapterOutput } from '../handoff/schemas.js';
import type { AnalysisJob } from './analysis.js';
import { withTransportRetry, type RetryClassifier, type RetryDisposition } from '../analyzer/runner/transport-retry.js';
import { geminiRateLimiter } from '../analyzer/rate-limit.js';

const { detectOllamaDeviceMock, setLastKnownAnalyzerDeviceMock } = vi.hoisted(() => ({
  detectOllamaDeviceMock: vi.fn(async (): Promise<'cuda' | 'cpu' | 'unknown'> => 'cuda'),
  setLastKnownAnalyzerDeviceMock: vi.fn(),
}));
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: detectOllamaDeviceMock,
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: setLastKnownAnalyzerDeviceMock,
}));

const AUTHOR = 'Daily Quota Author';
const SERIES = 'Standalones';
const MODEL = 'gemini-3.6-flash-5530';
const BODIES: Record<number, string> = {
  1: '"The plan is set." Silence followed.',
  2: '"The plan is set." Nobody moved.',
};
const CHAPTER_TITLES: Record<number, string> = { 1: 'Chapter One', 2: 'Chapter Two' };

let workspaceRoot: string;
const originalConcurrency = process.env.ANALYZER_OLLAMA_CONCURRENCY;

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-daily-quota-fanout-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.ANALYZER_OLLAMA_CONCURRENCY = '2';
});

beforeAll(async () => {
  await import('./analysis.js');
}, 120_000);

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  if (originalConcurrency === undefined) delete process.env.ANALYZER_OLLAMA_CONCURRENCY;
  else process.env.ANALYZER_OLLAMA_CONCURRENCY = originalConcurrency;
});

afterEach(() => {
  geminiRateLimiter._reset();
  delete process.env.GEMINI_RPM_GEMINI_3_6_FLASH_5530;
});

const classifier: RetryClassifier = {
  classify: (e) => (e as { d?: RetryDisposition }).d ?? 'no-retry',
  retryAfterMs: () => null,
};
const tagged = (d: RetryDisposition) => Object.assign(new Error(`stub ${d}`), { d });

function stubAnalyzer(over: Partial<Analyzer>): Analyzer {
  return {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter: () => Promise.reject(new Error('not used')),
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
    ...over,
  };
}

function buildSelection(analyzer: Analyzer, model: string): AnalyzerSelection {
  return { analyzer, engine: 'gemini', model, fallbackModel: null, fallbackEngine: null };
}

async function seedBook(
  label: string,
  makeAnalyzer: () => Analyzer,
): Promise<{ manuscriptId: string; job: AnalysisJob; phase0Selection: AnalyzerSelection }> {
  const manuscriptId = `test-daily-quota-${label}-${Date.now()}-${Math.random()}`;
  const title = `Daily Quota ${label}`;
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const ids = [1, 2];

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
      castConfirmed: true,
      language: 'en',
      chapters: ids.map((id) => ({
        id,
        title: CHAPTER_TITLES[id],
        slug: `0${id}-${CHAPTER_TITLES[id].toLowerCase().replace(' ', '-')}`,
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.md'), ids.map((id) => `# ${CHAPTER_TITLES[id]}\n\n${BODIES[id]}\n`).join('\n'));

  const { putManuscript } = await import('../store/manuscripts.js');
  putManuscript({
    manuscriptId,
    format: 'plaintext',
    title,
    wordCount: 12,
    byteSize: 100,
    uploadedAt: new Date().toISOString(),
    sourceText: ids.map((id) => BODIES[id]).join('\n\n'),
    chapterHints: ids.map((id) => ({ id, title: CHAPTER_TITLES[id], body: BODIES[id] })),
    bookDir,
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

  return { manuscriptId, job, phase0Selection: buildSelection(makeAnalyzer(), MODEL) };
}

interface CapturedEvent {
  kind: string;
  code?: string;
  chapterId?: number;
  message?: string;
  [k: string]: unknown;
}

function captureEvents(job: AnalysisJob): CapturedEvent[] {
  const events: CapturedEvent[] = [];
  const keepAlive = setInterval(() => {}, 100_000);
  clearInterval(keepAlive);
  job.subscribers.add({
    send: (payload: unknown) => {
      events.push(payload as CapturedEvent);
    },
    res: { end: () => {} } as unknown as import('express').Response,
    keepAlive,
  });
  return events;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Run the main job to its end, always aborting its controller afterwards so a
    regression leaves no sleeping timer behind. A bounded race, never an
    unbounded await: a hang fails as a timeout, not as a stuck runner. */
async function runJob(
  seed: { manuscriptId: string; job: AnalysisJob; phase0Selection: AnalyzerSelection },
  boundMs: number,
): Promise<{ events: CapturedEvent[]; resolved: boolean }> {
  const { runMainAnalyzerJob } = await import('./analysis.js');
  const { getManuscript, removeManuscript } = await import('../store/manuscripts.js');
  const { clearAnalysisCache } = await import('../store/analysis-cache.js');
  const events = captureEvents(seed.job);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = runMainAnalyzerJob(seed.job, getManuscript(seed.manuscriptId)! as never, seed.phase0Selection, {
      requestedFresh: true,
      allowStage1Shrink: true,
      requestedModel: undefined,
    }).then(() => true);
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`job did not reach a terminal event within ${boundMs} ms (daily quota fan-out regression)`)),
        boundMs,
      );
    });
    const resolved = await Promise.race([run, bound]);
    return { events, resolved };
  } finally {
    if (timer) clearTimeout(timer);
    seed.job.controller.abort();
    removeManuscript(seed.manuscriptId);
    await clearAnalysisCache(seed.manuscriptId);
  }
}

const terminalKinds = (events: CapturedEvent[]) => events.filter((e) => e.kind === 'error' || e.kind === 'result' || e.kind === 'halted').map((e) => e.kind);

describe('a daily quota fails every chapter of the model and the job ends (#5530)', () => {
  it('control: both chapters fail with a plain non-quota error, and the job reaches its terminal shape', async () => {
    const seed = await seedBook('control', () =>
      stubAnalyzer({
        async runStage1Chapter(_m: string, _c: number, _p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          return withTransportRetry(
            async () => {
              throw tagged('no-retry');
            },
            { model: MODEL, limiter: geminiRateLimiter, estimatedInputTokens: 1000, classifier, logTag: 'gemini', displayName: 'Gemini', signal: call.signal },
          );
        },
      }),
    );
    const { events, resolved } = await runJob(seed, 10_000);
    expect(resolved).toBe(true);
    expect(events.filter((e) => e.kind === 'chapter-failed')).toHaveLength(2);
    expect(terminalKinds(events)).toEqual(['error']);
  }, 30_000);
  /** Both chapters must end `chapter-failed` with the daily-quota code and the
      reset-time message, the job must end on the control's terminal shape, and
      no result may be produced. */
  function expectDailyQuotaOutcome(events: CapturedEvent[], resolved: boolean): void {
    expect(resolved).toBe(true);
    const failed = events.filter((e) => e.kind === 'chapter-failed');
    expect(failed.map((e) => e.chapterId).sort()).toEqual([1, 2]);
    for (const f of failed) {
      expect(f.code).toBe('analyzer-daily-quota');
      expect(f.message).toContain('daily quota exhausted — resets at');
    }
    expect(terminalKinds(events)).toEqual(['error']);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
  }

  it('later caller: chapter 1 gets the daily-quota 429, chapter 2 reaches the limiter afterwards and fails without a call', async () => {
    const firstFailed = deferred();
    const chapterTwoAttempt = vi.fn(async (): Promise<Stage1ChapterOutput> => ({ characters: [] }));
    const seed = await seedBook('later', () =>
      stubAnalyzer({
        async runStage1Chapter(_m: string, chapterId: number, _p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          const common = { model: MODEL, limiter: geminiRateLimiter, estimatedInputTokens: 1000, classifier, logTag: 'gemini', displayName: 'Gemini', signal: call.signal };
          if (chapterId === 1) {
            return withTransportRetry(async () => {
              throw tagged('daily-quota');
            }, common).catch((e: unknown) => {
              firstFailed.resolve();
              throw e;
            });
          }
          await firstFailed.promise; // the E9 order: chapter 2 reaches the limiter after the exhaustion
          return withTransportRetry(chapterTwoAttempt, common);
        },
      }),
    );
    const { events, resolved } = await runJob(seed, 10_000);
    expectDailyQuotaOutcome(events, resolved);
    expect(chapterTwoAttempt).not.toHaveBeenCalled();
  }, 30_000);

  it('already waiting: chapter 2 is parked in a limiter wait when the exhaustion lands, and fails when its wait ends', async () => {
    const blockSet = deferred();
    const parked = deferred();
    const waiterAttempt = vi.fn(async (): Promise<Stage1ChapterOutput> => ({ characters: [] }));
    const seed = await seedBook('waiting', () =>
      stubAnalyzer({
        async runStage1Chapter(_m: string, chapterId: number, _p: string, call: StageCall): Promise<Stage1ChapterOutput> {
          const common = { model: MODEL, limiter: geminiRateLimiter, estimatedInputTokens: 1000, classifier, logTag: 'gemini', displayName: 'Gemini', signal: call.signal };
          if (chapterId === 1) {
            return withTransportRetry(async () => {
              /* Hold chapter 2 in a ~1.5 s per-minute wait, wait until it is parked there,
                 then report the daily quota. */
              geminiRateLimiter.recordRejection(MODEL, 1500);
              blockSet.resolve();
              await parked.promise;
              throw tagged('daily-quota');
            }, common);
          }
          await blockSet.promise;
          return withTransportRetry(waiterAttempt, { ...common, onThrottle: () => parked.resolve() });
        },
      }),
    );
    const { events, resolved } = await runJob(seed, 15_000);
    expectDailyQuotaOutcome(events, resolved);
    expect(waiterAttempt).not.toHaveBeenCalled();
  }, 30_000);
});
