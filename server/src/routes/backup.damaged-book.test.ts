/* #7012 — `GET /:bookId/backups?idFromFolder=1` lists the snapshots that belong to
   exactly the damaged book, found by its manuscriptId, and none when that is not
   certain. Real routers against a temp workspace, no fs mocks. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* An import writes a cover into the book folder in the background; these tests
   copy and remove whole folders. */
vi.mock('../cover/store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cover/store.js')>()),
  backgroundFetchCover: vi.fn(async () => {}),
}));

const AUTHOR = 'Two';
const SERIES = 'Saga';
const ROW_ID = 'two__saga__book';

let workspaceRoot: string;
let app: Express;
let paths: typeof import('../workspace/paths.js');
let backup: typeof import('../workspace/auto-backup.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'damaged-book-snapshots-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  paths = await import('../workspace/paths.js');
  backup = await import('../workspace/auto-backup.js');
  const { importRouter } = await import('./import.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { backupRouter } = await import('./backup.js');
  app = express();
  app.use(express.json());
  app.use('/api', importRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', backupRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

beforeEach(() => {
  for (const name of ['books', '.backups']) {
    rmSync(join(workspaceRoot, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const dirOf = (title: string, author = AUTHOR) => join(workspaceRoot, 'books', author, SERIES, title);
const folderOf = (title: string, author = AUTHOR) => `${author}/${SERIES}/${title}`;
const dot = (dir: string, name: string) => join(dir, '.audiobook', name);
const stateOf = (dir: string) =>
  JSON.parse(readFileSync(paths.stateJsonPath(dir), 'utf8')) as {
    bookId: string;
    manuscriptId: string;
  };

async function importBook(title: string): Promise<string> {
  const staged = await request(app)
    .post('/api/import')
    .send({ text: `# Chapter One\n\nText of ${title}.\n\n# Chapter Two\n\nMore.\n` });
  expect(staged.status).toBe(200);
  const res = await request(app).post('/api/books').send({
    tempId: staged.body.tempId,
    author: AUTHOR,
    series: SERIES,
    title,
    seriesPosition: null,
    isStandalone: false,
    language: 'en',
  });
  expect(res.status).toBe(201);
  return res.body.bookId as string;
}

let hour = 0;
/** A real snapshot of the book now in `dir`. */
async function snapshot(dir: string): Promise<string> {
  const { bookId } = stateOf(dir);
  hour += 1;
  const file = await backup.backupBook(
    { bookId, bookDir: dir },
    { keep: 99, now: new Date(2026, 0, 1, 0, 0, hour) },
  );
  return file!;
}

/** A hand-written file in a snapshot folder. */
function plant(folderId: string, file: string, text: string): void {
  const dir = paths.bookBackupsDir(folderId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
}

function replaceStateFiles(dir: string, contents: (old: string) => string | Buffer): void {
  const next = contents(readFileSync(paths.stateJsonPath(dir), 'utf8'));
  for (const f of readdirSync(join(dir, '.audiobook'))) {
    if (f.startsWith('state.json.bak')) rmSync(dot(dir, f));
  }
  writeFileSync(paths.stateJsonPath(dir), next);
  writeFileSync(`${paths.stateJsonPath(dir)}.bak.1`, next);
}

/** Cut short: the text still names the manuscript. */
const cut = (dir: string) =>
  replaceStateFiles(dir, (old) => {
    const text = old.slice(0, old.indexOf('"chapters"'));
    expect(text).toContain('"manuscriptId"');
    return text;
  });
/** All zeros: nothing is left in the state files. */
const zero = (dir: string) => replaceStateFiles(dir, () => Buffer.alloc(400));

/** What a main analysis leaves beside the state. */
function analysed(dir: string): void {
  const { manuscriptId } = stateOf(dir);
  writeFileSync(dot(dir, 'analysis-last-outcome.json'), JSON.stringify({ manuscriptId }));
}

const list = (id: string, query: Record<string, string | string[]> = {}) =>
  request(app).get(`/api/books/${id}/backups`).query(query);

/** The snapshot files of the damaged row. */
async function damagedFiles(id: string, folder?: string): Promise<string[]> {
  const res = await list(id, { idFromFolder: '1', ...(folder ? { folder } : {}) });
  expect(res.status).toBe(200);
  return (res.body.backups as { file: string }[]).map((s) => s.file);
}

/** Snapshots may be there, but it is not certain whose they are. */
async function expectUncertain(id: string): Promise<void> {
  const res = await list(id, { idFromFolder: '1' });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('snapshots_uncertain');
  expect(res.body.error).toMatch(/can't tell for certain which snapshots belong to this book/);
  expectNoPath(res.body);
}

function expectNoPath(body: { error: string }): void {
  expect(body.error).not.toContain(workspaceRoot);
  expect(body.error).not.toMatch(/[\\/]/);
}

describe('GET /:bookId/backups?idFromFolder=1 — the snapshots of a damaged book (#7012)', () => {
  it('files cut short, never analysed: found, newest first, with size and date', async () => {
    await importBook('Book');
    const first = await snapshot(dirOf('Book'));
    const second = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));

    const res = await list(ROW_ID, { idFromFolder: '1' });

    expect(res.status).toBe(200);
    expect(res.body.backups).toEqual([
      { file: second, sizeBytes: expect.any(Number), createdAt: expect.any(String) },
      { file: first, sizeBytes: expect.any(Number), createdAt: expect.any(String) },
    ]);
  });

  it('files all zeros, analysed: found', async () => {
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    analysed(dirOf('Book'));
    zero(dirOf('Book'));

    expect(await damagedFiles(ROW_ID)).toEqual([own]);
  });

  it('files all zeros, never analysed: uncertain', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    zero(dirOf('Book'));

    await expectUncertain(ROW_ID);
  });

  it('renamed through the real PUT: finds the snapshots from before and after the rename', async () => {
    const realId = await importBook('Book');
    const before = await snapshot(dirOf('Book'));
    const put = await request(app)
      .put(`/api/books/${realId}/state`)
      .send({ slice: 'state', patch: { title: 'New', author: 'Cee' } });
    expect(put.status).toBe(200);
    const moved = dirOf('New', 'Cee');
    const after = await snapshot(moved);
    analysed(moved);
    zero(moved);

    expect(await damagedFiles('cee__saga__new')).toEqual([after, before]);
  });

  it('deleted and imported again with the same id, then damaged: the deleted book is not shown', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    await snapshot(dirOf('Book'));
    expect((await request(app).delete(`/api/books/${ROW_ID}`)).status).toBe(204);
    expect(await importBook('Book')).toBe(ROW_ID);
    cut(dirOf('Book'));

    expect(await damagedFiles(ROW_ID)).toEqual([]);
  });

  it('the same, with one snapshot of the new book in the folder: only that one', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    expect((await request(app).delete(`/api/books/${ROW_ID}`)).status).toBe(204);
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));

    expect(await damagedFiles(ROW_ID)).toEqual([own]);
  });

  /** A healthy renamed book and a damaged one under its old folder name: one row id. */
  async function twoBooks(): Promise<{ healthy: string; damaged: string }> {
    await importBook('Book');
    const healthy = await snapshot(dirOf('Book'));
    const put = await request(app)
      .put(`/api/books/${ROW_ID}/state`)
      .send({ slice: 'state', patch: { title: 'Renamed' } });
    expect(put.status).toBe(200);
    expect(await importBook('Book')).toBe(`${ROW_ID}-2`);
    const damaged = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));
    return { healthy, damaged };
  }

  it('two books, the first renamed away: the damaged one finds its own', async () => {
    const { damaged } = await twoBooks();

    expect(await damagedFiles(ROW_ID)).toEqual([damaged]);
  });

  it('a damaged row and a healthy book with one id: the flag picks the damaged, none the healthy', async () => {
    const { healthy, damaged } = await twoBooks();

    expect(await damagedFiles(ROW_ID, folderOf('Book'))).toEqual([damaged]);
    for (const query of [{}, { idFromFolder: '0' }] as Record<string, string>[]) {
      const res = await list(ROW_ID, query);
      expect(res.status).toBe(200);
      expect(res.body.backups.map((s: { file: string }) => s.file)).toEqual([healthy]);
    }
  });

  it('a copied folder, the copy damaged and the original fine: uncertain', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    cpSync(dirOf('Book'), dirOf('Copy'), { recursive: true });
    cut(dirOf('Copy'));

    await expectUncertain('two__saga__copy');
  });

  it('both copies damaged: uncertain for both', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    cpSync(dirOf('Book'), dirOf('Copy'), { recursive: true });
    cut(dirOf('Book'));
    cut(dirOf('Copy'));

    await expectUncertain(ROW_ID);
    await expectUncertain('two__saga__copy');
  });

  it('the original folder is gone: the damaged copy finds the snapshots', async () => {
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    cpSync(dirOf('Book'), dirOf('Copy'), { recursive: true });
    rmSync(dirOf('Book'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    cut(dirOf('Copy'));

    expect(await damagedFiles('two__saga__copy')).toEqual([own]);
  });

  it('a new import took the id while the book was damaged: uncertain', async () => {
    await importBook('Book');
    const put = await request(app)
      .put(`/api/books/${ROW_ID}/state`)
      .send({ slice: 'state', patch: { title: 'Renamed' } });
    expect(put.status).toBe(200);
    await snapshot(dirOf('Renamed'));
    cut(dirOf('Renamed'));
    expect(await importBook('Book')).toBe(ROW_ID);

    await expectUncertain('two__saga__renamed');
  });

  it('a readable book with the manuscript under another id: uncertain', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    await importBook('Other');
    const other = stateOf(dirOf('Other'));
    writeFileSync(
      paths.stateJsonPath(dirOf('Other')),
      JSON.stringify({ ...other, manuscriptId: stateOf(dirOf('Book')).manuscriptId }),
    );
    cut(dirOf('Book'));

    await expectUncertain(ROW_ID);
  });

  it('the matching snapshots name two book ids: uncertain', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    const { manuscriptId } = stateOf(dirOf('Book'));
    plant('someone_else', '20260101-000000.json', JSON.stringify({ bookId: 'someone_else', manuscriptId }));
    cut(dirOf('Book'));

    await expectUncertain(ROW_ID);
  });

  it('leaves out a snapshot that does not parse, and one in a folder that is not its book id', async () => {
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    const { manuscriptId } = stateOf(dirOf('Book'));
    plant(ROW_ID, '20260102-000000.json', `{"bookId":"${ROW_ID}","manuscriptId":"${manuscriptId}"`);
    plant(ROW_ID, '20260102-000001.json', 'null');
    plant('stray', '20260102-000002.json', JSON.stringify({ bookId: 'elsewhere', manuscriptId }));
    cut(dirOf('Book'));

    expect(await damagedFiles(ROW_ID)).toEqual([own]);
  });

  /** Two damaged folders whose names give one id. */
  async function twoDamagedRows(): Promise<{ one: string; two: string }> {
    await importBook('Book');
    const one = await snapshot(dirOf('Book'));
    await importBook('Book!');
    const two = await snapshot(dirOf('Book!'));
    cut(dirOf('Book'));
    cut(dirOf('Book!'));
    return { one, two };
  }

  it('two damaged rows with one id: the folder names the right one, without it nothing', async () => {
    const { one, two } = await twoDamagedRows();

    expect(await damagedFiles(ROW_ID, folderOf('Book'))).toEqual([one]);
    expect(await damagedFiles(ROW_ID, folderOf('Book!'))).toEqual([two]);
    expect((await list(ROW_ID, { idFromFolder: '1' })).status).toBe(404);
  });

  it('a folder that is not a damaged row: 404', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    await importBook('Other');
    cut(dirOf('Book'));

    for (const folder of [folderOf('Other'), folderOf('Nowhere'), '../../..']) {
      expect((await list(ROW_ID, { idFromFolder: '1', folder })).status).toBe(404);
    }
    expect((await list('two__saga__other', { idFromFolder: '1' })).status).toBe(404);
  });

  it('no snapshot of any book and no id left: none, not uncertain', async () => {
    await importBook('Book');
    zero(dirOf('Book'));

    expect(await damagedFiles(ROW_ID)).toEqual([]);
  });

  it('state.json missing and the rolling copies torn: damaged, as in the library', async () => {
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));
    rmSync(paths.stateJsonPath(dirOf('Book')));

    expect(await damagedFiles(ROW_ID)).toEqual([own]);
  });

  it('marks a snapshot of another import of the book (#7018)', async () => {
    await importBook('Book');
    const other = await snapshot(dirOf('Book'));
    const old = readFileSync(paths.stateJsonPath(dirOf('Book')), 'utf8');
    expect((await request(app).delete(`/api/books/${ROW_ID}`)).status).toBe(204);
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));
    writeFileSync(`${paths.stateJsonPath(dirOf('Book'))}.bak.2`, old.slice(0, old.indexOf('"chapters"')));

    const res = await list(ROW_ID, { idFromFolder: '1' });

    expect(res.body.backups).toEqual([
      { file: own, sizeBytes: expect.any(Number), createdAt: expect.any(String) },
      expect.objectContaining({ file: other, otherImport: true }),
    ]);
  });

  it('two imports named, none of them by state.json: both are marked', async () => {
    await importBook('Book');
    const other = await snapshot(dirOf('Book'));
    const old = readFileSync(paths.stateJsonPath(dirOf('Book')), 'utf8');
    expect((await request(app).delete(`/api/books/${ROW_ID}`)).status).toBe(204);
    await importBook('Book');
    const own = await snapshot(dirOf('Book'));
    analysed(dirOf('Book'));
    zero(dirOf('Book'));
    writeFileSync(`${paths.stateJsonPath(dirOf('Book'))}.bak.2`, old.slice(0, old.indexOf('"chapters"')));

    const res = await list(ROW_ID, { idFromFolder: '1' });

    expect(res.body.backups).toEqual([
      expect.objectContaining({ file: own, otherImport: true }),
      expect.objectContaining({ file: other, otherImport: true }),
    ]);
  });

  it('a missing state.json is not a damaged row', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    for (const f of readdirSync(join(dirOf('Book'), '.audiobook'))) {
      if (f.startsWith('state.json')) rmSync(dot(dirOf('Book'), f));
    }
    expect(existsSync(dirOf('Book'))).toBe(true);

    expect((await list(ROW_ID, { idFromFolder: '1' })).status).toBe(404);
  });

  /** A directory where a file belongs cannot be read, as a held file cannot. */
  function hold(path: string): void {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    mkdirSync(path);
  }

  it.each([
    ["another book's state file", () => paths.stateJsonPath(dirOf('Other'))],
    ["the damaged book's own state file", () => paths.stateJsonPath(dirOf('Book'))],
    ['a file beside it that names the manuscript', () => dot(dirOf('Book'), 'analysis-state.json')],
  ])('%s is held: 503 without a path', async (_what, held) => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    await importBook('Other');
    cut(dirOf('Book'));
    hold(held());

    const res = await list(ROW_ID, { idFromFolder: '1' });

    expect(res.status).toBe(503);
    expectNoPath(res.body);
  });

  it.each([
    [{ idFromFolder: 'yes' }],
    [{ folder: 'Two/Saga/Book' }],
    [{ idFromFolder: '0', folder: 'Two/Saga/Book' }],
    [{ idFromFolder: '1', folder: ['a', 'b'] }],
  ])('refuses %j with 400', async (query) => {
    await importBook('Book');

    expect((await list(ROW_ID, query)).status).toBe(400);
  });
});
