/* Integration tests for POST /api/books/:bookId/generation.

   The real route walks: validate modelKey → load cast.json → load analysis
   cache → for each chapter call synthesiseChapter → encode PCM → write
   .mp3 + segments.json → emit ticks. We mock synthesiseChapter so the test
   doesn't depend on a live sidecar or Gemini API key, and we control its
   behaviour per case (happy, throws, throws same reason twice).

   Mirrors the supertest + tempdir pattern used by chapter-audio.test.ts and
   book-state.test.ts. The route emits Server-Sent Events as `data: <json>`
   frames; the parseTicks helper splits the response body back into typed
   ticks for assertions. */

import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { Response } from '../http.js';
import { preventSleep, allowSleep } from '../system/prevent-sleep.js';
/* Safe to statically import — this module is fully vi.mock'd above, so its
   real implementation (and real implementation's transitive imports, e.g.
   workspace/paths.js) never loads. `configValue`/`scoreBook`/embeddings-io
   below are NOT mocked, so they're captured via the SAME dynamic-import
   pattern beforeAll already uses for generationRouter — a static import of
   any of those here would evaluate workspace/paths.js's module-level
   WORKSPACE_ROOT BEFORE beforeAll sets process.env.WORKSPACE_DIR below. */
import { reconcileResidentQwenTiers } from '../tts/ensure-sidecar-loaded.js';

/* Mock synthesiseChapter so the route never needs a real TTS provider. The
   mock is mutable per test case via the synthesiseImpl ref. */
let synthesiseImpl: (args: unknown) => Promise<unknown>;
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  /* Spread the real module so the route's other imports from here
     (toVoiceLike + buildHintFromCast, used to compute the per-character
     resolvedVoiceName snapshot since plan 108 Wave 2b) keep their real
     implementations — they're pure transforms. Only synthesiseChapter is
     stubbed so the route never needs a live TTS provider. */
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return {
    ...actual,
    synthesiseChapter: (args: unknown) => synthesiseImpl(args),
  };
});

/* Mock selectTtsProvider so the route doesn't reach for GEMINI_API_KEY or a
   live sidecar — the route only uses the provider to feed into
   synthesiseChapter, which is itself mocked above, so the value is a
   throwaway sentinel. */
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return {
    ...actual,
    selectTtsProvider: vi.fn(() => ({ synthesize: vi.fn() })),
  };
});
/* No sidecar in the test. The preload gate now POLLS through a respawn (plan
   147), so a qwen/kokoro run with nothing at :9000 would wait out its full
   readiness budget and hang. Stub it to a no-op — the gate is exercised
   directly in ensure-sidecar-loaded.test.ts, not through this route suite. */
vi.mock('../tts/ensure-sidecar-loaded.js', () => ({
  ensureSidecarEngineReady: async () => undefined,
  /* Run-start tier reconcile — no-op here (no sidecar at :9000); the real
     eviction logic is covered in ensure-sidecar-loaded.test.ts. Wrapped in
     vi.fn() (srv-36 hardening, Task 6) so the triggerScoring describe block
     below can assert on its call args — behaviourally identical no-op for
     every other test in this file. */
  reconcileResidentQwenTiers: vi.fn(async () => undefined),
  /* Empty so the side-11 boundary-recycle check (the only SIDECAR_ENGINES
     consumer) is a no-op here — these tests don't exercise it and must not
     fire a real /health probe at a dev-box sidecar. */
  SIDECAR_ENGINES: new Set(),
}));

/* Mock the sleep-prevention wake lock — a real spawn would launch an actual
   powershell.exe in CI (and this suite doesn't run on Windows only). The
   registerJob/deregisterJob wiring test below asserts on these mocks
   directly; every other test in this file just needs them to be silent
   no-ops. */
vi.mock('../system/prevent-sleep.js', () => ({
  preventSleep: vi.fn(),
  allowSleep: vi.fn(),
  isSleepPrevented: vi.fn(() => false),
}));

/* srv-28 — control the disk-space probe so the disk guard is deterministic.
   Default: ample free space (guard → ok, no tick) so the existing cases are
   untouched. A test flips `diskFreeGb` low to exercise the warn-tick path. */
let diskFreeGb = 9999;
vi.mock('../diagnostics/disk.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/disk.js')>();
  return {
    ...actual,
    probeDiskSpace: async (path: string) => ({ status: 'ok' as const, freeGb: diskFreeGb, path }),
  };
});

/* Task 2 (#2515) — the route's "no fallback engine" abort (generation.ts:928-940:
   Qwen unavailable AND non-English AND !coquiEligible) needs
   `resolveEligibleEngines` to report Coqui ineligible. Every registered
   non-English book language (ru/es/fr/de/zh/ja — tts/language-registry.ts) IS
   inside Coqui's supported set today, so no real book language can reach that
   branch. Reach it through the seam the route uses to derive `coquiEligible`
   instead. `simulateNoCoquiFallback` stays false by default so the other tests
   in this file see the real behaviour. */
let simulateNoCoquiFallback = false;
vi.mock('../tts/language.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/language.js')>();
  return {
    ...actual,
    resolveEligibleEngines: (bookLanguage: string, installed: import('../tts/model-keys.js').TtsEngine[]) => {
      if (simulateNoCoquiFallback) return installed.filter((e) => e !== 'coqui');
      return actual.resolveEligibleEngines(bookLanguage, installed);
    },
  };
});

/* Plan 285 — passthrough spy so a test can (1) assert generation passes NO
   review request (`review: null`) to the commit and (2) force `reviewOutcome:'failed'` to prove
   it reaches chapter_complete. Every other test still runs the real commit. */
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return { ...real, commitTake: vi.fn(real.commitTake) };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Generation Route Test';
const MANUSCRIPT_ID = 'm_gen_route_test';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let getGenerationStats: typeof import('../tts/generation-stats.js').getGenerationStats;
let resetGenerationStats: typeof import('../tts/generation-stats.js').__resetGenerationStatsForTest;
let readTelemetry: typeof import('../tts/resource-telemetry.js').readTelemetry;
/* srv-36 hardening (Task 6) — captured via the SAME dynamic-import-inside-
   beforeAll pattern as the above (see the comment on the `reconcileResident-
   QwenTiers` import up top for why these can't be static top-level imports). */
let triggerScoring: typeof import('./generation.js').triggerScoring;
let __awaitScoringSettled: typeof import('./generation.js').__awaitScoringSettled;
let __registerFakeJobForTest: typeof import('./generation.js').__registerFakeJobForTest;
let configModule: typeof import('../config/resolver.js');
let aggregateModule: typeof import('../audio/render-integrity/aggregate.js');
let writeEmbeddings: typeof import('../audio/render-integrity/embeddings-io.js').writeEmbeddings;
let EMBEDDINGS_VERSION: typeof import('../audio/render-integrity/embeddings-io.js').EMBEDDINGS_VERSION;

interface ParsedTick {
  type: string;
  [k: string]: unknown;
}

function parseTicks(body: string): ParsedTick[] {
  return body
    .split('\n\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((frame) => {
      const lines = frame
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6));
      return JSON.parse(lines.join('\n')) as ParsedTick;
    });
}

beforeAll(async () => {
  /* Plan 45 (vitest pool tuning) — async mkdtemp under Windows tmpdir contention. */
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-generation-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  /* #2083 — sequential awaits, not Promise.all: a Promise.all of dynamic
     imports here races the async vi.mock factories above (module-under-test can
     receive the real binding instead of the mock). Measured latent for this
     file — 0 failures in 14 runs (#2083's own survey) — not the live
     ~2-in-5 rate, which belongs to voices.test.ts, a different file already
     fixed under #2046. */
  const generationModule = await import('./generation.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const cacheModule = await import('../store/analysis-cache.js');
  const statsModule = await import('../tts/generation-stats.js');
  const telemetryModule = await import('../tts/resource-telemetry.js');
  const configMod = await import('../config/resolver.js');
  const aggMod = await import('../audio/render-integrity/aggregate.js');
  const embMod = await import('../audio/render-integrity/embeddings-io.js');
  const { generationRouter } = generationModule;
  triggerScoring = generationModule.triggerScoring;
  __awaitScoringSettled = generationModule.__awaitScoringSettled;
  __registerFakeJobForTest = generationModule.__registerFakeJobForTest;
  getGenerationStats = statsModule.getGenerationStats;
  resetGenerationStats = statsModule.__resetGenerationStatsForTest;
  readTelemetry = telemetryModule.readTelemetry;
  configModule = configMod;
  aggregateModule = aggMod;
  writeEmbeddings = embMod.writeEmbeddings;
  EMBEDDINGS_VERSION = embMod.EMBEDDINGS_VERSION;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'Chapter 1', slug: '01-chapter-one' },
        { id: 2, title: 'Chapter 2', slug: '02-chapter-two' },
      ],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [{ id: 'narrator', name: 'Narrator', attributes: ['observational'] }],
    }),
  );

  /* Seed the analysis cache — the route reads it from <library>/.analysis-cache,
     not from the workspace, so we have to drive it via the module's own
     saveAnalysisCache helper. */
  await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: {
      1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
      2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
    },
  });

  app = express();
  app.use(express.json());
  app.use('/api/books', generationRouter);
});

afterAll(async () => {
  const cacheModule = await import('../store/analysis-cache.js');
  await cacheModule.clearAnalysisCache(MANUSCRIPT_ID);
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  /* Default: ample disk + DISK_GUARD_MODE unset (defaults to warn, but the
     ample free space keeps the guard at ok so no tick is emitted). */
  diskFreeGb = 9999;
  delete process.env.DISK_GUARD_MODE;
  /* Default: every synthesise call succeeds with a one-segment PCM body. */
  synthesiseImpl = async () => ({
    pcm: Buffer.alloc(2),
    sampleRate: 24000,
    durationSec: 1,
    segments: [
      {
        characterId: 'narrator',
        voiceName: 'Zephyr',
        sampleStart: 0,
        sampleEnd: 1,
        sentenceIds: [1],
      },
    ],
  });
});

/* side-11 investigation follow-up (2026-07-06) — hold the sleep-prevention
   wake lock for exactly as long as SOMETHING is in flight, across the whole
   process (not per-book): engage on the first job to register, release only
   once the LAST job across every book has deregistered.

   Both tests hold the synth open mid-request to assert on the wake lock WHILE
   a job is in flight, so they can't `await` the response before asserting.
   That makes the supertest dispatch trap load-bearing here: a superagent
   `Request` is lazy — `.post().send()` builds the request but does NOT send
   it; only `.then()`/`.end()` does. Awaiting `started`/`bothStarted()` (which
   resolve from inside the mocked synth) while holding an un-dispatched
   request deadlocks forever. The `.then((r) => r)` on each request is what
   actually fires it; keep it. Every other test in this file awaits its
   request directly, which dispatches implicitly — that's why only these two
   were affected. */
describe('POST /api/books/:bookId/generation — sleep prevention wake lock', () => {
  beforeEach(() => {
    /* Other describe blocks later in this file also trigger registerJob/
       deregisterJob (hence preventSleep/allowSleep) as a side effect of their
       own generation calls — clear accumulated call counts before each of
       THIS block's tests so they only see calls from their own request(s). */
    vi.mocked(preventSleep).mockClear();
    vi.mocked(allowSleep).mockClear();
  });

  afterEach(async () => {
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    if (fs.existsSync(audioRoot)) fs.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('engages on the one in-flight chapter and releases once it completes', async () => {
    let resolveStarted: () => void;
    const started = new Promise<void>((r) => {
      resolveStarted = r;
    });
    let release: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    synthesiseImpl = async () => {
      resolveStarted();
      await gate;
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Zephyr',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: [1],
          },
        ],
      };
    };

    const p = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] })
      .then((r) => r);
    await started;

    expect(preventSleep).toHaveBeenCalledTimes(1);
    expect(allowSleep).not.toHaveBeenCalled();

    release!();
    await p;

    expect(allowSleep).toHaveBeenCalledTimes(1);
  });

  it('stays engaged while a second chapter is still in flight, releases only after both drain', async () => {
    const gate = gatedSleepLockSynth(2);

    const p1 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] })
      .then((r) => r);
    const p2 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [2] })
      .then((r) => r);
    await gate.bothStarted();

    /* Two concurrent jobs, but the wake lock only engages ONCE (idempotent —
       the second registerJob call finds one already active). */
    expect(preventSleep).toHaveBeenCalledTimes(1);
    expect(allowSleep).not.toHaveBeenCalled();

    gate.releaseOne();
    /* Wait for the released chapter to FULLY drain before asserting, by
       racing the two responses: deregisterJob() runs strictly before
       endAllSubscribers() ends the SSE response, so whichever request
       settles first proves its own deregisterJob has already executed.

       Waiting on a real signal rather than a sleep is load-bearing, not
       style. The assertion below is only meaningful AFTER one chapter has
       drained — before that it passes trivially, including against an
       implementation that releases the wake lock on the FIRST drain instead
       of the last, i.e. exactly the regression this test's title claims to
       prevent (and the side-11 bug plan 242 exists to stop). A fixed sleep
       re-opens that hole silently on any box where the drain (real ffmpeg
       encode + mp3/.segments.json write, ~155ms here) outruns the timer.
       Verified by mutation: releasing on first drain — `if
       (inFlightByChapter.size === 1) allowSleep()` in deregisterJob — is red
       here and was GREEN against the original 20ms sleep. */
    await Promise.race([p1, p2]);
    expect(allowSleep).not.toHaveBeenCalled();

    gate.releaseOne();
    await Promise.all([p1, p2]);

    expect(allowSleep).toHaveBeenCalledTimes(1);
  });
});

