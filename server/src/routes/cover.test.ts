/* Integration test for /api/books/:bookId/cover{,/candidates}.

   Asserts that:
     1. GET /candidates wires the book's title+author into searchCovers
        and returns the candidate list as JSON.
     2. POST writes <bookDir>/.audiobook/cover.jpg, patches state.json
        with `coverImage`, and returns the public URL.
     3. GET serves the cached bytes with the JPEG content-type and
        falls back to 404 when no cover is cached.
     4. DELETE removes the file + clears state.json `coverImage`.
     5. All four endpoints 404 on an unknown bookId.

   Tempdir workspace + deferred module imports so paths.ts picks up
   WORKSPACE_DIR; OpenLibrary network is mocked at global.fetch. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { failOpen, failRead } from '../test-utils/fail-open.js';

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Cover Test Book';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
const fetchMock = vi.fn();

beforeAll(async () => {
  const sharp = (await import('sharp')).default;
  SAMPLE_JPEG = new Uint8Array(
    await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer(),
  );
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cover-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [{ coverRouter }, { makeBookId }] = await Promise.all([
    import('./cover.js'),
    import('../workspace/paths.js'),
  ]);
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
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
      castConfirmed: false,
      chapters: [{ id: 1, title: 'Chapter 1', slug: '01-chapter-one' }],
      coverGradient: ['#000000', '#ffffff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', coverRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function imageResponse(bytes: Uint8Array): Response {
  return new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
}

/* #3640 / #3535: the cover download now re-encodes every fetched body, so the
   download fixture must be a real decodable image — the old 11-byte JFIF
   header stub was never decodable. Generated in beforeAll (sharp is async). */
let SAMPLE_JPEG: Uint8Array;

const statePath = () => join(bookDir, '.audiobook', 'state.json');
const coverPath = () => join(bookDir, '.audiobook', 'cover.jpg');
const readState = () => JSON.parse(readFileSync(statePath(), 'utf8'));
const patchState = (patch: Record<string, unknown>) =>
  writeFileSync(statePath(), JSON.stringify({ ...readState(), ...patch }));

/* DELETE falls back to the designed cover; a failing renderer is how a test gets
   a book with no cover at all. */
async function removeToGradient() {
  const designed = await import('../cover/designed.js');
  const { DesignedCoverError } = await import('../cover/fonts.js');
  const spy = vi
    .spyOn(designed, 'renderDesignedCover')
    .mockRejectedValue(new DesignedCoverError('font', 'latin'));
  const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const res = await request(app).delete(`/api/books/${bookId}/cover`);
  spy.mockRestore();
  quiet.mockRestore();
  return res;
}

async function expectDesignedFile() {
  const sharp = (await import('sharp')).default;
  const meta = await sharp(readFileSync(coverPath())).metadata();
  expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1600, 1600]);
}

