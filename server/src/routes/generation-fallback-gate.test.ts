/* Per-chapter loud Qwen→Kokoro fallback gate.
 *
 * When a chapter would SILENTLY render an undesigned Qwen voice in Kokoro, the
 * worker PARKS it (queue entry → awaiting_confirm) and emits
 * `chapter_awaiting_fallback_confirm` instead of rendering. The user then
 * confirms (render anyway) or skips it. This suite pins:
 *   - park: an undesigned-voice chapter flips to awaiting_confirm, emits the
 *     tick, and never calls synth / completes / fails.
 *   - confirm: a re-dispatch carrying `fallbackConfirmed:true` renders straight
 *     through (no re-park).
 *   - no-gate: a back-compat run with no queueEntryId is never gated.
 *
 * Boots a real http.Server + drives it with fetch, like the orphan-recovery
 * suite. synthesiseChapter + ensureSidecarEngineReady are stubbed so no GPU /
 * sidecar is touched. */

import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import type { QwenInstallState } from '../workspace/user-settings.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';

let synthCalled = false;
let lastSynthArgs: {
  cast?: Array<{ id: string; ttsEngine?: string }>;
  forbidKokoroFallback?: boolean;
  bookLanguage?: string;
} | null = null;
let synthesiseImpl: (args: unknown) => Promise<unknown>;
/* Every call the mocked run-start `reconcileResidentQwenTiers` received (#4066). */
const reconcileCalls: unknown[][] = [];
/* #1393 — runs inside the mocked reconcile, to observe server state at the moment it is entered. */
let reconcileHook: (() => void) | null = null;
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return {
    ...actual,
    synthesiseChapter: (args: unknown) => {
      synthCalled = true;
      lastSynthArgs = args as typeof lastSynthArgs;
      return synthesiseImpl(args);
    },
  };
});
/* #4445 — a hangable score pass for the "another book's score pass is in flight" case. Every other
   test leaves `scoreBookImpl` unset, so it delegates to the real scoreBook (qa.speaker.enabled is off
   by default, so it is never reached there). The book-jobs stand-in hands the fake scoring book a
   lease (it has no folder on disk) and passes every other book through to the real registry. */
let scoreBookImpl: ((...a: unknown[]) => Promise<unknown>) | null = null;
vi.mock('../audio/render-integrity/aggregate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../audio/render-integrity/aggregate.js')>();
  return {
    ...actual,
    scoreBook: (...a: Parameters<typeof actual.scoreBook>) =>
      scoreBookImpl ? scoreBookImpl(...a) : actual.scoreBook(...a),
  };
});
vi.mock('../workspace/book-jobs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-jobs.js')>();
  return {
    ...actual,
    runBookJob: (bookId: string, kind: string, fn: (lease: unknown) => Promise<unknown>) =>
      bookId === 'scoring-other-book'
        ? Promise.resolve({ done: fn({ bookId, bookDir: '/scoring-other-book', state: {} }) })
        : (actual.runBookJob as (...a: unknown[]) => unknown)(bookId, kind, fn),
  };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: () => ({ synthesize: vi.fn() }) };
});
/* No sidecar in the test — make the preload gate a no-op so the render path
   doesn't try to reach :9000 for the Kokoro fallback warm. */
/* #4995 — the order the render seam called the readiness gate and the pre-flight in. */
const seamOrder: string[] = [];
vi.mock('../tts/ensure-sidecar-loaded.js', () => ({
  ensureSidecarEngineReady: async () => {
    seamOrder.push('ready');
  },
  reconcileResidentQwenTiers: async (...args: unknown[]) => {
    reconcileHook?.();
    /* #1393 — mirror the real reconciler: a function keep is resolved here (after the hook,
       standing in for the /health round trip) and the RESOLVED keep (null = skipped) is recorded. */
    const resolved = typeof args[0] === 'function' ? (args[0] as () => unknown)() : args[0];
    reconcileCalls.push([resolved, ...args.slice(1)]);
    return undefined;
  },
  /* Empty so the side-11 boundary-recycle check (the only SIDECAR_ENGINES
     consumer) is a no-op here. */
  SIDECAR_ENGINES: new Set(),
}));

/* #4995 T6 — records the Qwen render pre-flight's calls (and what the synth had seen by then);
   a test may make it throw. Resolves without touching a sidecar by default. */
const preflightCalls: { model: string; synthCalledAtCall: boolean }[] = [];
let preflightImpl: (() => Promise<void>) | null = null;
vi.mock('../tts/qwen-render-preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/qwen-render-preflight.js')>();
  return {
    ...actual,
    preflightQwenLoad: async (model: string) => {
      seamOrder.push('preflight');
      preflightCalls.push({ model, synthCalledAtCall: synthCalled });
      if (preflightImpl) await preflightImpl();
    },
  };
});
/* File-global mock state must never leak: a test that arms `preflightImpl` (e.g. to throw) would
   otherwise change every later render in this file (it did, in six tests, before this reset). */
afterEach(() => {
  preflightImpl = null;
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Fallback Gate Test';
const MANUSCRIPT_ID = 'm_fallback_gate_test';

let bookDir: string;
let app: Express;
let server: import('node:http').Server;
let baseUrl: string;
let bookId: string;
let queuePath: string;

/* #5989 — env + module graph load at file level: importing the real generation router is seconds of
   transforms (~5x under CPU load) that blew beforeAll's hook budget; collection has no hook timeout. */
const workspaceRoot = await mkdtemp(join(tmpdir(), 'fallback-gate-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';

/* #2083 — sequential awaits, not Promise.all: a Promise.all of dynamic
   imports here races the async vi.mock factories above (module-under-test can
   receive the real binding instead of the mock). Measured latent for this
   file — 0 failures in 14 runs (#2083's own survey) — not the live
   ~2-in-5 rate, which belongs to voices.test.ts, a different file already
   fixed under #2046. */
const { generationRouter } = await import('./generation.js');
const { makeBookId, queueJsonPath } = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const { readQueueFile, writeQueueFile } = await import('../workspace/queue-migrate.js');
const settings = await import('../workspace/user-settings.js');

beforeAll(async () => {
  /* Qwen healthy → the gate is in play (an UNAVAILABLE Qwen takes the separate
     all-cast plan-135 warning path instead, which this suite is not about). */
  settings.setLastKnownQwenInstallState('loaded');

  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  queuePath = queueJsonPath();
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDir, 'audio'), { recursive: true });

  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      author: AUTHOR,
      title: TITLE,
      series: SERIES,
      updatedAt: '2026-05-23T00:00:00.000Z',
      schema: 1,
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-1' }],
    }),
  );
  /* Wren speaks, routes to Qwen, and has NO designed Qwen voice → she would
     fall back to Kokoro. That's exactly what the gate must catch. */
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [{ id: 'wren', name: 'Wren', ttsEngine: 'qwen' }],
    }),
  );

  await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: {
      1: [{ id: 1, chapterId: 1, characterId: 'wren', text: 'Hello.' }],
    },
  });

  app = express();
  app.use(express.json());
  app.use('/api/books', generationRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { rm } = await import('node:fs/promises');
  /* fs-60 — the extra full-chapter-render tests added here (ru Coqui-fallback,
     zh fatal-abort) mean more in-flight fire-and-forget disk writes (queue/state
     persistence) racing this cleanup on Windows (ENOTEMPTY). Same best-effort
     retry-once idiom as generation-stall-watchdog.test.ts: leaking a tmp dir is
     harmless and must not red the suite. */
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
});

const ENTRY_ID = 'gate-entry-1';