/* Two-deferred gate for the wake-lock tests above: each call blocks until
   releaseOne() is called for it specifically (FIFO), so both requests can be
   proven in flight together before either completes. */
function gatedSleepLockSynth(count: number): {
  bothStarted: () => Promise<void>;
  releaseOne: () => void;
} {
  let startedCount = 0;
  let resolveBothStarted: () => void;
  const bothStartedPromise = new Promise<void>((r) => {
    resolveBothStarted = r;
  });
  const pending: Array<() => void> = [];
  synthesiseImpl = () => {
    startedCount += 1;
    if (startedCount === count) resolveBothStarted();
    return new Promise((resolve) => {
      pending.push(() =>
        resolve({
          pcm: Buffer.alloc(2),
          sampleRate: 24000,
          durationSec: 1,
          segments: [
            {
              characterId: 'narrator',
              voiceName: 'Zephyr',
              sampleStart: 0,
              sampleEnd: 1,
              sentenceIds: [1],
            },
          ],
        }),
      );
    });
  };
  return {
    bothStarted: () => bothStartedPromise,
    releaseOne: () => {
      const next = pending.shift();
      if (next) next();
    },
  };
}

describe('POST /api/books/:bookId/generation', () => {
  it('happy path: emits progress + chapter_complete + idle for every chapter', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    /* At least: progress for ch1, chapter_assembling ch1, chapter_complete ch1,
       progress for ch2, chapter_assembling ch2, chapter_complete ch2, idle. */
    expect(ticks.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(true);
    expect(ticks.some((t) => t.type === 'chapter_complete' && t.chapterId === 2)).toBe(true);
    expect(ticks[ticks.length - 1].type).toBe('idle');
    /* chapter_complete must carry durationSec — belt-and-suspenders with
       chapter_assembling so the Listen view chapter row never lags at
       '00:00' when the assembling tick is dropped (cross-book guard,
       parallel-chapter coalesce, hidden tab). Matches the synthesise
       impl in beforeEach which returns durationSec: 1. */
    const liveCompletes = ticks.filter(
      (t) => t.type === 'chapter_complete' && typeof t.runTotal === 'number',
    );
    expect(liveCompletes.length).toBeGreaterThan(0);
    for (const tick of liveCompletes) {
      expect(tick.durationSec).toBe(1);
    }
  });

  it('progress tick from a group completion carries that group\'s completed sentence ids (fs-13)', async () => {
    /* fs-13: each completed-group tick must carry the just-completed group's
       sentence ids + its character, so the frontend can track an EXACT per-
       character done set under out-of-order completion — while the chapter
       counter (currentLine) stays the monotonic group count it is today.
       Fire two completions out of narrative order (a late-clustered character
       finishes first) to mirror parallel dispatch. */
    synthesiseImpl = async (args: unknown) => {
      const opts = args as {
        onGroupComplete?: (e: {
          group: { index: number; characterId: string; sentenceIds: number[] };
          totalGroups: number;
          accumulatedSec: number;
          completed: number;
        }) => void;
      };
      opts.onGroupComplete?.({
        group: { index: 7, characterId: 'wren', sentenceIds: [14, 15] },
        totalGroups: 10,
        accumulatedSec: 0,
        completed: 1,
      });
      opts.onGroupComplete?.({
        group: { index: 0, characterId: 'narrator', sentenceIds: [1] },
        totalGroups: 10,
        accumulatedSec: 0,
        completed: 2,
      });
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Zephyr',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: [1],
          },
        ],
      };
    };
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const completed = ticks.filter(
      (t) => t.type === 'progress' && Array.isArray((t as { completedSentenceIds?: unknown }).completedSentenceIds),
    ) as Array<ParsedTick & { completedSentenceIds: number[]; characterId: string; currentLine: number }>;
    /* Each completed group surfaces its own sentence ids + character. */
    expect(
      completed.some((t) => t.characterId === 'wren' && t.completedSentenceIds.join(',') === '14,15'),
    ).toBe(true);
    expect(
      completed.some((t) => t.characterId === 'narrator' && t.completedSentenceIds.join(',') === '1'),
    ).toBe(true);
    /* currentLine stays monotonic within a chapter's completed-group ticks
       (the chapter-level count is unchanged by fs-13; it resets per chapter). */
    const ch1Lines = completed.filter((t) => t.chapterId === 1).map((t) => t.currentLine);
    expect(ch1Lines.length).toBeGreaterThan(0);
    expect(ch1Lines).toEqual([...ch1Lines].sort((a, b) => a - b));
  });

  it('rejects an unsupported modelKey with a stream-level chapter_failed and ends', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'not-a-real-model' });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].chapterId).toBeUndefined();
    expect(ticks[0].errorReason).toMatch(/modelKey/i);
    expect(ticks[1].type).toBe('idle');
  });

  it('srv-28: emits a disk_low warning tick (warn mode) when free space is tight, run proceeds', async () => {
    diskFreeGb = 0.5; // well below the estimate + headroom
    process.env.DISK_GUARD_MODE = 'warn';
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const warn = ticks.find((t) => t.type === 'warning' && t.code === 'disk_low');
    expect(warn).toBeDefined();
    expect(String(warn!.message)).toMatch(/disk space/i);
    /* Warn is non-blocking — the chapters still render. */
    expect(ticks.some((t) => t.type === 'chapter_complete')).toBe(true);
  });

  it('srv-28: block mode short-circuits with a disk-full chapter_failed and ends', async () => {
    diskFreeGb = 0.2;
    process.env.DISK_GUARD_MODE = 'block';
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].errorCode).toBe('disk-full');
    expect(ticks[0].chapterId).toBeUndefined();
    expect(String(ticks[0].remediation)).toMatch(/free up disk space/i);
    expect(ticks[1].type).toBe('idle');
  });

  it('emits idle after a book-not-found chapter_failed', async () => {
    const res = await request(app)
      .post(`/api/books/does-not-exist/generation`)
      .send({ modelKey: 'gemini-2.5-flash' });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(String(ticks[0].errorReason)).toMatch(/Book not found/i);
    expect(ticks[1].type).toBe('idle');
  });

  it('emits idle after a provider-selection chapter_failed', async () => {
    const { selectTtsProvider } = await import('../tts/index.js');
    const mockedSelect = selectTtsProvider as unknown as ReturnType<typeof vi.fn>;
    mockedSelect.mockImplementationOnce(() => {
      throw new Error('no provider available in test');
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash' });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(String(ticks[0].errorReason)).toMatch(/no provider available/i);
    expect(ticks[1].type).toBe('idle');
  });

  it('emits idle after a cast-not-confirmed chapter_failed', async () => {
    const fsModule = await import('node:fs');
    const castPath0 = join(bookDir, '.audiobook', 'cast.json');
    const originalCast = fsModule.readFileSync(castPath0, 'utf8');
    fsModule.writeFileSync(castPath0, JSON.stringify({ characters: [] }));
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash' });
      expect(res.status).toBe(200);
      const ticks = parseTicks(res.text);
      expect(ticks).toHaveLength(2);
      expect(ticks[0].type).toBe('chapter_failed');
      expect(String(ticks[0].errorReason)).toMatch(/Cast not confirmed/i);
      expect(ticks[1].type).toBe('idle');
    } finally {
      fsModule.writeFileSync(castPath0, originalCast);
    }
  });

  /* ── Pause endpoint + sticky-across-reload contract ──────────────── */

  it('POST /generation/pause sees a registered job and reports paused:true', async () => {
    /* The route registers its RunningJob in inFlightByBook BEFORE the
       chapter loop's first synthesiseChapter call. We block synth until
       synthStarted resolves so /pause races against the loop's await.
       The fact that the pause endpoint sees the job and returns
       paused:true proves the route-to-pause coupling works. The actual
       abort delivery is exercised independently (controller.abort + the
       loop's AbortError catch are tiny mechanical pieces). */
    let resolveSynthStarted: () => void;
    const synthStarted = new Promise<void>((r) => {
      resolveSynthStarted = r;
    });
    /* synth blocks until either signal aborts or the test timeout fires.
       Honouring abort is essential — without it the route's loop never
       breaks, inFlightByBook stays populated, and the next test sees a
       leftover entry (the no-op pause case below would then report
       paused:true and fail). */
    synthesiseImpl = (args: unknown) => {
      const signal = (args as { signal?: AbortSignal }).signal;
      return new Promise((_resolve, reject) => {
        const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) {
          reject(abortErr());
          return;
        }
        signal?.addEventListener('abort', () => reject(abortErr()), { once: true });
        resolveSynthStarted();
      });
    };

    /* Fire-and-forget — we don't await this. */
    const genReq = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    /* swallow the (eventually-aborted) promise to avoid an unhandled
       rejection on the worker. */
    genReq.then(
      () => {},
      () => {},
    );

    await synthStarted;
    const pauseRes = await request(app).post(`/api/books/${bookId}/generation/pause`).send({});
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body).toEqual({ ok: true, paused: true });
  }, 8_000);

  it('POST /generation/pause when no job is running is an idempotent no-op (200, paused:false)', async () => {
    /* Double-click on Pause, or a Pause that arrives after the queue
       drained naturally, must NOT 404 — the middleware fires this
       blindly on every setPaused(true) without coordinating with the
       loop's end-of-life. */
    const res = await request(app).post(`/api/books/${bookId}/generation/pause`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, paused: false });
  });

  it('escalates to fatal on the second identical non-fatal failure (cascade kill)', async () => {
    /* This is the regression for the screenshot — chapter 1 fails with
       "index out of range in self" (which we classify as fatal directly),
       but for a non-mapped error the cascade detector kicks in on the
       second repeat. Use a generic message here so we can prove the
       cascade itself works without relying on the XTTS-specific pattern
       (that's covered in generation-error.test.ts). */
    synthesiseImpl = async () => {
      throw new Error('Sidecar returned 500: weird thing');
    };
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const failed = ticks.filter((t) => t.type === 'chapter_failed');
    /* Chapter 1 fails non-fatally (first hit), chapter 2 escalates to fatal
       (second hit, same reason). Run must stop there — no third failure
       even though there are no more chapters; the loop break + idle is
       what matters. */
    expect(failed).toHaveLength(2);
    expect(failed[1].errorReason as string).toMatch(/same failure repeated|stopping run/i);
    expect(ticks[ticks.length - 1].type).toBe('idle');
  });

  it('skips chapters whose excluded flag is true even with force=true / explicit chapterIds', async () => {
    /* Excluded chapters never get audio — the user opted out of narrating
       them (typically front/back-matter like Dedication, Copyright). The
       route must skip them in:
       - default mode (no requestedIds, chapterAudioExists check)
       - force=true (which would normally regenerate everything)
       - explicit chapterIds (defense-in-depth against a frontend bug
         that lets an excluded id slip into the list)
       Also: the catch-up replay must not emit a chapter_complete for an
       excluded chapter even if stale audio is still on disk. */
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const fs = await import('node:fs');
    const original = fs.readFileSync(statePath, 'utf8');
    const stateJson = JSON.parse(original) as {
      chapters: Array<{ id: number; excluded?: boolean }>;
    };
    stateJson.chapters = stateJson.chapters.map((c) => (c.id === 1 ? { ...c, excluded: true } : c));
    writeFileSync(statePath, JSON.stringify(stateJson));

    /* Clear any stale audio left by earlier tests so the assertions are
       deterministic. */
    const audioRoot = join(bookDir, 'audio');
    if (fs.existsSync(audioRoot)) fs.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    let synthCalls = 0;
    synthesiseImpl = async () => {
      synthCalls += 1;
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Zephyr',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: [1],
          },
        ],
      };
    };

    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1, 2] });
      expect(res.status).toBe(200);
      const ticks = parseTicks(res.text);
      const completes = ticks.filter((t) => t.type === 'chapter_complete');
      /* Exactly one chapter_complete — for the non-excluded ch2. */
      expect(completes.map((t) => t.chapterId)).toEqual([2]);
      /* And synthesiseChapter must have been invoked exactly once. */
      expect(synthCalls).toBe(1);
    } finally {
      writeFileSync(statePath, original);
    }
  });

  it('preserves prior chapter audio as .previous.* before the new render lands', async () => {
    /* Rollback model: every regen renames the existing
       <slug>.{mp3,segments.json} to <slug>.previous.* BEFORE the new
       render writes. The revision-diff player auditions the preserved
       pair (A) vs the new render (B). First renders no-op because
       findChapterAudio returns null — verified by `preserved=false` in
       the helper's own tests. Here we verify the integration: seed
       prior audio, run regen, assert both .previous.* files exist with
       the prior content. */
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    /* Clear any leftovers from earlier tests so the assertions are
       deterministic. */
    if (fs.existsSync(audioRoot)) fs.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(audioRoot, { recursive: true });
    fs.writeFileSync(join(audioRoot, '01-chapter-one.mp3'), 'PRIOR-mp3-bytes');
    fs.writeFileSync(
      join(audioRoot, '01-chapter-one.segments.json'),
      JSON.stringify({ prior: true }),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);

    /* New render landed at live names. */
    expect(fs.existsSync(join(audioRoot, '01-chapter-one.mp3'))).toBe(true);
    expect(fs.existsSync(join(audioRoot, '01-chapter-one.segments.json'))).toBe(true);
    /* Prior pair was preserved with the OLD content (not the freshly
       rendered new pair). */
    expect(fs.existsSync(join(audioRoot, '01-chapter-one.previous.mp3'))).toBe(true);
    expect(fs.readFileSync(join(audioRoot, '01-chapter-one.previous.mp3'), 'utf8')).toBe(
      'PRIOR-mp3-bytes',
    );
    expect(fs.existsSync(join(audioRoot, '01-chapter-one.previous.segments.json'))).toBe(true);
    /* The prior content, plus the take id the commit mints for an id-less take. */
    expect(
      JSON.parse(fs.readFileSync(join(audioRoot, '01-chapter-one.previous.segments.json'), 'utf8')),
    ).toEqual({ prior: true, takeId: expect.any(String) });
  });

  it('catch-up replay skips in-scope chapters so a force-regen does not snap back to "Done"', async () => {
    /* Repro for screenshot 2026-05-21 174722: user changed a voice setting
       on The Ebb (every chapter Done with audio on disk), hit "Regenerate
       this chapter" on ch3, the activity log fired the right events but
       the chapter row immediately snapped back to "Done" and no progress
       UI ever appeared. Root cause: the catch-up replay (designed to snap
       a reconnecting client to current on-disk state) was emitting a
       chapter_complete for the very chapter about to be regenerated,
       which raced the synthesis loop and froze the frontend row at the
       stale duration.

       Fix: the catch-up replay must skip any chapter in the current run's
       scope. This test pins that invariant — and the negative control
       (chapter 2 is OUT of scope and still gets its catch-up tick)
       confirms the replay is still doing its job for unrelated chapters.

       Catch-up tick convention (see Bug E doc-comment below): catch-up
       ticks lack runTotal; live ticks always carry it. */
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    if (fs.existsSync(audioRoot)) fs.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(audioRoot, { recursive: true });
    /* Both chapters have audio on disk before the request — like The Ebb. */
    fs.writeFileSync(join(audioRoot, '01-chapter-one.mp3'), 'PRIOR-ch1');
    fs.writeFileSync(join(audioRoot, '01-chapter-one.segments.json'), '{}');
    fs.writeFileSync(join(audioRoot, '02-chapter-two.mp3'), 'PRIOR-ch2');
    fs.writeFileSync(join(audioRoot, '02-chapter-two.segments.json'), '{}');

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);

    /* In-scope chapter (ch1): NO catch-up chapter_complete (would lack
       runTotal), MUST have at least one live one (carries runTotal). */
    const ch1Completes = ticks.filter((t) => t.type === 'chapter_complete' && t.chapterId === 1);
    const ch1Catchup = ch1Completes.filter((t) => typeof t.runTotal !== 'number');
    const ch1Live = ch1Completes.filter((t) => typeof t.runTotal === 'number');
    expect(ch1Catchup).toHaveLength(0);
    expect(ch1Live.length).toBeGreaterThan(0);

    /* Out-of-scope chapter (ch2): MUST get a catch-up chapter_complete
       (proves the replay still works for chapters not in the regen
       target). No live one — ch2 isn't synthesised this run. */
    const ch2Completes = ticks.filter((t) => t.type === 'chapter_complete' && t.chapterId === 2);
    const ch2Catchup = ch2Completes.filter((t) => typeof t.runTotal !== 'number');
    expect(ch2Catchup).toHaveLength(1);
  });

  it('classifies XTTS "index out of range in self" as fatal on first hit', async () => {
    synthesiseImpl = async () => {
      throw new Error('Local TTS sidecar returned 500: {"detail":"index out of range in self"}');
    };
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    const ticks = parseTicks(res.text);
    const failed = ticks.filter((t) => t.type === 'chapter_failed');
    /* The error classifier maps "index out of range" directly to fatal, so
       chapter 1 fails and the run stops — chapter 2 is never attempted. */
    expect(failed).toHaveLength(1);
    expect(failed[0].errorReason as string).toMatch(/voice catalog is out of sync/i);
    expect(ticks[ticks.length - 1].type).toBe('idle');
  });

  it('fails an all-excluded chapter with a distinct reason, not a 0-byte success (fs-58 Unit B)', async () => {
    /* Seed ch1 with sentences that are ALL excludeFromSynthesis:true.
       The guard must fire before synthesis and broadcast chapter_failed
       with the "flagged non-story" reason — NOT produce a 0-byte complete. */
    const cacheModule = await import('../store/analysis-cache.js');
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: {
        1: [
          {
            id: 1,
            chapterId: 1,
            characterId: 'narrator',
            text: 'p. 42',
            excludeFromSynthesis: true,
          },
        ],
        2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
      },
    });
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
      expect(res.status).toBe(200);
      const ticks = parseTicks(res.text);
      const failed = ticks.find(
        (t) => t.type === 'chapter_failed' && t.chapterId === 1,
      );
      expect(failed).toBeDefined();
      expect(failed?.errorReason as string).toMatch(/flagged non-story/i);
      /* The run must NOT produce a chapter_complete for the all-excluded chapter. */
      expect(ticks.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(false);
    } finally {
      /* Restore the seeded cache so other tests are unaffected. */
      await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
        chapters: {
          1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
          2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
        },
      });
    }
  });
});

