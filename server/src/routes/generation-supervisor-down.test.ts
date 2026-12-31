/* #6426 — once the sidecar supervisor has given up respawning, a chapter fails
   at once with `sidecar-unreachable`. Nothing on the readiness path is mocked:
   the real gate polls a port with no listener, and the cast is a cloned voice so
   the gate must fail before the cloned-voice resolver can. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { SidecarSupervisor } from '../tts/sidecar-supervisor.js';

/* A port that was free a moment ago, so the sidecar URL has no listener. */
const deadPort = await new Promise<number>((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as import('node:net').AddressInfo;
    probe.close(() => resolve(port));
  });
});

const workspaceRoot = await mkdtemp(join(tmpdir(), 'supervisor-down-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';
process.env.LOCAL_TTS_URL = `http://127.0.0.1:${deadPort}`;

const { generationRouter } = await import('./generation.js');
const { makeBookId, queueJsonPath } = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const { readQueueFile, writeQueueFile } = await import('../workspace/queue-migrate.js');
const { registerActiveSupervisor } = await import('../tts/sidecar-supervisor.js');

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Supervisor Down Test';
const MANUSCRIPT_ID = 'm_supervisor_down_test';
const ENTRY_ID = 'supervisor-down-entry';

let server: import('node:http').Server;
let baseUrl: string;
let bookId: string;

beforeAll(async () => {
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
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
      updatedAt: '2026-12-28T00:00:00.000Z',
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
          ttsEngine: 'qwen',
          overrideTtsVoices: {
            qwen: { name: 'qwen-u_dana', provenance: 'cloned', libraryUuid: 'u_dana' },
          },
        },
      ],
    }),
  );
  await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }] },
  });
  await writeQueueFile(queueJsonPath(), {
    entries: [
      {
        id: ENTRY_ID,
        bookId,
        chapterId: 1,
        scope: 'this',
        addedAt: '2026-12-28T00:00:00.000Z',
        status: 'in_progress',
        order: 0,
      },
    ],
    paused: false,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/books', generationRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const { port } = server.address() as import('node:net').AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });

  registerActiveSupervisor({
    exhaustedEvent: () => true,
    tripEvent: () => null,
    recycling: () => true,
    current: () => null,
    parked: () => null,
  } as unknown as SidecarSupervisor);
});

afterAll(async () => {
  registerActiveSupervisor(null);
  delete process.env.LOCAL_TTS_URL;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('a chapter when the voice engine supervisor has given up (#6426)', () => {
  it('fails at once as sidecar-unreachable, without pausing the queue', async () => {
    const body = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelKey: 'qwen3-tts-0.6b',
        chapterIds: [1],
        force: true,
        fallbackConfirmed: true,
        queueEntryId: ENTRY_ID,
      }),
    }).then((res) => res.text());

    expect(body).toContain('"type":"chapter_failed"');
    expect(body).toContain('"errorCode":"sidecar-unreachable"');
    expect(body).not.toContain('cloned-voice-broken');
    expect(body).not.toContain('recycle-storm');
    expect((await readQueueFile(queueJsonPath())).paused).toBe(false);
  }, 30_000);
});
