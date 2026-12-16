/* `rehydrateBook` drops an in-memory export row whose manifest file is gone
   from disk (#5618): a book folder removed outside the app and re-created
   under the same id must not list the old book's exports. Never a row whose
   job is still running in this process (`jobPromises`, which covers a row
   still settling) or a row whose manifest write failed. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

let release: () => void = () => {};
let progressed: () => void = () => {};
let gate: Promise<void> = Promise.resolve();
let progressSeen: Promise<void> = Promise.resolve();

/* `throwNonError` makes the build throw `undefined`, the shape that reaches the POST backstop. */
const builder = vi.hoisted(() => ({ throwNonError: false }));

vi.mock('../export/build-mp3-zip.js', () => ({
  buildMp3Zip: vi.fn(async (opts: { outPath: string; onProgress?: (r: number) => void }) => {
    if (builder.throwNonError) throw undefined;
    opts.onProgress?.(0.5);
    progressed();
    await gate;
    writeFileSync(opts.outPath, Buffer.from('PK stub-zip'));
    return { sizeBytes: 16, entries: ['stub'] };
  }),
  sanitiseForZip: (s: string) => s,
  ExportIncompleteError: class ExportIncompleteError extends Error {},
}));

/* Fail export-manifest writes: `all` fails every one, `onNth` fails only that
   (1-based) call since the last reset. */
/* hold, when set, parks every export-manifest write until it resolves. */
const writer = vi.hoisted(() => ({
  all: false,
  onNth: 0,
  calls: 0,
  hold: null as Promise<void> | null,
}));
vi.mock('../workspace/ordered-write.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../workspace/ordered-write.js')>();
  return {
    ...orig,
    writeJsonAtomicOrdered: async (...args: Parameters<typeof orig.writeJsonAtomicOrdered>) => {
      if (String(args[0]).includes('export-manifests')) {
        writer.calls += 1;
        if (writer.hold) await writer.hold;
        if (writer.all || writer.calls === writer.onNth) {
          throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
        }
      }
      return orig.writeJsonAtomicOrdered(...args);
    },
  };
});

const AUTHOR = 'Gone Author';
const SERIES = 'Standalones';
const TITLE = 'Gone Manifest Book';
const TITLE_B = 'Gone Manifest Neighbour';
const EXPORT_ID = 'exp_old';

let workspaceRoot: string;
let app: Express;
let resetJobs: () => void;
let awaitInFlightJobs: () => Promise<void>;
let bookId: string;
let bookIdB: string;
const dirOf = (title: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, title);
const manifestsOf = (title: string) => join(dirOf(title), '.audiobook', 'export-manifests');