/* Bug E — every LIVE broadcast tick (progress / chapter_assembling /
   chapter_complete / chapter_failed) carries run-level aggregates so the
   client's global header pill keeps moving even when the user has
   navigated to a different book and the per-chapter tick reducer drops
   the per-row mutation.

   Note on catch-up replay: chapter_complete ticks emitted by the
   pre-loop catch-up replay (line 248-266 in generation.ts) are sent
   via the subscriber's direct `send`, not through `broadcast`, because
   they pre-date the job and there's no run to aggregate over. Tests
   below split "catch-up" from "live" by the presence of the runTotal
   field — catch-up ticks lack it, live ticks always carry it. */
describe('POST /api/books/:bookId/generation — Qwen→Kokoro fallback is loud, never silent', () => {
  /* Regression for the 2026-05-29 stale-build incident: a whole Qwen book was
     silently rendered in Kokoro (wrong voices) because Qwen read unavailable
     and the only signal was an unsurfaced per-segment stamp. The route MUST
     emit a `warning` tick at setup so the user sees the downgrade. */
  it('emits a warning tick when a Qwen cast renders while Qwen is unavailable', async () => {
    const { setLastKnownQwenInstallState } = await import('../workspace/user-settings.js');
    setLastKnownQwenInstallState('not-installed');
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'qwen3-tts-0.6b', force: true });
      expect(res.status).toBe(200);
      const ticks = parseTicks(res.text);
      const warning = ticks.find((t) => t.type === 'warning');
      expect(warning).toBeDefined();
      expect(warning?.code).toBe('qwen_unavailable_kokoro_fallback');
      expect(String(warning?.message)).toMatch(/Kokoro/);
      expect(warning?.qwenInstallState).toBe('not-installed');
    } finally {
      setLastKnownQwenInstallState('not-installed');
    }
  });

  it('does NOT emit the fallback warning when Qwen is loaded', async () => {
    const { setLastKnownQwenInstallState } = await import('../workspace/user-settings.js');
    setLastKnownQwenInstallState('loaded');
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'qwen3-tts-0.6b', force: true });
      expect(res.status).toBe(200);
      const ticks = parseTicks(res.text);
      expect(
        ticks.some(
          (t) => t.type === 'warning' && t.code === 'qwen_unavailable_kokoro_fallback',
        ),
      ).toBe(false);
    } finally {
      setLastKnownQwenInstallState('not-installed');
    }
  });
});

/* Task 2 (#2515) — the fs-2 no-fallback abort (generation.ts:928-940). A
   non-English book whose language has NO Coqui fallback must abort the whole
   run (chapter_failed + idle) rather than render cross-language garbage when
   Qwen is unavailable. `coquiEligible` is forced off via
   `simulateNoCoquiFallback` (see the module mock above) because no registered
   non-English language is outside Coqui's eligible set today. */
describe('POST /api/books/:bookId/generation — no-fallback abort (fs-2, generation.ts:928-940)', () => {
  const statePath = () => join(bookDir, '.audiobook', 'state.json');
  let fsModule: typeof import('node:fs');
  let originalState: string;
  let originalQwenState: import('../workspace/user-settings.js').QwenInstallState;

  beforeAll(async () => {
    fsModule = await import('node:fs');
    originalState = fsModule.readFileSync(statePath(), 'utf8');
    const { getLastKnownQwenInstallState } = await import('../workspace/user-settings.js');
    originalQwenState = getLastKnownQwenInstallState();
  });

  afterEach(async () => {
    fsModule.writeFileSync(statePath(), originalState);
    const { setLastKnownQwenInstallState } = await import('../workspace/user-settings.js');
    setLastKnownQwenInstallState(originalQwenState);
    simulateNoCoquiFallback = false;
    const audioRoot = join(bookDir, 'audio');
    if (fsModule.existsSync(audioRoot)) fsModule.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('aborts with chapter_failed /requires Qwen/ then idle for a non-English no-fallback book when Qwen is unavailable', async () => {
    const state = JSON.parse(originalState) as Record<string, unknown>;
    state.language = 'ru';
    fsModule.writeFileSync(statePath(), JSON.stringify(state));
    simulateNoCoquiFallback = true;
    const { setLastKnownQwenInstallState } = await import('../workspace/user-settings.js');
    setLastKnownQwenInstallState('not-installed');

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'qwen3-tts-0.6b', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    /* Exactly one read-only bail-out: chapter_failed then idle, nothing else. */
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].chapterId).toBeUndefined();
    expect(String(ticks[0].errorReason)).toMatch(/requires Qwen/i);
    expect(ticks[1].type).toBe('idle');
  });
});

describe('POST /api/books/:bookId/generation — Bug E run aggregates on every tick', () => {
  it('every LIVE broadcast tick carries runDone / runTotal / runInProgress', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    /* Live ticks are anything that went through broadcast — they all
       carry the three aggregates. Catch-up replay ticks (chapter_complete
       for chapters already on disk before this run started) lack them
       by design. */
    const liveTicks = ticks.filter((t) => typeof t.runTotal === 'number');
    expect(liveTicks.length).toBeGreaterThan(0);
    for (const t of liveTicks) {
      expect(typeof t.runDone).toBe('number');
      expect(typeof t.runInProgress).toBe('number');
      /* Invariant: done + inProgress never exceeds total. */
      expect((t.runDone as number) + (t.runInProgress as number)).toBeLessThanOrEqual(
        t.runTotal as number,
      );
    }
  });

  it('runDone jumps to 1 → 2 across the two live chapter_complete ticks (force regen of two chapters)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    const ticks = parseTicks(res.text);
    /* Filter to LIVE chapter_complete (carries runTotal). */
    const liveCompletes = ticks.filter(
      (t) => t.type === 'chapter_complete' && typeof t.runTotal === 'number',
    );
    expect(liveCompletes.length).toBe(2);
    /* Force regen of both chapters: runDoneBase counts chapters not in
       targetChapters with audio on disk — but BOTH chapters ARE in the
       force target set, so runDoneBase=0. After the first chapter
       completes broadcast carries runDone=1; after the second, runDone=2. */
    expect(liveCompletes[0].runDone).toBe(1);
    expect(liveCompletes[1].runDone).toBe(2);
    expect(liveCompletes[0].runTotal).toBe(2);
    expect(liveCompletes[1].runTotal).toBe(2);
    /* After each chapter_complete the in-progress count goes back to 0. */
    expect(liveCompletes[0].runInProgress).toBe(0);
    expect(liveCompletes[1].runInProgress).toBe(0);
  });

  it('runInProgress is 1 during the first progress tick (chapter is between loop entry and chapter_complete)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    const ticks = parseTicks(res.text);
    /* The very first progress tick (sent at chapter loop entry, before
       synthesise is called) lands while runInProgress contains that
       chapter. */
    const firstProgress = ticks.find(
      (t) => t.type === 'progress' && t.chapterId === 1 && t.progress === 0.01,
    );
    expect(firstProgress).toBeDefined();
    expect(firstProgress!.runInProgress).toBe(1);
    expect(firstProgress!.runTotal).toBe(2);
  });
});

/* ── Plan 70c — auto-heal empty analysis cache from manuscript-edits.json ─
   Pre-fix, a merge/split/reorder wiped the analysis cache {mId}.json
   and the next Generate POST halted with "No analysed sentences cached
   for this book." The route now rebuilds the cache from
   manuscript-edits.json transparently before falling through to that
   error path. */
