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

/* #5989 — env + module graph load at file level, outside any hook timeout. */
const workspaceRoot = await mkdtemp(join(tmpdir(), 'paused-queue-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';

/* #2083 — sequential awaits, so the vi.mock factories are not raced. */
const { generationRouter, isGenerationActive } = await import('./generation.js');
const { makeBookId, queueJsonPath } = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const { writeQueueFile } = await import('../workspace/queue-migrate.js');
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
  app.use((_req, _res, next) => {
    onRequest();
    next();
  });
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
  synthCalls = 0;
  onRequest = () => {};
  synthesiseImpl = async () => {
    synthCalls += 1;
    return okResult();
  };
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(audioDir, { recursive: true });
  await seedQueue(false);
});

function seedQueue(paused: boolean): Promise<void> {
  return writeQueueFile(queuePath, {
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
    paused,
  });
}

function post(extra: Record<string, unknown> = { queueEntryId: ENTRY_ID }): Promise<Response> {
  return fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelKey: 'gemini-2.5-flash',
      chapterIds: [1],
      force: true,
      ...extra,
    }),
  });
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
  it('refuses a queued render with 409 queue_paused and touches nothing', async () => {
    await seedQueue(true);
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
    await seedQueue(true);

    await expectRefused(await post());

    expect(signal?.aborted).toBe(false);
    release();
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
