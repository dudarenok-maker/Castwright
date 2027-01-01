/* #6598 — the server, not only the open page, keeps a paused queue from starting a render.
   A real http.Server (same harness as generation-orphan-recovery.test.ts), so a request can be
   held open while a second one arrives. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';

let synthesiseImpl: (args: unknown) => Promise<unknown>;
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return { ...actual, synthesiseChapter: (args: unknown) => synthesiseImpl(args) };
});
let failQueueWrites = false;
vi.mock('../workspace/queue-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/queue-migrate.js')>();
  return {
    ...actual,
    writeQueueFile: async (...args: Parameters<typeof actual.writeQueueFile>) => {
      if (failQueueWrites) throw new Error('disk full');
      return actual.writeQueueFile(...args);
    },
  };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: () => ({ synthesize: vi.fn() }) };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Paused Queue Test';
const MANUSCRIPT_ID = 'm_paused_queue_test';
const ENTRY_ID = 'paused-entry-1';
const SENTENCE =
  'The queue is paused, so this chapter was not started. Resume the queue to render it.';

let audioDir: string;
let app: Express;
let server: import('node:http').Server;
let baseUrl: string;
let bookId: string;
let queuePath: string;
let onRequest: () => void = () => {};
let lastResponse: import('node:http').ServerResponse;
let completeAnswers500 = 0;

/* #5989 — env + module graph load at file level, outside any hook timeout. */
const workspaceRoot = await mkdtemp(join(tmpdir(), 'paused-queue-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';

/* #2083 — sequential awaits, so the vi.mock factories are not raced. */
const { generationRouter, isGenerationActive } = await import('./generation.js');
const { queueRouter } = await import('./queue.js');
const { withBookOp } = await import('../workspace/book-op-lock.js');
const { runBookJob } = await import('../workspace/book-jobs.js');
const { makeBookId, queueJsonPath } = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const { readQueueFile, writeQueueFile } = await import('../workspace/queue-migrate.js');
const { serializeQueueMutation } = await import('../workspace/queue-mutex.js');

beforeAll(async () => {
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  queuePath = queueJsonPath();
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioDir = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });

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
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({ characters: [{ id: 'narrator', name: 'Narrator', voiceId: 'af_alloy' }] }),
  );
  await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }] },
  });

  app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    lastResponse = res;
    onRequest();
    next();
  });
  app.use('/api/queue/:entryId/complete', (_req, res, next) => {
    if (completeAnswers500 > 0) {
      completeAnswers500 -= 1;
      res.status(500).json({ error: 'nope' });
      return;
    }
    next();
  });
  app.use('/api/queue', queueRouter);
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
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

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

let synthCalls = 0;

beforeEach(async () => {
  /* A render marks its queue entry done after its response can already have ended. Let that
     write land first, or it removes the entry the next test seeds under the same id. */
  await serializeQueueMutation(async () => undefined);
  synthCalls = 0;
  onRequest = () => {};
  completeAnswers500 = 0;
  failQueueWrites = false;
  synthesiseImpl = async () => {
    synthCalls += 1;
    return okResult();
  };
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(audioDir, { recursive: true });
  await seedQueue(false);
});

function seedQueue(
  paused: boolean,
  status: 'queued' | 'in_progress' = 'in_progress',
): Promise<void> {
  return writeQueueFile(queuePath, {
    entries: [
      {
        id: ENTRY_ID,
        bookId,
        chapterId: 1,
        scope: 'this',
        addedAt: '2026-05-23T00:00:00.000Z',
        status,
        order: 0,
      },
    ],
    paused,
  });
}

function post(
  extra: Record<string, unknown> = { queueEntryId: ENTRY_ID },
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelKey: 'gemini-2.5-flash',
      chapterIds: [1],
      force: true,
      ...extra,
    }),
  });
}