describe('cover router — happy path', () => {
  it('GET /candidates aggregates sources and returns composite-id candidates', async () => {
    // Only OpenLibrary returns docs here; apple + google resolve empty.
    fetchMock.mockImplementation((url: string) => {
      if (url.includes('openlibrary.org')) {
        return Promise.resolve(jsonResponse({ docs: [{ cover_i: 111 }, { cover_i: 222 }] }));
      }
      if (url.includes('itunes.apple.com')) return Promise.resolve(jsonResponse({ results: [] }));
      return Promise.resolve(jsonResponse({ items: [] })); // google
    });

    const res = await request(app).get(`/api/books/${bookId}/cover/candidates`);
    expect(res.status).toBe(200);
    expect(res.body.candidates).toHaveLength(2);
    expect(res.body.candidates[0].id).toBe('openlibrary:111');
    expect(res.body.candidates[0].source).toBe('openlibrary');
    expect(res.body.candidates[0].coverUrl).toContain('covers.openlibrary.org/b/id/111-L.jpg');

    const olCall = fetchMock.mock.calls.find(([u]) => String(u).includes('openlibrary.org/search'));
    const parsed = new URL(olCall![0] as string);
    expect(parsed.searchParams.get('q')).toBe(`${TITLE} ${AUTHOR}`);
    expect(parsed.searchParams.get('title')).toBeNull();
  });

  it('POST downloads the picked candidate, writes cover.jpg, patches state.json, returns the public URL', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ docs: [{ cover_i: 555 }] })) // re-locate (openlibrary only)
      .mockResolvedValueOnce(imageResponse(SAMPLE_JPEG)); // download

    const res = await request(app)
      .post(`/api/books/${bookId}/cover`)
      .set('Content-Type', 'application/json')
      .send({ candidateId: 'openlibrary:555' });
    expect(res.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(Number.isInteger(saved.coverImage.version)).toBe(true);
    expect(res.body.coverImageUrl).toBe(
      `/api/books/${bookId}/cover?v=${saved.coverImage.version}`,
    );

    const onDisk = join(bookDir, '.audiobook', 'cover.jpg');
    expect(existsSync(onDisk)).toBe(true);
    /* #3640 / #3535: the body is re-encoded before it lands, so assert a
       clean decodable JPEG (SOI + sharp metadata) instead of verbatim bytes —
       a sharp-written JPEG at the same quality may round-trip byte-identically
       (#3642), so verbatim equality pins nothing either way. */
    const written = readFileSync(onDisk);
    expect([...written.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const sharp = (await import('sharp')).default;
    const meta = await sharp(written).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(8);
    expect(meta.height).toBe(8);

    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(state.coverImage.candidateId).toBe('openlibrary:555');
    expect(state.coverImage.source).toBe('openlibrary');
    expect(state.coverImage.originalUrl).toBe('https://covers.openlibrary.org/b/id/555-L.jpg');
  });

  it('GET /cover streams the cached bytes with the JPEG content-type', async () => {
    const res = await request(app).get(`/api/books/${bookId}/cover`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/jpeg');
    expect(res.headers['cache-control']).toContain('max-age=3600');
    /* #3640 / #3535: the cached file is the re-encoded cover written by the
       POST test above — compare against the file on disk, not the raw fixture. */
    const onDisk = readFileSync(join(bookDir, '.audiobook', 'cover.jpg'));
    expect(Array.from(res.body)).toEqual(Array.from(onDisk));
    expect(onDisk[0]).toBe(0xff);
    expect(onDisk[1]).toBe(0xd8);
  });

  it('DELETE with a renderer failure removes the file, clears coverImage and returns null', async () => {
    const res = await removeToGradient();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ coverImageUrl: null });

    expect(existsSync(coverPath())).toBe(false);

    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(state.coverImage).toBeUndefined();
  });

  it('GET /cover after DELETE returns 404 with a JSON error', async () => {
    const res = await request(app).get(`/api/books/${bookId}/cover`);
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/no cover/i);
  });
});

