/* #4013 (plan 302) — the designed-cover write, and `backgroundFetchCover`
   ending in it without ever replacing a cover. The provider search and `fetch`
   are stubbed. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type * as Designed from './designed.js';

vi.mock('./search.js', () => ({ aggregateCovers: vi.fn(), firstAvailableCover: vi.fn() }));
vi.mock('./designed.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Designed>();
  return { ...actual, renderDesignedCover: vi.fn(actual.renderDesignedCover) };
});

let workspaceRoot: string;
let store: typeof import('./store.js');
let write: typeof import('./designed-write.js');
let search: typeof import('./search.js');
let designed: typeof Designed;
let paths: typeof import('../workspace/paths.js');
let jpeg: Buffer;
let counter = 0;

const fetchMock = vi.fn();
const top = { id: 'apple:42', source: 'apple', coverUrl: 'https://covers.invalid/42.jpg' };

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-designed-write-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  paths = await import('../workspace/paths.js');
  store = await import('./store.js');
  write = await import('./designed-write.js');
  search = await import('./search.js');
  designed = await import('./designed.js');
  jpeg = await sharp({ create: { width: 6, height: 6, channels: 3, background: '#642' } })
    .jpeg()
    .toBuffer();
  vi.stubGlobal('fetch', fetchMock);
});

afterAll(() => {
  vi.unstubAllGlobals();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  vi.mocked(designed.renderDesignedCover).mockClear();
  vi.mocked(search.firstAvailableCover).mockReset().mockResolvedValue(top as never);
  fetchMock
    .mockReset()
    .mockImplementation(
      async () =>
        new Response(new Uint8Array(jpeg), { headers: { 'Content-Type': 'image/jpeg' } }),
    );
});

function book(coverImage?: object): { bookId: string; dir: string } {
  const bookId = `bk-${++counter}`;
  const dir = paths.bookDirByDisplay('A', paths.STANDALONES_SERIES, bookId);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({
      bookId,
      manuscriptId: `mns-${counter}`,
      title: 'A Title',
      author: 'An Author',
      series: paths.STANDALONES_SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [],
      coverGradient: ['#3C194F', '#0F0E0D'],
      language: 'en',
      coverImage,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  return { bookId, dir };
}
const stateOf = (dir: string) => JSON.parse(readFileSync(paths.stateJsonPath(dir), 'utf8'));
const run = (b: { bookId: string; dir: string }) =>
  store.backgroundFetchCover(b.dir, 'A Title', 'An Author', b.bookId);

describe('backgroundFetchCover', () => {
  it('writes nothing when a cover already exists', async () => {
    const b = book({ source: 'epub', version: 1 });
    writeFileSync(paths.coverImagePath(b.dir), 'the chosen bytes');
    const before = readFileSync(paths.stateJsonPath(b.dir), 'utf8');
    await run(b);
    expect(fetchMock).toHaveBeenCalled();
    expect(readFileSync(paths.coverImagePath(b.dir), 'utf8')).toBe('the chosen bytes');
    expect(readFileSync(paths.stateJsonPath(b.dir), 'utf8')).toBe(before);
  });

  it.each([
    ['on no match', () => vi.mocked(search.firstAvailableCover).mockResolvedValue(null)],
    ['when the download fails', () => fetchMock.mockRejectedValue(new Error('offline'))],
  ])('writes designed %s', async (_label, arrange) => {
    arrange();
    const b = book();
    await run(b);
    expect(stateOf(b.dir).coverImage.source).toBe('designed');
    expect(existsSync(paths.coverImagePath(b.dir))).toBe(true);
    expect(vi.mocked(designed.renderDesignedCover).mock.calls[0][0].series).toBeNull();
  });

  it('lists the book as in flight only while it runs', async () => {
    let during = false;
    const b = book();
    vi.mocked(search.firstAvailableCover).mockImplementation(async () => {
      during = store.coverSearchesInFlight.has(b.bookId);
      return null;
    });
    await run(b);
    expect(during).toBe(true);
    expect(store.coverSearchesInFlight.has(b.bookId)).toBe(false);
  });
});

describe('writeDesignedCover', () => {
  it('leaves an existing cover alone', async () => {
    const b = book({ source: 'local', version: 1 });
    await write.writeDesignedCover(b.bookId, b.dir);
    expect(stateOf(b.dir).coverImage).toEqual({ source: 'local', version: 1 });
    expect(existsSync(paths.coverImagePath(b.dir))).toBe(false);
  });

  it('re-renders when the fields changed between the peek and the lock', async () => {
    const b = book();
    const actual = await vi.importActual<typeof Designed>('./designed.js');
    vi.mocked(designed.renderDesignedCover).mockImplementationOnce(async (input) => {
      writeFileSync(
        paths.stateJsonPath(b.dir),
        JSON.stringify({ ...stateOf(b.dir), title: 'A New Title' }),
      );
      return actual.renderDesignedCover(input);
    });
    await write.writeDesignedCover(b.bookId, b.dir);
    const calls = vi.mocked(designed.renderDesignedCover).mock.calls;
    expect(calls.map((c) => c[0].title)).toEqual(['A Title', 'A New Title']);
  });

  it('resolves when the renderer throws, leaving the gradient', async () => {
    vi.mocked(designed.renderDesignedCover).mockRejectedValueOnce(new Error('boom'));
    const b = book();
    await expect(write.writeDesignedCover(b.bookId, b.dir)).resolves.toBeUndefined();
    expect(stateOf(b.dir).coverImage).toBeUndefined();
  });
});

describe('commitDesignedCoverLocked', () => {
  it('writes neither file nor state when the condition refuses', async () => {
    const b = book({ source: 'apple', version: 1 });
    await expect(write.commitDesignedCoverLocked(b.dir, jpeg, () => false)).resolves.toBe(false);
    expect(existsSync(paths.coverImagePath(b.dir))).toBe(false);
    expect(stateOf(b.dir).coverImage.source).toBe('apple');
  });
});
