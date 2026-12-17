/* A bookId is reissued after a delete (`makeBookId` is a slug of
   author/series/title), so the in-memory export table must not carry a deleted
   book's exports over to the book re-created under the same id (#5511). */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Reissued Book';
const EXPORT_ID = 'exp_old';

/* Flip to make the analysis-cache removal fail the way a transient AV / sync-client lock does. */
const cacheFault = vi.hoisted(() => ({ fail: false }));
vi.mock('../store/analysis-cache.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../store/analysis-cache.js')>();
  return {
    ...orig,
    clearAnalysisCache: async (...args: Parameters<typeof orig.clearAnalysisCache>) => {
      if (cacheFault.fail) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return orig.clearAnalysisCache(...args);
    },
  };
});

let workspaceRoot: string;
let bookDir: string;
let bookId: string;
let app: Express;
let resetJobs: () => void;
let registerRepaired: (id: string, ms: string | null) => Promise<void>;
let isRepaired: (id: string) => boolean;

function scaffold(withExport: boolean): void {
  mkdirSync(join(bookDir, '.audiobook', 'export-manifests'), { recursive: true });
  mkdirSync(join(bookDir, 'exports'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'mns_5511_reissued',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#abc', '#def'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  if (!withExport) return;
  writeFileSync(join(bookDir, 'exports', 'old.zip'), 'old artifact');
  writeFileSync(
    join(bookDir, '.audiobook', 'export-manifests', `${EXPORT_ID}.json`),
    JSON.stringify({
      id: EXPORT_ID,
      bookId,
      format: 'mp3-zip',
      destination: 'download',
      status: 'done',
      filename: 'old.zip',
      sizeBytes: 1,
      progress: 1,
      downloadUrl: `/api/books/${encodeURIComponent(bookId)}/exports/${EXPORT_ID}/download`,
      syncPath: null,
      errorReason: null,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    }),
  );
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-export-deleted-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [
    { exportRouter, _resetExportJobs },
    { bookStateRouter },
    { makeBookId },
    { registerRepairedBook, isRepairedBook },
  ] = await Promise.all([
    import('./export.js'),
    import('./book-state.js'),
    import('../workspace/paths.js'),
    import('../workspace/repaired-book-gate.js'),
  ]);
  resetJobs = _resetExportJobs;
  registerRepaired = registerRepairedBook;
  isRepaired = isRepairedBook;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);

  app = express();
  app.use(express.json());
  app.use('/api/books', exportRouter);
  app.use('/api/books', bookStateRouter);
});

beforeEach(() => {
  resetJobs();
  cacheFault.fail = false;
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('a book deleted and re-created under the same id', () => {
  it("does not list the deleted book's exports", async () => {
    scaffold(true);
    const before = await request(app).get(`/api/books/${bookId}/exports`);
    expect(before.body).toMatchObject([{ id: EXPORT_ID, bookId }]);

    const del = await request(app).delete(`/api/books/${bookId}`);
    expect(del.status).toBe(204);

    scaffold(false);
    const after = await request(app).get(`/api/books/${bookId}/exports`);
    expect(after.status).toBe(200);
    expect(after.body).toEqual([]);
  });

  it('still evicts when a later cleanup step rejects after the folder is gone', async () => {
    scaffold(true);
    await registerRepaired(bookId, null);
    const before = await request(app).get(`/api/books/${bookId}/exports`);
    expect(before.body).toMatchObject([{ id: EXPORT_ID, bookId }]);

    cacheFault.fail = true;
    const del = await request(app).delete(`/api/books/${bookId}`);
    expect(del.status).toBe(500);
    expect(existsSync(bookDir)).toBe(false);
    cacheFault.fail = false;

    scaffold(false);
    const after = await request(app).get(`/api/books/${bookId}/exports`);
    expect(after.body).toEqual([]);
    expect(isRepaired(bookId)).toBe(false);
  });

  it('evicts when the book is a stateless one whose state.json no longer parses', async () => {
    scaffold(true);
    await registerRepaired(bookId, null);
    const before = await request(app).get(`/api/books/${bookId}/exports`);
    expect(before.body).toMatchObject([{ id: EXPORT_ID, bookId }]);

    writeFileSync(join(bookDir, '.audiobook', 'state.json'), '{ not json');
    const del = await request(app).delete(`/api/books/${bookId}`);
    expect(del.status).toBe(204);
    expect(existsSync(bookDir)).toBe(false);

    scaffold(false);
    const after = await request(app).get(`/api/books/${bookId}/exports`);
    expect(after.body).toEqual([]);
    expect(isRepaired(bookId)).toBe(false);
  });
});
