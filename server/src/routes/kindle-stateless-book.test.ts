/* #7030 -- a Kindle book is stored as manuscript.mobi / manuscript.azw3. The scan
   has to know those names, or the book is no book: orphaned while its state.json
   is there, and gone from the library (with its files on disk) once it is not. */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { buildMinimalMobi } from '../test-utils/minimal-mobi.js';

/* There is no azw3 fixture, and its reader rejects the built .mobi one: parse those bytes under
   the .mobi name. The route is given the .azw3 name. */
vi.mock('../parsers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../parsers/index.js')>();
  return {
    ...actual,
    parseManuscript: (input: Parameters<typeof actual.parseManuscript>[0]) =>
      actual.parseManuscript({ ...input, fileName: input.fileName?.replace(/\.azw3$/i, '.mobi') }),
  };
});

let workspaceRoot: string;
let app: Express;
let scan: typeof import('../workspace/scan.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'kindle-stateless-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const [{ importRouter }, { bookStateRouter }] = await Promise.all([
    import('./import.js'),
    import('./book-state.js'),
  ]);
  scan = await import('../workspace/scan.js');
  app = express();
  app.use(express.json());
  app.use('/api', importRouter);
  app.use('/api/books', bookStateRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

const listed = async (title: string) =>
  (await scan.scanLibrary()).authors
    .flatMap((a) => a.series.flatMap((s) => s.books))
    .find((b) => b.title === title);

const mobi = () => buildMinimalMobi('<html><body><h1>One</h1><p>Hello there.</p></body></html>');
const text = () => Buffer.from('# A Title\n\n## Chapter One\n\nHello there.\n');

/* azw3 has no binary fixture in the repo: the parser mock above reads the .mobi bytes. */
const UPLOADS: Array<[string, () => Buffer, string]> = [
  ['kindle.mobi', mobi, 'manuscript.mobi'],
  ['plain.txt', text, 'manuscript.txt'],
  ['marked.md', text, 'manuscript.md'],
  ['kindle.azw3', mobi, 'manuscript.azw3'],
  ['SHOUTED.AZW3', mobi, 'manuscript.azw3'],
];

async function importBook(fileName: string, bytes: Buffer, title: string): Promise<string> {
  const parsed = await request(app)
    .post('/api/import')
    .attach('file', bytes, { filename: fileName });
  expect(parsed.status).toBe(200);
  const made = await request(app)
    .post('/api/books')
    .send({
      tempId: parsed.body.tempId,
      author: 'A',
      series: 'S',
      title,
      seriesPosition: 1,
      isStandalone: false,
    });
  expect(made.status).toBe(201);
  return made.body.paths.bookDir as string;
}

async function importKindle(ext: string, title: string): Promise<string> {
  const dir = await importBook('seed.mobi', mobi(), title);
  if (ext === 'azw3') renameSync(join(dir, 'manuscript.mobi'), join(dir, 'manuscript.azw3'));
  return dir;
}

describe('#7030 — the scan knows every name the importer writes', () => {
  it.each(UPLOADS)(
    '%s is stored under a name the scan reads as a manuscript',
    async (name, bytes, stored) => {
      const dir = await importBook(name, bytes(), `Listed ${name.replace('.', ' ')}`);

      expect(readdirSync(dir)).toContain(stored);
      expect(scan.findManuscriptFile(dir)).toBe(stored);
    },
  );

  it.each(['mobi', 'azw3'])('a healthy %s book is not orphaned', async (ext) => {
    const title = `Healthy ${ext}`;
    await importKindle(ext, title);

    expect((await listed(title))?.status).toBe('analysing');
  });

  it.each(['mobi', 'azw3'])(
    'a %s book without its state.json is listed, and deleting it removes its files',
    async (ext) => {
      const title = `Stateless ${ext}`;
      const dir = await importKindle(ext, title);
      rmSync(join(dir, '.audiobook', 'state.json'));
      rmSync(join(dir, '.audiobook', 'state.json.bak.1'), { force: true });

      const row = await listed(title);
      expect(row?.status).toBe('not_analysed');

      const res = await request(app).delete(`/api/books/${encodeURIComponent(row!.bookId)}`);

      expect(res.status).toBe(204);
      expect(existsSync(dir)).toBe(false);
    },
  );

  /* The state is gone after an earlier delete could not remove everything; the library still
     holds the row's id. The answer must not be 204 over files that stay. */
  it.each(['mobi', 'azw3'])(
    'a second delete of a half-deleted %s book removes its files',
    async (ext) => {
      const title = `Half ${ext}`;
      const dir = await importKindle(ext, title);
      const bookId = (await listed(title))!.bookId;
      rmSync(join(dir, '.audiobook'), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });

      const res = await request(app).delete(`/api/books/${encodeURIComponent(bookId)}`);

      expect(res.status).toBe(204);
      expect(existsSync(dir)).toBe(false);
    },
  );

  /* A later re-parse picks the reader by this name (parsers/mobi.ts). */
  it.each(['azw3', 'mobi'])(
    'replacing a manuscript with a .%s file keeps that extension',
    async (ext) => {
      const dir = await importBook('seed.txt', text(), `Replaced ${ext}`);
      const bookId = (await listed(`Replaced ${ext}`))!.bookId;

      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(bookId)}/replace-manuscript`)
        .attach('file', mobi(), { filename: `new.${ext}` });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(readdirSync(dir).filter((f) => f.startsWith('manuscript.'))).toEqual([
        `manuscript.${ext}`,
      ]);
    },
  );
});
