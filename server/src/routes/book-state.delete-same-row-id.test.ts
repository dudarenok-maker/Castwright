/* #7017 — two library rows can have the same id. A row whose state.json names no
   bookId gets its id from its folder path; a healthy book that was renamed keeps
   the id its OLD folder path gave it. `DELETE /api/books/:bookId?idFromFolder=1|0`
   says which of the two is meant, and a request that says nothing deletes neither.
   A re-parse and a replace refuse in the same way.

   Real routers against a temp workspace, no fs mocks. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { LibraryBook } from '../workspace/scan.js';

/* An import writes a cover into the book folder in the background, whenever it is
   ready; the tests here compare whole folders. */
vi.mock('../cover/store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cover/store.js')>()),
  backgroundFetchCover: vi.fn(async () => {}),
}));

const AUTHOR = 'Two';
const SERIES = 'Saga';
const ROW_ID = 'two__saga__book';

let workspaceRoot: string;
let app: Express;

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'delete-same-row-id-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { importRouter } = await import('./import.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { backupRouter } = await import('./backup.js');
  const { queueRouter } = await import('./queue.js');
  const { libraryRouter } = await import('./library.js');
  app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api', importRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', backupRouter);
  app.use('/api/queue', queueRouter);
  app.use('/api/library', libraryRouter);
});

afterAll(async () => {
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  for (const name of ['books', '.backups']) {
    await rm(join(workspaceRoot, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  await request(app).post('/api/queue/clear').send({});
});

const dirOf = (title: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, title);

async function importBook(title: string): Promise<string> {
  const imp = await request(app)
    .post('/api/import')
    .send({ text: `# Chapter One\n\nText of ${title}.\n\n# Chapter Two\n\nMore.\n` });
  expect(imp.status).toBe(200);
  const res = await request(app).post('/api/books').send({
    tempId: imp.body.tempId,
    author: AUTHOR,
    series: SERIES,
    title,
    seriesPosition: null,
    isStandalone: false,
  });
  expect(res.status).toBe(201);
  return res.body.bookId as string;
}

function damage(title: string): void {
  const dot = join(dirOf(title), '.audiobook');
  for (const f of readdirSync(dot)) if (f.startsWith('state.json.bak')) rmSync(join(dot, f));
  writeFileSync(join(dot, 'state.json'), Buffer.alloc(400));
  writeFileSync(join(dot, 'state.json.bak.1'), Buffer.alloc(400));
}

/** The healthy, renamed book and the damaged one that took its old folder name. */
async function twoBooks(): Promise<{ healthyDir: string; damagedDir: string }> {
  expect(await importBook('Book')).toBe(ROW_ID);
  const put = await request(app)
    .put(`/api/books/${ROW_ID}/state`)
    .send({ slice: 'state', patch: { title: 'Renamed' } });
  expect(put.status).toBe(200);
  expect(await importBook('Book')).not.toBe(ROW_ID);
  damage('Book');
  return { healthyDir: dirOf('Renamed'), damagedDir: dirOf('Book') };
}

async function rows(): Promise<LibraryBook[]> {
  const res = await request(app).get('/api/library');
  expect(res.status).toBe(200);
  return (res.body.authors as Array<{ series: Array<{ books: LibraryBook[] }> }>).flatMap((a) =>
    a.series.flatMap((s) => s.books),
  );
}

/** Every file under `root` with its bytes. */
function bytesUnder(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, d.name);
      if (d.isDirectory()) walk(p, `${rel}${d.name}/`);
      else out[rel + d.name] = readFileSync(p).toString('base64');
    }
  };
  walk(root, '');
  return out;
}

async function enqueue(bookId: string): Promise<void> {
  const res = await request(app)
    .post('/api/queue/enqueue')
    .send({ entries: [{ id: `q-${bookId}`, bookId, chapterId: 1, scope: 'this' }] });
  expect(res.status).toBe(200);
}
const queueIds = async () =>
  ((await request(app).get('/api/queue')).body.entries as Array<{ id: string }>).map((e) => e.id);

const del = (id: string, idFromFolder?: string) =>
  request(app).delete(`/api/books/${id}${idFromFolder === undefined ? '' : `?idFromFolder=${idFromFolder}`}`);

function expectNoPath(body: { error: string }): void {
  expect(body.error).not.toContain(workspaceRoot);
  expect(body.error).not.toMatch(/[\\/]/);
}

