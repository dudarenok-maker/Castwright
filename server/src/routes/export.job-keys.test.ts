/* A running export is published to the in-memory table at two sites besides
   creation: each progress tick and the `done` flip before stale same-format
   exports are revoked. Both must write under the per-book key; a stray second
   key would list the export twice (#5511). The builder is mocked so the test
   controls when the build progresses and finishes. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

let release: () => void = () => {};
let progressed: () => void = () => {};
let gate: Promise<void> = Promise.resolve();
let progressSeen: Promise<void> = Promise.resolve();

vi.mock('../export/build-mp3-zip.js', () => ({
  buildMp3Zip: vi.fn(async (opts: { outPath: string; onProgress?: (r: number) => void }) => {
    opts.onProgress?.(0.5);
    progressed();
    await gate;
    writeFileSync(opts.outPath, Buffer.from('PK stub-zip'));
    return { sizeBytes: 16, entries: ['stub'] };
  }),
  sanitiseForZip: (s: string) => s,
  ExportIncompleteError: class ExportIncompleteError extends Error {},
}));

const AUTHOR = 'Keys Author';
const SERIES = 'Standalones';
const TITLE = 'Keys Book';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let resetJobs: () => void;
let awaitInFlightJobs: () => Promise<void>;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-export-keys-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  /* Sequential awaits: a Promise.all of dynamic imports races the async
     vi.mock factory (#2083's documented pattern). */
  const { exportRouter, _resetExportJobs, _awaitInFlightExportJobs } = await import('./export.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const { _resetUserSettingsCache } = await import('../workspace/user-settings.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  resetJobs = _resetExportJobs;
  awaitInFlightJobs = _awaitInFlightExportJobs;
  _resetUserSettingsCache();

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  const audioRoot = join(bookDir, 'audio');
  mkdirSync(audioRoot, { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'mns_5511_job_keys',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
      coverGradient: ['#abc', '#def'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(audioRoot, '01-chapter-one.mp3'), Buffer.alloc(1024));

  app = express();
  app.use(express.json());
  app.use('/api/books', exportRouter);
});

beforeEach(async () => {
  await awaitInFlightJobs?.();
  resetJobs?.();
  for (const dir of [join(bookDir, 'exports'), join(bookDir, '.audiobook', 'export-manifests')]) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  gate = new Promise<void>((r) => (release = r));
  progressSeen = new Promise<void>((r) => (progressed = r));
});

afterAll(async () => {
  release();
  await awaitInFlightJobs?.();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

const start = () =>
  request(app).post(`/api/books/${bookId}/exports`).send({ format: 'mp3-zip', destination: 'download' });
const list = () => request(app).get(`/api/books/${bookId}/exports`);

describe('export job table keys', () => {
  it('shows one in-progress row, updated by progress, while the build runs', async () => {
    const create = await start();
    expect(create.status).toBe(201);
    await progressSeen;

    try {
      const mid = await list();
      expect(mid.body).toHaveLength(1);
      expect(mid.body[0]).toMatchObject({ id: create.body.id, status: 'in_progress', progress: 0.5 });
    } finally {
      release();
      await awaitInFlightJobs();
    }
  });

  it('lists exactly one row per export once done, including a revoking re-export', async () => {
    const first = await start();
    await progressSeen;
    release();
    await awaitInFlightJobs();
    const afterFirst = await list();
    expect(afterFirst.body).toHaveLength(1);
    expect(afterFirst.body[0]).toMatchObject({ id: first.body.id, status: 'done' });

    /* Same format again: the first export is revoked; the table must hold only the new one. */
    gate = new Promise<void>((r) => (release = r));
    progressSeen = new Promise<void>((r) => (progressed = r));
    const second = await start();
    await progressSeen;
    release();
    await awaitInFlightJobs();
    const afterSecond = await list();
    const ids = (afterSecond.body as Array<{ id: string }>).map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(second.body.id);
    expect(ids).not.toContain(first.body.id);
  });
});
