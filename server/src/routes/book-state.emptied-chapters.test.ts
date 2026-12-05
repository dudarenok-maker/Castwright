/* #5319 — a manuscript save records the chapters the user emptied in
   manuscript-edits.json (`emptiedChapterIds`, server-owned).

   Follows the book-state.merge-tombstone.test.ts pattern: tempdir workspace,
   deferred module imports so paths.ts picks up WORKSPACE_DIR, supertest
   against the real router. */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Emptied Chapter Book';

let workspaceRoot: string;
let editsPath: string;
let app: Express;
let bookId: string;

const sentence = (chapterId: number, id: number, text = `Chapter ${chapterId} line ${id}.`) => ({
  id,
  chapterId,
  characterId: 'narrator',
  text,
});

const seeded = [1, 2, 3].flatMap((c) => [sentence(c, 1), sentence(c, 2)]);
const withoutChapter3 = seeded.filter((s) => s.chapterId !== 3);

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-emptied-chapters-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [{ bookStateRouter }, { makeBookId }] = await Promise.all([
    import('./book-state.js'),
    import('../workspace/paths.js'),
  ]);
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_test',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'Chapter 1', slug: 'chapter-one' },
        { id: 2, title: 'Chapter 2', slug: 'chapter-two' },
        { id: 3, title: 'Chapter 3', slug: 'chapter-three' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
});

beforeEach(() => {
  writeFileSync(editsPath, JSON.stringify({ sentences: seeded }));
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  delete process.env.WORKSPACE_DIR;
});

const put = (patch: unknown, baseRevision?: unknown) =>
  request(app)
    .put(`/api/books/${bookId}/state`)
    .send(
      baseRevision === undefined
        ? { slice: 'manuscript', patch }
        : { slice: 'manuscript', patch, baseRevision },
    );

const readEdits = () => JSON.parse(readFileSync(editsPath, 'utf8'));

async function emptyChapter3() {
  const res = await put({ sentences: withoutChapter3 });
  expect(res.status).toBe(200);
}

describe('book-state router — emptiedChapterIds on manuscript save (#5319)', () => {
  it('(a) records a chapter the save leaves with no sentences', async () => {
    await emptyChapter3();
    const onDisk = readEdits();
    expect(onDisk.sentences).toEqual(withoutChapter3);
    expect(onDisk.emptiedChapterIds).toEqual([3]);
  });

  it('(b) keeps the mark on a later save that leaves the chapter empty', async () => {
    await emptyChapter3();
    const edited = withoutChapter3.map((s) =>
      s.chapterId === 1 && s.id === 1 ? { ...s, text: 'Rewritten.' } : s,
    );
    const res = await put({ sentences: edited });
    expect(res.status).toBe(200);
    const onDisk = readEdits();
    expect(onDisk.sentences).toEqual(edited);
    expect(onDisk.emptiedChapterIds).toEqual([3]);
  });

  it('(c) drops the mark once the chapter has a sentence again', async () => {
    await emptyChapter3();
    const res = await put({ sentences: [...withoutChapter3, sentence(3, 1)] });
    expect(res.status).toBe(200);
    expect(readEdits()).not.toHaveProperty('emptiedChapterIds');
  });

  it('(d) invents no key when every chapter keeps a sentence', async () => {
    const res = await put({ sentences: seeded });
    expect(res.status).toBe(200);
    expect(readEdits()).not.toHaveProperty('emptiedChapterIds');
  });

  it('(e) refuses a patch carrying the server-owned field and writes nothing', async () => {
    const before = readFileSync(editsPath);
    const res = await put({ sentences: withoutChapter3, emptiedChapterIds: [3] });
    expect(res.status).toBe(400);
    expect(readFileSync(editsPath).equals(before)).toBe(true);
  });

  it('(f) the mark does not make the client revision stale', async () => {
    await emptyChapter3();
    expect(readEdits().emptiedChapterIds).toEqual([3]);
    const getRes = await request(app).get(`/api/books/${bookId}/state`);
    expect(getRes.status).toBe(200);
    const res = await put({ sentences: withoutChapter3 }, getRes.body.sliceRevisions.manuscript);
    expect(res.body.code).not.toBe('stale_revision');
    expect(res.status).toBe(200);
  });
});