describe('DELETE /api/books/:bookId when a damaged book and a healthy one have the same row id (#7017)', () => {
  it('precondition: the library lists both under one id and says which id came from the folder', async () => {
    await twoBooks();
    const same = (await rows()).filter((b) => b.bookId === ROW_ID);
    expect(same.map((b) => [b.title, b.status === 'unreadable', b.idFromFolder]).sort()).toEqual([
      ['Book', true, true],
      ['Renamed', false, false],
    ]);
  });

  it('deleting the damaged row removes only its folder; the healthy book is byte for byte as before', async () => {
    const { healthyDir, damagedDir } = await twoBooks();
    await enqueue(ROW_ID);
    const listen = await request(app)
      .put(`/api/books/${ROW_ID}/listen-progress`)
      .send({ chapterId: 1, currentSec: 12 });
    expect(listen.status).toBeLessThan(300);
    const snap = await request(app).post(`/api/books/${ROW_ID}/backups/now`).send({});
    expect(snap.status).toBeLessThan(300);
    const gate = await import('../workspace/repaired-book-gate.js');
    await gate.registerRepairedBook(ROW_ID, null);
    const queueFile = (await import('../workspace/paths.js')).queueJsonPath();
    const before = {
      healthy: bytesUnder(healthyDir),
      snapshots: bytesUnder(join(workspaceRoot, '.backups')),
      queue: readFileSync(queueFile, 'utf8'),
    };
    expect(Object.keys(before.healthy)).toContain('.audiobook/listen-progress.json');
    expect(Object.keys(before.snapshots)).toHaveLength(1);

    const res = await del(ROW_ID, '1');

    expect(res.status).toBe(204);
    expect(existsSync(damagedDir)).toBe(false);
    expect(bytesUnder(healthyDir)).toEqual(before.healthy);
    expect(bytesUnder(join(workspaceRoot, '.backups'))).toEqual(before.snapshots);
    expect(readFileSync(queueFile, 'utf8')).toBe(before.queue);
    expect(await queueIds()).toEqual([`q-${ROW_ID}`]);
    expect(gate.gatedBookIds()).toContain(ROW_ID);
    expect((await rows()).map((b) => b.title)).toEqual(['Renamed']);
    await gate.forgetRepairedBook(ROW_ID);
  });

  it('deleting the healthy row removes the healthy book; the damaged one stays', async () => {
    const { healthyDir, damagedDir } = await twoBooks();
    await enqueue(ROW_ID);
    const before = bytesUnder(damagedDir);
    const res = await del(ROW_ID, '0');
    expect(res.status).toBe(204);
    expect(existsSync(healthyDir)).toBe(false);
    expect(bytesUnder(damagedDir)).toEqual(before);
    expect(await queueIds()).toEqual([]);
  });

  it('a second delete of the healthy row (a page that is behind) does not fall through to the damaged one', async () => {
    const { damagedDir } = await twoBooks();
    expect((await del(ROW_ID, '0')).status).toBe(204);
    const res = await del(ROW_ID, '0');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('book_changed');
    expect(existsSync(damagedDir)).toBe(true);
  });

  it('a second delete of the damaged row does not reach the healthy one', async () => {
    const { healthyDir } = await twoBooks();
    expect((await del(ROW_ID, '1')).status).toBe(204);
    const res = await del(ROW_ID, '1');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('book_changed');
    expect(existsSync(healthyDir)).toBe(true);
  });

  it('a request that does not say which row is refused, and nothing is deleted', async () => {
    const { healthyDir, damagedDir } = await twoBooks();
    await enqueue(ROW_ID);
    const res = await del(ROW_ID);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('book_ambiguous');
    expectNoPath(res.body);
    expect(existsSync(healthyDir)).toBe(true);
    expect(existsSync(damagedDir)).toBe(true);
    expect(await queueIds()).toEqual([`q-${ROW_ID}`]);
  });

  it('an unknown value is refused, and nothing is deleted', async () => {
    const { healthyDir, damagedDir } = await twoBooks();
    expect((await del(ROW_ID, 'yes')).status).toBe(400);
    expect(existsSync(healthyDir)).toBe(true);
    expect(existsSync(damagedDir)).toBe(true);
  });

  it('a job on the healthy book does not block deleting the damaged row, and still blocks its own', async () => {
    const { healthyDir, damagedDir } = await twoBooks();
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let started!: () => void;
    let finish!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const job = runBookJob(
      ROW_ID,
      'render',
      () =>
        new Promise<void>((r) => {
          finish = r;
          started();
        }),
    );
    await running;
    try {
      const own = await del(ROW_ID, '0');
      expect(own.status).toBe(409);
      expect(own.body.code).toBe('book_busy');
      expect((await del(ROW_ID, '1')).status).toBe(204);
      expect(existsSync(damagedDir)).toBe(false);
      expect(existsSync(healthyDir)).toBe(true);
    } finally {
      finish();
      await job;
    }
  });
});