/* #4556 — run needs keep only the tiers real Qwen speakers use. Wren (the shared
   fixture) is deliberately UNDESIGNED for the park tests; the reconcile suites below give her a
   designed Qwen voice so she is a real Qwen speaker, and restore the file after. */
const DESIGNED_WREN = {
  id: 'wren',
  name: 'Wren',
  ttsEngine: 'qwen',
  voiceId: 'v_wren',
  overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } },
};
function useDesignedWren() {
  let original = '';
  const castPath = () => join(bookDir, '.audiobook', 'cast.json');
  beforeEach(async () => {
    const { readFileSync } = await import('node:fs');
    original = readFileSync(castPath(), 'utf8');
    writeFileSync(castPath(), JSON.stringify({ characters: [DESIGNED_WREN] }));
  });
  afterEach(() => {
    writeFileSync(castPath(), original);
  });
}

beforeEach(async () => {
  synthCalled = false;
  lastSynthArgs = null;
  synthesiseImpl = async () => ({
    pcm: Buffer.alloc(2),
    sampleRate: 24000,
    durationSec: 1,
    segments: [{ characterId: 'wren', sentenceIds: [1] }],
  });
  await writeQueueFile(queuePath, {
    entries: [
      {
        id: ENTRY_ID,
        bookId,
        chapterId: 1,
        scope: 'this',
        addedAt: '2026-05-23T00:00:00.000Z',
        status: 'in_progress',
        order: 0,
      },
    ],
    paused: false,
  });
});

/* generation.ts fires `void markQueueEntryDoneOnDisk(...)` (queue prune of a
   rendered entry) without awaiting it, so it can still be queued behind the
   queue mutex when the SSE stream closes. A later test's `beforeEach` rewrites
   the queue file under the SAME entry id, and the straggler then prunes THAT
   entry (the flake that left `readRuEntry()` undefined in the fs-60 PARKS
   test). The straggler enqueues synchronously on the mutex, so a no-op task
   queued behind it resolves only after it has run. */
afterEach(async () => {
  const { serializeQueueMutation } = await import('../workspace/queue-mutex.js');
  await serializeQueueMutation(async () => undefined);
});

/** POST a generation stream and collect the full SSE body text + resolve when
    the stream closes. */
async function runStream(extraBody: Record<string, unknown> = {}): Promise<string> {
  const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelKey: 'gemini-2.5-flash',
      chapterIds: [1],
      force: true,
      queueEntryId: ENTRY_ID,
      ...extraBody,
    }),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

async function readEntry(): Promise<import('../workspace/queue-io.js').QueueEntry | undefined> {
  const file = await readQueueFile(queuePath);
  return file.entries.find((e) => e.id === ENTRY_ID);
}

describe('per-chapter loud Qwen→Kokoro fallback gate', () => {
  it('parks an undesigned-voice chapter: awaiting_confirm + tick, no synth/complete', async () => {
    const body = await runStream();

    expect(body).toContain('chapter_awaiting_fallback_confirm');
    expect(body).toContain('wren'); // the affected character is named
    expect(body).not.toContain('chapter_complete');
    expect(synthCalled).toBe(false); // never rendered

    const entry = await readEntry();
    expect(entry?.status).toBe('awaiting_confirm');
    expect(entry?.fallbackCharacters?.map((c) => c.id)).toEqual(['wren']);
  }, 10_000);

  it('renders straight through when the re-dispatch carries fallbackConfirmed', async () => {
    const body = await runStream({ fallbackConfirmed: true });

    expect(body).not.toContain('chapter_awaiting_fallback_confirm');
    expect(synthCalled).toBe(true); // confirmed → rendered (in Kokoro)

    /* srv-16 done-prunes the entry once rendered. */
    await vi.waitFor(async () => {
      expect(await readEntry()).toBeUndefined();
    });
  }, 10_000);

  /* #6243 — a design of the source wrote its slot onto the row that borrowed its link, and the
     row has no file for it: it needs a voice, so the listener is asked. */
  it('parks a chapter whose row only names a voice it has no file for', async () => {
    const { readFileSync } = await import('node:fs');
    const { qwenVoicePtPath } = await import('../workspace/paths.js');
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    const original = readFileSync(castPath, 'utf8');
    mkdirSync(dirname(qwenVoicePtPath('x')), { recursive: true });
    const cast = JSON.stringify({
      characters: [
        { id: 'wren', name: 'Wren', ttsEngine: 'qwen', voiceId: 'sol', overrideTtsVoices: { qwen: { name: 'qwen-u-sol' } } },
        { id: 'sol', name: 'Sol', ttsEngine: 'qwen', voiceUuid: 'u-sol', overrideTtsVoices: { qwen: { name: 'qwen-u-sol' } } },
      ],
    });
    writeFileSync(castPath, cast);
    try {
      expect(await runStream()).toContain('chapter_awaiting_fallback_confirm');
      expect(synthCalled).toBe(false);
      expect((await readEntry())?.fallbackCharacters?.map((c) => c.id)).toEqual(['wren']);
      expect(readFileSync(castPath, 'utf8')).toBe(cast);

      /* With its file on disk the row is ready. */
      writeFileSync(qwenVoicePtPath('qwen-sol'), 'pt');
      expect(await runStream()).not.toContain('chapter_awaiting_fallback_confirm');
      expect(synthCalled).toBe(true);
    } finally {
      rmSync(qwenVoicePtPath('qwen-sol'), { force: true });
      writeFileSync(castPath, original);
    }
  }, 10_000);

  it('does NOT gate a back-compat run with no queueEntryId', async () => {
    /* No queue row to park → render straight through (legacy callers). */
    const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true }),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).not.toContain('chapter_awaiting_fallback_confirm');
    expect(synthCalled).toBe(true);
  }, 10_000);
});

describe('#4995 Qwen render pre-flight seam', () => {
  useDesignedWren();
  beforeEach(() => {
    preflightCalls.length = 0;
    preflightImpl = null;
  });

  it('a Quality (1.7B) Qwen render pre-flights the 1.7b tier before any synth', async () => {
    await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    expect(preflightCalls).toEqual([{ model: '1.7b', synthCalledAtCall: false }]);
    expect(synthCalled).toBe(true);
  }, 10_000);

  it('a Standard (0.6B) Qwen render pre-flights the 0.6b tier', async () => {
    await runStream({ modelKey: 'qwen3-tts-0.6b', fallbackConfirmed: true });
    expect(preflightCalls.map((c) => c.model)).toEqual(['0.6b']);
  }, 10_000);

  it('runs AFTER the readiness gate, never before it', async () => {
    seamOrder.length = 0;
    await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    const ready = seamOrder.indexOf('ready');
    const preflight = seamOrder.indexOf('preflight');
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(preflight).toBeGreaterThan(ready);
  }, 10_000);

  it('a render with no Qwen character takes no pre-flight', async () => {
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    writeFileSync(castPath, JSON.stringify({ characters: [{ id: 'wren', name: 'Wren', ttsEngine: 'kokoro' }] }));
    await runStream({ modelKey: 'gemini-2.5-flash', fallbackConfirmed: true });
    expect(synthCalled).toBe(true);
    expect(preflightCalls).toEqual([]);
  }, 10_000);

  it('a Qwen-unavailable render (Qwen not installed) takes no pre-flight', async () => {
    const settings = await import('../workspace/user-settings.js');
    settings.setLastKnownQwenInstallState('not-installed');
    try {
      const body = await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
      expect(body).toContain('qwen_unavailable_kokoro_fallback');
      expect(synthCalled).toBe(true);
      expect(preflightCalls).toEqual([]);
    } finally {
      settings.setLastKnownQwenInstallState('loaded');
    }
  }, 10_000);

  it('a pre-flight that aborts behaves as a pause at the seam: no chapter_failed and no synth call', async () => {
    preflightImpl = async () => {
      throw new DOMException('paused', 'AbortError');
    };
    const body = await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    expect(body).not.toContain('chapter_failed');
    expect(body).not.toContain('chapter_complete');
    expect(synthCalled).toBe(false);
  }, 10_000);

});

