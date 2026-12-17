/* After a duplicate-bookId repair two books can both carry
   `export-manifests/exp_X.json`. Each has its own bookId but the export id is
   shared, so the in-memory jobs table must be scoped per book (#5511). */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const EXPORT_ID = 'exp_twin';

let workspaceRoot: string;
let app: Express;
let resetJobs: () => void;
let bookA: string;
let bookB: string;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-export-twin-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  /* Imported late: WORKSPACE_DIR must be set first. */
  const [{ exportRouter, _resetExportJobs }, { makeBookId }] = await Promise.all([
    import('./export.js'),
    import('../workspace/paths.js'),
  ]);
  resetJobs = _resetExportJobs;

  const scaffold = (title: string): string => {
    const bookId = makeBookId(AUTHOR, SERIES, title);
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
    mkdirSync(join(bookDir, '.audiobook', 'export-manifests'), { recursive: true });
    mkdirSync(join(bookDir, 'exports'), { recursive: true });
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId,
        manuscriptId: `mns_5511_${title.replace(/ /g, '_')}`,
        title,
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
    writeFileSync(join(bookDir, 'exports', 'twin.zip'), `artifact of ${title}`);
    writeFileSync(
      join(bookDir, '.audiobook', 'export-manifests', `${EXPORT_ID}.json`),
      JSON.stringify({
        id: EXPORT_ID,
        bookId,
        format: 'mp3-zip',
        destination: 'download',
        status: 'done',
        filename: 'twin.zip',
        sizeBytes: 1,
        progress: 1,
        downloadUrl: `/api/books/${encodeURIComponent(bookId)}/exports/${EXPORT_ID}/download`,
        syncPath: null,
        errorReason: null,
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      }),
    );
    return bookId;
  };
  bookA = scaffold('Twin A');
  bookB = scaffold('Twin B');

  app = express();
  app.use(express.json());
  app.use('/api/books', exportRouter);
});

beforeEach(() => resetJobs());

afterAll(() => {
  if (workspaceRoot)
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('two books sharing an export id', () => {
  it.each([
    ['A first', () => [bookA, bookB]],
    ['B first', () => [bookB, bookA]],
  ])('each lists and downloads its own export, listing %s', async (_label, order) => {
    const books = order();

    for (const bookId of books) {
      const list = await request(app).get(`/api/books/${bookId}/exports`);
      expect(list.status).toBe(200);
      expect(list.body).toMatchObject([{ id: EXPORT_ID, bookId }]);
    }

    for (const bookId of books) {
      const dl = await request(app)
        .get(`/api/books/${bookId}/exports/${EXPORT_ID}/download`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => done(null, Buffer.concat(chunks)));
        });
      expect(dl.status).toBe(200);
      expect((dl.body as Buffer).toString()).toBe(
        `artifact of ${bookId === bookA ? 'Twin A' : 'Twin B'}`,
      );
    }
  });
});