function scaffold(title: string, id: string, opts: { manifestsDir: boolean; withExport: boolean }): void {
  const dir = dirOf(title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  mkdirSync(join(dir, 'audio'), { recursive: true });
  mkdirSync(join(dir, 'exports'), { recursive: true });
  if (opts.manifestsDir) mkdirSync(manifestsOf(title), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `mns_5618_${title.replace(/\W+/g, '_')}`,
      title,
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
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(dir, 'audio', '01-chapter-one.mp3'), Buffer.alloc(1024));
  if (!opts.withExport) return;
  mkdirSync(manifestsOf(title), { recursive: true });
  writeFileSync(join(dir, 'exports', 'old.zip'), 'old artifact');
  writeFileSync(
    join(manifestsOf(title), `${EXPORT_ID}.json`),
    JSON.stringify({
      id: EXPORT_ID,
      bookId: id,
      format: 'mp3-zip',
      destination: 'download',
      status: 'done',
      filename: 'old.zip',
      sizeBytes: 1,
      progress: 1,
      downloadUrl: `/api/books/${encodeURIComponent(id)}/exports/${EXPORT_ID}/download`,
      syncPath: null,
      errorReason: null,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    }),
  );
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-export-gone-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential awaits: a Promise.all of dynamic imports races the async
     vi.mock factories (#2083's documented pattern). */
  const { exportRouter, _resetExportJobs, _awaitInFlightExportJobs } = await import('./export.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const { _resetUserSettingsCache } = await import('../workspace/user-settings.js');
  resetJobs = _resetExportJobs;
  awaitInFlightJobs = _awaitInFlightExportJobs;
  _resetUserSettingsCache();
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  bookIdB = makeBookId(AUTHOR, SERIES, TITLE_B);

  app = express();
  app.use(express.json());
  app.use('/api/books', exportRouter);
});

beforeEach(async () => {
  await awaitInFlightJobs?.();
  resetJobs?.();
  builder.throwNonError = false;
  writer.all = false;
  writer.onNth = 0;
  writer.calls = 0;
  writer.hold = null;
  for (const t of [TITLE, TITLE_B]) rmSync(dirOf(t), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  gate = new Promise<void>((r) => (release = r));
  progressSeen = new Promise<void>((r) => (progressed = r));
});

afterAll(async () => {
  release();
  await awaitInFlightJobs?.();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

const list = (id = bookId) => request(app).get(`/api/books/${id}/exports`);
const start = () =>
  request(app).post(`/api/books/${bookId}/exports`).send({ format: 'mp3-zip', destination: 'download' });
const ids = (body: Array<{ id: string }>) => body.map((j) => j.id);

describe('rehydrateBook drops a row whose manifest is gone, whatever its status (#5618)', () => {
  it('does not list the old exports of a book folder removed outside the app', async () => {
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: true });
    expect((await list()).body).toMatchObject([{ id: EXPORT_ID, bookId }]);

    rmSync(dirOf(TITLE), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    const after = await list();
    expect(after.status).toBe(200);
    expect(after.body).toEqual([]);
  });

  it('drops a dead process\'s in_progress row once its book folder is removed and re-created', async () => {
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: false });
    /* Left at `in_progress` by a process that died: no job runs it here (no `jobPromises` entry). */
    writeFileSync(
      join(manifestsOf(TITLE), 'exp_orphan.json'),
      JSON.stringify({
        id: 'exp_orphan',
        bookId,
        format: 'mp3-zip',
        destination: 'download',
        status: 'in_progress',
        filename: 'orphan.zip',
        sizeBytes: 0,
        progress: 0.2,
        downloadUrl: null,
        syncPath: null,
        errorReason: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
      }),
    );
    expect((await list()).body).toMatchObject([{ id: 'exp_orphan', status: 'in_progress' }]);

    rmSync(dirOf(TITLE), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    expect((await list()).body).toEqual([]);
  });

  it('does the same when the re-created book has an empty export-manifests dir', async () => {
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: true });
    expect((await list()).body).toMatchObject([{ id: EXPORT_ID, bookId }]);

    rmSync(dirOf(TITLE), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: false });
    expect((await list()).body).toEqual([]);
  });

  it('keeps a done row whose manifest write failed, on every later list', async () => {
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    writer.all = true;
    const create = await start();
    expect(create.status).toBe(201);
    await progressSeen;
    release();
    await awaitInFlightJobs();

    expect(existsSync(join(manifestsOf(TITLE), `${create.body.id}.json`))).toBe(false);
    for (let i = 0; i < 2; i++) {
      const res = await list();
      expect(res.body).toMatchObject([{ id: create.body.id, status: 'done' }]);
    }
  });

  it('keeps a row whose POST backstop manifest write failed', async () => {
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    builder.throwNonError = true;
    writer.onNth = 2; /* 1 = runExportJob's finally, 2 = the backstop */
    const create = await start();
    expect(create.status).toBe(201);
    await awaitInFlightJobs();
    expect(writer.calls).toBe(2);

    unlinkSync(join(manifestsOf(TITLE), `${create.body.id}.json`));
    const res = await list();
    expect(res.body).toMatchObject([{ id: create.body.id, status: 'failed' }]);
  });

  it('keeps a row whose cancel manifest write failed', async () => {
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: false });
    /* A manifest left by a process that died mid-build: no controller, so cancel ends it `cancelled` here. */
    const orphan = join(manifestsOf(TITLE), 'exp_orphan.json');
    writeFileSync(
      orphan,
      JSON.stringify({
        id: 'exp_orphan',
        bookId,
        format: 'mp3-zip',
        destination: 'download',
        status: 'in_progress',
        filename: 'orphan.zip',
        sizeBytes: 0,
        progress: 0.2,
        downloadUrl: null,
        syncPath: null,
        errorReason: null,
        createdAt: new Date().toISOString(),
        completedAt: null,
      }),
    );
    expect((await list()).body).toMatchObject([{ id: 'exp_orphan', status: 'in_progress' }]);

    writer.all = true;
    const cancel = await request(app).delete(`/api/books/${bookId}/exports/exp_orphan`);
    expect(cancel.status).toBe(204);
    unlinkSync(orphan);
    expect((await list()).body).toMatchObject([{ id: 'exp_orphan', status: 'cancelled' }]);
  });

  it('evicts a row whose manifest write succeeded once the manifest is removed', async () => {
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    const create = await start();
    await progressSeen;
    release();
    await awaitInFlightJobs();
    const manifest = join(manifestsOf(TITLE), `${create.body.id}.json`);
    expect(existsSync(manifest)).toBe(true);
    expect((await list()).body).toMatchObject([{ id: create.body.id, status: 'done' }]);

    unlinkSync(manifest);
    expect((await list()).body).toEqual([]);
  });

  it('never drops an in-flight row whose manifest is not on disk yet', async () => {
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    const create = await start();
    await progressSeen;
    try {
      const mid = await list();
      expect(mid.body).toMatchObject([{ id: create.body.id, status: 'in_progress' }]);
    } finally {
      release();
      await awaitInFlightJobs();
    }
    expect((await list()).body).toMatchObject([{ id: create.body.id, status: 'done' }]);
  });

  it('never drops a settling row: terminal in memory, manifest write still pending', async () => {
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    let unpark: () => void = () => {};
    writer.hold = new Promise<void>((r) => (unpark = r));
    const create = await start();
    await progressSeen;
    release();
    try {
      let status = '';
      for (let i = 0; i < 100 && status !== 'done'; i++) {
        status = ((await list()).body as Array<{ status: string }>)[0]?.status ?? '';
        if (status !== 'done') await new Promise((r) => setTimeout(r, 20));
      }
      expect(status).toBe('done');
      expect(existsSync(join(manifestsOf(TITLE), `${create.body.id}.json`))).toBe(false);
      expect((await list()).body).toMatchObject([{ id: create.body.id, status: 'done' }]);
    } finally {
      unpark();
      await awaitInFlightJobs();
    }
  });

  it("leaves another book's rows alone", async () => {
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: true });
    scaffold(TITLE_B, bookIdB, { manifestsDir: true, withExport: true });
    expect((await list(bookId)).body).toHaveLength(1);
    expect((await list(bookIdB)).body).toHaveLength(1);

    rmSync(dirOf(TITLE), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    scaffold(TITLE, bookId, { manifestsDir: false, withExport: false });
    expect((await list(bookId)).body).toEqual([]);
    expect(ids((await list(bookIdB)).body)).toEqual([EXPORT_ID]);
  });

  it('control: a present manifest is still listed', async () => {
    scaffold(TITLE, bookId, { manifestsDir: true, withExport: true });
    for (let i = 0; i < 2; i++) {
      expect((await list()).body).toMatchObject([{ id: EXPORT_ID, bookId, status: 'done' }]);
    }
  });
});
