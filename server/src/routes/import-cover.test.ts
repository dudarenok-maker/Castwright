/* #4013 (plan 302) — the four staging cover routes. The provider search, the
   candidate download and (on request) the renderer are mocked; nothing touches
   the network. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import request from 'supertest';
import sharp from 'sharp';
import multer from 'multer';
import type * as Store from '../cover/store.js';
import type * as Designed from '../cover/designed.js';
import { CoverDownloadError, fetchCoverJpeg } from '../cover/store.js';
import { aggregateCovers } from '../cover/search.js';
import { renderDesignedCover } from '../cover/designed.js';
import { setFontSourcesForTest } from '../cover/fonts.js';
import { MAX_UPLOAD_BYTES, UploadError, uploadErrorStatus } from '../cover/upload.js';
import { deterministicGradient } from '../cover/gradient.js';
import { dropStaging, putStaging, type StagedImport } from '../store/import-staging.js';
import { importCoverRouter } from './import-cover.js';

vi.mock('../cover/search.js', () => ({ aggregateCovers: vi.fn() }));
vi.mock('../cover/store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof Store>()),
  fetchCoverJpeg: vi.fn(),
}));
vi.mock('../cover/designed.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Designed>();
  return { ...actual, renderDesignedCover: vi.fn(actual.renderDesignedCover) };
});

const search = vi.mocked(aggregateCovers);
const download = vi.mocked(fetchCoverJpeg);
const render = vi.mocked(renderDesignedCover);

const app = express();
app.use('/api/import', importCoverRouter);

const TEMP_ID = 'tmp_cover';
const base = `/api/import/${TEMP_ID}/cover`;
const candidate = (n: number) => ({
  id: `openlibrary:${n}`,
  source: 'openlibrary' as const,
  coverUrl: `https://covers.invalid/${n}.jpg`,
});
const fsError = () =>
  Object.assign(new Error("EACCES: permission denied, open 'C:\\secret\\cover.jpg'"), {
    code: 'EACCES',
    syscall: 'open',
    path: 'C:\\secret\\cover.jpg',
  });

let jpeg: Buffer;
let entry: StagedImport;

function stage(overrides: Partial<StagedImport> = {}): StagedImport {
  const staged: StagedImport = {
    tempId: TEMP_ID,
    format: 'epub',
    title: 'A Book',
    author: 'An Author',
    series: null,
    seriesPosition: null,
    seriesFromTitle: false,
    sourceText: '',
    chapters: [],
    originalFileName: 'a.epub',
    byteSize: 1,
    originalBuffer: Buffer.from('x'),
    createdAt: Date.now(),
    ...overrides,
  };
  putStaging(staged);
  return staged;
}

beforeEach(async () => {
  jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#123456' } })
    .jpeg()
    .toBuffer();
  search.mockReset().mockResolvedValue([candidate(1)]);
  download.mockReset().mockResolvedValue(jpeg);
  render.mockClear();
  entry = stage({ embeddedCover: jpeg });
});

afterEach(() => {
  dropStaging(TEMP_ID);
  setFontSourcesForTest({});
  vi.restoreAllMocks();
});

describe('candidates', () => {
  it('lists the embedded cover first, then the providers', async () => {
    const res = await request(app).get(`${base}/candidates?title=A%20Book&author=An%20Author`);
    expect(res.status).toBe(200);
    expect(res.body.candidates).toEqual([
      { id: 'embedded', source: 'epub', coverUrl: `${base}/preview/embedded` },
      candidate(1),
    ]);
  });

  it('searches once per normalised title and author', async () => {
    await request(app).get(`${base}/candidates?title=A%20Book&author=An%20Author`);
    await request(app).get(`${base}/candidates?title=A%20Bo&author=An%20Author`);
    await request(app).get(`${base}/candidates?title=%20a%20%20book%20&author=AN%20AUTHOR`);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('keeps a candidate from an earlier search previewable after a later one', async () => {
    await request(app).get(`${base}/candidates?title=One&author=A`);
    search.mockResolvedValue([candidate(2)]);
    await request(app).get(`${base}/candidates?title=Two&author=A`);
    const res = await request(app).get(`${base}/preview/candidate%3Aopenlibrary%3A1`);
    expect(res.status).toBe(200);
    expect(download).toHaveBeenCalledWith(candidate(1).coverUrl);
  });
});

describe('preview', () => {
  it('never fetches a URL the candidates call did not store', async () => {
    await request(app).get(`${base}/candidates?title=One&author=A`);
    for (const key of [
      'candidate%3Aopenlibrary%3A99',
      'candidate%3Ahttps%3A%2F%2Fevil.invalid%2Fx.jpg',
      'https%3A%2F%2Fevil.invalid%2Fx.jpg',
    ]) {
      const res = await request(app).get(`${base}/preview/${key}`);
      expect(res.status).toBe(404);
    }
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads once, serves the same bytes again, and forbids caching', async () => {
    await request(app).get(`${base}/candidates?title=One&author=A`);
    for (let i = 0; i < 2; i++) {
      const res = await request(app).get(`${base}/preview/candidate%3Aopenlibrary%3A1`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual(jpeg);
    }
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('serves the embedded cover and 404s an upload that never happened', async () => {
    const res = await request(app).get(`${base}/preview/embedded`);
    expect(res.body).toEqual(jpeg);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await request(app).get(`${base}/preview/upload`)).status).toBe(404);
  });

  it('502s a failed candidate download', async () => {
    await request(app).get(`${base}/candidates?title=One&author=A`);
    download.mockRejectedValue(new CoverDownloadError('timeout', 'Cover download timed out.'));
    const res = await request(app).get(`${base}/preview/candidate%3Aopenlibrary%3A1`);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Cover download timed out.', kind: 'timeout' });
  });
});

describe('designed preview', () => {
  const url = `${base}/designed-preview`;

  it('renders a title with an ampersand, seeded by the tempId', async () => {
    const res = await request(app).get(url).query({ title: 'Fish & Chips', author: 'A' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await sharp(res.body as Buffer).metadata()).width).toBe(1600);
    expect(render.mock.calls[0][0]).toMatchObject({
      title: 'Fish & Chips',
      gradient: deterministicGradient(TEMP_ID),
    });
  });

  it('draws no series line for a standalone book', async () => {
    const res = await request(app)
      .get(url)
      .query({ title: 'T', author: 'A', series: 'Standalones', isStandalone: '1' });
    expect(res.status).toBe(200);
    expect(render.mock.calls[0][0]).toMatchObject({ series: null, seriesPosition: null });
  });

  it('passes a real series and position to the renderer', async () => {
    await request(app)
      .get(url)
      .query({ title: 'T', series: 'Saga', seriesPosition: '2', language: 'en' });
    expect(render.mock.calls[0][0]).toMatchObject({
      series: 'Saga',
      seriesPosition: 2,
      author: '',
      language: 'en',
    });
  });

  it('422s designed_unavailable for a glyph the font lacks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await request(app).get(url).query({ title: 'Star ★', author: 'A' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'designed_unavailable', code: 'designed_unavailable' });
  });

  it('422s cover_fonts_pending with the script while a CJK font is missing', async () => {
    const missing = { path: join(tmpdir(), 'no-such-font.otf'), sha256: 'x' };
    setFontSourcesForTest({
      'NotoSerifSC-Regular.otf': missing,
      'NotoSerifSC-SemiBold.otf': missing,
    });
    const res = await request(app).get(url).query({ title: '书', language: 'zh' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: 'cover_fonts_pending',
      code: 'cover_fonts_pending',
      script: 'cjk-sc',
    });
  });
});

describe('upload', () => {
  it('stages the re-encoded upload under the upload key', async () => {
    const png = await sharp(jpeg).png().toBuffer();
    const res = await request(app)
      .post(`${base}/upload`)
      .attach('image', png, { filename: 'c.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ choiceKey: 'upload' });
    const preview = await request(app).get(`${base}/preview/upload`);
    expect((await sharp(preview.body as Buffer).metadata()).format).toBe('jpeg');
  });

  it('413s an oversize upload and 415s a non-image', async () => {
    const big = await request(app)
      .post(`${base}/upload`)
      .attach('image', Buffer.alloc(MAX_UPLOAD_BYTES + 1), {
        filename: 'c.jpg',
        contentType: 'image/jpeg',
      });
    expect(big.status).toBe(413);
    expect(big.body.kind).toBe('oversize');
    const gif = await request(app)
      .post(`${base}/upload`)
      .attach('image', Buffer.from('GIF89a'), { filename: 'c.gif', contentType: 'image/gif' });
    expect(gif.status).toBe(415);
  });

  it('maps upload errors to statuses in one place', () => {
    expect(uploadErrorStatus(new multer.MulterError('LIMIT_FILE_SIZE'))).toBe(413);
    expect(uploadErrorStatus(new UploadError('oversize', 'x'))).toBe(413);
    expect(uploadErrorStatus(new UploadError('invalid_mime', 'x'))).toBe(415);
    expect(uploadErrorStatus(new UploadError('empty', 'x'))).toBe(400);
    expect(uploadErrorStatus(new multer.MulterError('LIMIT_UNEXPECTED_FILE'))).toBe(400);
  });
});

describe('expired tempId', () => {
  it.each([
    ['get', 'candidates?title=a&author=b'],
    ['get', 'preview/embedded'],
    ['get', 'designed-preview?title=a'],
    ['post', 'upload'],
  ] as const)('410s %s %s', async (method, path) => {
    entry.createdAt = Date.now() - 31 * 60 * 1000;
    const res = await request(app)[method](`${base}/${path}`);
    expect(res.status).toBe(410);
    expect(res.body).toEqual({
      error: 'Import expired or already consumed. Please re-upload.',
      code: 'staging_expired',
    });
  });
});

describe('5xx bodies', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  const clean = (res: request.Response) => {
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret');
  };

  it('never carry a path', async () => {
    search.mockRejectedValueOnce(fsError());
    clean(await request(app).get(`${base}/candidates?title=Zed&author=A`));
    await request(app).get(`${base}/candidates?title=Yes&author=A`);
    download.mockRejectedValueOnce(fsError());
    clean(await request(app).get(`${base}/preview/candidate%3Aopenlibrary%3A1`));
    render.mockRejectedValueOnce(fsError());
    clean(await request(app).get(`${base}/designed-preview?title=a`));
  });


  it('does not cache a search in which every provider failed', async () => {
    search.mockImplementationOnce(async (_title, _author, onAllFailed) => {
      await Promise.resolve();
      onAllFailed?.();
      return [];
    });
    await request(app).get(`${base}/candidates?title=Down&author=A`);
    await request(app).get(`${base}/candidates?title=Down&author=A`);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('caches a genuine empty result', async () => {
    search.mockResolvedValueOnce([]);
    await request(app).get(`${base}/candidates?title=Nothing&author=A`);
    await request(app).get(`${base}/candidates?title=Nothing&author=A`);
    expect(search).toHaveBeenCalledTimes(1);
  });
});