describe('POST /api/books/:bookId/generation — plan 70c auto-heal', () => {
  let editsPath: string;
  let cacheModule: typeof import('../store/analysis-cache.js');
  let fsModule: typeof import('node:fs');

  beforeAll(async () => {
    cacheModule = await import('../store/analysis-cache.js');
    fsModule = await import('node:fs');
    const { manuscriptEditsJsonPath } = await import('../workspace/paths.js');
    editsPath = manuscriptEditsJsonPath(bookDir);
  });

  /* Each case manipulates the on-disk cache; restore the seeded state
     after so unrelated tests in other describe blocks still find their
     pre-seeded cache. */
  afterEach(async () => {
    if (fsModule.existsSync(editsPath)) fsModule.rmSync(editsPath);
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: {
        1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
        2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
      },
    });
    /* Clear any chapter audio rendered during the auto-heal happy-path
       case so subsequent tests start from the same on-disk audio
       baseline as beforeAll left things in. */
    const audioRoot = join(bookDir, 'audio');
    if (fsModule.existsSync(audioRoot))
      fsModule.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('rebuilds the cache from manuscript-edits.json when the cache is empty and proceeds', async () => {
    await cacheModule.clearAnalysisCache(MANUSCRIPT_ID);
    fsModule.writeFileSync(
      editsPath,
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' },
          { id: 1, chapterId: 2, characterId: 'narrator', text: 'World.' },
        ],
      }),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    /* No halting error fires — generation proceeds through both chapters. */
    expect(
      ticks.some(
        (t) =>
          t.type === 'chapter_failed' &&
          typeof t.errorReason === 'string' &&
          /No analysed sentences cached/i.test(t.errorReason),
      ),
    ).toBe(false);
    expect(ticks.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(true);
    /* Cache file now exists on disk with both chapters re-keyed. */
    const restored = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
    expect(Object.keys(restored.chapters).sort()).toEqual(['1', '2']);
  });

  it('still emits the original error when both cache AND manuscript-edits.json are empty', async () => {
    /* Never-analysed book — nothing to rebuild from. The original
       error path stays in place so the user knows what to do. */
    await cacheModule.clearAnalysisCache(MANUSCRIPT_ID);
    /* No manuscript-edits.json written — rebuild attempt finds nothing
       and the second emptiness check fires the error. */

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].errorReason as string).toMatch(/No analysed sentences cached/i);
    expect(ticks[1].type).toBe('idle');
  });
});

/* ── fs-38 Wave 3c (fix wave, Task 6) — the fs-2 force-to-Qwen loop must
   RETARGET a cloned character to whichever eligible clone-capable engine
   carries the clone, not blindly force it onto 'qwen'. Pre-fix, a
   coqui-cloned character riding the book default on a non-English book got
   force-moved to 'qwen' even when coqui itself is eligible for that
   language — stranding the character on an engine with no voice for it.
   These assert against the character snapshot the route hands to
   synthesiseChapter (mocked below), which is the real seam the loop's
   mutation feeds. */
describe('POST /api/books/:bookId/generation — fs-38 Wave 3c cloned-character retarget', () => {
  const statePath = () => join(bookDir, '.audiobook', 'state.json');
  const castPath = () => join(bookDir, '.audiobook', 'cast.json');
  let fsModule: typeof import('node:fs');
  let originalState: string;
  let originalCast: string;

  beforeAll(async () => {
    fsModule = await import('node:fs');
    originalState = fsModule.readFileSync(statePath(), 'utf8');
    originalCast = fsModule.readFileSync(castPath(), 'utf8');
  });

  afterEach(() => {
    fsModule.writeFileSync(statePath(), originalState);
    fsModule.writeFileSync(castPath(), originalCast);
    const audioRoot = join(bookDir, 'audio');
    if (fsModule.existsSync(audioRoot)) fsModule.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function setBookLanguage(lang: string): void {
    const state = JSON.parse(fsModule.readFileSync(statePath(), 'utf8')) as Record<string, unknown>;
    state.language = lang;
    fsModule.writeFileSync(statePath(), JSON.stringify(state));
  }

  it('retargets a coqui-cloned narrator to coqui on an es book, instead of forcing qwen', async () => {
    setBookLanguage('es');
    fsModule.writeFileSync(
      castPath(),
      JSON.stringify({
        characters: [
          {
            id: 'narrator',
            name: 'Narrator',
            attributes: ['observational'],
            overrideTtsVoices: {
              coqui: { name: 'Cloned Voice', libraryUuid: 'uuid-coqui', provenance: 'cloned' },
            },
          },
        ],
      }),
    );

    let capturedCast: Array<{ id: string; ttsEngine?: string }> | undefined;
    synthesiseImpl = async (args: unknown) => {
      const a = args as {
        cast: Array<{ id: string; ttsEngine?: string }>;
        sentences: Array<{ id: number }>;
      };
      capturedCast = a.cast;
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Cloned Voice',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: a.sentences.map((s) => s.id),
          },
        ],
      };
    };

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);

    const narrator = capturedCast?.find((c) => c.id === 'narrator');
    /* The regression this fix closes: pre-fix this was 'qwen' (forced), or
       (with the naive "just skip it" fix) left unset entirely — both wrong. */
    expect(narrator?.ttsEngine).toBeDefined();
    expect(narrator?.ttsEngine).not.toBe('qwen');
    expect(narrator?.ttsEngine).toBe('coqui');
  });

  it('keeps a doubly-cloned narrator on the request default (qwen) when both engines qualify', async () => {
    setBookLanguage('es');
    fsModule.writeFileSync(
      castPath(),
      JSON.stringify({
        characters: [
          {
            id: 'narrator',
            name: 'Narrator',
            attributes: ['observational'],
            overrideTtsVoices: {
              qwen: { name: 'Qwen Clone', libraryUuid: 'uuid-qwen', provenance: 'cloned' },
              coqui: { name: 'Coqui Clone', libraryUuid: 'uuid-coqui', provenance: 'cloned' },
            },
          },
        ],
      }),
    );

    let capturedCast: Array<{ id: string; ttsEngine?: string }> | undefined;
    synthesiseImpl = async (args: unknown) => {
      const a = args as {
        cast: Array<{ id: string; ttsEngine?: string }>;
        sentences: Array<{ id: number }>;
      };
      capturedCast = a.cast;
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Qwen Clone',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: a.sentences.map((s) => s.id),
          },
        ],
      };
    };

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'qwen3-tts-0.6b', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);

    const narrator = capturedCast?.find((c) => c.id === 'narrator');
    expect(narrator?.ttsEngine).toBe('qwen');
  });

  /* #5766 — a `designed` slot over a `cloned` + revoked library entry on an es
     book. The route must relabel it BEFORE the language pass, so the revoked
     refusal (enforced by the real `synthesiseChapter`, mocked here) is what the
     render meets, not a `voice_language_mismatch` clear + a swap to another
     voice. Asserted on the cast handed to `synthesiseChapter` and the frames
     emitted. */
  it('#5766 relabels a revoked linked copy as cloned instead of clearing it with a language warning', async () => {
    setBookLanguage('es');
    const { writeEntry } = await import('../workspace/voice-library.js');
    await writeEntry({
      voiceUuid: 'lib-linked-revoked',
      name: 'Revoked copy',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      consent: {
        personName: 'Real Person',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
        revokedAt: '2026-02-01T00:00:00.000Z',
      },
    });
    fsModule.writeFileSync(
      castPath(),
      JSON.stringify({
        characters: [
          {
            id: 'narrator',
            name: 'Narrator',
            attributes: ['observational'],
            overrideTtsVoices: {
              qwen: { name: 'qwen-lib-linked-revoked', libraryUuid: 'lib-linked-revoked', provenance: 'designed' },
            },
          },
        ],
      }),
    );

    type Slot = { libraryUuid?: string; provenance?: string };
    let capturedCast: Array<{ id: string; overrideTtsVoices?: Record<string, Slot> }> | undefined;
    synthesiseImpl = async (args: unknown) => {
      const a = args as {
        cast: Array<{ id: string; overrideTtsVoices?: Record<string, Slot> }>;
        sentences: Array<{ id: number }>;
      };
      capturedCast = a.cast;
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'qwen-lib-linked-revoked',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: a.sentences.map((s) => s.id),
          },
        ],
      };
    };

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'qwen3-tts-0.6b', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);

    expect(parseTicks(res.text).find((t) => t.code === 'voice_language_mismatch')).toBeUndefined();
    const slot = capturedCast?.find((c) => c.id === 'narrator')?.overrideTtsVoices?.qwen;
    expect(slot?.libraryUuid).toBe('lib-linked-revoked');
    expect(slot?.provenance).toBe('cloned');
  });
});

/* Issue #1955 — POST /api/books now rejects an unsupported language at
   import time, but that gate must not weaken (or replace) the render-time
   backstop: `sidecarLanguageName` still throws for any book whose PERSISTED
   language isn't in the registry (e.g. state.json pre-dating the gate, or
   any other write path), and the generation route still catches that throw
   and emits a chapter_failed tick rather than rendering wrong-language
   audio. This test bypasses the route entirely and writes state.json
   directly, simulating exactly the "gate was bypassed" case the
   sidecarLanguageName comment calls out. */
describe('POST /api/books/:bookId/generation — unsupported persisted language backstop unchanged (#1955)', () => {
  const statePath = () => join(bookDir, '.audiobook', 'state.json');
  let originalState: string;

  beforeAll(() => {
    originalState = readFileSync(statePath(), 'utf8');
  });

  afterEach(() => {
    writeFileSync(statePath(), originalState);
  });

  it('emits chapter_failed via the sidecarLanguageName throw when state.language is unsupported', async () => {
    const state = JSON.parse(originalState) as Record<string, unknown>;
    state.language = 'pt';
    writeFileSync(statePath(), JSON.stringify(state));

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'qwen3-tts-0.6b', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const failed = ticks.find((t) => t.type === 'chapter_failed');
    expect(failed).toBeTruthy();
    expect(failed?.errorReason as string).toMatch(
      /unsupported language reached the voice pipeline/i,
    );
    const idleTick = ticks[ticks.length - 1];
    expect(idleTick.type).toBe('idle');
  });
});

/* ── Plan 80 — regenerate applies manuscript-edits overlay before synth ──
   The user edits per-sentence speaker attribution in the manuscript view;
   those edits flush to manuscript-edits.json via PUT /state. Pre-fix, the
   generation route loaded only the analysis cache (the analyzer's frozen
   output) and never overlaid the edits, so regenerate rendered audio with
   the original speakers — the user's reassignments never reached TTS.

   Fix promotes rebuildCacheFromEdits from the plan-70c "cache empty"
   auto-heal to "any edits exist" so synth always sees the canonical
   post-edit sentence list. These tests pin that: a synth-args capture
   asserts the synthesiseChapter receives the EDITED characterId / split
   offspring, not the cached values. */
describe('POST /api/books/:bookId/generation — plan 80 edits override cache', () => {
  let editsPath: string;
  let cacheModule: typeof import('../store/analysis-cache.js');
  let fsModule: typeof import('node:fs');

  beforeAll(async () => {
    cacheModule = await import('../store/analysis-cache.js');
    fsModule = await import('node:fs');
    const { manuscriptEditsJsonPath } = await import('../workspace/paths.js');
    editsPath = manuscriptEditsJsonPath(bookDir);
  });

  afterEach(async () => {
    if (fsModule.existsSync(editsPath)) fsModule.rmSync(editsPath);
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: {
        1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
        2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
      },
    });
    const audioRoot = join(bookDir, 'audio');
    if (fsModule.existsSync(audioRoot))
      fsModule.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('passes the EDITED characterId to synth, not the cached one (regen-after-reassign)', async () => {
    /* Cast has both narrator and ellie so the reassigned id resolves. */
    fsModule.writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'narrator', name: 'Narrator', attributes: ['observational'] },
          { id: 'ellie', name: 'Ellie', attributes: ['warm'] },
        ],
      }),
    );
    /* Cache says sentence 1 is the narrator — this is the stale analyzer
       view that pre-fix regenerate would have synthesised. */
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: {
        1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
        2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
      },
    });
    /* User opened the manuscript view and reassigned sentence 1 from
       narrator to ellie. The manuscript persistence middleware flushed
       the full sentence snapshot to manuscript-edits.json. */
    fsModule.writeFileSync(
      editsPath,
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'ellie', text: 'Hello.' },
          { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
        ],
      }),
    );

    /* Capture every call's sentences[] so we can assert what synth actually
       received per chapter. */
    const synthCallsByChapter: Record<number, Array<{ id: number; characterId: string }>> = {};
    synthesiseImpl = async (args: unknown) => {
      const a = args as {
        sentences: Array<{ id: number; chapterId: number; characterId: string }>;
      };
      const ch = a.sentences[0]?.chapterId;
      if (typeof ch === 'number') {
        synthCallsByChapter[ch] = a.sentences.map((s) => ({
          id: s.id,
          characterId: s.characterId,
        }));
      }
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: a.sentences[0]?.characterId ?? 'narrator',
            voiceName: 'Zephyr',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: a.sentences.map((s) => s.id),
          },
        ],
      };
    };

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);

    /* The smoking-gun assertion: chapter 1's sentence 1 is rendered with
       characterId 'ellie' (the user's edit), NOT 'narrator' (the stale
       cache). Pre-fix this would have been 'narrator' and the user's
       reassignment would have been silently discarded by synth. */
    expect(synthCallsByChapter[1]).toEqual([{ id: 1, characterId: 'ellie' }]);
    /* Chapter 2 had no edits to its existing sentence — confirms the
       overlay doesn't accidentally rewrite untouched chapters. */
    expect(synthCallsByChapter[2]).toEqual([{ id: 2, characterId: 'narrator' }]);
  });

  it('includes split-offspring sentences (ids above the cache max) in synth input', async () => {
    /* User split sentence 1 of chapter 1 in the manuscript view; the split
       offspring takes id maxId+1 (sentence 99 here — well above the cache's
       max id of 2). Pre-fix regenerate would have iterated analysis.chapters
       which only knows about the original sentence 1, dropping the split
       half on the floor. Post-fix the rebuild from edits picks up both. */
    fsModule.writeFileSync(
      editsPath,
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' },
          { id: 99, chapterId: 1, characterId: 'narrator', text: 'There.' },
          { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
        ],
      }),
    );

    const synthCallsByChapter: Record<number, number[]> = {};
    synthesiseImpl = async (args: unknown) => {
      const a = args as {
        sentences: Array<{ id: number; chapterId: number; characterId: string }>;
      };
      const ch = a.sentences[0]?.chapterId;
      if (typeof ch === 'number') synthCallsByChapter[ch] = a.sentences.map((s) => s.id);
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Zephyr',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: a.sentences.map((s) => s.id),
          },
        ],
      };
    };

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    /* Both ids reach synth, sorted ascending (rebuildCacheFromEdits sorts
       per chapter — see analysis-cache-rebuild.ts:50-52). */
    expect(synthCallsByChapter[1]).toEqual([1, 99]);
  });

  it('leaves the cache untouched when manuscript-edits.json is absent (rebuild skipped)', async () => {
    /* Never-edited book — manuscript-edits.json doesn't exist, hasEdits
       is false, rebuild is skipped, cache survives byte-for-byte. Guards
       against accidentally clobbering a freshly-analysed book's cache
       with whatever rebuild semantics happen to do on an empty file. */
    /* Take a fingerprint of the cache before the request. */
    const before = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
    const beforeJson = JSON.stringify(before.chapters);

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);

    const after = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
    expect(JSON.stringify(after.chapters)).toBe(beforeJson);
  });
});