describe('DELETE of the other rows whose id comes from the folder (#7017)', () => {
  /** The healthy renamed book, and a folder of `kind` under its old name. */
  async function healthyAnd(kind: 'not_analysed' | 'state without a bookId'): Promise<string> {
    await importBook('Book');
    await request(app).put(`/api/books/${ROW_ID}/state`).send({ slice: 'state', patch: { title: 'Renamed' } });
    mkdirSync(join(dirOf('Book'), '.audiobook'), { recursive: true });
    writeFileSync(join(dirOf('Book'), 'manuscript.md'), '# One\n\nText.\n');
    if (kind === 'state without a bookId') {
      const state = JSON.parse(readFileSync(join(dirOf('Renamed'), '.audiobook', 'state.json'), 'utf8'));
      delete state.bookId;
      writeFileSync(join(dirOf('Book'), '.audiobook', 'state.json'), JSON.stringify({ ...state, title: 'Book' }));
    }
    return dirOf('Book');
  }

  it.each(['not_analysed', 'state without a bookId'] as const)('%s: each row deletes its own folder', async (kind) => {
    const dir = await healthyAnd(kind);
    expect((await rows()).find((b) => b.title === 'Book')).toMatchObject({ bookId: ROW_ID, idFromFolder: true });

    expect((await del(ROW_ID)).body.code).toBe('book_ambiguous');
    expect(existsSync(dir)).toBe(true);

    expect((await del(ROW_ID, '1')).status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(dirOf('Renamed'))).toBe(true);
  });

  it('refuses while a startup check holds the folder', async () => {
    const dir = await healthyAnd('state without a bookId');
    const { registerUnaddressedDir, releaseUnaddressedDir } = await import('../workspace/book-dir-key.js');
    registerUnaddressedDir(dir);
    try {
      const res = await del(ROW_ID, '1');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('book_busy');
      expect(existsSync(dir)).toBe(true);
    } finally {
      releaseUnaddressedDir(dir);
    }
  });
});

describe('DELETE with no healthy book behind the id (#7017)', () => {
  it('a damaged row on its own is deleted and its queue entries go with it', async () => {
    await importBook('Book');
    damage('Book');
    await enqueue(ROW_ID);
    expect((await del(ROW_ID, '1')).status).toBe(204);
    expect(existsSync(dirOf('Book'))).toBe(false);
    expect(await queueIds()).toEqual([]);
  });

  it('a job registered under the id still refuses: with no healthy book it can only be this folder’s', async () => {
    await importBook('Book');
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let started!: () => void;
    let finish!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const job = runBookJob(ROW_ID, 'render', () => new Promise<void>((r) => ((finish = r), started())));
    await running;
    damage('Book');
    try {
      const res = await del(ROW_ID, '1');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('book_busy');
      expect(existsSync(dirOf('Book'))).toBe(true);
    } finally {
      finish();
      await job;
    }
  });

  it.each([undefined, '1'])('two damaged folders with one id: nothing is deleted (idFromFolder=%s)', async (flag) => {
    await importBook('Book');
    await importBook('Book!');
    damage('Book');
    damage('Book!');
    expect((await rows()).filter((b) => b.bookId === ROW_ID)).toHaveLength(2);
    await enqueue(ROW_ID);

    const res = await del(ROW_ID, flag);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('book_ambiguous');
    expectNoPath(res.body);
    expect(existsSync(dirOf('Book'))).toBe(true);
    expect(existsSync(dirOf('Book!'))).toBe(true);
    expect(await queueIds()).toEqual([`q-${ROW_ID}`]);
  });

  it('a row that is already gone is still a 204', async () => {
    expect((await del('no-such-book', '1')).status).toBe(204);
    expect((await del('no-such-book', '0')).status).toBe(204);
  });
});

/* A re-parse and a "Replace manuscript" throw away the cast, the analysis and the
   audio. No route finds a row whose id came from its folder, so sent for the damaged
   row either one reached the healthy book. */
describe('re-parse and replace-manuscript when two rows have one id (#7017)', () => {
  const reparse = (id: string, which = '') => request(app).post(`/api/books/${id}/reparse${which}`).send({});
  const replace = (id: string, which = '') =>
    request(app)
      .post(`/api/books/${id}/replace-manuscript${which}`)
      .attach('file', Buffer.from('# Only\n\nOther words.\n'), 'other.md');

  it.each([
    ['re-parse', reparse, ''],
    ['re-parse (idFromFolder=1)', reparse, '?idFromFolder=1'],
    ['replace', replace, ''],
    ['replace (idFromFolder=1)', replace, '?idFromFolder=1'],
  ] as const)('%s that could mean the damaged row leaves both books as they were', async (_name, send, which) => {
    const { healthyDir, damagedDir } = await twoBooks();
    const before = [bytesUnder(healthyDir), bytesUnder(damagedDir)];
    const res = await send(ROW_ID, which);
    expect([bytesUnder(healthyDir), bytesUnder(damagedDir)]).toEqual(before);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('book_ambiguous');
    expectNoPath(res.body);
  });

  it.each([
    ['re-parse', reparse],
    ['replace', replace],
  ] as const)('%s of the healthy row still works, and the damaged one is not touched', async (_name, send) => {
    const { damagedDir } = await twoBooks();
    const before = bytesUnder(damagedDir);
    expect((await send(ROW_ID, '?idFromFolder=0')).status).toBe(200);
    expect(bytesUnder(damagedDir)).toEqual(before);
  });

  it.each([
    ['re-parse', reparse],
    ['replace', replace],
  ] as const)('%s from an older page works when one book has the id', async (_name, send) => {
    const id = await importBook('Book');
    expect((await send(id)).status).toBe(200);
  });
});