function queuePost(path: string, body: Record<string, unknown> = {}): Promise<Response> {
  return fetch(`${baseUrl}/api/queue/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const start = () => queuePost(`${ENTRY_ID}/start`);
const requeue = () => queuePost(`${ENTRY_ID}/complete`, { outcome: 'requeued' });
const pause = (paused: boolean) => queuePost('pause', { paused });

async function entryStatus(): Promise<string | undefined> {
  return (await readQueueFile(queuePath)).entries.find((e) => e.id === ENTRY_ID)?.status;
}

/** Resume: the entry can be claimed again (only `queued` ones are), renders once and leaves the queue. */
async function expectRendersOnceAfterResume(): Promise<void> {
  const res = await pause(false);
  const snapshot = (await res.json()) as { entries: Array<{ status: string }> };
  expect(snapshot.entries.map((e) => e.status)).toEqual(['queued']);
  await start();
  await expectRendered(await post());
  await vi.waitFor(async () => expect(await entryStatus()).toBeUndefined());
}

/** Holds the synthesis of the next render until `release`. */
function holdSynthesis(): { started: Promise<void>; release: () => void; aborted: () => boolean } {
  let signal: AbortSignal | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let begun!: () => void;
  const started = new Promise<void>((r) => (begun = r));
  synthesiseImpl = async (args: unknown) => {
    synthCalls += 1;
    signal = (args as { signal?: AbortSignal }).signal;
    begun();
    await gate;
    return okResult();
  };
  return { started, release, aborted: () => signal?.aborted === true };
}

async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(409);
  expect(res.headers.get('content-type')).toContain('application/json');
  expect(await res.json()).toEqual({ error: SENTENCE, code: 'queue_paused' });
}

async function expectRendered(res: Response): Promise<void> {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  expect(await res.text()).toContain('"type":"chapter_complete"');
  expect(synthCalls).toBe(1);
}

describe('#6598 a paused queue starts no render', () => {
  it('refuses a queued render with 409 queue_paused, starts nothing and leaves a queued entry as it is', async () => {
    await seedQueue(true, 'queued');
    const before = readFileSync(queuePath);

    await expectRefused(await post());

    expect(isGenerationActive(bookId)).toBe(false);
    expect(synthCalls).toBe(0);
    expect(readdirSync(audioDir)).toEqual([]);
    expect(readFileSync(queuePath).equals(before)).toBe(true);
  }, 10_000);

  it('refuses without aborting a running job for the same chapter', async () => {
    let signal: AbortSignal | undefined;
    let release!: () => void;
    let started!: () => void;
    const hasStarted = new Promise<void>((r) => (started = r));
    synthesiseImpl = (args: unknown) => {
      synthCalls += 1;
      signal = (args as { signal?: AbortSignal }).signal;
      return new Promise((resolve) => {
        release = () => resolve(okResult());
        started();
      });
    };
    const running = await post();
    const body = running.text();
    await hasStarted;
    try {
      await seedQueue(true);

      await expectRefused(await post());

      expect(signal?.aborted).toBe(false);
    } finally {
      release();
      await body;
    }
    expect(await body).toContain('"type":"chapter_complete"');
    expect(synthCalls).toBe(1);
  }, 10_000);

  it('still renders by hand (no queueEntryId) while paused', async () => {
    await seedQueue(true);
    await expectRendered(await post({}));
  }, 10_000);

  it('still renders a queued request when not paused', async () => {
    await expectRendered(await post());
  }, 10_000);

  it('refuses when the pause write is still waiting in the queue serializer', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const pauseWrite = serializeQueueMutation(async () => {
      await gate;
      await seedQueue(true);
    });
    const arrived = new Promise<void>((r) => (onRequest = r));

    const pending = post();
    let res: Response;
    try {
      await arrived;
      /* Long enough for a read that skipped the serializer to have started the render. */
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      release();
      await pauseWrite;
      res = await pending;
    }

    await expectRefused(res);
    expect(synthCalls).toBe(0);
  }, 10_000);

  it('renders and logs one line when the queue file cannot be read', async () => {
    writeFileSync(queuePath, '{ not json');
    const warn = vi.spyOn(console, 'warn');
    try {
      await expectRendered(await post());
      const lines = warn.mock.calls.filter((args) => String(args[0]).includes('pause check'));
      expect(lines).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  }, 10_000);
});

describe('#6598 a refused entry is never left in_progress with no job behind it', () => {
  it('renders after Resume when no /complete ever arrives', async () => {
    await seedQueue(true, 'queued');
    await start();
    await expectRefused(await post());
    await expectRendersOnceAfterResume();
  }, 10_000);

  it('the refusal itself puts back an entry marked in_progress before the pause landed', async () => {
    await seedQueue(false, 'in_progress');
    await pause(true);

    await expectRefused(await post());

    expect(await entryStatus()).toBe('queued');
    await expectRendersOnceAfterResume();
  }, 10_000);

  it('renders after Resume when /complete answered 500 once', async () => {
    await seedQueue(false, 'in_progress');
    await pause(true);
    await expectRefused(await post());
    completeAnswers500 = 1;
    expect((await requeue()).status).toBe(500);
    await expectRendersOnceAfterResume();
  }, 10_000);

  it('a /start that arrives after the refusal, or after /complete, leaves the entry queued', async () => {
    await seedQueue(true, 'queued');
    await expectRefused(await post());

    const late = await start();
    expect(late.status).toBe(200);
    expect(await late.json()).toMatchObject({ paused: true, entries: [{ status: 'queued' }] });
    await requeue();
    await start();
    expect(await entryStatus()).toBe('queued');

    await expectRendersOnceAfterResume();
  }, 10_000);

  it('a /start that arrives after the refusal and after Resume leaves the entry queued', async () => {
    await seedQueue(true, 'queued');
    await expectRefused(await post());
    await pause(false);

    expect(await (await start()).json()).toMatchObject({
      paused: false,
      entries: [{ status: 'queued' }],
    });

    await expectRendersOnceAfterResume();
  }, 10_000);

  it('a /start whose render request never comes (the page closed) leaves the entry queued', async () => {
    await seedQueue(false, 'queued');
    await start();
    expect(await entryStatus()).toBe('queued');
  }, 10_000);

  it('a refusal puts the entry back while its aborted job is still winding down', async () => {
    const synth = holdSynthesis();
    await seedQueue(false, 'queued');
    const body = (await post()).text();
    try {
      await synth.started;
      await fetch(`${baseUrl}/api/books/${bookId}/generation/pause`, { method: 'POST' });
      expect(synth.aborted()).toBe(true);
      expect(isGenerationActive(bookId)).toBe(true);
      await pause(true);
      await expectRefused(await post());
      expect(await entryStatus()).toBe('queued');
    } finally {
      synth.release();
      await body;
    }
  }, 10_000);

  it('a request that ended before its render does not count as rendering for ever', async () => {
    await seedQueue(false, 'queued');
    const res = await post({ queueEntryId: ENTRY_ID, modelKey: 'no-such-model' });
    expect(await res.text()).toContain('modelKey must be');
    expect(await entryStatus()).toBe('in_progress');
    await pause(true);

    await expectRefused(await post());

    expect(await entryStatus()).toBe('queued');
  }, 10_000);

  it('a request whose page left while it waited for the queue does not count as rendering for ever', async () => {
    await seedQueue(false, 'queued');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = serializeQueueMutation(() => gate);
    const page = new AbortController();
    const arrived = new Promise<void>((r) => (onRequest = r));
    /* an unknown model, so no job follows that would end the entry */
    const gone = post({ queueEntryId: ENTRY_ID, modelKey: 'nope' }, page.signal).catch(
      () => 'gone',
    );
    try {
      await arrived;
      const response = lastResponse;
      onRequest = () => {};
      page.abort();
      expect(await gone).toBe('gone');
      await vi.waitFor(() => expect(response.destroyed).toBe(true));
    } finally {
      release(); // or the serializer stays held and every later beforeEach waits on it
      await held;
    }
    await pause(true);

    await expectRefused(await post());

    expect(await entryStatus()).toBe('queued');
  }, 10_000);

  it('a render accepted after a /start that came during the pause reads in_progress', async () => {
    const synth = holdSynthesis();
    await seedQueue(true, 'queued');
    await start();
    await pause(false);

    const body = (await post()).text();
    try {
      await synth.started;
      expect(await entryStatus()).toBe('in_progress');
    } finally {
      synth.release();
      await body;
    }
    expect(await body).toContain('"type":"chapter_complete"');
  }, 10_000);

  it('a stale tab refused for an entry another job renders does not touch that entry or job', async () => {
    const synth = holdSynthesis();
    await seedQueue(false, 'queued');
    await start();
    const body = (await post()).text();
    try {
      await synth.started;
      await pause(true);

      await start(); // the stale tab's whole sequence
      await expectRefused(await post());
      expect(await entryStatus()).toBe('in_progress');
      await requeue();
      expect(await entryStatus()).toBe('in_progress');

      expect(synth.aborted()).toBe(false);
    } finally {
      synth.release();
      await body;
    }
    expect(await body).toContain('"type":"chapter_complete"');
    expect(synthCalls).toBe(1);
    expect(readdirSync(audioDir).some((f) => f.endsWith('.mp3'))).toBe(true);
    await vi.waitFor(async () => expect(await entryStatus()).toBeUndefined());
  }, 10_000);

  it('the same while the other render has been accepted and has no job yet', async () => {
    let freeBook!: () => void;
    let held!: () => void;
    const isHeld = new Promise<void>((r) => (held = r));
    const gate = new Promise<void>((r) => (freeBook = r));
    const bookHeld = withBookOp(bookId, async () => {
      held();
      await gate;
    });
    await isHeld;
    const arrived = new Promise<void>((r) => (onRequest = r));
    const first = post();
    let body: string;
    try {
      await arrived;
      onRequest = () => {};
      await serializeQueueMutation(async () => undefined); // behind the first request's check
      expect(isGenerationActive(bookId)).toBe(false);
      await pause(true);

      await expectRefused(await post());
      await requeue();

      expect(await entryStatus()).toBe('in_progress');
    } finally {
      freeBook();
      await bookHeld;
      body = await (await first).text();
    }
    expect(body).toContain('"type":"chapter_complete"');
    expect(synthCalls).toBe(1);
  }, 10_000);

  it('still refuses, and logs, when the entry cannot be written back', async () => {
    await seedQueue(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    failQueueWrites = true;
    try {
      await expectRefused(await post());
      expect(warn.mock.calls.filter((a) => String(a[0]).includes(ENTRY_ID))).toHaveLength(1);
    } finally {
      failQueueWrites = false;
      warn.mockRestore();
    }
    expect(synthCalls).toBe(0);
  }, 10_000);

  it('a 409 book_busy puts the entry back too', async () => {
    let endAnalysis!: () => void;
    const gate = new Promise<void>((r) => (endAnalysis = r));
    const analysis = await runBookJob(bookId, 'analysis', () => gate);
    try {
      const res = await post();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'book_busy' });
      expect(await entryStatus()).toBe('queued');
      await start(); // overtaken by the refusal
      expect(await entryStatus()).toBe('queued');
    } finally {
      endAnalysis();
      if (typeof analysis === 'object' && 'done' in analysis) await analysis.done;
    }
  }, 10_000);
});