/* ── plan 290 (#3837) — the overlay goes through refreshCacheFromEdits: while
   state.json carries the stale-evidence marker, the saved sentences are keyed
   to an older chapter list, so Generate leaves the analysis cache exactly as it
   is; with no marker it overlays the edits as before. */
describe('POST /api/books/:bookId/generation — stale-evidence marker gates the overlay (plan 290)', () => {
  let editsPath: string;
  let cacheModule: typeof import('../store/analysis-cache.js');
  let fsModule: typeof import('node:fs');
  const CACHED = {
    chapters: {
      1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
      2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
    },
  };
  /* Reassigns sentence 1 — an overlay would change chapter 1's take. */
  const EDITS = {
    sentences: [
      { id: 1, chapterId: 1, characterId: 'ellie', text: 'Hello.' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
    ],
  };
  const statePath = () => join(bookDir, '.audiobook', 'state.json');

  beforeAll(async () => {
    cacheModule = await import('../store/analysis-cache.js');
    fsModule = await import('node:fs');
    const { manuscriptEditsJsonPath } = await import('../workspace/paths.js');
    editsPath = manuscriptEditsJsonPath(bookDir);
  });

  afterEach(async () => {
    if (fsModule.existsSync(editsPath)) fsModule.rmSync(editsPath);
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, CACHED);
    const audioRoot = join(bookDir, 'audio');
    if (fsModule.existsSync(audioRoot)) fsModule.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function generateWith(marker: boolean): Promise<void> {
    const original = fsModule.readFileSync(statePath(), 'utf8');
    const state = JSON.parse(original);
    if (marker) state.sentencesPredateChapters = true;
    else delete state.sentencesPredateChapters;
    fsModule.writeFileSync(statePath(), JSON.stringify(state));
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash', force: true });
      expect(res.status).toBe(200);
    } finally {
      fsModule.writeFileSync(statePath(), original);
    }
  }

  it('on a marker-set book, leaves a seeded cache byte-unchanged', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, CACHED);
    fsModule.writeFileSync(editsPath, JSON.stringify(EDITS));
    const before = fsModule.readFileSync(cacheModule.cachePath(MANUSCRIPT_ID));
    await generateWith(true);
    expect(fsModule.readFileSync(cacheModule.cachePath(MANUSCRIPT_ID)).equals(before)).toBe(true);
  });

  it('on a marker-free book, overlays the edits onto the cache', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, CACHED);
    fsModule.writeFileSync(editsPath, JSON.stringify(EDITS));
    await generateWith(false);
    const after = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
    expect(after.chapters[1]).toEqual([{ id: 1, chapterId: 1, characterId: 'ellie', text: 'Hello.' }]);
  });
});

/* ── plan 287 — a `[]` take survives the rebuild, and generation names why a
   chapter with no lines produced no audio (decision C). */
describe('POST /api/books/:bookId/generation — [] takes (plan 287)', () => {
  let editsPath: string;
  let cacheModule: typeof import('../store/analysis-cache.js');
  let fsModule: typeof import('node:fs');
  const WORLD = [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }];

  beforeAll(async () => {
    cacheModule = await import('../store/analysis-cache.js');
    fsModule = await import('node:fs');
    const { manuscriptEditsJsonPath } = await import('../workspace/paths.js');
    editsPath = manuscriptEditsJsonPath(bookDir);
  });

  afterEach(async () => {
    if (fsModule.existsSync(editsPath)) fsModule.rmSync(editsPath);
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: {
        1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
        2: [{ id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' }],
      },
    });
    const audioRoot = join(bookDir, 'audio');
    if (fsModule.existsSync(audioRoot))
      fsModule.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function chapterOneFailure(): Promise<string | undefined> {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const failed = parseTicks(res.text).find((t) => t.type === 'chapter_failed' && t.chapterId === 1);
    return failed?.errorReason as string | undefined;
  }

  it('a Generate POST keeps a [] key', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 1: [], 2: WORLD } });
    /* The edits carry no row for chapter 1: it has no sentences. */
    fsModule.writeFileSync(editsPath, JSON.stringify({ sentences: WORLD }));
    await chapterOneFailure();
    const after = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
    expect(Object.hasOwn(after.chapters, 1)).toBe(true);
    expect(after.chapters[1]).toEqual([]);
  });

  it("a Generate POST keeps an excluded chapter's take (the route passes state.json's excluded ids)", async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const original = fsModule.readFileSync(statePath, 'utf8');
    const state = JSON.parse(original);
    state.chapters = state.chapters.map((c: { id: number }) => (c.id === 2 ? { ...c, excluded: true } : c));
    fsModule.writeFileSync(statePath, JSON.stringify(state));
    try {
      await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
        chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }], 2: WORLD },
      });
      /* The edits never carry an excluded chapter. */
      fsModule.writeFileSync(
        editsPath,
        JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }] }),
      );
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash', force: true });
      expect(res.status).toBe(200);
      const after = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
      expect(after.chapters[2]).toEqual(WORLD);
    } finally {
      fsModule.writeFileSync(statePath, original);
    }
  });

  /* #3507 — a `[]` take with no failure record has nothing to narrate: generation
     skips it and counts it complete, so the book finishes with no user action. */
  async function generateWithNoTextChapterOne(body: Record<string, unknown> = {}): Promise<ParsedTick[]> {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 1: [], 2: WORLD } });
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, ...body });
    expect(res.status).toBe(200);
    return parseTicks(res.text);
  }

  it('skips a no-text chapter: chapter_complete with skippedNoText, no failure, no audio, no state write', async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const original = fsModule.readFileSync(statePath, 'utf8');
    const state = JSON.parse(original);
    /* Earlier cases may have stamped chapter 1; start it unrendered. */
    const unrendered = { id: 1, title: 'Chapter 1', slug: '01-chapter-one' };
    state.chapters = state.chapters.map((c: { id: number }) => (c.id === 1 ? unrendered : c));
    fsModule.writeFileSync(statePath, JSON.stringify(state));
    try {
      const ticks = await generateWithNoTextChapterOne();

      expect(ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toMatchObject({
        skippedNoText: true,
        progress: 1,
        currentLine: 0,
        totalLines: 0,
      });
      expect(ticks.filter((t) => t.type === 'chapter_failed' && t.chapterId === 1)).toEqual([]);
      expect(fsModule.existsSync(join(bookDir, 'audio', '01-chapter-one.mp3'))).toBe(false);
      /* Control: the same run did write the narratable chapter, at the sibling path. */
      expect(fsModule.existsSync(join(bookDir, 'audio', '02-chapter-two.mp3'))).toBe(true);
      const after = JSON.parse(fsModule.readFileSync(statePath, 'utf8'));
      expect(after.chapters.find((c: { id: number }) => c.id === 1)).toEqual(unrendered);
    } finally {
      fsModule.writeFileSync(statePath, original);
    }
  });

  it('finishes the run with the skipped chapter counted in runDone', async () => {
    const ticks = await generateWithNoTextChapterOne();

    const completes = ticks.filter((t) => t.type === 'chapter_complete');
    expect(completes.map((t) => [t.chapterId, t.runDone, t.runTotal, t.runInProgress])).toEqual([
      [1, 1, 2, 0],
      [2, 2, 2, 0],
    ]);
    expect(ticks.at(-1)?.type).toBe('idle');
  });

  it('counts an untargeted no-text chapter in runDone on a single-chapter run', async () => {
    const ticks = await generateWithNoTextChapterOne({ chapterIds: [2] });

    const complete = ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 2);
    expect(complete).toMatchObject({ runDone: 2, runTotal: 2 });
    expect(ticks.at(-1)?.type).toBe('idle');
  });

  /* #5319 — owner decision: a chapter the user emptied (no cache key, marked in the
     edits) is complete with no audio, exactly like a no-text chapter. */
  it('skips a chapter the user emptied and counts it done: no failure, no audio', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 2: WORLD } });
    fsModule.writeFileSync(editsPath, JSON.stringify({ sentences: WORLD, emptiedChapterIds: [1] }));
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);

    expect(ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toMatchObject({
      skippedNoText: true,
      progress: 1,
    });
    expect(ticks.filter((t) => t.type === 'chapter_failed')).toEqual([]);
    const completes = ticks.filter((t) => t.type === 'chapter_complete');
    expect(completes.map((t) => [t.chapterId, t.runDone, t.runTotal])).toEqual([
      [1, 1, 2],
      [2, 2, 2],
    ]);
    const after = await cacheModule.loadAnalysisCache(MANUSCRIPT_ID);
    expect(Object.hasOwn(after.chapters, 1)).toBe(false);
  });

  it('counts an untargeted emptied chapter in runDone on a single-chapter run', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 2: WORLD } });
    fsModule.writeFileSync(editsPath, JSON.stringify({ sentences: WORLD, emptiedChapterIds: [1] }));
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [2] });
    expect(res.status).toBe(200);
    const complete = parseTicks(res.text).find((t) => t.type === 'chapter_complete' && t.chapterId === 2);
    expect(complete).toMatchObject({ runDone: 2, runTotal: 2 });
  });

  it('does not skip a chapter the user emptied before Confirm: it still fails as an unanalysed chapter (#5319)', async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const original = fsModule.readFileSync(statePath, 'utf8');
    fsModule.writeFileSync(statePath, JSON.stringify({ ...JSON.parse(original), castConfirmed: false }));
    try {
      await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 2: WORLD } });
      fsModule.writeFileSync(editsPath, JSON.stringify({ sentences: WORLD, emptiedChapterIds: [1] }));
      expect(await chapterOneFailure()).toBe(
        'No sentences available for this chapter — analysis cache is incomplete.',
      );
    } finally {
      fsModule.writeFileSync(statePath, original);
    }
  });

  it('does not skip a marked chapter while the saved edits predate the chapter list (#5319)', async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const original = fsModule.readFileSync(statePath, 'utf8');
    fsModule.writeFileSync(
      statePath,
      JSON.stringify({ ...JSON.parse(original), sentencesPredateChapters: true }),
    );
    try {
      await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 2: WORLD } });
      fsModule.writeFileSync(editsPath, JSON.stringify({ sentences: WORLD, emptiedChapterIds: [1] }));
      expect(await chapterOneFailure()).toBe(
        'No sentences available for this chapter — analysis cache is incomplete.',
      );
    } finally {
      fsModule.writeFileSync(statePath, original);
    }
  });

  it('a [] take with a record fails with "Speaker attribution found no lines in this chapter. Re-analyse it, or exclude it."', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: { 1: [], 2: WORLD },
      failedChapterIds: [1],
      failedChapterErrors: {
        '1': { code: 'attribution-incomplete', message: 'm', remediation: 'r', phase: 'attribution' },
      },
    });
    expect(await chapterOneFailure()).toBe(
      'Speaker attribution found no lines in this chapter. Re-analyse it, or exclude it.',
    );
  });

  it('no key keeps the "analysis cache is incomplete" copy', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, { chapters: { 2: WORLD } });
    expect(await chapterOneFailure()).toBe(
      'No sentences available for this chapter — analysis cache is incomplete.',
    );
  });

  it('a chapter with no key and an attribution-ungrounded record fails with the ungrounded reason (#5197)', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: { 2: WORLD },
      failedChapterIds: [1],
      failedChapterErrors: {
        '1': { code: 'attribution-ungrounded', message: 'm', remediation: 'r', phase: 'attribution' },
      },
    });
    expect(await chapterOneFailure()).toBe(
      "This chapter's analysis was not saved because the model returned text that is not in the chapter. Re-analyse it, or exclude it.",
    );
  });

  it('no key with a record for another code keeps the "analysis cache is incomplete" copy', async () => {
    await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
      chapters: { 2: WORLD },
      failedChapterIds: [1],
      failedChapterErrors: {
        '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'attribution' },
      },
    });
    expect(await chapterOneFailure()).toBe(
      'No sentences available for this chapter — analysis cache is incomplete.',
    );
  });
});

/* ── Queue-sole concurrency — one POST = one chapter ──────────────────────
   The within-book worker pool (plan 87) was removed: the queue dispatcher
   fires a separate POST per chapter, and the server keys in-flight jobs by
   `${bookId}::${chapterId}`. These cases pin the new contract:
     - same-book non-abort: two concurrent POSTs for different chapters of
       one book both complete; neither aborts the other.
     - same-chapter displace: two POSTs for the SAME book + chapter — the
       first is aborted (regen-same-chapter), the second completes.
     - /pause aborts EVERY in-flight job for the book.
     - isGenerationActive stays book-accurate while any job runs and flips
       false once all jobs drain.

   A small gating harness lets two requests overlap deterministically:
   synthesiseImpl blocks each chapter's synth on a per-chapter deferred so we
   can prove both chapters are mid-synth at once before releasing them. */
