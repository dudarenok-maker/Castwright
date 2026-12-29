/* #6728 — a soft recycle flagged in the MIDDLE of a chapter.
 *
 * The generation route passes `betweenBatches` to `synthesiseChapter`: when the
 * sidecar reports `recycle_pending`, it POSTs /recycle between two batches, waits
 * out the respawn on the readiness gate, and does so at most once per chapter,
 * for sidecar engines only, without touching the chapter's recovery budget.
 *
 * Harness: as generation-boundary-recycle.test.ts (a FAKE sidecar http.Server
 * with a configurable /health and a /recycle hit counter, pointed at via
 * LOCAL_TTS_URL). synthesiseChapter is mocked to hand its options to a per-test
 * script that drives `betweenBatches` between fake batches;
 * ensureSidecarEngineReady is stubbed but records its start and end.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import type { SynthesiseChapterOpts } from '../tts/synthesise-chapter.js';

const h = vi.hoisted(() => ({
  /* What happened, in order: fake batches, POST /recycle, the readiness gate. */
  events: [] as string[],
  /* The body of the mocked chapter; each test sets its own. */
  script: (async () => undefined) as (opts: unknown) => Promise<void>,
  /* Set by a test to replace the readiness wait. */
  ready: undefined as ((signal?: AbortSignal) => Promise<void>) | undefined,
}));

vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return {
    ...actual,
    synthesiseChapter: async (opts: unknown) => {
      await h.script(opts);
      return okResult();
    },
  };
});
vi.mock('../tts/ensure-sidecar-loaded.js', () => ({
  /* Takes a moment, so a caller that does not await it is caught by the order.
     SIDECAR_ENGINES is the REAL set so the engine guard is exercised honestly. */
  ensureSidecarEngineReady: async (engine: string, signal?: AbortSignal) => {
    h.events.push(`ready:start:${engine}`);
    if (h.ready) return h.ready(signal);
    await new Promise((r) => setTimeout(r, 25));
    h.events.push(`ready:done:${engine}`);
  },
  reconcileResidentQwenTiers: async () => undefined,
  SIDECAR_ENGINES: new Set(['qwen', 'kokoro', 'coqui']),
}));
vi.mock('../tts/qwen-render-preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/qwen-render-preflight.js')>();
  /* The real pre-flight reads /health, which would blur the probe counts. */
  return { ...actual, preflightQwenLoad: async () => undefined };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: () => ({ synthesize: vi.fn() }) };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Midchapter Recycle Test';
const MANUSCRIPT_ID = 'm_midchapter_recycle_test';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let server: import('node:http').Server;
let baseUrl: string;
let bookId: string;
let queuePath: string;
let writeQueueFile: (
  path: string,
  file: import('../workspace/queue-io.js').QueueFile,
) => Promise<void>;
let resetUserSettingsCache: () => void;

/* The fake sidecar — its /health response is reconfigured per test, and every
   POST /recycle bumps `recycleHits`. */
let fakeSidecar: import('node:http').Server;
let healthRecyclePending = false;
let healthOk = true;
let healthHits = 0;
let recycleHits = 0;
let recycleStatus = 202;
let recycleHangs = false;
let registerActiveSupervisor: typeof import('../tts/sidecar-supervisor.js').registerActiveSupervisor;

function okResult() {
  return {
    pcm: Buffer.alloc(2),
    sampleRate: 24000,
    durationSec: 1,
    segments: [
      {
        characterId: 'narrator',
        voiceName: 'af_alloy',
        sampleStart: 0,
        sampleEnd: 1,
        sentenceIds: [1],
      },
    ],
  };
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'midchapter-recycle-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.GEN_WORKERS = '1';

  // Stand up the fake sidecar first, then point LOCAL_TTS_URL at it so
  // getResolvedSidecarUrl() (cache reset each test) resolves to it.
  const sidecarApp = express();
  sidecarApp.use(express.json());
  sidecarApp.get('/health', (_req, res) => {
    healthHits += 1;
    if (!healthOk) return res.status(500).json({ error: 'boom' });
    return res.json({ ok: true, recycle_pending: healthRecyclePending, committed_mb: 30000 });
  });
  sidecarApp.post('/recycle', (_req, res) => {
    recycleHits += 1;
    h.events.push('recycle');
    if (recycleHangs) return; // connection accepted, never answered.
    return res.status(recycleStatus).json({ status: 'recycling', committed_mb: 30000 });
  });
  await new Promise<void>((resolve) => {
    fakeSidecar = sidecarApp.listen(0, () => {
      const addr = fakeSidecar.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      process.env.LOCAL_TTS_URL = `http://127.0.0.1:${port}`;
      resolve();
    });
  });

  /* #2083 — sequential awaits, not Promise.all: a Promise.all of dynamic
     imports here races the async vi.mock factories above (module-under-test can
     receive the real binding instead of the mock). Measured latent for this
     file — 0 failures in 14 runs (#2083's own survey) — not the live
     ~2-in-5 rate, which belongs to voices.test.ts, a different file already
     fixed under #2046. */
  const { generationRouter } = await import('./generation.js');
  const { makeBookId, queueJsonPath } = await import('../workspace/paths.js');
  const cacheModule = await import('../store/analysis-cache.js');
  const migrateModule = await import('../workspace/queue-migrate.js');
  const settings = await import('../workspace/user-settings.js');
  ({ registerActiveSupervisor } = await import('../tts/sidecar-supervisor.js'));
  writeQueueFile = migrateModule.writeQueueFile;
  resetUserSettingsCache = settings._resetUserSettingsCache;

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
      updatedAt: '2026-06-01T00:00:00.000Z',
      schema: 1,
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-1' }],
    }),
  );
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        {
          id: 'narrator',
          name: 'Narrator',
          voiceId: 'af_alloy',
          overrideTtsVoices: { qwen: { name: 'qwen-v_narr' } },
        },
      ],
    }),
  );

  await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }] },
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
  registerActiveSupervisor(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => fakeSidecar.close(() => resolve()));
  const { rm } = await import('node:fs/promises');
  /* Best-effort: a just-finished chapter render may still be flushing audio
     files when we tear down, which makes a single recursive rm race ENOTEMPTY
     on Linux. Retry briefly, then swallow — it's a tmpdir the OS reclaims. */
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
});