/* Placed right after the suite that arms `preflightImpl`, outside its own beforeEach reset: only the
   file-level afterEach can have disarmed it. */
describe('#4995 the pre-flight mock does not leak into later suites', () => {
  it('is disarmed here', async () => {
    expect(preflightImpl).toBeNull();
    const body = await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    expect(body).not.toContain('chapter_failed');
  }, 10_000);
});

describe('#4066 run-start reconcile on a Quality chapter render', () => {
  useDesignedWren();
  beforeEach(async () => {
    reconcileCalls.length = 0;
    const { setProbeSidecarHealthProvider } = await import('../gpu/sidecar-health-gate.js');
    setProbeSidecarHealthProvider(async () => ({ kokoroLoaded: true, devices: { kokoro: 'cuda' } }));
  });
  afterEach(async () => {
    const { setProbeSidecarHealthProvider } = await import('../gpu/sidecar-health-gate.js');
    setProbeSidecarHealthProvider(null);
  });

  it('a Quality (1.7B) run unloads an on-GPU Kokoro at start', async () => {
    await runStream({ modelKey: 'qwen3-tts-1.7b' });
    expect(reconcileCalls.length).toBeGreaterThan(0);
    expect(reconcileCalls[0]![0]).toMatchObject({ keep17: true, keepKokoro: false });
  }, 10_000);

  it('keeps Kokoro when a sibling generation is already in flight (one POST per chapter — Kokoro may be mid-line)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const okResult = {
      pcm: Buffer.alloc(2),
      sampleRate: 24000,
      durationSec: 1,
      segments: [{ characterId: 'wren', sentenceIds: [1] }],
    };
    synthesiseImpl = async () => {
      await gate;
      return okResult;
    };
    /* First chapter POST: parks inside synth, so its job stays registered. */
    const first = runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    try {
      await vi.waitFor(() => expect(synthCalled).toBe(true));
      expect(reconcileCalls[0]![0]).toMatchObject({ keepKokoro: false }); // nothing else was running
      reconcileCalls.length = 0;

      /* Sibling POST arrives mid-render. */
      synthesiseImpl = async () => okResult;
      await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
      expect(reconcileCalls.length).toBeGreaterThan(0);
      expect(reconcileCalls[0]![0]).toMatchObject({ keep17: true });
      expect(reconcileCalls[0]![0]).not.toHaveProperty('keepKokoro');
    } finally {
      release();
      await first;
    }
  }, 15_000);

  it('skips the reconcile entirely while a QA repair or splice is running (invisible to generation\'s own job map) (#4445)', async () => {
    const { registerSplice } = await import('./chapter-job-coordination.js');
    /* A repair registers through the same `registerSplice` as a splice, on any book. */
    const release = registerSplice('some-other-book', 7, new AbortController());
    try {
      await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
      expect(reconcileCalls.length).toBe(0);
    } finally {
      release();
    }
  }, 10_000);

  it('skips the reconcile entirely while a voice design or variant mint is in flight (#4445)', async () => {
    const gate = await import('../gpu/active-generation-gate.js');
    for (const setCounter of [gate.setInFlightDesignCounter, gate.setInFlightMintCounter]) {
      reconcileCalls.length = 0;
      setCounter(() => 1);
      try {
        await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
        expect(reconcileCalls.length).toBe(0);
      } finally {
        setCounter(() => 0);
      }
    }
  }, 10_000);

  it("skips the reconcile entirely while another book's score pass is in flight (#4445)", async () => {
    const { triggerScoring, __awaitScoringSettled } = await import('./generation.js');
    const cfg = await import('../config/resolver.js');
    let releaseScore: (() => void) | undefined;
    scoreBookImpl = () =>
      new Promise((r) => {
        releaseScore = () => r({ usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 });
      });
    const spy = vi.spyOn(cfg, 'configValue').mockReturnValue(true);
    try {
      await triggerScoring({
        source: 'resume',
        bookId: 'scoring-other-book',
        bookDir: '/scoring-other-book',
        chapters: [{ id: 1, slug: 'ch1' }],
        justFinalizedSlugs: [],
      });
      spy.mockRestore();
      await vi.waitFor(() => expect(releaseScore).toBeTypeOf('function'));
      await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
      expect(reconcileCalls.length).toBe(0);
    } finally {
      spy.mockRestore();
      releaseScore?.();
      await __awaitScoringSettled('scoring-other-book');
      scoreBookImpl = null;
    }
  }, 10_000);

  it('skips the reconcile entirely while another book is rendering (#4445)', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const release = __registerFakeJobForTest('other-book', []);
    try {
      await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
      expect(reconcileCalls.length).toBe(0);
    } finally {
      release();
    }
  }, 10_000);

  it('never evicts the 1.7B at run start while a same-book Quality render is live (#4445 review): a Standard cast POST keeps keep17', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const release = __registerFakeJobForTest(bookId, [], true);
    try {
      await runStream({ modelKey: 'qwen3-tts-0.6b', fallbackConfirmed: true });
      expect(reconcileCalls.length).toBeGreaterThan(0);
      expect(reconcileCalls[0]![0]).toMatchObject({ keep17: true });
    } finally {
      release();
    }
  }, 10_000);

  it('control: with no Quality render live, a Standard cast POST still evicts the 1.7B at run start (#4445 review)', async () => {
    await runStream({ modelKey: 'qwen3-tts-0.6b', fallbackConfirmed: true });
    expect(reconcileCalls.length).toBeGreaterThan(0);
    expect(reconcileCalls[0]![0]).toMatchObject({ keep17: false });
  }, 10_000);

  it('keys the drop on the tier the cast will LOAD, not the run default: a Standard run whose only Qwen character is set to Quality drops Kokoro', async () => {
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    const { readFileSync } = await import('node:fs');
    const original = readFileSync(castPath, 'utf8');
    writeFileSync(
      castPath,
      JSON.stringify({
        characters: [{ ...DESIGNED_WREN, ttsModelKey: 'qwen3-tts-1.7b' }],
      }),
    );
    try {
      await runStream({ modelKey: 'qwen3-tts-0.6b', fallbackConfirmed: true });
      expect(reconcileCalls.length).toBeGreaterThan(0);
      expect(reconcileCalls[0]![0]).toMatchObject({ keep06: false, keep17: true, keepKokoro: false });
    } finally {
      writeFileSync(castPath, original);
    }
  }, 10_000);

  it('a Standard (0.6B) run never touches Kokoro', async () => {
    await runStream({ modelKey: 'qwen3-tts-0.6b' });
    expect(reconcileCalls.length).toBeGreaterThan(0);
    expect(reconcileCalls[0]![0]).not.toHaveProperty('keepKokoro');
  }, 10_000);

  it('O1 (#1393): the run is already registered (visible to the gate) when its run-start reconcile is entered', async () => {
    const { isGenerationActive } = await import('./generation.js');
    const seen: boolean[] = [];
    reconcileHook = () => {
      seen.push(isGenerationActive(bookId));
    };
    try {
      await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    } finally {
      reconcileHook = null;
    }
    expect(seen).toEqual([true]);
  }, 10_000);

  it('F4 (#1393): other-book work that registers after the run-start pre-check but before the keep function is read resolves to null (skipped)', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const releases: Array<() => void> = [];
    reconcileHook = () => {
      /* The pre-check already passed (we are inside the reconcile); a render on another book
         registers during the "/health round trip", before the function is read. */
      releases.push(__registerFakeJobForTest('other-book-f4', []));
    };
    try {
      await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    } finally {
      reconcileHook = null;
      releases.forEach((r) => r());
    }
    expect(reconcileCalls.length).toBe(1);
    expect(reconcileCalls[0]![0]).toBeNull();
  }, 10_000);

  it('O2 (#1393): a bare-resume POST while a job is live for the book makes NO reconcile call', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const release = __registerFakeJobForTest(bookId, []);
    try {
      const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelKey: 'qwen3-tts-1.7b' }),
      });
      /* The bare resume subscribes and keeps the response open; headers arrived, so the
         handler has run past the subscribe branch. Drop the connection. */
      await res.body?.cancel();
      expect(reconcileCalls.length).toBe(0);
    } finally {
      release();
    }
  }, 10_000);

  it('O3 (#1393): Kokoro is still dropped on a first POST although the job is registered before the reconcile', async () => {
    await runStream({ modelKey: 'qwen3-tts-1.7b', fallbackConfirmed: true });
    expect(reconcileCalls.length).toBeGreaterThan(0);
    expect(reconcileCalls[0]![0]).toMatchObject({ keep17: true, keepKokoro: false });
  }, 10_000);
});