describe('POST /api/books/:bookId/generation — queue-sole per-chapter concurrency', () => {
  afterEach(async () => {
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    if (fs.existsSync(audioRoot)) fs.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /* Build a synthesiseImpl that records max concurrent in-flight synths and
     releases each call only once `releaseAfter` calls are simultaneously
     in-flight (or the abort signal fires). Lets two single-chapter POSTs
     overlap. */
  function gatedSynth(releaseAfter: number): { maxInflight: () => number } {
    let inflight = 0;
    let maxInflight = 0;
    const resolvers: Array<() => void> = [];
    synthesiseImpl = (args: unknown) => {
      const signal = (args as { signal?: AbortSignal }).signal;
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      return new Promise((resolve, reject) => {
        const settle = () => {
          inflight -= 1;
          resolve({
            pcm: Buffer.alloc(2),
            sampleRate: 24000,
            durationSec: 1,
            segments: [
              {
                characterId: 'narrator',
                voiceName: 'Zephyr',
                sampleStart: 0,
                sampleEnd: 1,
                sentenceIds: [1],
              },
            ],
          });
        };
        const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) {
          inflight -= 1;
          reject(abortErr());
          return;
        }
        signal?.addEventListener(
          'abort',
          () => {
            inflight -= 1;
            reject(abortErr());
          },
          { once: true },
        );
        resolvers.push(settle);
        if (resolvers.length >= releaseAfter) {
          for (const r of resolvers.splice(0)) r();
        }
      });
    };
    return { maxInflight: () => maxInflight };
  }

  it('same-book non-abort: two concurrent POSTs (ch1, ch2) both complete, neither aborts the other', async () => {
    const gate = gatedSynth(2);
    /* Two POSTs, one chapter each, both forced — like the dispatcher firing
       two queue workers for the same book. */
    const p1 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const p2 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [2] });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    /* Both synths overlapped — proves the two same-book chapters ran
       concurrently rather than one aborting the other. */
    expect(gate.maxInflight()).toBe(2);
    const t1 = parseTicks(r1.text);
    const t2 = parseTicks(r2.text);
    /* Each stream completed its own chapter and ended on idle. */
    expect(t1.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(true);
    expect(t2.some((t) => t.type === 'chapter_complete' && t.chapterId === 2)).toBe(true);
    expect(t1[t1.length - 1].type).toBe('idle');
    expect(t2[t2.length - 1].type).toBe('idle');
    /* Neither stream emitted the OTHER book chapter's complete, and neither
       was silently aborted (an aborted run emits idle with no
       chapter_complete for its target). */
    expect(t1.some((t) => t.type === 'chapter_complete' && t.chapterId === 2)).toBe(false);
    expect(t2.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(false);
  }, 15_000);

  it('same-chapter displace: a second forced POST for the same chapter aborts the first', async () => {
    /* First POST blocks in synth (never released until aborted). The second
       POST for the SAME chapter must abort it (regen-same-chapter), so the
       first never emits chapter_complete and the second does. */
    let resolveStarted: () => void;
    const started = new Promise<void>((r) => {
      resolveStarted = r;
    });
    let firstCallSeen = false;
    synthesiseImpl = (args: unknown) => {
      const signal = (args as { signal?: AbortSignal }).signal;
      if (!firstCallSeen) {
        firstCallSeen = true;
        /* First (to-be-displaced) call: block until aborted. */
        return new Promise((_resolve, reject) => {
          const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (signal?.aborted) return reject(abortErr());
          signal?.addEventListener('abort', () => reject(abortErr()), { once: true });
          resolveStarted();
        });
      }
      /* Second call: complete immediately. */
      return Promise.resolve({
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [
          {
            characterId: 'narrator',
            voiceName: 'Zephyr',
            sampleStart: 0,
            sampleEnd: 1,
            sentenceIds: [1],
          },
        ],
      });
    };

    const p1 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    p1.then(
      () => {},
      () => {},
    );
    await started;
    const r2 = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const r1 = await p1;

    const t1 = parseTicks(r1.text);
    const t2 = parseTicks(r2.text);
    /* First run was displaced — no chapter_complete, just idle. */
    expect(t1.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(false);
    /* Second run completed the chapter. */
    expect(t2.some((t) => t.type === 'chapter_complete' && t.chapterId === 1)).toBe(true);
  }, 15_000);

  it('/pause aborts ALL same-book jobs', async () => {
    /* Two concurrent single-chapter jobs both block in synth; one /pause
       call must abort BOTH so the GPU is fully freed for the analyzer. */
    let started = 0;
    let resolveBothStarted: () => void;
    const bothStarted = new Promise<void>((r) => {
      resolveBothStarted = r;
    });
    synthesiseImpl = (args: unknown) => {
      const signal = (args as { signal?: AbortSignal }).signal;
      return new Promise((_resolve, reject) => {
        const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) return reject(abortErr());
        signal?.addEventListener('abort', () => reject(abortErr()), { once: true });
        started += 1;
        if (started === 2) resolveBothStarted();
      });
    };

    const p1 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const p2 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [2] });
    p1.then(
      () => {},
      () => {},
    );
    p2.then(
      () => {},
      () => {},
    );
    await bothStarted;

    const pauseRes = await request(app).post(`/api/books/${bookId}/generation/pause`).send({});
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body).toEqual({ ok: true, paused: true });

    /* Both runs unblocked via abort → both responses resolve with idle and
       neither chapter_complete. */
    const [r1, r2] = await Promise.all([p1, p2]);
    const t1 = parseTicks(r1.text);
    const t2 = parseTicks(r2.text);
    expect(t1.some((t) => t.type === 'chapter_complete')).toBe(false);
    expect(t2.some((t) => t.type === 'chapter_complete')).toBe(false);
    expect(t1[t1.length - 1].type).toBe('idle');
    expect(t2[t2.length - 1].type).toBe('idle');
  }, 15_000);

  it('isGenerationActive is true while any same-book job runs and false after all drain', async () => {
    const { isGenerationActive } = await import('./generation.js');
    /* Each synth blocks until released or aborted; collect the resolvers so
       we can release both at once after asserting the active state. */
    let started = 0;
    let resolveBothStarted: () => void;
    const bothStarted = new Promise<void>((r) => {
      resolveBothStarted = r;
    });
    const releasers: Array<() => void> = [];
    synthesiseImpl = (args: unknown) => {
      const signal = (args as { signal?: AbortSignal }).signal;
      return new Promise((resolve, reject) => {
        const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) return reject(abortErr());
        signal?.addEventListener('abort', () => reject(abortErr()), { once: true });
        releasers.push(() =>
          resolve({
            pcm: Buffer.alloc(2),
            sampleRate: 24000,
            durationSec: 1,
            segments: [
              {
                characterId: 'narrator',
                voiceName: 'Zephyr',
                sampleStart: 0,
                sampleEnd: 1,
                sentenceIds: [1],
              },
            ],
          }),
        );
        started += 1;
        if (started === 2) resolveBothStarted();
      });
    };

    const p1 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const p2 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [2] });
    /* Swallow so an unexpected early settle can't surface as an unhandled
       rejection on the worker. */
    p1.then(
      () => {},
      () => {},
    );
    p2.then(
      () => {},
      () => {},
    );
    await bothStarted;

    /* Two jobs in flight for the book → active. */
    expect(isGenerationActive(bookId)).toBe(true);

    /* Release both synths and let the runs drain. */
    for (const r of releasers.splice(0)) r();
    await Promise.all([p1, p2]);

    /* All jobs drained → inactive. */
    expect(isGenerationActive(bookId)).toBe(false);
  }, 15_000);
});

/* Durable per-chapter failure status (side: stuck-queued bug). A chapter that
   fails writes no audio, so it's absent from completedSlugs and used to
   re-hydrate as the misleading neutral "Queued" once its queue entry was
   cleared. The failure path now persists `generationState:'failed'` +
   `generationError` to state.json so the chapter survives a reload as
   "Failed · reason"; a later successful render clears both. */
describe('POST /api/books/:bookId/generation — persists generationState on failure', () => {
  const statePath = () => join(bookDir, '.audiobook', 'state.json');

  /* Reset to a clean two-chapter baseline so prior tests' mutations (excluded
     flags, persisted failures) can't bleed in. */
  beforeEach(() => {
    writeFileSync(
      statePath(),
      JSON.stringify({
        bookId,
        manuscriptId: MANUSCRIPT_ID,
        title: TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter 2', slug: '02-chapter-two' },
        ],
        language: 'en',
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  async function readState(): Promise<{
    chapters: Array<{ id: number; generationState?: string; generationError?: string }>;
  }> {
    const fs = await import('node:fs');
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  }

  it('writes generationState:"failed" + generationError to state.json on a synth failure', async () => {
    synthesiseImpl = async () => {
      throw new Error('Local TTS sidecar returned 400: {"detail":"Item 0: \'text\' is required."}');
    };
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const failed = ticks.find((t) => t.type === 'chapter_failed' && t.chapterId === 1);
    expect(failed).toBeDefined();

    const state = await readState();
    const ch1 = state.chapters.find((c) => c.id === 1)!;
    expect(ch1.generationState).toBe('failed');
    /* The persisted reason matches the broadcast errorReason verbatim. */
    expect(ch1.generationError).toBe(failed!.errorReason as string);
    /* Untouched sibling carries no failure. */
    expect(state.chapters.find((c) => c.id === 2)!.generationState).toBeUndefined();
  });

  /* #3625 — the failure stamp is reachable while state.json is torn:
     `findBookByBookId` returns the recovered `.bak.1` state but leaves the main
     file torn (it writes only for a segments backfill, and these chapters already
     carry uuids). The in-lock read must recover too, or the stamp is lost. */
  it('stamps generationState:"failed" through a torn state.json with a good .bak.1', async () => {
    const fs = await import('node:fs');
    const good = JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'Chapter 1', slug: '01-chapter-one', uuid: 'u-1' },
        { id: 2, title: 'Chapter 2', slug: '02-chapter-two', uuid: 'u-2' },
      ],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    fs.writeFileSync(`${statePath()}.bak.1`, good);
    fs.writeFileSync(statePath(), good.slice(0, 40));
    synthesiseImpl = async () => {
      throw new Error('Local TTS sidecar returned 400: {"detail":"boom"}');
    };
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true });
    expect(res.status).toBe(200);
    expect((await readState()).chapters.find((c) => c.id === 1)!.generationState).toBe('failed');
    fs.rmSync(`${statePath()}.bak.1`, { force: true });
  });

  /* #3625 — the failure stamp is a state.json read-modify-write, so it must
     wait on the per-book state lock: held by the test, the stamp must not land;
     released, it must. (No timeout-direction test: a lock timeout here is
     swallowed by the persist catch exactly as a disk fault is — the failure was
     already delivered over SSE.) */
  it('waits on the state lock before stamping generationState:"failed"', async () => {
    synthesiseImpl = async () => {
      throw new Error('Local TTS sidecar returned 400: {"detail":"boom"}');
    };
    const { withStateJsonLock } = await import('../workspace/file-lock.js');
    const { stateJsonPath: stateJsonPathForLock } = await import('../workspace/paths.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: () => void;
    const acquiredSignal = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holder = withStateJsonLock(stateJsonPathForLock(bookDir), async () => {
      acquired();
      await held;
    });
    try {
      await acquiredSignal;
      const resPromise = request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true });
      resPromise.then(
        () => {},
        () => {},
      );
      /* Give the run a real chance to fail the chapter and attempt the stamp. */
      await new Promise((r) => setTimeout(r, 400));
      expect((await readState()).chapters.find((c) => c.id === 1)!.generationState).not.toBe(
        'failed',
      );

      release();
      await holder;
      const res = await resPromise;
      expect(res.status).toBe(200);
      expect((await readState()).chapters.find((c) => c.id === 1)!.generationState).toBe('failed');
    } finally {
      release();
      await holder.catch(() => {});
    }
  }, 30_000);

  it('clears generationState + generationError on a subsequent successful render', async () => {
    /* First fail chapter 1 so the failure is persisted. */
    synthesiseImpl = async () => {
      throw new Error('Local TTS sidecar returned 400: {"detail":"Item 0: \'text\' is required."}');
    };
    await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true });
    expect((await readState()).chapters.find((c) => c.id === 1)!.generationState).toBe('failed');

    /* Now render it successfully — the success path must wipe the stale flag. */
    synthesiseImpl = async () => ({
      pcm: Buffer.alloc(2),
      sampleRate: 24000,
      durationSec: 1,
      segments: [
        {
          characterId: 'narrator',
          voiceName: 'Zephyr',
          sampleStart: 0,
          sampleEnd: 1,
          sentenceIds: [1],
        },
      ],
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true });
    expect(res.status).toBe(200);

    const ch1 = (await readState()).chapters.find((c) => c.id === 1)!;
    expect(ch1.generationState).toBeUndefined();
    expect(ch1.generationError).toBeUndefined();
  });
});

/* B1 (PR-2 QA-cost telemetry) — the route narrows synthMs to the pre-encode
   wall and forwards synthesiseChapter's rerecordMs/transcribeMs/embedMs QA
   sub-costs into recordChapterThroughput, but ONLY when this chapter's render
   never overlapped another job's (`job.hadSibling`, tracked from ACTUAL
   concurrent registration in inFlightByChapter — not a generationWorkers
   config read, which can't see two single-worker books rendering
   simultaneously or a mid-run worker-count change): under real interleaving,
   summing each block's own wall is physically meaningless, so the route
   passes `null` instead. getGenerationStats() reads the same in-process
   accumulator the route feeds. */
