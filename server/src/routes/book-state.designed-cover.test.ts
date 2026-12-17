/* #4013 (plan 302 Task 8) — a metadata edit through `PUT /:bookId/state`
   re-renders a designed cover, and only a designed one, only when a field drawn
   on it changed. The renderer and the commit step are real, wrapped in spies. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type * as Designed from '../cover/designed.js';
import type * as DesignedWrite from '../cover/designed-write.js';
import type * as WriteFile from '../cover/write-file.js';

vi.mock('../cover/designed.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Designed>();
  return { ...actual, renderDesignedCover: vi.fn(actual.renderDesignedCover) };
});
vi.mock('../cover/designed-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof DesignedWrite>();
  return { ...actual, commitDesignedCoverLocked: vi.fn(actual.commitDesignedCoverLocked) };
});
vi.mock('../cover/write-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WriteFile>();
  return { ...actual, writeCoverFile: vi.fn(actual.writeCoverFile) };
});

const OLD_BYTES = 'the old cover';

let workspaceRoot: string;
let app: Express;
let designed: typeof Designed;
let designedWrite: typeof DesignedWrite;
let paths: typeof import('../workspace/paths.js');
let fileLock: typeof import('../workspace/file-lock.js');
let counter = 0;

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-state-designed-cover-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  paths = await import('../workspace/paths.js');
  fileLock = await import('../workspace/file-lock.js');
  designed = await import('../cover/designed.js');
  designedWrite = await import('../cover/designed-write.js');
  const { bookStateRouter } = await import('./book-state.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  vi.mocked(designed.renderDesignedCover).mockClear();
  vi.mocked(designedWrite.commitDesignedCoverLocked).mockClear();
});

function book(source: string = 'designed') {
  const n = ++counter;
  const bookId = `bk-cover-${n}`;
  const title = `Title ${n}`;
  const dir = paths.bookDirByDisplay('An Author', 'Saga', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({
      bookId,
      manuscriptId: `mns-cover-${n}`,
      title,
      author: 'An Author',
      series: 'Saga',
      seriesPosition: 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [],
      coverGradient: ['#3C194F', '#0F0E0D'],
      language: 'en',
      coverImage: { source, version: 1, fetchedAt: '2026-01-01T00:00:00.000Z' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  writeFileSync(paths.coverImagePath(dir), OLD_BYTES);
  return { bookId, dir, title };
}

const stateOf = (dir: string) => JSON.parse(readFileSync(paths.stateJsonPath(dir), 'utf8'));
const coverOf = (dir: string) => readFileSync(paths.coverImagePath(dir));
const put = (bookId: string, patch: object) =>
  request(app).put(`/api/books/${bookId}/state`).send({ slice: 'state', patch });
const rendered = () => vi.mocked(designed.renderDesignedCover).mock.calls.map((c) => c[0]);

function expectRerendered(dir: string) {
  expect(coverOf(dir).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(stateOf(dir).coverImage.source).toBe('designed');
  expect(stateOf(dir).coverImage.version).toBeGreaterThan(1);
}

describe('PUT /:bookId/state — designed cover re-render', () => {
  it('title change on a designed cover re-renders in the NEW folder', async () => {
    const b = book();
    const newDir = paths.bookDirByDisplay('An Author', 'Saga', 'A New Name');

    await put(b.bookId, { title: 'A New Name' }).expect(200);

    expectRerendered(newDir);
    expect(existsSync(b.dir)).toBe(false);
    expect(rendered()).toEqual([expect.objectContaining({ title: 'A New Name' })]);
  });

  it('series-position change re-renders in place', async () => {
    const b = book();
    await put(b.bookId, { seriesPosition: 4 }).expect(200);
    expectRerendered(b.dir);
    expect(rendered()).toEqual([expect.objectContaining({ series: 'Saga', seriesPosition: 4 })]);
  });

  it('the version lands in the same state write as the file', async () => {
    const b = book();
    const writeFile = await import('../cover/write-file.js');
    const actual = await vi.importActual<typeof WriteFile>('../cover/write-file.js');
    /* Captured here so the queued reader below is not seen as nested in the span. */
    const outsideTheSpan = AsyncLocalStorage.snapshot();
    let versionAtFileWrite: number | undefined;
    let versionForNextReader: Promise<number> | undefined;
    vi.mocked(writeFile.writeCoverFile).mockImplementationOnce(async (path, bytes) => {
      versionAtFileWrite = stateOf(b.dir).coverImage.version;
      versionForNextReader = outsideTheSpan(() =>
        fileLock.withStateJsonLock(paths.stateJsonPath(b.dir), async () => stateOf(b.dir).coverImage.version),
      );
      await actual.writeCoverFile(path, bytes);
    });

    await put(b.bookId, { seriesPosition: 4 }).expect(200);

    expect(versionAtFileWrite).toBe(1);
    expect(await versionForNextReader).toBeGreaterThan(1);
  });

  it('standalone toggle re-renders without a series line', async () => {
    const b = book();
    await put(b.bookId, { isStandalone: true }).expect(200);
    expectRerendered(paths.bookDirByDisplay('An Author', paths.STANDALONES_SERIES, b.title));
    expect(rendered()).toEqual([expect.objectContaining({ series: null, seriesPosition: null })]);
  });

  it('language change re-renders', async () => {
    const b = book();
    await put(b.bookId, { language: 'de' }).expect(200);
    expectRerendered(b.dir);
    expect(rendered()).toEqual([expect.objectContaining({ language: 'de' })]);
  });

  it('edit on a non-designed cover does not touch cover.jpg', async () => {
    const b = book('epub');
    await put(b.bookId, { seriesPosition: 4 }).expect(200);
    expect(coverOf(b.dir).toString()).toBe(OLD_BYTES);
    expect(stateOf(b.dir).coverImage).toMatchObject({ source: 'epub', version: 1 });
    expect(rendered()).toEqual([]);
  });

  it('an edit that changes no rendered field does not render', async () => {
    const b = book();
    await put(b.bookId, { notes: 'a note', title: b.title, language: 'en' }).expect(200);
    expect(rendered()).toEqual([]);
    expect(coverOf(b.dir).toString()).toBe(OLD_BYTES);
  });

  it('renderer failure leaves the edit 200 and the old cover in place', async () => {
    const b = book();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(designed.renderDesignedCover).mockRejectedValueOnce(new Error('render boom'));
    try {
      await put(b.bookId, { seriesPosition: 4 }).expect(200);
      expect(stateOf(b.dir).seriesPosition).toBe(4);
      expect(stateOf(b.dir).coverImage.version).toBe(1);
      expect(coverOf(b.dir).toString()).toBe(OLD_BYTES);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(b.bookId),
        expect.objectContaining({ message: 'render boom' }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('a commit-step lock timeout leaves the edit 200 and is logged', async () => {
    const b = book();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const timeout = new fileLock.LockAcquisitionTimeoutError(`state-json:${b.dir}`, 10);
    vi.mocked(designedWrite.commitDesignedCoverLocked).mockRejectedValueOnce(timeout);
    try {
      await put(b.bookId, { seriesPosition: 4 }).expect(200);
      expect(designedWrite.commitDesignedCoverLocked).toHaveBeenCalledTimes(1);
      expect(stateOf(b.dir).seriesPosition).toBe(4);
      expect(coverOf(b.dir).toString()).toBe(OLD_BYTES);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(b.bookId), timeout);
    } finally {
      warn.mockRestore();
    }
  });
});