describe('#4079 a real chapter render feeds the render-lease gate only when it uses the Quality tier', () => {
  useDesignedWren();
  /* Runs one POST that parks inside synth, samples the gate while the job is
     registered, then lets it finish and samples again. */
  async function qualityActiveWhileRendering(modelKey: string): Promise<[boolean, boolean]> {
    const { isQualityRenderKnownActive } = await import('../gpu/active-generation-gate.js');
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    synthesiseImpl = async () => {
      await gate;
      return {
        pcm: Buffer.alloc(2),
        sampleRate: 24000,
        durationSec: 1,
        segments: [{ characterId: 'wren', sentenceIds: [1] }],
      };
    };
    const run = runStream({ modelKey, fallbackConfirmed: true });
    let during = false;
    try {
      await vi.waitFor(() => expect(synthCalled).toBe(true));
      during = isQualityRenderKnownActive();
    } finally {
      release();
      await run;
    }
    return [during, isQualityRenderKnownActive()];
  }

  it('a Standard-only cast takes no lease while its job is registered', async () => {
    expect(await qualityActiveWhileRendering('qwen3-tts-0.6b')).toEqual([false, false]);
  }, 10_000);

  it('a Quality (1.7B) cast makes the gate true while registered, and false once released', async () => {
    expect(await qualityActiveWhileRendering('qwen3-tts-1.7b')).toEqual([true, false]);
  }, 10_000);
});

/* fs-2 — never-cross-language enforcement at the generation route. A non-English
   book forces every character (incl. narrator) onto Qwen, threads
   forbidKokoroFallback + bookLanguage into synth, and a cross-language reused
   voice is treated as undesigned. An unavailable Qwen is FATAL (English Kokoro
   can't read the language), aborting the run before any chapter renders. */