describe('POST /api/books/:bookId/generation — B1 QA-cost telemetry passthrough', () => {
  it('a lone chapter render (no concurrent sibling) reports non-null rerecordRtf/verifyRtf', async () => {
    resetGenerationStats();
    synthesiseImpl = async () => ({
      pcm: Buffer.alloc(2),
      sampleRate: 24000,
      durationSec: 10,
      segments: [
        {
          characterId: 'narrator',
          voiceName: 'Zephyr',
          sampleStart: 0,
          sampleEnd: 1,
          sentenceIds: [1],
        },
      ],
      rerecordMs: 2000,
      transcribeMs: 500,
      embedMs: 300,
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true });
    expect(res.status).toBe(200);

    const stats = getGenerationStats();
    const latest = stats.recentChapters[0];
    expect(latest.chapterId).toBe(1);
    expect(latest.rerecordRtf).not.toBeNull();
    expect(latest.rerecordRtf).toBeCloseTo(2000 / 1000 / 10, 5);
    expect(latest.verifyRtf).not.toBeNull();
    expect(latest.verifyRtf).toBeCloseTo((500 + 300) / 1000 / 10, 5);

    /* The resource-telemetry record mirrors the same rerecordRtf — it's
       fire-and-forget (never awaited by the route), so poll for it. */
    await vi.waitFor(async () => {
      const [rec] = await readTelemetry(1);
      expect(rec?.chapterId).toBe(1);
      expect(rec?.rerecordRtf).toBeCloseTo(2000 / 1000 / 10, 5);
    });
  });

  it('two GENUINELY concurrent chapter renders leave rerecordRtf/verifyRtf null for both (real overlap, no generationWorkers config set at all)', async () => {
    resetGenerationStats();
    /* Gate both synth calls so neither resolves until BOTH are in flight —
       proves the gate reacts to actual overlap (job.hadSibling), since this
       test never touches process.env.GEN_WORKERS / generationWorkers. */
    const resolvers: Array<() => void> = [];
    synthesiseImpl = (args: unknown) => {
      const signal = (args as { signal?: AbortSignal }).signal;
      return new Promise((resolve, reject) => {
        const settle = () =>
          resolve({
            pcm: Buffer.alloc(2),
            sampleRate: 24000,
            durationSec: 10,
            segments: [
              {
                characterId: 'narrator',
                voiceName: 'Zephyr',
                sampleStart: 0,
                sampleEnd: 1,
                sentenceIds: [1],
              },
            ],
            rerecordMs: 2000,
            transcribeMs: 500,
            embedMs: 300,
          });
        const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (signal?.aborted) return reject(abortErr());
        signal?.addEventListener('abort', () => reject(abortErr()), { once: true });
        resolvers.push(settle);
        if (resolvers.length >= 2) {
          for (const r of resolvers.splice(0)) r();
        }
      });
    };
    const p1 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const p2 = request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [2] });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const stats = getGenerationStats();
    const byChapter = new Map(stats.recentChapters.map((c) => [c.chapterId, c]));
    const ch1 = byChapter.get(1)!;
    const ch2 = byChapter.get(2)!;
    expect(ch1.rerecordRtf).toBeNull();
    expect(ch1.verifyRtf).toBeNull();
    expect(ch2.rerecordRtf).toBeNull();
    expect(ch2.verifyRtf).toBeNull();
    /* The plain rtf (whole-chapter synth ÷ audio) is unaffected by the gate —
       only the QA sub-cost split is suppressed under real overlap. */
    expect(ch1.rtf).not.toBeNull();
    expect(ch2.rtf).not.toBeNull();
  }, 15_000);
});

/* srv-36 hardening (Task 6) — triggerScoring extraction + SSE broadcast
   wiring. Exercises the extracted function DIRECTLY (no HTTP layer/no
   supertest) since triggerScoring's ctx is plain data; the "broadcasts to
   every subscriber" case additionally drives __registerFakeJobForTest to
   populate inFlightByBook the way a real in-flight SSE job would, without
   spinning up a real POST end-to-end.

   Round-2 plan-review fix (see the plan brief): triggerScoring itself is
   fire-and-forget — it resolves once the run is REGISTERED
   (scoringInFlight.set), NOT once scoreBook + broadcast + reconcile has
   actually settled. Every test below that asserts on an effect of the
   background run awaits __awaitScoringSettled(bookId) first.

   Round-2 plan-review caution (also from the brief): the "off" test needs
   scoreBook spied-and-never-called; the reconcile/broadcast tests need the
   REAL scoreBook to run against an on-disk fixture so its callbacks
   actually fire. This suite never `vi.mock`s '../audio/render-integrity/
   aggregate.js' (unlike generation-spk.test.ts) — every test instead uses a
   scoped `vi.spyOn` + explicit `.mockRestore()` in a `finally`, so there's
   no module-mock state to leak between tests. */

// 8-length unit vector at angle θ — mirrors aggregate.test.ts's convention
// for cheap, deterministic anchor vectors that clear CENTROID_MIN_N (10)
// without any sidecar synth/embed call.
const triggerScoringVec = (theta: number) =>
  Float32Array.from([Math.cos(theta), Math.sin(theta), 0, 0, 0, 0, 0, 0]);

/** Builds a fresh on-disk book fixture with 12 clean, tightly-clustered
 *  anchors (>= CENTROID_MIN_N=10) per character, so scoreBook resolves each
 *  character's reference straight from in-book anchors — no __testSynthFn/
 *  __testEmbedFn, no sidecar call needed. Mirrors aggregate.test.ts's
 *  fixture conventions (see e.g. its "writes centroids.json ... incrementally"
 *  case, which pairs a 12-anchor `characterSnapshots` entry the same way).
 *
 *  #3711 — the score pass is a registered `scoring` job, resolved by bookId
 *  under book-op: the fixture is a real book in the workspace whose state.json
 *  carries `bookId`, or registration answers BOOK_GONE and scoring is skipped. */
async function buildTriggerScoringFixture(
  fixtureBookId: string,
  chars: { id: string; modelKey: 'qwen3-tts-0.6b' | 'qwen3-tts-1.7b' }[],
): Promise<string> {
  const dir = join(workspaceRoot, 'books', 'Trigger Author', 'Trigger Series', fixtureBookId);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: fixtureBookId,
      title: fixtureBookId,
      author: 'Trigger Author',
      series: 'Trigger Series',
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'ch1' }],
      language: 'en',
    }),
  );
  const root = join(dir, 'audio');
  mkdirSync(root, { recursive: true });

  const rows: { characterId: string; sentenceIds: number[]; vec: Float32Array }[] = [];
  const characterSnapshots: Record<string, unknown> = {};
  for (const c of chars) {
    for (let i = 0; i < 12; i++) {
      rows.push({ characterId: c.id, sentenceIds: [i], vec: triggerScoringVec(0.01 * i) });
    }
    characterSnapshots[c.id] = {
      voiceEngine: 'qwen',
      resolvedVoiceName: `${c.id}-voice`,
      modelKey: c.modelKey,
    };
  }

  await writeEmbeddings(join(root, 'ch1.embeddings.json'), rows, EMBEDDINGS_VERSION);
  writeFileSync(
    join(root, 'ch1.segments.json'),
    JSON.stringify({
      chapterId: 1,
      segments: rows.map((r) => ({
        characterId: r.characterId,
        sentenceIds: r.sentenceIds,
        renderedFallbackEngine: null,
      })),
      characterSnapshots,
    }),
  );
  return dir;
}

describe('triggerScoring (srv-36 hardening)', () => {
  it('no-ops without calling scoreBook when qa.speaker.enabled is off', async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(false);
    const scoreBookSpy = vi.spyOn(aggregateModule, 'scoreBook');
    try {
      await triggerScoring({
        source: 'resume',
        bookId: 'trig-off',
        bookDir: '/tmp/trig-off',
        chapters: [],
        justFinalizedSlugs: [],
      });
      // No __awaitScoringSettled needed here — the qa.speaker.enabled guard
      // returns synchronously before scoringInFlight is ever set.
      expect(scoreBookSpy).not.toHaveBeenCalled();
    } finally {
      configSpy.mockRestore();
      scoreBookSpy.mockRestore();
    }
  });

  it('when keep is supplied, reconciles against it verbatim (chapter-finalize path behavior, unchanged)', async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    vi.mocked(reconcileResidentQwenTiers).mockClear();
    const bookDirFixture = await buildTriggerScoringFixture('trig-keep-supplied', [
      { id: 'hero', modelKey: 'qwen3-tts-1.7b' },
    ]);
    try {
      await triggerScoring({
        source: 'render',
        bookId: 'trig-keep-supplied',
        bookDir: bookDirFixture,
        chapters: [{ id: 1, slug: 'ch1' }],
        justFinalizedSlugs: ['ch1'],
        keep: { keep06: true, keep17: false },
      });
      await __awaitScoringSettled('trig-keep-supplied');
      expect(reconcileResidentQwenTiers).toHaveBeenCalledWith({ keep06: true, keep17: false });
    } finally {
      configSpy.mockRestore();
    }
  });

  it("when keep is omitted, reconciles against scoreBook's own usedQwenTiers (resume-route path)", async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    vi.mocked(reconcileResidentQwenTiers).mockClear();
    // Fixture: a qwen3-tts-1.7b character.
    const bookDirFixture = await buildTriggerScoringFixture('trig-keep-omitted', [
      { id: 'hero', modelKey: 'qwen3-tts-1.7b' },
    ]);
    try {
      await triggerScoring({
        source: 'resume',
        bookId: 'trig-keep-omitted',
        bookDir: bookDirFixture,
        chapters: [{ id: 1, slug: 'ch1' }],
        justFinalizedSlugs: [],
      });
      await __awaitScoringSettled('trig-keep-omitted');
      expect(reconcileResidentQwenTiers).toHaveBeenCalledWith({ keep06: false, keep17: true });
    } finally {
      configSpy.mockRestore();
    }
  });

  it('broadcasts scoring_started/progress/complete to every subscriber of every in-flight job for the book, de-duplicated by res', async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    // 2-character in-book fixture, no sidecar needed.
    const scoringBookId = 'trig-broadcast';
    const bookDirFixture = await buildTriggerScoringFixture(scoringBookId, [
      { id: 'alice', modelKey: 'qwen3-tts-0.6b' },
      { id: 'bob', modelKey: 'qwen3-tts-1.7b' },
    ]);
    const receivedA: { type: string }[] = [];
    const receivedB: { type: string }[] = [];
    const resA = {} as unknown as Response;
    const resB = {} as unknown as Response;
    // One job has subscriber A; the other has subscribers A (same res as the
    // first — the bare-resume reconnect case) and B.
    const cleanupJob1 = __registerFakeJobForTest(scoringBookId, [
      { send: (ev) => receivedA.push(ev as { type: string }), res: resA },
    ]);
    const cleanupJob2 = __registerFakeJobForTest(scoringBookId, [
      { send: (ev) => receivedA.push(ev as { type: string }), res: resA },
      { send: (ev) => receivedB.push(ev as { type: string }), res: resB },
    ]);
    try {
      await triggerScoring({
        source: 'resume',
        bookId: scoringBookId,
        bookDir: bookDirFixture,
        chapters: [{ id: 1, slug: 'ch1' }],
        justFinalizedSlugs: ['ch1'],
      });
      await __awaitScoringSettled(scoringBookId);

      const countByType = (evs: { type: string }[], type: string) =>
        evs.filter((e) => e.type === type).length;
      // subA is registered on BOTH sibling jobs — de-dup by `res` means it
      // must still see exactly ONE copy of each tick type, not two.
      expect(countByType(receivedA, 'scoring_started')).toBe(1);
      expect(countByType(receivedA, 'scoring_progress')).toBe(2); // one per character
      expect(countByType(receivedA, 'scoring_complete')).toBe(1);
      // subB is registered on only the second job — same one-copy-per-tick contract.
      expect(countByType(receivedB, 'scoring_started')).toBe(1);
      expect(countByType(receivedB, 'scoring_progress')).toBe(2);
      expect(countByType(receivedB, 'scoring_complete')).toBe(1);
      // Per the documented GenerationTick contract, scoring_complete carries
      // the FINAL charactersChecked/charactersOnRoster alongside
      // mismatchCount — not just mismatchCount alone.
      const completeEvent = receivedA.find((e) => e.type === 'scoring_complete') as
        | { charactersChecked?: number; charactersOnRoster?: number; mismatchCount?: number }
        | undefined;
      expect(completeEvent?.charactersChecked).toBe(2);
      expect(completeEvent?.charactersOnRoster).toBe(2);
      expect(completeEvent?.mismatchCount).toEqual(expect.any(Number));
    } finally {
      cleanupJob1();
      cleanupJob2();
      configSpy.mockRestore();
    }
  });

  it('#3711: a score pass for a book that cannot be resolved is skipped with a warning, not silently', async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    const scoreBookSpy = vi.spyOn(aggregateModule, 'scoreBook');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await triggerScoring({
        source: 'resume',
        bookId: 'trig-no-such-book',
        bookDir: join(workspaceRoot, 'nowhere'),
        chapters: [{ id: 1, slug: 'ch1' }],
        justFinalizedSlugs: [],
      });
      await __awaitScoringSettled('trig-no-such-book');
      expect(scoreBookSpy).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.some((c) => /score pass skipped.*trig-no-such-book.*not found/.test(String(c[0])))).toBe(
        true,
      );
    } finally {
      warnSpy.mockRestore();
      configSpy.mockRestore();
      scoreBookSpy.mockRestore();
    }
  });

  it('resume-shaped call (no in-flight job for the book) completes without throwing even though broadcastToBook has nothing to send to', async () => {
    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(true);
    const bookDirFixture = await buildTriggerScoringFixture('trig-resume-no-job', [
      { id: 'hero', modelKey: 'qwen3-tts-1.7b' },
    ]);
    try {
      await triggerScoring({
        source: 'resume',
        bookId: 'trig-resume-no-job',
        bookDir: bookDirFixture,
        chapters: [{ id: 1, slug: 'ch1' }],
        justFinalizedSlugs: [],
      });
      await expect(__awaitScoringSettled('trig-resume-no-job')).resolves.toBeUndefined();
    } finally {
      configSpy.mockRestore();
    }
  });
});
describe('POST /api/books/:bookId/generation — run key reaches the score pass (#3524)', () => {
  it("hands scoreBook the chapter just finalized, its uuid and the run's own model key", async () => {
    // Only the speaker-QA gate is forced on: the real finalize (loudnorm etc.)
    // reads other config keys and must keep their real values.
    const realConfigValue = configModule.configValue;
    const configSpy = vi
      .spyOn(configModule, 'configValue')
      .mockImplementation(((key: string) =>
        key === 'qa.speaker.enabled' ? true : realConfigValue(key as never)) as typeof realConfigValue);
    const scoreBookSpy = vi.spyOn(aggregateModule, 'scoreBook');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const originalState = readFileSync(statePath, 'utf8');
    const state = JSON.parse(originalState) as { chapters: Array<{ uuid?: string }> };
    state.chapters[0].uuid = 'uuid-chapter-one';
    writeFileSync(statePath, JSON.stringify(state));
    try {
      const res = await request(app)
        .post(`/api/books/${bookId}/generation`)
        .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
      expect(res.status).toBe(200);
      // afterChapterFinalized is not awaited by the route (#1029).
      await vi.waitFor(() => expect(scoreBookSpy).toHaveBeenCalled());
      const args = scoreBookSpy.mock.calls[0];
      expect(args[2]).toEqual(['01-chapter-one']);
      /* #4320 — a queued pass maps its chapters by uuid, so the render's list carries it. */
      expect(args[1]).toContainEqual(
        expect.objectContaining({ slug: '01-chapter-one', uuid: 'uuid-chapter-one' }),
      );
      expect(args[3]).toMatchObject({ runModelKey: 'gemini-2.5-flash' });
      await __awaitScoringSettled(bookId);
    } finally {
      writeFileSync(statePath, originalState);
      configSpy.mockRestore();
      scoreBookSpy.mockRestore();
    }
  });
});