describe('cover router — error paths', () => {
  it('POST 400s when candidateId is missing', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cover`)
      .set('Content-Type', 'application/json')
      .send({});
    expect(res.status).toBe(400);
  });

  it('POST 404s when the candidate id is no longer in the live result set', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ docs: [{ cover_i: 999 }] }));
    const res = await request(app)
      .post(`/api/books/${bookId}/cover`)
      .set('Content-Type', 'application/json')
      .send({ candidateId: 'openlibrary:doesnotexist' });
    expect(res.status).toBe(404);
  });

  it('POST 502s when the re-locate search throws CoverSourceError', async () => {
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 503 }));
    const res = await request(app)
      .post(`/api/books/${bookId}/cover`)
      .set('Content-Type', 'application/json')
      .send({ candidateId: 'openlibrary:111' });
    expect(res.status).toBe(502);
    expect(res.body.kind).toBe('http');
  });

  it('every endpoint returns 404 for an unknown bookId', async () => {
    const stranger = 'no-such-book__nowhere__nope';
    const r1 = await request(app).get(`/api/books/${stranger}/cover/candidates`);
    const r2 = await request(app)
      .post(`/api/books/${stranger}/cover`)
      .send({ candidateId: 'openlibrary:1' });
    const r3 = await request(app).get(`/api/books/${stranger}/cover`);
    const r4 = await request(app).delete(`/api/books/${stranger}/cover`);
    expect(r1.status).toBe(404);
    expect(r2.status).toBe(404);
    expect(r3.status).toBe(404);
    expect(r4.status).toBe(404);
    const r5 = await request(app).post(`/api/books/${stranger}/cover/designed`);
    const r6 = await request(app).get(`/api/books/${stranger}/cover/meta`);
    expect([r5.status, r6.status]).toEqual([404, 404]);
  });
});

/* ---------- Plan 40 — upload + framing endpoints ---------- */

describe('POST /:bookId/cover/upload (plan 40)', () => {
  it('accepts a JPEG upload, stores a re-encoded cover.jpg, patches state with source=local', async () => {
    // Build a small valid JPEG via sharp so the bytes pass validateUpload.
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg({ quality: 100, progressive: true })
      .toBuffer();

    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', jpeg, { filename: 'mine.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(200);
    const saved = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(Number.isInteger(saved.coverImage.version)).toBe(true);
    expect(res.body.coverImageUrl).toBe(
      `/api/books/${bookId}/cover?v=${saved.coverImage.version}`,
    );
    expect(res.body.originalFilename).toBe('mine.jpg');

    const onDisk = join(bookDir, '.audiobook', 'cover.jpg');
    expect(existsSync(onDisk)).toBe(true);
    /* #3642 / #3535: the route re-encodes every upload. The fixture is a
       quality-100 progressive JPEG, so only a real re-encode yields a
       baseline file that differs from the input. */
    const written = readFileSync(onDisk);
    expect(Buffer.compare(written, jpeg)).not.toBe(0);
    expect((await sharp(written).metadata()).isProgressive).toBe(false);
    expect([...written.subarray(written.length - 2)]).toEqual([0xff, 0xd9]);
    const meta = await sharp(written).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(8);
    expect(meta.height).toBe(8);

    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(state.coverImage.source).toBe('local');
    expect(state.coverImage.originalFilename).toBe('mine.jpg');
    expect(state.coverImage.openLibraryId).toBeUndefined();
  });

  it('transcodes a PNG upload to JPEG on disk', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 80, g: 30, b: 200, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', png, { filename: 'mine.png', contentType: 'image/png' });

    expect(res.status).toBe(200);
    const written = readFileSync(join(bookDir, '.audiobook', 'cover.jpg'));
    // JPEG SOI marker, never PNG signature.
    expect(written[0]).toBe(0xff);
    expect(written[1]).toBe(0xd8);
  });

  it('415s on an unsupported MIME (image/gif)', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', Buffer.from('GIF89a fake'), { filename: 'x.gif', contentType: 'image/gif' });
    expect(res.status).toBe(415);
    expect(res.body.kind).toBe('invalid_mime');
  });

  it('415s on a real PNG and a real JPEG labelled image/gif', async () => {
    const sharp = (await import('sharp')).default;
    const create = { width: 4, height: 4, channels: 3 as const, background: '#336699' };
    for (const bytes of [
      await sharp({ create }).png().toBuffer(),
      await sharp({ create }).jpeg().toBuffer(),
    ]) {
      const res = await request(app)
        .post(`/api/books/${bookId}/cover/upload`)
        .attach('image', bytes, { filename: 'x.gif', contentType: 'image/gif' });
      expect(res.status).toBe(415);
      expect(res.body.kind).toBe('invalid_mime');
    }
  });

  it('415s on a real PNG and a real JPEG with an empty content type', async () => {
    const sharp = (await import('sharp')).default;
    const create = { width: 4, height: 4, channels: 3 as const, background: '#336699' };
    for (const bytes of [
      await sharp({ create }).png().toBuffer(),
      await sharp({ create }).jpeg().toBuffer(),
    ]) {
      const res = await request(app)
        .post(`/api/books/${bookId}/cover/upload`)
        .attach('image', bytes, { filename: 'cover', contentType: '' });
      expect(res.status).toBe(415);
      expect(res.body.kind).toBe('invalid_mime');
    }
  });

  // cover.jpg is shared across this describe's tests, so compare bytes rather than existence.
  const coverOnDisk = () => {
    const p = join(bookDir, '.audiobook', 'cover.jpg');
    return existsSync(p) ? readFileSync(p) : null;
  };

  /* #3533: the declared Content-Type is client-controlled; magic bytes decide. */
  it('415s on SVG bytes labelled image/png and writes nothing', async () => {
    const before = coverOnDisk();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>');
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', svg, { filename: 'x.png', contentType: 'image/png' });
    expect(res.status).toBe(415);
    expect(res.body.kind).toBe('invalid_mime');
    expect(coverOnDisk()).toEqual(before);
  });

  it('415s on HTML bytes labelled image/jpeg and writes nothing', async () => {
    const before = coverOnDisk();
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', Buffer.from('<html><script>1</script></html>'), {
        filename: 'x.jpg',
        contentType: 'image/jpeg',
      });
    expect(res.status).toBe(415);
    expect(res.body.kind).toBe('invalid_mime');
    expect(coverOnDisk()).toEqual(before);
  });

  it('accepts a real JPEG labelled image/png and stores a re-encoded JPEG', async () => {
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer();
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', jpeg, { filename: 'x.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    /* #3642 / #3535: bytes decide the branch, and every branch re-encodes. */
    const written = coverOnDisk()!;
    expect(Buffer.compare(written, jpeg)).not.toBe(0);
    expect([...written.subarray(written.length - 2)]).toEqual([0xff, 0xd9]);
  });

  it('accepts a real PNG labelled image/jpeg and stores a JPEG', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', png, { filename: 'x.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(200);
    const written = coverOnDisk()!;
    expect(written[0]).toBe(0xff);
    expect(written[1]).toBe(0xd8);
  });

  it('200s on a real JPEG missing only its end-of-image marker and stores a whole re-encoded JPEG', async () => {
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();
    const cut = jpeg.subarray(0, jpeg.length - 2);
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', cut, { filename: 'x.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(200);
    /* The damaged JPEG is tolerated and re-encoded whole (#3642 / #3535). */
    const written = coverOnDisk()!;
    expect([...written.subarray(written.length - 2)]).toEqual([0xff, 0xd9]);
  });

  it('502s on JPEG-signature bytes that do not decode and writes nothing', async () => {
    const before = coverOnDisk();
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('<html>')]), {
        filename: 'x.jpg',
        contentType: 'image/jpeg',
      });
    expect(res.status).toBe(502);
    expect(res.body.kind).toBe('transcode_failed');
    expect(coverOnDisk()).toEqual(before);
  });

  /* Plan 105 — multer 2.x MulterError paths. multer 2.x preserves the
     1.x `.code` strings (LIMIT_FILE_SIZE / LIMIT_UNEXPECTED_FILE) and
     still raises a `multer.MulterError` instance, which the route's
     middleware now gates on via `instanceof` before branching. These
     two cases pin that the upgraded error semantics still surface as
     413 (oversize) and 400 (unexpected field). */
  it('413s with kind="oversize" when the upload exceeds the fileSize limit (LIMIT_FILE_SIZE)', async () => {
    // MAX_UPLOAD_BYTES is 10 MiB — a 10.5 MiB buffer trips multer's
    // fileSize limit before validateUpload ever runs.
    const tooBig = Buffer.alloc(11 * 1024 * 1024, 0x41);
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', tooBig, { filename: 'huge.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(413);
    expect(res.body.kind).toBe('oversize');
    expect(res.body.error).toMatch(/under/i);
  });

  it('400s with kind="unexpected_field" when the file rides an unexpected field name (LIMIT_UNEXPECTED_FILE)', async () => {
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer();
    // The route configures upload.single('image'); attaching under
    // 'wrongField' makes multer raise LIMIT_UNEXPECTED_FILE.
    const res = await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('wrongField', jpeg, { filename: 'mine.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body.kind).toBe('unexpected_field');
  });

  it('400s when the multipart body has no image field', async () => {
    const res = await request(app).post(`/api/books/${bookId}/cover/upload`).send();
    expect(res.status).toBe(400);
  });

  it('404s on an unknown bookId', async () => {
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer();
    const res = await request(app)
      .post('/api/books/no-such-book__nowhere__nope/cover/upload')
      .attach('image', jpeg, { filename: 'x.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(404);
  });
});

describe('PATCH /:bookId/cover/framing (plan 40)', () => {
  beforeEach(async () => {
    // Seed a cover so framing has something to attach to. Resets prior test state.
    const sharp = (await import('sharp')).default;
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toBuffer();
    await request(app)
      .post(`/api/books/${bookId}/cover/upload`)
      .attach('image', jpeg, { filename: 'seed.jpg', contentType: 'image/jpeg' });
  });

  it('persists framing on a book that has a cover', async () => {
    const res = await request(app)
      .patch(`/api/books/${bookId}/cover/framing`)
      .set('Content-Type', 'application/json')
      .send({ offsetX: 30, offsetY: -25, zoom: 1.4 });
    expect(res.status).toBe(204);

    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(state.coverImage.framing).toEqual({ offsetX: 30, offsetY: -25, zoom: 1.4 });
  });

  it('clamps out-of-range values server-side', async () => {
    await request(app)
      .patch(`/api/books/${bookId}/cover/framing`)
      .set('Content-Type', 'application/json')
      .send({ offsetX: 500, offsetY: -500, zoom: 99 });

    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(state.coverImage.framing).toEqual({ offsetX: 100, offsetY: -100, zoom: 3 });
  });

  it('400s when offsetX/offsetY/zoom are missing or non-numeric', async () => {
    const r1 = await request(app)
      .patch(`/api/books/${bookId}/cover/framing`)
      .set('Content-Type', 'application/json')
      .send({});
    expect(r1.status).toBe(400);

    const r2 = await request(app)
      .patch(`/api/books/${bookId}/cover/framing`)
      .set('Content-Type', 'application/json')
      .send({ offsetX: 'left', offsetY: 0, zoom: 1 });
    expect(r2.status).toBe(400);
  });

  it('404s when the book has no cover pinned', async () => {
    await removeToGradient();
    const res = await request(app)
      .patch(`/api/books/${bookId}/cover/framing`)
      .set('Content-Type', 'application/json')
      .send({ offsetX: 0, offsetY: 0, zoom: 1 });
    expect(res.status).toBe(404);
  });

  it('404s on an unknown bookId', async () => {
    const res = await request(app)
      .patch('/api/books/no-such-book__nowhere__nope/cover/framing')
      .set('Content-Type', 'application/json')
      .send({ offsetX: 0, offsetY: 0, zoom: 1 });
    expect(res.status).toBe(404);
  });
});

/* #3702 / #4508 -- the cover 502 bodies wrap the error's message in the fs seam, but a
   CoverSourceError / CoverDownloadError / UploadError is built with a fixed sentence and
   no `code`/`syscall`, so the seam never curates it: the wrap is inert by construction.
   Pin that a real source failure's message reaches the client unchanged. */
describe('cover router -- a real CoverSourceError reaches the client unchanged (#4508)', () => {
  it('POST 502 body is the source error message', async () => {
    const { CoverSourceError } = await import('../cover/sources/types.js');
    const search = await import('../cover/search.js');
    const spy = vi
      .spyOn(search, 'findCandidateById')
      .mockRejectedValue(new CoverSourceError('openlibrary', 'http', 'openlibrary search returned HTTP 503.'));
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const quietErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .post(`/api/books/${bookId}/cover`)
      .set('Content-Type', 'application/json')
      .send({ candidateId: 'openlibrary:111' });
    spy.mockRestore();
    quiet.mockRestore();
    quietErr.mockRestore();
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('openlibrary search returned HTTP 503.');
    expect(res.body.kind).toBe('http');
  });

  it('GET /cover logs a real sendFile failure at error level but not a client abort (#5669)', async () => {
    const coverPath = join(bookDir, '.audiobook', 'cover.jpg');
    writeFileSync(coverPath, SAMPLE_JPEG);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sf = vi.spyOn(express.response, 'sendFile');
    sf.mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
      cb?.(Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' }));
      if (!this.writableEnded) this.end();
    } as never);
    await request(app).get(`/api/books/${bookId}/cover`);
    expect(errSpy).not.toHaveBeenCalled();

    sf.mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
      cb?.(new Error('disk exploded'));
    } as never);
    const res = await request(app).get(`/api/books/${bookId}/cover`);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Failed to send cover.');
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('[cover] sendFile failed for');
    vi.restoreAllMocks();
    rmSync(coverPath, { force: true });
  });
});

describe('GET /cover when cover.jpg cannot be opened (#6918)', () => {
  it('answers a complete 500 that is JSON, not cached as the cover, without the path', async () => {
    const coverPath = join(bookDir, '.audiobook', 'cover.jpg');
    writeFileSync(coverPath, SAMPLE_JPEG);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failOpen(coverPath);
    try {
      const res = await request(app).get(`/api/books/${bookId}/cover`);
      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.headers['cache-control']).toBeUndefined();
      expect(res.body).toEqual({ error: 'Files could not be read or written right now. Try again.' });
    } finally {
      vi.restoreAllMocks();
      rmSync(coverPath, { force: true });
    }
  });
});

describe('GET /cover send failures (#6918)', () => {
  const coverPath = () => join(bookDir, '.audiobook', 'cover.jpg');
  beforeEach(() => {
    writeFileSync(coverPath(), SAMPLE_JPEG);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(coverPath(), { force: true });
  });

  it('a deleted file answers 404 "not found"', async () => {
    failOpen(coverPath(), 'ENOENT');
    const res = await request(app).get(`/api/books/${bookId}/cover`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'No cover cached for this book.' });
  });

  it('a Range past the end answers 416 with the file size', async () => {
    const res = await request(app)
      .get(`/api/books/${bookId}/cover`)
      .set('Range', 'bytes=99999999-');
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toMatch(/^bytes \*\/\d+$/);
  });

  it('a read that fails part-way closes the connection', async () => {
    failRead(coverPath());
    await expect(
      request(app).get(`/api/books/${bookId}/cover`).timeout(5000),
    ).rejects.toThrow(/aborted/);
  });
});

/* #4013 (plan 302 Task 7) -- the designed cover on demand, as Remove's fallback,
   and the cover meta read. */
describe('designed cover and cover meta (#4013)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /cover/designed writes the designed cover and returns its versioned URL', async () => {
    await removeToGradient();
    const res = await request(app).post(`/api/books/${bookId}/cover/designed`);
    expect(res.status).toBe(200);
    const saved = readState().coverImage;
    expect(saved.source).toBe('designed');
    expect(res.body).toEqual({ coverImageUrl: `/api/books/${bookId}/cover?v=${saved.version}` });
    await expectDesignedFile();
  });

  it('POST /cover/designed re-renders under the lock when the fields changed since the first render', async () => {
    const designed = await import('../cover/designed.js');
    const real = designed.renderDesignedCover;
    const spy = vi.spyOn(designed, 'renderDesignedCover').mockImplementationOnce(async (input) => {
      const bytes = await real(input);
      patchState({ title: 'Renamed Meanwhile' });
      return bytes;
    });
    const res = await request(app).post(`/api/books/${bookId}/cover/designed`);
    patchState({ title: TITLE });
    expect(res.status).toBe(200);
    expect(spy.mock.calls.map(([input]) => input.title)).toEqual([TITLE, 'Renamed Meanwhile']);
  });

  it.each([
    ['font', { error: 'designed_unavailable', code: 'designed_unavailable' }],
    ['fonts-pending', { error: 'cover_fonts_pending', code: 'cover_fonts_pending', script: 'cjk-sc' }],
  ] as const)('POST /cover/designed answers 422 on a %s failure and keeps the cover', async (kind, body) => {
    const { DesignedCoverError } = await import('../cover/fonts.js');
    const designed = await import('../cover/designed.js');
    await request(app).post(`/api/books/${bookId}/cover/designed`);
    const before = readFileSync(coverPath());
    vi.spyOn(designed, 'renderDesignedCover').mockRejectedValue(
      new DesignedCoverError(kind, kind === 'fonts-pending' ? 'cjk-sc' : 'latin'),
    );
    const res = await request(app).post(`/api/books/${bookId}/cover/designed`);
    expect(res.status).toBe(422);
    expect(res.body).toEqual(body);
    expect(readFileSync(coverPath())).toEqual(before);
  });

  it('DELETE replaces the cover with the designed one and returns its URL', async () => {
    writeFileSync(coverPath(), SAMPLE_JPEG);
    patchState({ coverImage: { source: 'local', version: 1 } });
    const designed = await import('../cover/designed.js');
    const spy = vi.spyOn(designed, 'renderDesignedCover');

    const res = await request(app).delete(`/api/books/${bookId}/cover`);

    expect(res.status).toBe(200);
    const saved = readState().coverImage;
    expect(saved.source).toBe('designed');
    expect(res.body).toEqual({ coverImageUrl: `/api/books/${bookId}/cover?v=${saved.version}` });
    await expectDesignedFile();
    /* The book is standalone: the `Standalones` folder name is never drawn. */
    expect(spy.mock.calls[0][0].series).toBeNull();
  });

  it('GET /cover/meta returns the source and the versioned URL', async () => {
    await request(app).delete(`/api/books/${bookId}/cover`);
    const res = await request(app).get(`/api/books/${bookId}/cover/meta`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      coverImageUrl: `/api/books/${bookId}/cover?v=${readState().coverImage.version}`,
      source: 'designed',
      searching: false,
    });
  });

  it('GET /cover/meta reads a legacy OpenLibrary record as openlibrary', async () => {
    writeFileSync(coverPath(), SAMPLE_JPEG);
    patchState({ coverImage: { openLibraryId: '1', version: 7 } });
    const res = await request(app).get(`/api/books/${bookId}/cover/meta`);
    expect(res.body.source).toBe('openlibrary');
  });

  it('GET /cover/meta answers nulls for a coverless book', async () => {
    await removeToGradient();
    const res = await request(app).get(`/api/books/${bookId}/cover/meta`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ coverImageUrl: null, source: null, searching: false });
  });

  it('GET /cover/meta reports searching while a background fetch is in flight', async () => {
    await removeToGradient();
    const search = await import('../cover/search.js');
    const { backgroundFetchCover } = await import('../cover/store.js');
    let finish!: () => void;
    vi.spyOn(search, 'firstAvailableCover').mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve(null);
      }),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetching = backgroundFetchCover(bookDir, TITLE, AUTHOR, bookId);

    const during = await request(app).get(`/api/books/${bookId}/cover/meta`);
    finish();
    await fetching;
    const after = await request(app).get(`/api/books/${bookId}/cover/meta`);

    expect(during.body).toEqual({ coverImageUrl: null, source: null, searching: true });
    expect(after.body.searching).toBe(false);
  });
});