describe('fs-2 never-cross-language generation gate', () => {
  const RU_TITLE = 'Russian Gate Test';
  const RU_MANUSCRIPT = 'm_ru_gate_test';
  const RU_ENTRY = 'ru-gate-entry-1';
  let ruBookId: string;
  let qwenVoiceSidecarPath: (name: string) => string;
  let setQwenState: (s: QwenInstallState) => void;

  /** Write a designed-voice manifest with a given baked language. */
  function writeManifest(name: string, language: string) {
    writeFileSync(
      qwenVoiceSidecarPath(name),
      JSON.stringify({ voiceId: name, instruct: 'persona', language }),
    );
  }

  beforeAll(async () => {
    const [{ makeBookId }, paths, cacheModule, settings] = await Promise.all([
      import('../workspace/paths.js'),
      import('../workspace/paths.js'),
      import('../store/analysis-cache.js'),
      import('../workspace/user-settings.js'),
    ]);
    qwenVoiceSidecarPath = paths.qwenVoiceSidecarPath;
    setQwenState = settings.setLastKnownQwenInstallState;
    ruBookId = makeBookId(AUTHOR, SERIES, RU_TITLE);
    const ruDir = join(workspaceRoot, 'books', AUTHOR, SERIES, RU_TITLE);
    mkdirSync(join(ruDir, '.audiobook'), { recursive: true });
    mkdirSync(join(ruDir, 'audio'), { recursive: true });
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    writeFileSync(
      join(ruDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: ruBookId,
        manuscriptId: RU_MANUSCRIPT,
        author: AUTHOR,
        title: RU_TITLE,
        series: SERIES,
        updatedAt: '2026-06-01T00:00:00.000Z',
        schema: 1,
        language: 'ru',
        chapters: [{ id: 1, title: 'Глава 1', slug: 'glava-1' }],
      }),
    );
    /* narrator + sofiya both carry designed Qwen voices; neither sets ttsEngine
       (the route forces it). The narrator deliberately has NO ttsEngine so the
       force-Qwen path is what routes it. */
    writeFileSync(
      join(ruDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'narrator', name: 'Narrator', voiceId: 'v_narr', overrideTtsVoices: { qwen: { name: 'qwen-v_narr' } } },
          { id: 'sofiya', name: 'Sofiya', voiceId: 'v_sofiya', overrideTtsVoices: { qwen: { name: 'qwen-v_sofiya' } } },
        ],
      }),
    );
    await cacheModule.saveAnalysisCache(RU_MANUSCRIPT, {
      chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'sofiya', text: 'Привет.' }] },
    });
  });

  afterEach(() => {
    /* Restore the healthy default the other suite relies on. */
    setQwenState('loaded');
  });

  async function runRuStream(extraBody: Record<string, unknown> = {}): Promise<string> {
    const res = await fetch(`${baseUrl}/api/books/${ruBookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelKey: 'gemini-2.5-flash',
        chapterIds: [1],
        force: true,
        queueEntryId: RU_ENTRY,
        ...extraBody,
      }),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  }

  async function readRuEntry(): Promise<import('../workspace/queue-io.js').QueueEntry | undefined> {
    const file = await readQueueFile(queuePath);
    return file.entries.find((e) => e.id === RU_ENTRY);
  }

  beforeEach(async () => {
    setQwenState('loaded');
    /* Both designed voices have Russian manifests → not cleared by the reuse
       guard, so the chapter renders (synth is mocked). */
    writeManifest('qwen-v_narr', 'Russian');
    writeManifest('qwen-v_sofiya', 'Russian');
    await writeQueueFile(queuePath, {
      entries: [
        {
          id: RU_ENTRY,
          bookId: ruBookId,
          chapterId: 1,
          scope: 'this',
          addedAt: '2026-06-01T00:00:00.000Z',
          status: 'in_progress',
          order: 0,
        },
      ],
      paused: false,
    });
  });

  it('forces every character onto Qwen and threads forbidKokoroFallback + bookLanguage', async () => {
    const body = await runRuStream();
    expect(body).not.toContain('chapter_awaiting_fallback_confirm');
    expect(synthCalled).toBe(true);
    expect(lastSynthArgs?.forbidKokoroFallback).toBe(true);
    expect(lastSynthArgs?.bookLanguage).toBe('ru');
    /* Narrator (no ttsEngine on disk) AND sofiya both forced to qwen. */
    expect(lastSynthArgs?.cast?.every((c) => c.ttsEngine === 'qwen')).toBe(true);
  }, 10_000);

  it('fs-60 (#1005): PARKS — not fails — a cross-language reused voice on a Coqui-eligible non-English book; confirming renders it through the Coqui fallback', async () => {
    /* Before this fix, EVERY non-English book hard-failed here regardless of
       Coqui eligibility (see the removed #1263 tests this replaces) — an
       on-box live-render walkthrough (A5, #2962) found that live behaviour
       contradicts both the voice-readiness gate's own "Proceed anyway —
       generic Coqui fallback voices" copy and synthesiseChapter's actual
       forbidKokoroFallback+coquiEligible substitution (Task 6's
       applyQwenFallback), which was already correct and already reachable —
       just never reached, because this earlier gate aborted first. Russian IS
       Coqui-eligible (voice-mapping.ts), so sofiya's cross-language-reused
       voice must park for confirmation exactly like the English/Kokoro case
       above, and a confirmed re-dispatch must reach synthesiseChapter with
       forbidKokoroFallback+coquiEligible so IT can substitute Coqui. */
    writeManifest('qwen-v_sofiya', 'English');
    const parkBody = await runRuStream();
    expect(parkBody).toContain('chapter_awaiting_fallback_confirm');
    expect(parkBody).toMatch(/sofiya/i);
    expect(synthCalled).toBe(false);

    const entry = await readRuEntry();
    expect(entry?.status).toBe('awaiting_confirm');
    expect(entry?.fallbackCharacters?.map((c) => c.id)).toEqual(['sofiya']);

    const confirmBody = await runRuStream({ fallbackConfirmed: true });
    expect(confirmBody).not.toContain('chapter_awaiting_fallback_confirm');
    expect(confirmBody).not.toContain('chapter_failed');
    expect(synthCalled).toBe(true);
    expect(lastSynthArgs?.forbidKokoroFallback).toBe(true);
    expect(lastSynthArgs?.bookLanguage).toBe('ru');
  }, 10_000);

  it('warns and proceeds (does not abort) when Qwen is unavailable on a Coqui-eligible Russian book', async () => {
    setQwenState('not-installed');
    const body = await runRuStream();
    expect(body).toContain('qwen_unavailable_coqui_fallback');
    /* fs-60 — the old unconditional Kokoro-fallback warning must NOT also fire
       for a non-English book: forbidKokoroFallback makes an actual Kokoro
       fallback impossible here regardless of Qwen availability, so that
       message would be actively wrong (contradicts the Coqui-fallback warning
       just emitted above). */
    expect(body).not.toContain('qwen_unavailable_kokoro_fallback');
    expect(body).not.toContain('chapter_failed');
    expect(body).not.toContain('chapter_awaiting_fallback_confirm');
    expect(synthCalled).toBe(true);
  }, 10_000);
});

/* fs-60/fs-59 W4b — zh used to be this suite's "no fallback engine, stays
   fatal" example (Coqui had no zh support). fs-59 W4b added zh/ja to
   ENGINE_LANGUAGE_SUPPORT.coqui, so zh now takes the SAME warn-and-proceed
   path as ru/es/fr/de (see the 'ru' test above) instead of the fatal abort
   at generation.ts's `qwenUnavailable && nonEnglishBook && !coquiEligible`
   branch. That route-level fatal branch's LOGIC is unchanged, but it now has
   NO direct test: every currently-registered language (en/ru/es/fr/de/zh/ja)
   is Coqui-eligible, so nothing drives the `!coquiEligible` route path, and an
   unregistered code like 'ko' hits the earlier sidecarLanguageName throw
   (line ~854) first. (The unit test 'still throws MissingDesignedVoiceError
   when coquiEligible is false' in synthesise-chapter-coqui-fallback.test.ts
   pins a RELATED but DISTINCT path — synthesiseChapter's throw, not this route
   handler's chapter_failed + res.end() abort.) The route branch stays dormant
   until a non-Coqui registered language exists (fs-70). */
describe('fs-60 whole-book Qwen-unavailable path for zh (Coqui-eligible since fs-59 W4b)', () => {
  const ZH_TITLE = 'Chinese Coqui Fallback Gate Test';
  const ZH_MANUSCRIPT = 'm_zh_fatal_gate_test';
  const ZH_ENTRY = 'zh-fatal-gate-entry-1';
  let zhBookId: string;
  /* `setQwenState` in the 'fs-2 never-cross-language generation gate' describe
     block above is a `let` local to THAT block's closure — not visible here.
     This block needs its own reference, via its own dynamic import.
     `QwenInstallState` is already imported at module scope (line 18). */
  let setQwenState: (s: QwenInstallState) => void;

  beforeAll(async () => {
    const [{ makeBookId }, cacheModule, settings] = await Promise.all([
      import('../workspace/paths.js'),
      import('../store/analysis-cache.js'),
      import('../workspace/user-settings.js'),
    ]);
    setQwenState = settings.setLastKnownQwenInstallState;
    zhBookId = makeBookId(AUTHOR, SERIES, ZH_TITLE);
    const zhDir = join(workspaceRoot, 'books', AUTHOR, SERIES, ZH_TITLE);
    mkdirSync(join(zhDir, '.audiobook'), { recursive: true });
    mkdirSync(join(zhDir, 'audio'), { recursive: true });
    writeFileSync(
      join(zhDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: zhBookId,
        manuscriptId: ZH_MANUSCRIPT,
        author: AUTHOR,
        title: ZH_TITLE,
        series: SERIES,
        updatedAt: '2026-06-01T00:00:00.000Z',
        schema: 1,
        language: 'zh',
        chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-1' }],
      }),
    );
    writeFileSync(
      join(zhDir, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: [{ id: 'narrator', name: 'Narrator' }] }),
    );
    await cacheModule.saveAnalysisCache(ZH_MANUSCRIPT, {
      chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: '你好。' }] },
    });
  });

  beforeEach(async () => {
    setQwenState('not-installed');
    await writeQueueFile(queuePath, {
      entries: [
        {
          id: ZH_ENTRY,
          bookId: zhBookId,
          chapterId: 1,
          scope: 'this',
          addedAt: '2026-06-01T00:00:00.000Z',
          status: 'in_progress',
          order: 0,
        },
      ],
      paused: false,
    });
  });

  afterEach(() => setQwenState('loaded'));

  it('warns and proceeds (does not abort) when Qwen is unavailable on the now-Coqui-eligible zh book', async () => {
    const res = await fetch(`${baseUrl}/api/books/${zhBookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelKey: 'gemini-2.5-flash',
        chapterIds: [1],
        force: true,
        queueEntryId: ZH_ENTRY,
      }),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain('qwen_unavailable_coqui_fallback');
    expect(text).not.toContain('chapter_failed');
    expect(text).not.toContain('chapter_awaiting_fallback_confirm');
    expect(synthCalled).toBe(true);
  }, 10_000);
});

/* fs-60 — the force-to-qwen loop must honor an already-eligible manual engine
   choice (e.g. a character explicitly cast on Coqui via the picker) instead
   of blindly overwriting it, while still forcing an unset/ineligible engine
   to Qwen exactly as before. */