const ENTRY_ID = 'midchapter-entry-1';

beforeEach(async () => {
  healthRecyclePending = false;
  healthOk = true;
  healthHits = 0;
  recycleHits = 0;
  recycleStatus = 202;
  recycleHangs = false;
  h.events = [];
  h.script = async () => undefined;
  h.ready = undefined;
  /* Only what the route reads; the marker's effect is the supervisor's test. */
  registerActiveSupervisor({
    setPlannedRecycle: (expected: boolean) => h.events.push(`planned:${expected}`),
    recycling: () => false,
    current: () => null,
    tripEvent: () => null,
    exhaustedEvent: () => false,
  } as unknown as import('../tts/sidecar-supervisor.js').SidecarSupervisor);
  resetUserSettingsCache(); // cached=null → getResolvedSidecarUrl uses LOCAL_TTS_URL
  await writeQueueFile(queuePath, {
    entries: [
      {
        id: ENTRY_ID,
        bookId,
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

function runChapter(modelKey: string): Promise<string> {
  return fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey, chapterIds: [1], force: true, queueEntryId: ENTRY_ID }),
  }).then((res) => res.text());
}

/* Sets the mocked chapter's body, typed. */
function chapterScript(run: (opts: SynthesiseChapterOpts) => Promise<void>): void {
  h.script = (opts) => run(opts as SynthesiseChapterOpts);
}

/* The engine the route resolved for the run is the one the next batch uses. */
const between = (opts: SynthesiseChapterOpts) =>
  opts.betweenBatches!({ nextEngine: opts.engine });

describe('#6728 mid-chapter soft recycle', () => {
  it('recycles and waits for readiness before the next batch starts', async () => {
    healthRecyclePending = true;
    chapterScript(async (opts) => {
      h.events.push('batch:1');
      await between(opts);
      h.events.push('batch:2');
    });

    const body = await runChapter('qwen3-tts-0.6b');

    const from = h.events.indexOf('batch:1');
    expect(h.events.slice(from, h.events.indexOf('batch:2') + 1)).toEqual([
      'batch:1',
      'planned:true',
      'recycle',
      'ready:start:qwen',
      'ready:done:qwen',
      'batch:2',
    ]);
    expect(body).toContain('"type":"chapter_recovering"');
    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
  }, 10_000);

  it('recycles only once per chapter while recycle_pending stays true', async () => {
    healthRecyclePending = true;
    let hitsDuringChapter = -1;
    chapterScript(async (opts) => {
      await between(opts);
      await between(opts);
      await between(opts);
      hitsDuringChapter = recycleHits;
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(body).toContain('"type":"chapter_complete"');
    expect(hitsDuringChapter).toBe(1);
  }, 10_000);

  it('looks again at later gaps: a flag raised after the first one still restarts', async () => {
    let afterFirst = -1;
    let afterSecond = -1;
    chapterScript(async (opts) => {
      await between(opts);
      afterFirst = recycleHits;
      healthRecyclePending = true;
      await between(opts);
      afterSecond = recycleHits;
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(body).toContain('"type":"chapter_complete"');
    expect([afterFirst, afterSecond]).toEqual([0, 1]);
  }, 10_000);

  /* Nothing would start the engine again after exit 43. */
  it('does not restart mid-chapter when auto-start is off', async () => {
    healthRecyclePending = true;
    let hitsDuringChapter = -1;
    chapterScript(async (opts) => {
      await between(opts);
      hitsDuringChapter = recycleHits;
    });

    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
    let body: string;
    try {
      body = await runChapter('qwen3-tts-0.6b');
    } finally {
      vi.unstubAllEnvs();
    }

    expect(body).toContain('"type":"chapter_complete"');
    expect(hitsDuringChapter).toBe(0);
    expect(body).not.toContain('"type":"chapter_recovering"');
  }, 10_000);

  it('does not recycle when recycle_pending is false', async () => {
    let hitsDuringChapter = -1;
    chapterScript(async (opts) => {
      await between(opts);
      hitsDuringChapter = recycleHits;
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(body).toContain('"type":"chapter_complete"');
    expect(hitsDuringChapter).toBe(0);
  }, 10_000);

  it('does not probe the sidecar for a cloud engine', async () => {
    healthRecyclePending = true;
    let probesDuringChapter = -1;
    chapterScript(async (opts) => {
      await between(opts);
      probesDuringChapter = healthHits;
    });

    const body = await runChapter('gemini-2.5-flash');

    expect(body).toContain('"type":"chapter_complete"');
    expect(probesDuringChapter).toBe(0);
    expect(recycleHits).toBe(0);
  }, 10_000);

  it('is best-effort: a failing /health probe neither recycles nor fails the chapter', async () => {
    healthOk = false;
    healthRecyclePending = true;
    let hitsDuringChapter = -1;
    chapterScript(async (opts) => {
      await between(opts);
      hitsDuringChapter = recycleHits;
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(healthHits).toBeGreaterThanOrEqual(1);
    expect(hitsDuringChapter).toBe(0);
  }, 10_000);

  it('does not mark the chapter-boundary restart as planned', async () => {
    healthRecyclePending = true;

    const body = await runChapter('qwen3-tts-0.6b');

    expect(body).toContain('"type":"chapter_complete"');
    await vi.waitFor(() => expect(recycleHits).toBe(1));
    expect(h.events.filter((e) => e.startsWith('planned:'))).toEqual([]);
  }, 10_000);

  it('carries on at once when the restart request is refused, and asks only once', async () => {
    healthRecyclePending = true;
    recycleStatus = 500;
    let during: string[] = [];
    chapterScript(async (opts) => {
      h.events = [];
      await between(opts);
      h.events.push('batch:2');
      await between(opts);
      during = [...h.events];
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(during).toEqual(['planned:true', 'recycle', 'planned:false', 'batch:2']);
    expect(body).not.toContain('"type":"chapter_recovering"');
    expect(body).toContain('"type":"chapter_complete"');
  }, 10_000);

  it('carries on when the restart request is never answered', async () => {
    healthRecyclePending = true;
    recycleHangs = true;
    let during: string[] = [];
    chapterScript(async (opts) => {
      h.events = [];
      await between(opts);
      h.events.push('batch:2');
      during = [...h.events];
      healthRecyclePending = false; // no second request at the boundary.
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(during).toEqual(['planned:true', 'recycle', 'planned:false', 'batch:2']);
    expect(body).toContain('"type":"chapter_complete"');
  }, 10_000);

  it('Stop during the restart wait ends the wait and starts no further batch', async () => {
    healthRecyclePending = true;
    chapterScript(async (opts) => {
      /* A wait that only the run's own abort signal can end early. */
      h.ready = (signal) =>
        new Promise((resolve, reject) => {
          const lapse = setTimeout(() => {
            h.events.push('ready:ran-out');
            resolve();
          }, 3_000);
          signal?.addEventListener('abort', () => {
            clearTimeout(lapse);
            h.events.push('ready:aborted');
            reject(new DOMException('aborted', 'AbortError'));
          });
          h.events.push('ready:waiting');
        });
      await between(opts);
      h.events.push('batch:2');
    });

    const run = runChapter('qwen3-tts-0.6b');
    await vi.waitFor(() => expect(h.events).toContain('ready:waiting'));
    await fetch(`${baseUrl}/api/books/${bookId}/generation/pause`, { method: 'POST' });
    await run;

    expect(h.events).toContain('ready:aborted');
    expect(h.events).not.toContain('batch:2');
  }, 10_000);

  /* The recovery counter lives inside synthesiseChapter, mocked here, so this
     checks what the route owns: the budget it hands over is unchanged and every
     recovery in it can still be ridden out after a planned recycle. */
  it('leaves the recovery budget whole after a planned recycle', async () => {
    healthRecyclePending = true;
    let budget: number | undefined;
    let recovered = 0;
    chapterScript(async (opts) => {
      await between(opts);
      budget = opts.maxRecycleRecoveries;
      for (let attempt = 1; attempt <= budget!; attempt += 1) {
        await opts.onRecoverRecycle!({ engine: opts.engine, attempt });
        recovered += 1;
      }
    });

    const body = await runChapter('qwen3-tts-0.6b');

    expect(budget).toBe(2); // MAX_RECYCLE_RECOVERIES
    expect(recovered).toBe(2);
    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
  }, 10_000);
});
