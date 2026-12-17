/* #4320 (R5-5, R6-7) -- what the bundle import route answers when a pending take
   journal refuses an overwrite. Real router, export, bundle and
   `replayBeforeOverwrite`; only `reconcileBook` is made to fail. */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const fault = vi.hoisted(() => ({ replay: null as null | (() => Error) }));
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...actual,
    reconcileBook: async (...args: Parameters<typeof actual.reconcileBook>) => {
      if (fault.replay) throw fault.replay();
      return actual.reconcileBook(...args);
    },
  };
});

const BOOK_SENTENCE =
  "Some of this book's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.";

let root: string;
let app: Express;
let bundle: Buffer;
let statePath: string;
let take: typeof import('../workspace/chapter-take.js');
let lock: typeof import('../workspace/file-lock.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'portable-take-refusal-'));
  process.env.WORKSPACE_DIR = root;
  const [{ portableExportRouter, portableImportRouter }, { makeBookId }] = await Promise.all([
    import('./exports-portable.js'),
    import('../workspace/paths.js'),
  ]);
  take = await import('../workspace/chapter-take.js');
  lock = await import('../workspace/file-lock.js');
  const bookId = makeBookId('Refusal Author', 'Standalones', 'Refusal Book');
  const bookDir = join(root, 'books', 'Refusal Author', 'Standalones', 'Refusal Book');
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  statePath = join(bookDir, '.audiobook', 'state.json');
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: 'mns_refusal',
      title: 'Refusal Book',
      author: 'Refusal Author',
      series: 'Standalones',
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
  writeFileSync(join(bookDir, 'manuscript.txt'), 'fixture manuscript bytes');
  app = express();
  app.use(express.json());
  app.use('/api/books', portableExportRouter);
  app.use('/api/import', portableImportRouter);
  const exported = await request(app)
    .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
  expect(exported.status).toBe(200);
  bundle = exported.body as Buffer;
}, 60_000);

afterEach(() => {
  fault.replay = null;
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function overwriteRefused(error: () => Error) {
  const before = readFileSync(statePath, 'utf8');
  fault.replay = error;
  const res = await request(app)
    .post('/api/import/portable?onConflict=overwrite')
    .attach('file', bundle, 'refusal.portable.zip');
  /* Nothing is swapped by a refused overwrite. */
  expect(readFileSync(statePath, 'utf8')).toBe(before);
  return res;
}

describe('POST /api/import/portable -- a pending take journal refuses the overwrite (#4320)', () => {
  it('answers a move-step failure with 409 take_repair_pending and the book-wide sentence', async () => {
    const res = await overwriteRefused(
      () => new take.TakeMoveStepError('01-chapter-one', new Error('EPERM')),
    );
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: BOOK_SENTENCE, code: 'take_repair_pending' });
  });

  it('answers a record-step failure with the curated 500 sentence, never a path', async () => {
    const res = await overwriteRefused(() =>
      Object.assign(new Error(`EROFS: read-only file system, open '${root}'`), {
        code: 'EROFS',
        syscall: 'open',
      }),
    );
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'portable_import_failed',
      message: lock.FS_PERMANENT_FAILURE_REQUEST_ERROR,
    });
    expect(JSON.stringify(res.body)).not.toContain('portable-take-refusal-');
  });

  it('keeps the conflict sentence', async () => {
    const res = await overwriteRefused(() => new take.TakeJournalConflictError('01-chapter-one', 2));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'portable_import_failed',
      message: take.TAKE_JOURNAL_CONFLICT_ERROR,
    });
  });
});