describe('fs-60 force-engine loop honors an eligible manual Coqui assignment', () => {
  const RU_COQUI_TITLE = 'Russian Coqui Fallback Gate Test';
  const RU_COQUI_MANUSCRIPT = 'm_ru_coqui_gate_test';
  const RU_COQUI_ENTRY = 'ru-coqui-gate-entry-1';
  let ruCoquiBookId: string;

  beforeAll(async () => {
    const [{ makeBookId }, cacheModule] = await Promise.all([
      import('../workspace/paths.js'),
      import('../store/analysis-cache.js'),
    ]);
    ruCoquiBookId = makeBookId(AUTHOR, SERIES, RU_COQUI_TITLE);
    const ruDir = join(workspaceRoot, 'books', AUTHOR, SERIES, RU_COQUI_TITLE);
    mkdirSync(join(ruDir, '.audiobook'), { recursive: true });
    mkdirSync(join(ruDir, 'audio'), { recursive: true });
    writeFileSync(
      join(ruDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: ruCoquiBookId,
        manuscriptId: RU_COQUI_MANUSCRIPT,
        author: AUTHOR,
        title: RU_COQUI_TITLE,
        series: SERIES,
        updatedAt: '2026-06-01T00:00:00.000Z',
        schema: 1,
        language: 'ru',
        chapters: [{ id: 1, title: 'Глава 1', slug: 'glava-1' }],
      }),
    );
    /* oleg is explicitly cast on Coqui (a manual picker choice); sofiya has no
       ttsEngine set (the force loop must still route her to Qwen). */
    writeFileSync(
      join(ruDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'oleg', name: 'Oleg', ttsEngine: 'coqui', overrideTtsVoices: { coqui: { name: 'Damien Black' } } },
          { id: 'sofiya', name: 'Sofiya', voiceId: 'v_sofiya', overrideTtsVoices: { qwen: { name: 'qwen-v_sofiya' } } },
        ],
      }),
    );
    await cacheModule.saveAnalysisCache(RU_COQUI_MANUSCRIPT, {
      chapters: {
        1: [
          { id: 1, chapterId: 1, characterId: 'oleg', text: 'Привет от Олега.' },
          { id: 2, chapterId: 1, characterId: 'sofiya', text: 'Привет от Софии.' },
        ],
      },
    });
  });

  beforeEach(async () => {
    await writeQueueFile(queuePath, {
      entries: [
        {
          id: RU_COQUI_ENTRY,
          bookId: ruCoquiBookId,
          chapterId: 1,
          scope: 'this',
          addedAt: '2026-06-01T00:00:00.000Z',
          status: 'in_progress',
          order: 0,
        },
      ],
      paused: false,
    });
  });

  it('does not stomp an already-eligible Coqui assignment; still forces the unset character to Qwen', async () => {
    const res = await fetch(`${baseUrl}/api/books/${ruCoquiBookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelKey: 'gemini-2.5-flash',
        chapterIds: [1],
        force: true,
        queueEntryId: RU_COQUI_ENTRY,
      }),
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).not.toContain('chapter_awaiting_fallback_confirm');
    expect(synthCalled).toBe(true);
    const oleg = lastSynthArgs?.cast?.find((c) => c.id === 'oleg');
    const sofiya = lastSynthArgs?.cast?.find((c) => c.id === 'sofiya');
    expect(oleg?.ttsEngine).toBe('coqui');
    expect(sofiya?.ttsEngine).toBe('qwen');
  }, 10_000);
});

/* #4556 / #1393 — the run-start reconcile keeps only the Qwen tiers the run NEEDS: the speakers of
   this POST's target chapters plus this book's pending queue entries (plan 293 §2.2). Real POST,
   real `.queue.json`. Request 0.6B unless a case says otherwise; a character's own pin can only
   RAISE it, so `d17` (pinned 1.7B) is the only 1.7B speaker under a Standard request. */
describe('#4556 run needs: the reconcile keeps only the tiers the unfinished chapters use', () => {
  const NEEDS_TITLE = 'Run Needs Test';
  const NEEDS_MANUSCRIPT = 'm_run_needs_test';
  const OWN_ENTRY = 'needs-own-entry';
  let needsBookId: string;
  let needsDir: string;

  const designed = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    ttsEngine: 'qwen',
    voiceId: `v_${id}`,
    overrideTtsVoices: { qwen: { name: `qwen-v_${id}` } },
    ...extra,
  });
  const entry = (over: Record<string, unknown>) => ({
    id: 'e-x',
    bookId: needsBookId,
    chapterId: 1,
    scope: 'this',
    addedAt: '2026-11-20T00:00:00.000Z',
    status: 'queued',
    order: 1,
    ...over,
  });
  async function writeQueue(entries: Array<Record<string, unknown>>) {
    await writeQueueFile(queuePath, {
      entries: entries as unknown as import('../workspace/queue-io.js').QueueEntry[],
      paused: false,
    });
  }
  async function postTo(id: string, body: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}/api/books/${id}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true, fallbackConfirmed: true, ...body }),
    });
    const reader = res.body!.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }
  const post = (chapterId: number, extra: Record<string, unknown> = {}) =>
    postTo(needsBookId, { modelKey: 'qwen3-tts-0.6b', chapterIds: [chapterId], ...extra });
  const lastKeep = () => {
    const a = reconcileCalls[0]![0] as { keep06: boolean; keep17: boolean };
    return { keep06: a.keep06, keep17: a.keep17 };
  };

  beforeAll(async () => {
    const [{ makeBookId }, cacheModule] = await Promise.all([
      import('../workspace/paths.js'),
      import('../store/analysis-cache.js'),
    ]);
    needsBookId = makeBookId(AUTHOR, SERIES, NEEDS_TITLE);
    needsDir = join(workspaceRoot, 'books', AUTHOR, SERIES, NEEDS_TITLE);
    mkdirSync(join(needsDir, '.audiobook'), { recursive: true });
    mkdirSync(join(needsDir, 'audio'), { recursive: true });
    writeFileSync(
      join(needsDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: needsBookId,
        manuscriptId: NEEDS_MANUSCRIPT,
        author: AUTHOR,
        title: NEEDS_TITLE,
        series: SERIES,
        updatedAt: '2026-11-20T00:00:00.000Z',
        schema: 1,
        language: 'en',
        chapters: [1, 2, 3, 4].map((id) => ({ id, title: `Chapter ${id}`, slug: `chapter-${id}` })),
      }),
    );
    /* d17: designed, pinned 1.7B. d06: designed, unpinned (rides the request key).
       silent: Qwen but UNDESIGNED and the speaker of ch4 only (a Kokoro-fallback character).
       ch1 -> d17, ch2 -> d06, ch3 -> d06, ch4 -> silent only. */
    writeFileSync(
      join(needsDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          designed('d17', { ttsModelKey: 'qwen3-tts-1.7b' }),
          designed('d06'),
          { id: 'silent', name: 'Silent', ttsEngine: 'qwen' },
        ],
      }),
    );
    const line = (id: number, who: string) => [
      { id: id * 10, chapterId: id, characterId: who, text: 'Hello.' },
    ];
    await cacheModule.saveAnalysisCache(NEEDS_MANUSCRIPT, {
      chapters: { 1: line(1, 'd17'), 2: line(2, 'd06'), 3: line(3, 'd06'), 4: line(4, 'silent') },
    });
  });

  beforeEach(async () => {
    reconcileCalls.length = 0;
    synthesiseImpl = async () => ({
      pcm: Buffer.alloc(2),
      sampleRate: 24000,
      durationSec: 1,
      segments: [],
    });
    const { setProbeSidecarHealthProvider } = await import('../gpu/sidecar-health-gate.js');
    setProbeSidecarHealthProvider(async () => ({ kokoroLoaded: false, devices: {} }));
    await writeQueue([]);
  });
  afterEach(async () => {
    const { setProbeSidecarHealthProvider } = await import('../gpu/sidecar-health-gate.js');
    setProbeSidecarHealthProvider(null);
  });

  it('R1: a silent unpinned Qwen character and a lone 1.7B speaker keep only 1.7B (not the full cast)', async () => {
    await post(1);
    expect(lastKeep()).toEqual({ keep06: false, keep17: true });
  }, 10_000);

  it('R2: a queued same-book entry that speaks 0.6B keeps both tiers', async () => {
    await writeQueue([entry({ id: 'q2', chapterId: 2, status: 'queued' })]);
    await post(1);
    expect(lastKeep()).toEqual({ keep06: true, keep17: true });
  }, 10_000);

  it.each([
    ['done', { status: 'done' }],
    ['failed', { status: 'failed' }],
    ['queued, ANOTHER book', { status: 'queued', bookId: 'some-other-book' }],
  ])('R3: a %s entry contributes nothing', async (_label, over) => {
    await writeQueue([entry({ id: 'q3', chapterId: 2, ...over })]);
    await post(1);
    expect(lastKeep()).toEqual({ keep06: false, keep17: true });
  }, 10_000);

  it('R4: a rendered, non-target, non-queued 1.7B chapter is not kept', async () => {
    await post(2);
    expect(lastKeep()).toEqual({ keep06: true, keep17: false });
  }, 10_000);

  it('R5: an unreadable (corrupt) queue file falls back to the full-cast value', async () => {
    const { queueJsonPath } = await import('../workspace/paths.js');
    writeFileSync(queueJsonPath(), '{ not json');
    await post(1);
    /* Full cast under a 0.6B request: d06 + silent ride 0.6B, d17 is pinned 1.7B. */
    expect(lastKeep()).toEqual({ keep06: true, keep17: true });
  }, 10_000);

  it('R10: every speaker falls back to Kokoro -> the reconcile is NOT called (D3)', async () => {
    await post(4);
    expect(reconcileCalls.length).toBe(0);
  }, 10_000);

  it('R10 (the old undesigned fixture): a lone undesigned Qwen speaker does not reconcile', async () => {
    /* The shared book's wren is undesigned (her cast.json is only rewritten inside the suites above). */
    await postTo(bookId, { modelKey: 'qwen3-tts-1.7b', chapterIds: [1] });
    expect(reconcileCalls.length).toBe(0);
  }, 10_000);

  it('R11: a pending entry stamped 1.7B is kept at its stamp although the request is 0.6B', async () => {
    await writeQueue([entry({ id: 'q11', chapterId: 3, status: 'queued', modelKey: 'qwen3-tts-1.7b' })]);
    await post(4); // target speaks only a Kokoro-fallback character -> only the stamped entry counts
    expect(lastKeep()).toEqual({ keep06: false, keep17: true });
  }, 10_000);

  it('R12: an UNSTAMPED awaiting_confirm entry counts, at the request key (1.7B)', async () => {
    await writeQueue([entry({ id: 'q12', chapterId: 3, status: 'awaiting_confirm' })]);
    await post(4, { modelKey: 'qwen3-tts-1.7b' });
    expect(lastKeep()).toEqual({ keep06: false, keep17: true });
  }, 10_000);

  it("R13: the POST's own in_progress entry is never consulted for its target", async () => {
    await writeQueue([
      entry({ id: OWN_ENTRY, chapterId: 2, status: 'in_progress', modelKey: 'qwen3-tts-0.6b' }),
    ]);
    await post(2, { modelKey: 'qwen3-tts-1.7b', queueEntryId: OWN_ENTRY });
    expect(lastKeep()).toEqual({ keep06: false, keep17: true });
  }, 10_000);

  it("R14: a re-queue of the POST's own chapter at another tier counts (only the own in_progress entry is skipped)", async () => {
    await writeQueue([
      entry({ id: OWN_ENTRY, chapterId: 3, status: 'in_progress', modelKey: 'qwen3-tts-0.6b' }),
      entry({ id: 'q14', chapterId: 3, status: 'queued', modelKey: 'qwen3-tts-1.7b' }),
    ]);
    await post(3, { queueEntryId: OWN_ENTRY });
    expect(lastKeep()).toEqual({ keep06: true, keep17: true });
  }, 10_000);

  /* #4557 — K(book) = runNeeds ∪ the tierNeeds of this book's live (non-aborted) jobs.
     post(2) alone needs only 0.6B ({true,false}). */
  it('R6: a same-book job declaring 1.7B is unioned into the keep', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const release = __registerFakeJobForTest(needsBookId, [], false, { keep06: false, keep17: true });
    try {
      await post(2);
      expect(lastKeep()).toEqual({ keep06: true, keep17: true });
    } finally {
      release();
    }
  }, 10_000);

  it('R7: an ABORTED same-book sibling contributes nothing', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const release = __registerFakeJobForTest(needsBookId, [], false, { keep06: false, keep17: true });
    try {
      /* The real pause route aborts every in-flight job for the book. */
      await fetch(`${baseUrl}/api/books/${needsBookId}/generation/pause`, { method: 'POST' });
      await post(2);
      expect(lastKeep()).toEqual({ keep06: true, keep17: false });
    } finally {
      release();
    }
  }, 10_000);

  it('R15 (F4 twin): a same-book sibling that registers during /health is unioned into the run-start keep', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const releases: Array<() => void> = [];
    reconcileHook = () => {
      releases.push(__registerFakeJobForTest(needsBookId, [], false, { keep06: false, keep17: true }));
    };
    try {
      await post(2); // alone: {keep06: true, keep17: false}
    } finally {
      reconcileHook = null;
      releases.forEach((r) => r());
    }
    expect(lastKeep()).toEqual({ keep06: true, keep17: true });
  }, 10_000);

  it('R16 (D3): a keep that is empty after /health is skipped (null), never both tiers evicted', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    /* A sibling declaring the 0.6B makes the run-start keep non-empty (reconcile is entered); it
       deregisters during /health, leaving ch4's own needs (a Kokoro-fallback speaker): empty. */
    const release = __registerFakeJobForTest(needsBookId, [], false, { keep06: true, keep17: false });
    reconcileHook = () => release();
    try {
      await post(4);
    } finally {
      reconcileHook = null;
      release();
    }
    expect(reconcileCalls.length).toBe(1);
    expect(reconcileCalls[0]![0]).toBeNull();
  }, 10_000);

  it('R8: a same-book job with NO tierNeeds falls back to the full-cast value', async () => {
    const { __registerFakeJobForTest } = await import('./generation.js');
    const release = __registerFakeJobForTest(needsBookId, []);
    try {
      await post(2);
      expect(lastKeep()).toEqual({ keep06: true, keep17: true });
    } finally {
      release();
    }
  }, 10_000);

  it("R9: this book's own score pass in flight at run start falls back to the full-cast value", async () => {
    const { triggerScoring, __awaitScoringSettled } = await import('./generation.js');
    const cfg = await import('../config/resolver.js');
    let releaseScore: (() => void) | undefined;
    scoreBookImpl = () =>
      new Promise((r) => {
        releaseScore = () => r({ usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 });
      });
    const spy = vi.spyOn(cfg, 'configValue').mockReturnValue(true);
    try {
      await triggerScoring({
        source: 'resume',
        bookId: needsBookId,
        bookDir: needsDir,
        chapters: [{ id: 1, slug: 'chapter-1' }],
        justFinalizedSlugs: [],
      });
      spy.mockRestore();
      await vi.waitFor(() => expect(releaseScore).toBeTypeOf('function'));
      await post(2);
      expect(lastKeep()).toEqual({ keep06: true, keep17: true });
    } finally {
      spy.mockRestore();
      releaseScore?.();
      await __awaitScoringSettled(needsBookId);
      scoreBookImpl = null;
    }
  }, 10_000);
});

/* #4587 — on a non-English book each pending entry's POST re-forces the cast at ITS engine, so both
   needs reads (run start, post-score) pass the pre-forcing cast through. Real POST of a Russian book
   under a Coqui request: ch1 (the target) speaks only a Coqui narrator, ch2 (never a target) only a
   character cloned on both engines. `mute` speaks nowhere: it makes Qwen "in use" and is pinned 1.7B,
   so the full-cast keep ({false,true}) differs from what a 0.6B-stamped ch2 entry needs ({true,false}). */
describe('#4587 non-English run needs: a pending entry is evaluated at its stamp engine', () => {
  const NE_TITLE = 'Russian Run Needs Test';
  const NE_MANUSCRIPT = 'm_ru_run_needs_test';
  let neBookId: string;
  let neDir: string;

  const pending = (modelKey?: string) => ({
    id: 'ne-pending',
    bookId: neBookId,
    chapterId: 2,
    scope: 'this' as const,
    addedAt: '2026-11-28T00:00:00.000Z',
    status: 'queued' as const,
    order: 1,
    ...(modelKey ? { modelKey: modelKey as 'qwen3-tts-0.6b' } : {}),
  });
  const writeQueue = (entries: Array<ReturnType<typeof pending>>) =>
    writeQueueFile(queuePath, { entries, paused: false });
  async function postCh1(modelKey = 'coqui-xtts-v2') {
    const res = await fetch(`${baseUrl}/api/books/${neBookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelKey,
        chapterIds: [1],
        force: true,
        fallbackConfirmed: true,
      }),
    });
    const reader = res.body!.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }
  const resolvedKeeps = () =>
    reconcileCalls.map((c) => {
      const k = c[0] as { keep06: boolean; keep17: boolean } | null;
      return k && { keep06: k.keep06, keep17: k.keep17 };
    });
  const CASES = [
    ['a Qwen 0.6B-stamped entry keeps the 0.6B', 'qwen3-tts-0.6b', { keep06: true, keep17: false }],
    ['an unstamped entry keeps the full cast', undefined, { keep06: false, keep17: true }],
    ["a kokoro-stamped entry keeps the dual clone's 0.6B", 'kokoro-v1', { keep06: true, keep17: true }],
  ] as const;

  beforeAll(async () => {
    const [{ makeBookId }, cacheModule] = await Promise.all([
      import('../workspace/paths.js'),
      import('../store/analysis-cache.js'),
    ]);
    neBookId = makeBookId(AUTHOR, SERIES, NE_TITLE);
    neDir = join(workspaceRoot, 'books', AUTHOR, SERIES, NE_TITLE);
    mkdirSync(join(neDir, '.audiobook'), { recursive: true });
    mkdirSync(join(neDir, 'audio'), { recursive: true });
    writeFileSync(
      join(neDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: neBookId,
        manuscriptId: NE_MANUSCRIPT,
        author: AUTHOR,
        title: NE_TITLE,
        series: SERIES,
        updatedAt: '2026-11-28T00:00:00.000Z',
        schema: 1,
        language: 'ru',
        chapters: [1, 2].map((id) => ({ id, title: `Глава ${id}`, slug: `glava-${id}` })),
      }),
    );
    writeFileSync(
      join(neDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'narrator',
            name: 'Narrator',
            ttsEngine: 'coqui',
            overrideTtsVoices: { coqui: { name: 'Damien Black' } },
          },
          {
            id: 'dana',
            name: 'Dana',
            overrideTtsVoices: {
              qwen: { name: 'qwen-u_dana', provenance: 'cloned', libraryUuid: 'u_dana' },
              coqui: { name: 'xtts-u_dana', provenance: 'cloned', libraryUuid: 'u_dana' },
            },
          },
          { id: 'mute', name: 'Mute', ttsModelKey: 'qwen3-tts-1.7b' },
        ],
      }),
    );
    const line = (id: number, who: string) => [
      { id: id * 10, chapterId: id, characterId: who, text: 'Привет.' },
    ];
    await cacheModule.saveAnalysisCache(NE_MANUSCRIPT, {
      chapters: { 1: line(1, 'narrator'), 2: line(2, 'dana') },
    });
  });

  beforeEach(async () => {
    reconcileCalls.length = 0;
    synthesiseImpl = async () => ({
      pcm: Buffer.alloc(2),
      sampleRate: 24000,
      durationSec: 1,
      segments: [],
    });
    const { setProbeSidecarHealthProvider } = await import('../gpu/sidecar-health-gate.js');
    setProbeSidecarHealthProvider(async () => ({ kokoroLoaded: false, devices: {} }));
    await writeQueue([]);
  });
  afterEach(async () => {
    const { setProbeSidecarHealthProvider } = await import('../gpu/sidecar-health-gate.js');
    setProbeSidecarHealthProvider(null);
  });

  it.each(CASES)(
    'run start: %s',
    async (_label, stamp, expected) => {
      await writeQueue([pending(stamp)]);
      await postCh1();
      expect(resolvedKeeps()).toEqual([expected]);
    },
    10_000,
  );

  /* An ineligible stamp is unknown, but its own POST still renders at that stamp's Qwen key:
     `kokoro-v1` runs Qwen at 0.6B. A Quality (1.7B) request's full-cast keep is {false,true},
     so the entry's own 0.6B is ORed in, not dropped. This pins the stamp's Qwen key; the dual
     clone's retarget to Qwen is pinned by the kokoro-stamped CASES row above. */
  it(
    'run start: a kokoro-stamped entry under a 1.7B request keeps its own 0.6B as well as the full cast',
    async () => {
      await writeQueue([pending('kokoro-v1')]);
      await postCh1('qwen3-tts-1.7b');
      expect(resolvedKeeps()).toEqual([{ keep06: true, keep17: true }]);
    },
    10_000,
  );

  /* The queue is empty at run start (nothing to reconcile) and the entry arrives while the score
     pass is held open, so only the post-score recompute can see it. */
  it.each(CASES)(
    'post-score: %s',
    async (_label, stamp, expected) => {
      const { __awaitScoringSettled } = await import('./generation.js');
      const cfg = await import('../config/resolver.js');
      const actualConfigValue = cfg.configValue;
      let releaseScore: (() => void) | undefined;
      scoreBookImpl = () =>
        new Promise((r) => {
          releaseScore = () =>
            r({ usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 });
        });
      const spy = vi
        .spyOn(cfg, 'configValue')
        .mockImplementation((key) =>
          key === 'qa.speaker.enabled' ? true : actualConfigValue(key),
        );
      try {
        await postCh1();
        await vi.waitFor(() => expect(releaseScore).toBeTypeOf('function'));
        expect(resolvedKeeps()).toEqual([]);
        await writeQueue([pending(stamp)]);
        releaseScore!();
        await __awaitScoringSettled(neBookId);
        expect(resolvedKeeps()).toEqual([expected]);
      } finally {
        releaseScore?.();
        await __awaitScoringSettled(neBookId);
        spy.mockRestore();
        scoreBookImpl = null;
      }
    },
    10_000,
  );
});