/* ── Task 3 (#2515) — the requireBookStateLanguage catch must emit a
   classified, chapter-scoped failure tick (errorCode 'language-unset' + idle)
   instead of a bare errorReason, matching the pattern Task 2 applied to the
   other eight early bail-outs. These use the same beforeAll-capture /
   afterEach-restore of state.json as the fs-38 Wave 3c block above so they
   don't corrupt shared fixture state for later tests in the file. */
describe('POST /api/books/:bookId/generation — language-unset guard (#2515)', () => {
  const statePath = () => join(bookDir, '.audiobook', 'state.json');
  let fsModule: typeof import('node:fs');
  let originalState: string;

  beforeAll(async () => {
    fsModule = await import('node:fs');
    originalState = fsModule.readFileSync(statePath(), 'utf8');
  });

  afterEach(() => {
    fsModule.writeFileSync(statePath(), originalState);
  });

  function setBookLanguage(lang: string | null): void {
    const state = JSON.parse(fsModule.readFileSync(statePath(), 'utf8')) as Record<string, unknown>;
    state.language = lang;
    fsModule.writeFileSync(statePath(), JSON.stringify(state));
  }

  function setChapterExcluded(chapterId: number, excluded: boolean): void {
    const state = JSON.parse(fsModule.readFileSync(statePath(), 'utf8')) as {
      chapters?: Array<{ id: number; excluded?: boolean }>;
    };
    const chapter = state.chapters?.find((c) => c.id === chapterId);
    if (chapter) {
      chapter.excluded = excluded;
      fsModule.writeFileSync(statePath(), JSON.stringify(state));
    }
  }

  it('emits errorCode + chapterId for an unset-language book, single requested chapter', async () => {
    setBookLanguage(null);
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks).toHaveLength(2);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].errorCode).toBe('language-unset');
    expect(ticks[0].chapterId).toBe(1);
    /* This is requireBookStateLanguage's/BookLanguageUnsetError's actual
       thrown message, verified against server/src/workspace/scan.ts's
       current implementation — NOT the remediation copy added in Task 1,
       which is a separate field with its own wording. */
    expect(String(ticks[0].errorReason)).toMatch(/no language is set for this book/i);
    expect(ticks[1].type).toBe('idle');
  });

  it('attaches chapterId for multi-chapter unset-language open (whole-book request)', async () => {
    setBookLanguage(null);
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true }); // no chapterIds
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    /* F9 fix: chapterId must be present even on whole-book requests so the
       frontend's language-guard detection can recognize this as a
       guard-relevant event (requires chapterId != null). */
    expect(ticks[0].chapterId).toBe(1); // first chapter in the book
    expect(ticks[0].errorCode).toBe('language-unset');
  });

  it('G7: skips excluded chapters when picking guard chapterId for unset-language whole-book request', async () => {
    /* G7 regression test: ensure guardChapterId picks the first NON-excluded
       chapter when the book's first chapter is excluded. Without this fix,
       the guard could name an excluded chapter that the rest of the system
       treats as not-really-there. */
    setBookLanguage(null);
    setChapterExcluded(1, true); // exclude chapter 1
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true }); // no chapterIds
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].errorCode).toBe('language-unset');
    /* G7 fix: chapterId should be 2 (the first non-excluded chapter),
       not 1 (which is excluded). */
    expect(ticks[0].chapterId).toBe(2);
  });

  it('P2: falls back to first chapter id when every chapter is excluded and language is unset', async () => {
    /* P2 regression test: when ALL chapters are excluded for an unset-language
       whole-book request, guardChapterId must still be present (not omitted).
       Without this fix, it would become undefined and the chapter_failed event
       would lose its chapterId field, reintroducing the F9 bug. The fallback
       should name the first chapter even though it's excluded, preserving F9's
       guarantee that chapterId is always attached. */
    setBookLanguage(null);
    // Exclude all chapters (the test fixture has chapters 1-2)
    setChapterExcluded(1, true);
    setChapterExcluded(2, true);
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true }); // no chapterIds
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    expect(ticks[0].type).toBe('chapter_failed');
    expect(ticks[0].errorCode).toBe('language-unset');
    /* P2 fix: chapterId should still be present (the first chapter's id,
       even though it's excluded) rather than undefined. */
    expect(ticks[0].chapterId).toBe(1);
    expect(ticks[0].chapterId).not.toBeUndefined();
  });

  it('a book with a language set is unaffected', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const ticks = parseTicks(res.text);
    expect(ticks.every((t) => t.errorCode !== 'language-unset')).toBe(true);
  });
});

describe('plan 285/286 — commit review plumbing', () => {
  afterEach(async () => {
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    if (fs.existsSync(audioRoot)) fs.rmSync(audioRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** The raw SSE frame text for chapter N's live chapter_complete. */
  const completeLine = (text: string, chapterId: number) =>
    text
      .split('\n')
      .find((l) => l.startsWith('data: ') && l.includes(`"type":"chapter_complete","chapterId":${chapterId},`));

  it('plan 286 — passes review:null to the commit without review', async () => {
    const take = await import('../workspace/chapter-take.js');
    const real = (
      await vi.importActual<typeof import('../workspace/chapter-take.js')>('../workspace/chapter-take.js')
    ).commitTake;
    const spy = vi.mocked(take.commitTake);
    spy.mockClear();
    spy.mockImplementationOnce(async (...args) => {
      const result = await real(...args);
      return result.outcome === 'committed' ? { ...result, reviewOutcome: 'failed' as const } : result;
    });

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    expect(res.status).toBe(200);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2].review).toBeNull();
    const done = parseTicks(res.text).find((t) => t.type === 'chapter_complete' && t.chapterId === 1);
    expect(done, `expected chapter_complete ch1, got ${res.text}`).toBeTruthy();
    expect(done!.reviewOutcome).toBe('failed');
  });

  it('plan 286 — a plain chapter_complete carries reviewOutcome none (review:null drops the chapter entry)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const line = completeLine(res.text, 1);
    expect(line, res.text).toBeTruthy();
    expect(JSON.parse(line!.slice('data: '.length)).reviewOutcome).toBe('none');
    expect(line).not.toContain('reviewRecorded');
  });

  const REVIEW = { characterId: 'narrator', triggeredBy: 'Narrator voice change' };

  it('400 before any SSE header when review names ≠ 1 chapter, or is malformed', async () => {
    for (const body of [
      { modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1, 2], review: REVIEW },
      { modelKey: 'gemini-2.5-flash', force: true, review: REVIEW },
      { modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1], review: { characterId: 'narrator' } },
    ]) {
      const res = await request(app).post(`/api/books/${bookId}/generation`).send(body);
      expect(res.status).toBe(400);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(['review_requires_single_chapter', 'invalid_review']).toContain(res.body.error);
    }
  });

  it('reviewChapter:true only on the chapter rendered with review — never a replay — and the commit gets the job review', async () => {
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    fs.mkdirSync(audioRoot, { recursive: true });
    fs.writeFileSync(join(audioRoot, '02-chapter-two.mp3'), 'DONE-CH2'); // replayed as done
    const take = await import('../workspace/chapter-take.js');
    const spy = vi.mocked(take.commitTake);
    spy.mockClear();

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1], review: REVIEW });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const ch1 = ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 1);
    const ch2 = ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 2);
    expect(ch1, `expected chapter_complete ch1, got ${res.text}`).toBeTruthy();
    expect(ch2, `expected replayed chapter_complete ch2, got ${res.text}`).toBeTruthy();
    expect(ch1!.reviewChapter).toBe(true);
    expect(ch2).not.toHaveProperty('reviewChapter');
    expect(spy.mock.calls[0][2].review).toEqual(REVIEW);
  });

  /** Pre-existing chapter-1 audio, so the render's commit makes a take previous. */
  const seedChapterOneAudio = async () => {
    const fs = await import('node:fs');
    const audioRoot = join(bookDir, 'audio');
    fs.mkdirSync(audioRoot, { recursive: true });
    fs.writeFileSync(join(audioRoot, '01-chapter-one.mp3'), 'PRIOR-ch1');
    fs.writeFileSync(join(audioRoot, '01-chapter-one.segments.json'), '{}');
  };

  it('#5396 — a live review chapter_complete names the recorded entry; a replayed one carries no revisionId', async () => {
    const fs = await import('node:fs');
    const { readRevisions } = await import('../workspace/revisions-store.js');
    await seedChapterOneAudio();
    fs.writeFileSync(join(bookDir, 'audio', '02-chapter-two.mp3'), 'DONE-CH2'); // replayed as done

    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1], review: REVIEW });
    expect(res.status).toBe(200);
    const ticks = parseTicks(res.text);
    const ch1 = ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 1);
    const ch2 = ticks.find((t) => t.type === 'chapter_complete' && t.chapterId === 2);
    expect(ch1, res.text).toBeTruthy();
    expect(ch1!.reviewOutcome).toBe('recorded');

    const rev = await readRevisions(bookDir, [
      { id: 1, slug: '01-chapter-one' },
      { id: 2, slug: '02-chapter-two' },
    ]);
    const pending = rev.pending.filter((p) => p.chapterId === 1);
    expect(pending).toHaveLength(1);
    expect(ch1!.revisionId).toBe(pending[0].id);
    expect(ch1!.revisionId).toMatch(/^revision:1:/);

    expect(ch2, res.text).toBeTruthy();
    expect(ch2).not.toHaveProperty('revisionId');
  });

  it('#5396 — no revisionId on a render without review, nor when the outcome is failed', async () => {
    const take = await import('../workspace/chapter-take.js');
    const real = (
      await vi.importActual<typeof import('../workspace/chapter-take.js')>('../workspace/chapter-take.js')
    ).commitTake;
    await seedChapterOneAudio();
    const plain = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const none = parseTicks(plain.text).find((t) => t.type === 'chapter_complete' && t.chapterId === 1);
    expect(none!.reviewOutcome).toBe('none');
    expect(none).not.toHaveProperty('revisionId');

    await seedChapterOneAudio();
    vi.mocked(take.commitTake).mockImplementationOnce(async (...args) => {
      const result = await real(...args);
      return result.outcome === 'committed' ? { ...result, reviewOutcome: 'failed' as const } : result;
    });
    const failed = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1], review: REVIEW });
    const f = parseTicks(failed.text).find((t) => t.type === 'chapter_complete' && t.chapterId === 1);
    expect(f!.reviewOutcome).toBe('failed');
    expect(f).not.toHaveProperty('revisionId');
  });

  it('the chapter_complete line carries no reviewChapter without review', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/generation`)
      .send({ modelKey: 'gemini-2.5-flash', force: true, chapterIds: [1] });
    const line = completeLine(res.text, 1);
    expect(line, res.text).toBeTruthy();
    expect(line).not.toContain('reviewChapter');
  });
});
