/* #4013 (plan 302) — `POST /books` writes the chosen cover. The staging routes,
   the confirm route and the cover route run for real against a temp workspace;
   the provider search is mocked and nothing touches the network. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';
import sharp from 'sharp';
import type * as Store from '../cover/store.js';
import type * as Designed from '../cover/designed.js';
import type * as BookOp from '../workspace/book-op-lock.js';

const flag = vi.hoisted(() => ({ inPathClaim: false }));

vi.mock('../cover/search.js', () => ({
  aggregateCovers: vi.fn(),
  firstAvailableCover: vi.fn(),
}));
vi.mock('../cover/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Store>();
  return {
    ...actual,
    fetchCoverJpeg: vi.fn(),
    writeCoverFile: vi.fn(actual.writeCoverFile),
    backgroundFetchCover: vi.fn(async () => {}),
  };
});
vi.mock('../cover/designed.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Designed>();
  return { ...actual, renderDesignedCover: vi.fn(actual.renderDesignedCover) };
});
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BookOp>();
  return {
    ...actual,
    withBookPathClaim: <T>(fn: () => Promise<T>, timeoutMs?: number) =>
      actual.withBookPathClaim(async () => {
        flag.inPathClaim = true;
        try {
          return await fn();
        } finally {
          flag.inPathClaim = false;
        }
      }, timeoutMs),
  };
});

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'parsers',
  '__fixtures__',
  'covers',
  'epub3-cover-image.epub',
);

let workspaceRoot: string;
let app: Express;
let store: typeof Store;
let designed: typeof Designed;
let bookOp: typeof BookOp;
let search: typeof import('../cover/search.js');
let paths: typeof import('../workspace/paths.js');
let DesignedCoverError: typeof import('../cover/fonts.js').DesignedCoverError;
let jpeg: Buffer;
let counter = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cover-flow-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { importRouter } = await import('./import.js');
  const { importCoverRouter } = await import('./import-cover.js');
  const { coverRouter } = await import('./cover.js');
  store = await import('../cover/store.js');
  designed = await import('../cover/designed.js');
  bookOp = await import('../workspace/book-op-lock.js');
  search = await import('../cover/search.js');
  paths = await import('../workspace/paths.js');
  ({ DesignedCoverError } = await import('../cover/fonts.js'));
  app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/import', importCoverRouter);
  app.use('/api', importRouter);
  app.use('/api/books', coverRouter);
  jpeg = await sharp({ create: { width: 6, height: 6, channels: 3, background: '#246' } })
    .jpeg()
    .toBuffer();
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  vi.mocked(store.backgroundFetchCover).mockClear();
  vi.mocked(store.writeCoverFile).mockClear();
  vi.mocked(store.fetchCoverJpeg).mockReset().mockResolvedValue(jpeg);
  vi.mocked(designed.renderDesignedCover).mockClear();
  vi.mocked(search.aggregateCovers).mockReset().mockResolvedValue([
    { id: 'apple:7', source: 'apple', coverUrl: 'https://covers.invalid/7.jpg' },
  ] as never);
});

async function stage(): Promise<string> {
  const res = await request(app)
    .post('/api/import')
    .attach('file', readFileSync(FIXTURE), {
      filename: 'cover.epub',
      contentType: 'application/epub+zip',
    });
  expect(res.status).toBe(200);
  return res.body.tempId as string;
}

function confirm(tempId: string, extra: Record<string, unknown> = {}) {
  const title = `Cover Flow ${++counter}`;
  return request(app)
    .post('/api/books')
    .send({ tempId, title, author: 'Flow Author', isStandalone: true, ...extra });
}

const titleDir = (title: string) =>
  paths.bookDirByDisplay('Flow Author', paths.STANDALONES_SERIES, title);
const lastDir = () => titleDir(`Cover Flow ${counter}`);
const stateOf = (dir: string) => JSON.parse(readFileSync(paths.stateJsonPath(dir), 'utf8'));
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const binary = (path: string) =>
  request(app)
    .get(path)
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });

describe('upload -> preview -> confirm -> GET', () => {
  it('serves the previewed embedded cover from the returned URL', async () => {
    const tempId = await stage();
    const list = await request(app).get(`/api/import/${tempId}/cover/candidates?title=T&author=A`);
    expect(list.body.candidates[0].id).toBe('embedded');
    const preview = await binary(`/api/import/${tempId}/cover/preview/embedded`);
    expect(preview.status).toBe(200);
    const res = await confirm(tempId, { cover: { kind: 'preview', choiceKey: 'embedded' } });
    expect(res.status).toBe(201);
    const served = await binary(res.body.coverImageUrl);
    expect(served.status).toBe(200);
    expect(sha(served.body)).toBe(sha(preview.body));
  });
});

describe('POST /books cover choices', () => {
  it('preview kind writes byte-identical bytes to .audiobook/cover.jpg with its source', async () => {
    const framing = { offsetX: 10, offsetY: -5, zoom: 1.5 };
    const cases = [
      { key: 'embedded', source: 'epub' },
      { key: 'candidate:apple:7', source: 'apple' },
      { key: 'upload', source: 'local' },
    ];
    for (const { key, source } of cases) {
      const tempId = await stage();
      await request(app).get(`/api/import/${tempId}/cover/candidates?title=T&author=A`);
      if (key === 'upload') {
        const up = await request(app)
          .post(`/api/import/${tempId}/cover/upload`)
          .attach('image', jpeg, { filename: 'c.jpg', contentType: 'image/jpeg' });
        expect(up.status).toBe(200);
      }
      const preview = await binary(`/api/import/${tempId}/cover/preview/${encodeURIComponent(key)}`);
      expect(preview.status).toBe(200);
      const res = await confirm(tempId, { cover: { kind: 'preview', choiceKey: key, framing } });
      expect(res.status).toBe(201);
      expect(sha(readFileSync(paths.coverImagePath(lastDir())))).toBe(sha(preview.body));
      const state = stateOf(lastDir());
      expect(state.coverImage).toMatchObject({ source, framing });
      expect(res.body.coverImageUrl).toBe(
        `/api/books/${encodeURIComponent(res.body.bookId)}/cover?v=${state.coverImage.version}`,
      );
    }
    expect(store.backgroundFetchCover).not.toHaveBeenCalled();
  });

  it('designed kind renders from the final fields', async () => {
    const tempId = await stage();
    await request(app).get(`/api/import/${tempId}/cover/designed-preview?title=Old&author=A`);
    const res = await confirm(tempId, { cover: { kind: 'designed' } });
    expect(res.status).toBe(201);
    const input = vi.mocked(designed.renderDesignedCover).mock.calls.at(-1)![0];
    expect(input.title).toBe(`Cover Flow ${counter}`);
    const state = stateOf(lastDir());
    expect(state.coverImage.source).toBe('designed');
    expect(state.coverGradient).toEqual(input.gradient);
    expect(existsSync(paths.coverImagePath(lastDir()))).toBe(true);
    expect(res.body.coverImageUrl).toContain(`?v=${state.coverImage.version}`);
    expect(store.backgroundFetchCover).not.toHaveBeenCalled();
  });

  it('designed Confirm with isStandalone draws no series line', async () => {
    await confirm(await stage(), { series: 'Ignored', cover: { kind: 'designed' } });
    const input = vi.mocked(designed.renderDesignedCover).mock.calls.at(-1)![0];
    expect(input.series).toBeNull();
  });

  it.each([
    ['absent', {}],
    ['auto', { cover: { kind: 'auto' } }],
  ])('%s starts the background fetch and returns a null URL', async (_label, extra) => {
    const res = await confirm(await stage(), extra);
    expect(res.status).toBe(201);
    expect(res.body.coverImageUrl).toBeNull();
    expect(store.backgroundFetchCover).toHaveBeenCalledTimes(1);
  });

  it('rejects a cover that is not a choice, creating nothing', async () => {
    const res = await confirm(await stage(), { cover: { kind: 'preview', choiceKey: 'x' } });
    expect(res.status).toBe(400);
    expect(existsSync(lastDir())).toBe(false);
  });

  it('missing preview key → 409 cover_preview_expired and nothing created', async () => {
    const res = await confirm(await stage(), {
      cover: { kind: 'preview', choiceKey: 'candidate:apple:404' },
    });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'cover_preview_expired' });
    expect(existsSync(lastDir())).toBe(false);
  });

  it('an unknown tempId answers 410 with the staging code', async () => {
    const res = await confirm('imp_gone');
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('staging_expired');
  });

  it('cover write failure inside the span still creates the book, with no search', async () => {
    vi.mocked(store.writeCoverFile).mockRejectedValueOnce(new Error('ENOSPC'));
    const res = await confirm(await stage(), {
      cover: { kind: 'preview', choiceKey: 'embedded' },
    });
    expect(res.status).toBe(201);
    expect(res.body.coverImageUrl).toBeNull();
    expect(stateOf(lastDir()).coverImage).toBeUndefined();
    expect(store.backgroundFetchCover).not.toHaveBeenCalled();
  });

  it.each([
    ['DesignedCoverError', () => new DesignedCoverError('glyphs', 'latin')],
    ['a plain Error', () => new Error('boom')],
  ])(
    'designed render failure (%s) still creates the book: explicit choice keeps the gradient',
    async (_label, error) => {
      vi.mocked(designed.renderDesignedCover).mockRejectedValueOnce(error());
      const res = await confirm(await stage(), { cover: { kind: 'designed' } });
      expect(res.status).toBe(201);
      expect(res.body.coverImageUrl).toBeNull();
      expect(stateOf(lastDir()).coverImage).toBeUndefined();
      expect(store.backgroundFetchCover).not.toHaveBeenCalled();
    },
  );
});

describe('no render or fetch inside the path claim', () => {
  const seen: boolean[] = [];
  const assertOutside = () => expect(seen).not.toContain(true);

  beforeEach(async () => {
    seen.length = 0;
    const actual = await vi.importActual<typeof Designed>('../cover/designed.js');
    vi.mocked(designed.renderDesignedCover).mockImplementation((...args) => {
      seen.push(flag.inPathClaim);
      return actual.renderDesignedCover(...args);
    });
    vi.mocked(store.fetchCoverJpeg).mockImplementation(async () => {
      seen.push(flag.inPathClaim);
      return jpeg;
    });
  });

  it('holds for a designed and a previewed Confirm', async () => {
    await confirm(await stage(), { cover: { kind: 'designed' } });
    const tempId = await stage();
    await request(app).get(`/api/import/${tempId}/cover/candidates?title=T&author=A`);
    await request(app).get(`/api/import/${tempId}/cover/preview/candidate%3Aapple%3A7`);
    await confirm(tempId, { cover: { kind: 'preview', choiceKey: 'candidate:apple:7' } });
    expect(seen).toHaveLength(2);
    assertOutside();
  });

  it('positive control: a render inside the claim fails the assertion', async () => {
    await bookOp.withBookPathClaim(() =>
      designed.renderDesignedCover({
        title: 'T',
        author: 'A',
        series: null,
        seriesPosition: null,
        language: 'en',
        gradient: ['#000000', '#111111'],
      }),
    );
    expect(assertOutside).toThrow();
  });
});
