/* Integration tests for the chapter-audio router. Set WORKSPACE_DIR to a
   tempdir before importing the modules (paths.ts reads it at load time),
   scaffold a synthetic book layout, then drive the router with supertest.

   Post-plan-39: MP3 is the only chapter audio format. The legacy `.wav`
   fallback narrative has been retired; the `audio.wav` route is no longer
   registered and a legacy `.wav` on disk is invisible to the locator. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { failOpen, failRead } from '../test-utils/fail-open.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/* #3400: one-shot gate so a test can park the live take's unlink mid-restore. */
const { unlinkGate } = vi.hoisted(() => ({
  unlinkGate: {
    match: null as null | ((p: string) => boolean),
    entered: null as null | (() => void),
    release: null as null | Promise<void>,
  },
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    unlink: async (p: Parameters<typeof real.unlink>[0]) => {
      if (unlinkGate.match?.(String(p))) {
        const { entered, release } = unlinkGate;
        unlinkGate.match = null;
        entered?.();
        await release;
      }
      return real.unlink(p);
    },
  };
});

vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return { ...real, withKeyLock: vi.fn(real.withKeyLock) };
});
vi.mock('../workspace/revisions-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/revisions-store.js')>();
  return { ...real, hasPendingForChapter: vi.fn(real.hasPendingForChapter) };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Bonus Story';
const SLUG = 'chapter-one';

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let app: Express;
let bookId: string;
/* Bound once beside the router: a later `vi.resetModules()` would hand a fresh
   import its own, empty job registry. */
let runBookJob: typeof import('../workspace/book-jobs.js').runBookJob;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-chapter-audio-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  // Defer module load so paths.ts picks up WORKSPACE_DIR. Importing the
  // router after env is set guarantees the workspace root resolves into
  // our tempdir rather than the repo's default.
  /* Sequential, not `Promise.all` — this file carries hoisted async-factory
     `vi.mock`s, which a `Promise.all` of dynamic imports races (#2083). */
  const { chapterAudioRouter } = await import('./chapter-audio.js');
  const { makeBookId } = await import('../workspace/paths.js');
  runBookJob = (await import('../workspace/book-jobs.js')).runBookJob;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  mkdirSync(audioRoot, { recursive: true });

  /* Minimal .audiobook/state.json so findBookByBookId resolves. The scan
     code derives the bookId from the slugged Author/Series/Title triple,
     so we don't even need to set it explicitly — but writing it keeps the
     fixture self-documenting. */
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
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  // The manuscript file existence flips status away from 'orphaned' in
  // scan.ts; we don't gate on status here, but write one for completeness.
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

  /* Segments JSON powers the JSON endpoint's metadata response. */
  writeChapterSegments(DEFAULT_SEGMENTS);

  app = express();
  app.use('/api/books', chapterAudioRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

function writeMp3(bytes = 4096) {
  /* A valid-looking MPEG-2 Layer III mono frame header (0xFFF3 ... mono).
     We don't need it to *play* — sendFile only cares about bytes on disk
     and the Content-Type — but using something MP3-shaped catches drift. */
  const buf = Buffer.alloc(bytes, 0);
  buf[0] = 0xff;
  buf[1] = 0xf3;
  buf[2] = 0x40;
  buf[3] = 0xc0;
  writeFileSync(join(audioRoot, `${SLUG}.mp3`), buf);
}

function rmIfExists(name: string) {
  try {
    rmSync(join(audioRoot, name));
  } catch {
    /* ignore */
  }
}

function resetAudio() {
  rmIfExists(`${SLUG}.mp3`);
  rmIfExists(`${SLUG}.m4a`);
  rmIfExists(`${SLUG}.ogg`);
  rmIfExists(`${SLUG}.wav`);
  rmIfExists(`${SLUG}.previous.mp3`);
  rmIfExists(`${SLUG}.previous.m4a`);
  rmIfExists(`${SLUG}.previous.ogg`);
  rmIfExists(`${SLUG}.previous.segments.json`);
  rmIfExists(`${SLUG}.peaks.json`);
  rmIfExists(`${SLUG}.previous.peaks.json`);
  rmIfExists(`${SLUG}.lufs.json`);
  rmIfExists(`${SLUG}.previous.lufs.json`);
}

/** Drop a plan-71 sibling `<slug>.lufs.json` next to the MP3 with a
 *  realistic two-pass payload so the meta endpoint can be pinned to
 *  read it back verbatim. */
function writeLufs(
  slug = SLUG,
  payload: {
    i: number;
    lra: number;
    tp: number;
    target: number;
    twoPass: boolean;
    measuredAt?: string;
  } = {
    i: -16.02,
    lra: 8.4,
    tp: -2.1,
    target: -16,
    twoPass: true,
  },
) {
  writeFileSync(
    join(audioRoot, `${slug}.lufs.json`),
    JSON.stringify({
      i: payload.i,
      lra: payload.lra,
      tp: payload.tp,
      target: payload.target,
      twoPass: payload.twoPass,
      measuredAt: payload.measuredAt ?? '2026-05-20T12:00:00.000Z',
    }),
  );
}

/** Drop a plan-56 sibling `<slug>.peaks.json` next to the MP3 with a
 *  deterministic ramp so assertions can pin both presence AND content
 *  flow-through. */
function writePeaks(slug = SLUG, count = 240) {
  const peaks = Array.from({ length: count }, (_, i) => i / Math.max(1, count - 1));
  writeFileSync(join(audioRoot, `${slug}.peaks.json`), JSON.stringify({ peaks }));
}

function writePreviousMp3(bytes = 4096) {
  /* Distinguishable from writeMp3 — fill with 0x42 so byte comparisons in
     the restore test can prove the previous bytes really replaced the live
     bytes (vs. just touching the file). */
  const buf = Buffer.alloc(bytes, 0x42);
  buf[0] = 0xff;
  buf[1] = 0xf3;
  buf[2] = 0x40;
  buf[3] = 0xc0;
  writeFileSync(join(audioRoot, `${SLUG}.previous.mp3`), buf);
}

function writePreviousSegments() {
  writeFileSync(
    join(audioRoot, `${SLUG}.previous.segments.json`),
    JSON.stringify({
      bookId,
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      durationSec: 11.0,
      sampleRate: 24_000,
      modelKey: 'xtts_v2',
      synthesizedAt: new Date().toISOString(),
      segments: [
        { groupIndex: 0, characterId: 'marlow', sentenceIds: [101], startSec: 0, endSec: 11 },
      ],
    }),
  );
}

/* Default two-segment payload the bulk of this suite asserts against.
   Hoisted so fs-10's title-led cases can swap the file and restore it. */
const DEFAULT_SEGMENTS = [
  { groupIndex: 0, characterId: 'marlow', sentenceIds: [101, 102], startSec: 0, endSec: 6.2 },
  { groupIndex: 1, characterId: 'oduvan', sentenceIds: [103], startSec: 6.2, endSec: 12.5 },
];

function writeChapterSegments(segments: unknown[], name = `${SLUG}.segments.json`) {
  writeFileSync(
    join(audioRoot, name),
    JSON.stringify({
      bookId,
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      durationSec: 12.5,
      sampleRate: 24_000,
      modelKey: 'xtts_v2',
      synthesizedAt: new Date().toISOString(),
      segments,
    }),
  );
}

describe('chapter-audio router', () => {
  describe.each(['mp3', 'm4a', 'ogg'] as const)('R4: live meta for a .%s book (#4331)', (ext) => {
    beforeAll(() => {
      resetAudio();
      writeFileSync(join(audioRoot, `${SLUG}.${ext}`), Buffer.alloc(64, 1));
    });
    afterAll(() => resetAudio());

    it('returns the same url suffix and the live segments', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
      expect(res.status).toBe(200);
      expect(res.body.url).toBe(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio.${ext}`);
      expect(res.body.segments).toHaveLength(2);
    });
  });

  describe('mp3 chapter', () => {
    beforeAll(() => {
      resetAudio();
      writeMp3();
    });

    it('JSON metadata points at .mp3 URL', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
      expect(res.status).toBe(200);
      expect(res.body.url).toBe(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio.mp3`);
      expect(res.body.durationSec).toBe(12.5);
      expect(res.body.sampleRate).toBe(24_000);
      expect(res.body.segments).toHaveLength(2);
    });

    it('GET audio.mp3 returns 200 with audio/mpeg', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/audio\/mpeg/);
      expect(res.headers['accept-ranges']).toBe('bytes');
    });

    it('GET audio.wav returns 404 (route not registered post-purge)', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.wav`);
      expect(res.status).toBe(404);
    });

    it('Range request on audio.mp3 returns 206 partial content', async () => {
      const res = await request(app)
        .get(`/api/books/${bookId}/chapters/1/audio.mp3`)
        .set('Range', 'bytes=0-1023');
      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toMatch(/^bytes 0-1023\//);
    });
  });

  describe('no audio file', () => {
    beforeAll(() => {
      resetAudio();
    });

    it('JSON metadata 404s', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
      expect(res.status).toBe(404);
    });

    it('audio.mp3 404s', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`);
      expect(res.status).toBe(404);
    });

    it('audio.wav 404s (route not registered)', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.wav`);
      expect(res.status).toBe(404);
    });
  });

  describe('legacy .wav on disk is invisible', () => {
    /* Post-plan-39: a stray `.wav` left over from before the format
       switch must NOT shadow an absent `.mp3`. The locator probes only
       `.mp3`, so the JSON endpoint should 404. */
    beforeAll(() => {
      resetAudio();
      const data = Buffer.alloc(64, 0);
      const hdr = Buffer.alloc(44);
      hdr.write('RIFF', 0, 'ascii');
      hdr.writeUInt32LE(36 + data.length, 4);
      hdr.write('WAVE', 8, 'ascii');
      writeFileSync(join(audioRoot, `${SLUG}.wav`), Buffer.concat([hdr, data]));
    });

    it('JSON metadata still 404s with only a .wav on disk', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
      expect(res.status).toBe(404);
    });

    it('audio.wav route still 404s (route not registered)', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.wav`);
      expect(res.status).toBe(404);
    });
  });

  describe('unknown ids', () => {
    beforeAll(() => {
      resetAudio();
      writeMp3();
    });

    it('unknown bookId → 404', async () => {
      const res = await request(app).get('/api/books/does-not-exist__x__y/chapters/1/audio');
      expect(res.status).toBe(404);
    });

    it('non-integer chapterId → 404', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/not-a-number/audio`);
      expect(res.status).toBe(404);
    });

    it('unknown chapterId → 404', async () => {
      const res = await request(app).get(`/api/books/${bookId}/chapters/999/audio`);
      expect(res.status).toBe(404);
    });
  });

  describe('peaks sibling (plan 56)', () => {
    describe('when sibling .peaks.json is present', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
        writePeaks();
      });

      it('meta endpoint returns the peaks array from disk', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body.peaks)).toBe(true);
        expect(res.body.peaks).toHaveLength(240);
        /* Verify it's the content we wrote, not the legacy `[]` fallback —
           ramp values match the writePeaks fixture above. */
        expect(res.body.peaks[0]).toBeCloseTo(0, 6);
        expect(res.body.peaks[239]).toBeCloseTo(1, 6);
      });
    });

    describe('when sibling .peaks.json is missing (legacy chapter)', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
      });

      it('meta endpoint returns peaks: [] (graceful pre-plan-56 contract)', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        expect(res.status).toBe(200);
        expect(res.body.peaks).toEqual([]);
      });
    });

    describe('when sibling .peaks.json is malformed', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
        writeFileSync(join(audioRoot, `${SLUG}.peaks.json`), '{ this is not json');
      });

      it('meta endpoint absorbs the parse error and returns peaks: []', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        /* Critical: the route must NOT 500 on a corrupt peaks file —
           that would take the whole Listen view down for a visualization
           aid. The fallback path matches the legacy contract. */
        expect(res.status).toBe(200);
        expect(res.body.peaks).toEqual([]);
      });
    });
  });

  describe('loudness sidecar (plan 77 consumer of plan 71 writer)', () => {
    describe('when sibling .lufs.json is present (two-pass)', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
        writeLufs();
      });

      it('meta endpoint surfaces the lufs payload verbatim', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        expect(res.status).toBe(200);
        expect(res.body.lufs).toEqual({
          i: -16.02,
          lra: 8.4,
          tp: -2.1,
          target: -16,
          twoPass: true,
          measuredAt: '2026-05-20T12:00:00.000Z',
        });
      });
    });

    describe('when sibling .lufs.json is present (single-pass)', () => {
      /* Single-pass values are the nominal target restated, not a real
         post-filter measurement — the wire payload still carries them
         (the gate is `twoPass === true` on the consumer side, not on
         the route). */
      beforeAll(() => {
        resetAudio();
        writeMp3();
        writeLufs(SLUG, {
          i: -16,
          lra: 11,
          tp: -1.5,
          target: -16,
          twoPass: false,
        });
      });

      it('meta endpoint surfaces twoPass: false unchanged so the UI can degrade to neutral', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        expect(res.status).toBe(200);
        expect(res.body.lufs).toBeTruthy();
        expect(res.body.lufs.twoPass).toBe(false);
        expect(res.body.lufs.target).toBe(-16);
      });
    });

    describe('when sibling .lufs.json is missing (legacy / disabled)', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
      });

      it('meta endpoint returns lufs: null — the "no data" gate for the report card', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        expect(res.status).toBe(200);
        expect(res.body.lufs).toBeNull();
      });
    });

    describe('when sibling .lufs.json is malformed', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
        writeFileSync(join(audioRoot, `${SLUG}.lufs.json`), '{ this is not json');
      });

      it('meta endpoint absorbs the parse error and returns lufs: null', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        /* Critical: corrupt sidecar must NOT 500 the meta endpoint —
           it's a visualization aid, not a hard dependency. The same
           graceful-fallback contract that plan 56's peaks file
           established. */
        expect(res.status).toBe(200);
        expect(res.body.lufs).toBeNull();
      });
    });

    describe('full payload round-trip', () => {
      it('preserves every field through the read path (no field-name drift)', async () => {
        resetAudio();
        writeMp3();
        const payload = {
          i: -18.7,
          lra: 9.1,
          tp: -1.8,
          target: -18,
          twoPass: true,
          measuredAt: '2026-04-12T10:30:00.000Z',
        };
        writeLufs(SLUG, payload);
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
        expect(res.status).toBe(200);
        expect(res.body.lufs).toEqual(payload);
      });
    });
  });

  describe('preserved previous audio', () => {
    describe('GET /audio/previous', () => {
      beforeAll(() => {
        resetAudio();
        writeMp3();
        writePreviousMp3();
        writePreviousSegments();
      });

      it('JSON metadata points at audio/previous.mp3 URL', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous`);
        expect(res.status).toBe(200);
        expect(res.body.url).toBe(
          `/api/books/${encodeURIComponent(bookId)}/chapters/1/audio/previous.mp3`,
        );
        expect(res.body.durationSec).toBe(11.0);
        expect(res.body.segments).toHaveLength(1);
      });

      it('GET audio/previous.mp3 serves audio/mpeg with range support', async () => {
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous.mp3`);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/audio\/mpeg/);
        expect(res.headers['accept-ranges']).toBe('bytes');
      });

      /* #4337 A1/A2: a previous take keeps its own file type end to end. */
      describe.each([
        ['m4a', 'audio/mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, 0x43)])],
        ['ogg', 'audio/ogg', Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64, 0x44)])],
      ] as const)('previous .%s take', (ext, mime, bytes) => {
        beforeAll(() => {
          resetAudio();
          writeMp3();
          writeFileSync(join(audioRoot, `${SLUG}.previous.${ext}`), bytes);
          writePreviousSegments();
        });

        it(`meta url ends in /audio/previous.${ext} and the file is served as ${mime}`, async () => {
          const meta = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous`);
          expect(meta.status).toBe(200);
          expect(meta.body.url).toBe(
            `/api/books/${encodeURIComponent(bookId)}/chapters/1/audio/previous.${ext}`,
          );
          const file = await request(app)
            .get(meta.body.url)
            .buffer(true)
            .parse((r, cb) => {
              const chunks: Buffer[] = [];
              r.on('data', (c: Buffer) => chunks.push(c));
              r.on('end', () => cb(null, Buffer.concat(chunks)));
            });
          expect(file.status).toBe(200);
          expect(file.headers['content-type']).toMatch(new RegExp(mime.replace('/', '\\/')));
          expect(Buffer.compare(file.body as Buffer, bytes)).toBe(0);
        });

        it('A3: previous.mp3 404s when the preserved take is not an mp3', async () => {
          const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous.mp3`);
          expect(res.status).toBe(404);
        });
      });

      /* #4319 review pass 1: the e2e runs in mock mode, so a SERVER regression
         would pass it. This drives the real preserve over a real m4a take and
         then the real previous-take routes. The preserve step is the rename
         `commitTake`'s step 5 does (live audio to `.previous.<its own ext>`). */
      describe('an M4A book: a re-render preserves the take under its real extension', () => {
        const OLD_M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, 0x41)]);
        const NEW_M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, 0x42)]);
        beforeAll(() => {
          resetAudio();
          writeFileSync(join(audioRoot, `${SLUG}.m4a`), OLD_M4A);
          writePreviousSegments();
          renameSync(join(audioRoot, `${SLUG}.m4a`), join(audioRoot, `${SLUG}.previous.m4a`));
          writeFileSync(join(audioRoot, `${SLUG}.m4a`), NEW_M4A);
        });
        const binary = (r: request.Response, cb: (err: Error | null, body: Buffer) => void) => {
          const chunks: Buffer[] = [];
          (r as unknown as NodeJS.ReadableStream).on('data', (c: Buffer) => chunks.push(c));
          (r as unknown as NodeJS.ReadableStream).on('end', () => cb(null, Buffer.concat(chunks)));
        };

        it('answers the old bytes as audio/mp4 at /audio/previous.m4a, and the new bytes at /audio.m4a', async () => {
          const meta = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous`);
          expect(meta.status).toBe(200);
          expect(meta.body.url).toBe(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio/previous.m4a`);
          const prevFile = await request(app).get(meta.body.url).buffer(true).parse(binary);
          expect(prevFile.status).toBe(200);
          expect(prevFile.headers['content-type']).toMatch(/audio\/mp4/);
          expect(Buffer.compare(prevFile.body as Buffer, OLD_M4A)).toBe(0);

          const liveFile = await request(app).get(`/api/books/${bookId}/chapters/1/audio.m4a`).buffer(true).parse(binary);
          expect(liveFile.status).toBe(200);
          expect(Buffer.compare(liveFile.body as Buffer, NEW_M4A)).toBe(0);
        });

        it('has no .previous.mp3 and answers it 404', async () => {
          expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
          const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous.mp3`);
          expect(res.status).toBe(404);
        });
      });

      it('GET audio/previous 404s when nothing preserved', async () => {
        resetAudio();
        writeMp3();
        const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio/previous`);
        expect(res.status).toBe(404);
      });
    });

    describe('DELETE /audio/previous and POST /audio/previous/restore — retired (plan 286, #3400 Task 29)', () => {
      /* These two routes moved to the server-owned revision operations.
         Removed here (previously under 'DELETE /audio/previous (accept)' and
         'POST /audio/previous/restore (reject)'): "removes both .previous.*
         files and 204s", "404s when nothing to delete", "renames .previous.*
         over live names and 204s", "404s when nothing preserved", "restore
         mid-unlink, then DELETE previous (accept): the DELETE waits and 404s;
         the restored take survives (#3400)" (PR 1's legacy race test), the
         "a lock timeout answers the curated 500 (no key or path) and is
         logged" it.each, "409s when a generation is in flight for the book",
         and "409s (not 404) for an INVALID chapter id while a generation is
         in flight — the busy check runs first". The shared audio functions
         behaviours keep equivalent coverage through restore-unrecorded, below,
         and the take module's own tests. */
      it.each([
        ['delete', '/audio/previous'],
        ['post', '/audio/previous/restore'],
      ] as const)('plan 286 — %s %s answers 410 moved and touches no audio', async (verb, suffix) => {
        resetAudio();
        writeMp3();
        writePreviousMp3();
        const res = await request(app)[verb](`/api/books/${bookId}/chapters/1${suffix}`);
        expect(res.status).toBe(410);
        expect(res.body.error).toBe('moved');
        expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(true);
        expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
      });
    });
    describe('POST /audio/previous/restore-unrecorded (plan 286)', () => {
      const RU = () => `/api/books/${bookId}/chapters/1/audio/previous/restore-unrecorded`;
      const revisionsFile = () => join(bookDir, '.audiobook', 'revisions.json');
      const seedPendingForCh1 = () =>
        writeFileSync(revisionsFile(), JSON.stringify({ schema: 1, fileId: '000000000000001-a', rev: 1,
          pending: [{ id: 'revision:1:1', chapterId: 1, characterId: 'narrator', playable: true, hasPreviousAudio: true, segments: [], origin: 'server' }],
          dismissed: [], acceptedSelections: {}, timeline: {} }));
      beforeEach(() => { if (existsSync(revisionsFile())) rmSync(revisionsFile()); });

      it('204: restores .previous over live and never writes revisions.json', async () => {
        resetAudio(); writeMp3(); writePreviousMp3();
        const res = await request(app).post(RU());
        expect(res.status).toBe(204);
        expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
        expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
        expect(existsSync(revisionsFile())).toBe(false);
      });
      it('#4339: mints a take id into a legacy previous take before restoring it', async () => {
        resetAudio(); writeMp3(); writePreviousMp3(); writePreviousSegments();
        const res = await request(app).post(RU());
        expect(res.status).toBe(204);
        const restored = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
        expect(restored.takeId).toMatch(/^[a-z2-7]{16}$/);
      });
      it('#4321: restores an m4a take under its own extension and stamps state.json from it', async () => {
        const statePath = join(bookDir, '.audiobook', 'state.json');
        const original = readFileSync(statePath, 'utf8');
        resetAudio();
        const m4a = (fill: number) => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(64, fill)]);
        writeFileSync(join(audioRoot, `${SLUG}.m4a`), m4a(0x41));
        writeFileSync(join(audioRoot, `${SLUG}.previous.m4a`), m4a(0x42));
        writePreviousSegments();
        try {
          const res = await request(app).post(RU());
          expect(res.status).toBe(204);
          expect(readFileSync(join(audioRoot, `${SLUG}.m4a`)).equals(m4a(0x42))).toBe(true);
          expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(false);
          expect(existsSync(join(audioRoot, `${SLUG}.previous.m4a`))).toBe(false);
          const restored = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
          expect(JSON.parse(readFileSync(statePath, 'utf8')).chapters[0]).toMatchObject({
            audioRenderedAt: restored.synthesizedAt,
            audioTakeId: restored.takeId,
            audioModelKey: 'xtts_v2',
            duration: '00:11',
          });
        } finally {
          writeFileSync(statePath, original);
          resetAudio();
          writeChapterSegments(DEFAULT_SEGMENTS);
        }
      });
      describe('#4319 / #4321 state.json describes the take that is live', () => {
        const statePath = () => join(bookDir, '.audiobook', 'state.json');
        const chapterNow = () => JSON.parse(readFileSync(statePath(), 'utf8')).chapters[0] as Record<string, unknown>;
        const liveSegs = () => join(audioRoot, `${SLUG}.segments.json`);
        let originalState = '';
        beforeEach(() => {
          originalState = readFileSync(statePath(), 'utf8');
          const st = JSON.parse(originalState);
          st.chapters[0] = { ...st.chapters[0], audioRenderedAt: 'T-A', duration: '0:12', audioQa: { score: 0.9 } };
          writeFileSync(statePath(), JSON.stringify(st));
        });
        afterEach(() => {
          writeFileSync(statePath(), originalState);
          rmIfExists(`${SLUG}.segments.json`);
        });

        /* R3-5 (#4321): the migration promotes and stamps the previous take, so
           the route's own restore finds none; the take is restored all the same,
           so the answer is the restore's success (PR #5220). */
        it('orphan-segments shape (no live audio): the migration restores the previous take and stamps it', async () => {
          resetAudio(); writePreviousMp3(); writePreviousSegments();
          writeFileSync(liveSegs(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B', modelKey: 'm-b' }));
          const res = await request(app).post(RU());
          expect(res.status).toBe(204);
          expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
          expect(chapterNow().audioRenderedAt).toBe(JSON.parse(readFileSync(liveSegs(), 'utf8')).synthesizedAt);
        });

        it('stamps audioTakeId from the restored take: state never names the take it just deleted', async () => {
          const st = JSON.parse(readFileSync(statePath(), 'utf8'));
          st.chapters[0] = { ...st.chapters[0], audioTakeId: 'bbbbbbbbbbbbbbbb' };
          writeFileSync(statePath(), JSON.stringify(st));
          resetAudio(); writeMp3(); writePreviousMp3(); writePreviousSegments();
          writeFileSync(liveSegs(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B', modelKey: 'm-b', takeId: 'bbbbbbbbbbbbbbbb' }));
          const res = await request(app).post(RU());
          expect(res.status).toBe(204);
          const restored = JSON.parse(readFileSync(liveSegs(), 'utf8'));
          expect(restored.takeId).not.toBe('bbbbbbbbbbbbbbbb');
          expect(chapterNow().audioTakeId).toBe(restored.takeId);
        });

        it('404 with no previous take keeps the live take id in state.json: nothing was replaced, so nothing is cleared', async () => {
          const st = JSON.parse(readFileSync(statePath(), 'utf8'));
          st.chapters[0] = { ...st.chapters[0], audioTakeId: 'bbbbbbbbbbbbbbbb' };
          writeFileSync(statePath(), JSON.stringify(st));
          resetAudio(); writeMp3();
          writeFileSync(liveSegs(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-A', modelKey: 'm-b', takeId: 'bbbbbbbbbbbbbbbb' }));
          const res = await request(app).post(RU());
          expect(res.status).toBe(404);
          expect(chapterNow().audioTakeId).toBe('bbbbbbbbbbbbbbbb');
        });

        it('state.json ends describing the restored take, not the one this request replaced', async () => {
          resetAudio(); writeMp3(); writePreviousMp3(); writePreviousSegments();
          writeFileSync(liveSegs(), JSON.stringify({ durationSec: 20, synthesizedAt: 'T-B', modelKey: 'm-b' }));
          const res = await request(app).post(RU());
          expect(res.status).toBe(204);
          const restored = JSON.parse(readFileSync(liveSegs(), 'utf8'));
          expect(chapterNow()).toMatchObject({ audioRenderedAt: restored.synthesizedAt, audioModelKey: 'xtts_v2', duration: '00:11' });
          expect(chapterNow()).not.toHaveProperty('audioQa');
        });
      });
      it('a corrupt live segments.json does not block restore-unrecorded', async () => {
        resetAudio(); writeMp3(); writePreviousMp3();
        writeFileSync(join(audioRoot, `${SLUG}.segments.json`), '{ not json');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const res = await request(app).post(RU());
          expect(res.status).toBe(204);
        } finally { warn.mockRestore(); writeChapterSegments(DEFAULT_SEGMENTS); }
      });
      it('409 book_busy during an export (OD7, #4324); both takes untouched', async () => {
        resetAudio(); writeMp3(); writePreviousMp3();
        const livePath = join(audioRoot, `${SLUG}.mp3`);
        const prevPath = join(audioRoot, `${SLUG}.previous.mp3`);
        const liveBefore = readFileSync(livePath);
        const prevBefore = readFileSync(prevPath);
        let open!: () => void;
        const gate = new Promise<void>((r) => (open = r));
        const reg = await runBookJob(bookId, 'export', () => gate);
        if (typeof reg === 'symbol') throw new Error('test setup: book not found');
        try {
          const res = await request(app).post(RU());
          expect(res.status).toBe(409);
          expect(res.body).toEqual({
            error: 'book_busy',
            code: 'book_busy',
            message: 'This book is busy (exporting). Wait for it to finish, then bring back the original take.',
          });
          expect(readFileSync(livePath).equals(liveBefore)).toBe(true);
          expect(readFileSync(prevPath).equals(prevBefore)).toBe(true);
          expect(existsSync(revisionsFile())).toBe(false);
        } finally {
          open();
          await reg.done;
        }
      });
      it('404 no_previous_audio when nothing was preserved', async () => {
        resetAudio(); writeMp3();
        const res = await request(app).post(RU());
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('no_previous_audio');
      });
      it('409 has_revision when revisions.json has a pending entry for the chapter; audio and file untouched', async () => {
        resetAudio(); writeMp3(); writePreviousMp3(); seedPendingForCh1();
        const before = readFileSync(revisionsFile(), 'utf8');
        const res = await request(app).post(RU());
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('has_revision');
        expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(true);
        expect(readFileSync(revisionsFile(), 'utf8')).toBe(before);
      });
      it('409 chapter_busy during generation, checked before the chapter-id parse', async () => {
        vi.resetModules();
        vi.doMock('./generation.js', () => ({ generationRouter: undefined, isGenerationActive: () => true }));
        const { chapterAudioRouter: mocked } = await import('./chapter-audio.js');
        const mApp = express(); mApp.use('/api/books', mocked);
        const res = await request(mApp).post(`/api/books/${bookId}/chapters/not-a-number/audio/previous/restore-unrecorded`);
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('chapter_busy');
        vi.doUnmock('./generation.js'); vi.resetModules();
      });
      it('a book-op lock timeout answers the curated contention body (no key or path) and is logged', async () => {
        resetAudio(); writeMp3(); writePreviousMp3();
        const { withKeyLock, LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
        vi.mocked(withKeyLock).mockClear();
        vi.mocked(withKeyLock).mockRejectedValueOnce(new LockAcquisitionTimeoutError('book-op:C:/SECRET-WORKSPACE/book', 10_000));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const res = await request(app).post(RU());
          expect(vi.mocked(withKeyLock).mock.calls[0][0]).toBe(`book-op:${bookId}`);
          expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(true);
          expect(res.status).toBe(500);
          expect(res.body).toEqual({ error: 'lock_contention', message: LOCK_CONTENTION_REQUEST_ERROR });
          expect(res.text).not.toContain('SECRET-WORKSPACE');
          expect(errSpy).toHaveBeenCalled();
        } finally { errSpy.mockRestore(); warnSpy.mockRestore(); }
      });
      it('an unreadable revisions.json answers a fixed 500 without the path, and the raw error is logged', async () => {
        resetAudio(); writeMp3(); writePreviousMp3();
        const { hasPendingForChapter } = await import('../workspace/revisions-store.js');
        /* EISDIR's own message carries no path, so it could not prove path-freedom;
           a mocked EPERM-style rejection whose message embeds the path can. */
        vi.mocked(hasPendingForChapter).mockRejectedValueOnce(
          Object.assign(new Error("EPERM: operation not permitted, open 'C:\\SECRET-WORKSPACE\\book\\.audiobook\\revisions.json'"), { code: 'EPERM' }),
        );
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const res = await request(app).post(RU());
          expect(res.status).toBe(500);
          expect(res.body).toEqual({ error: "Couldn't read this chapter's review state." });
          expect(res.text).not.toContain('SECRET-WORKSPACE');
          expect(errSpy).toHaveBeenCalled();
          expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(true);
        } finally { errSpy.mockRestore(); }
      });
    });

  });
});

describe('meta endpoint — per-segment QA issues (issue-waveform)', () => {
  function writeSegments(segments: unknown[]) {
    writeFileSync(
      join(audioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId, chapterId: 1, chapterTitle: 'Chapter 1', durationSec: 12.5,
        sampleRate: 24_000, modelKey: 'xtts_v2', synthesizedAt: new Date().toISOString(),
        segments,
      }),
    );
  }

  it('publishes suspect + segment-QA reasons; excludes inconclusive-ASR noise', async () => {
    resetAudio();
    writeMp3();
    writeSegments([
      // segment-QA suspect, ASR ran but was inconclusive (must NOT leak asr.reasons)
      {
        groupIndex: 0, characterId: 'marlow', sentenceIds: [101], startSec: 0, endSec: 6.2,
        suspect: true, qa: { status: 'suspect', reasons: ['Long sentence — 6.2s'] },
        asrSuspect: false, asr: { reasons: ['Not scored — under the 12-char ASR floor.'] },
      },
      // ASR drift suspect (asrSuspect): include asr.reasons
      {
        groupIndex: 1, characterId: 'oduvan', sentenceIds: [103], startSec: 6.2, endSec: 12.5,
        asrSuspect: true, asr: { reasons: ['Wrong words — word-error 0.42'] },
      },
    ]);
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
    expect(res.status).toBe(200);
    expect(res.body.segments[0].suspect).toBe(true);
    expect(res.body.segments[0].reasons).toEqual(['Long sentence — 6.2s']);
    expect(res.body.segments[1].suspect).toBe(true);
    expect(res.body.segments[1].reasons).toEqual(['Wrong words — word-error 0.42']);
  });

  it('omits suspect/reasons for a clean segment', async () => {
    resetAudio();
    writeMp3();
    writeSegments([
      { groupIndex: 0, characterId: 'marlow', sentenceIds: [101], startSec: 0, endSec: 12.5 },
    ]);
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
    expect(res.body.segments[0].suspect).toBeUndefined();
    expect(res.body.segments[0].reasons).toBeUndefined();
  });

  /* #2023 Piece 1 — publish the orphaned-characterId substitution alongside
     `characterId` (left as the manuscript's own, orphaned attribution), so a
     consumer of the per-chapter meta endpoint can tell this segment didn't
     actually render as the id it's attributed to. */
  it('publishes renderedFallbackCharacterId for an orphaned-characterId segment', async () => {
    resetAudio();
    writeMp3();
    writeSegments([
      {
        groupIndex: 0,
        characterId: 'mayrin',
        sentenceIds: [101],
        startSec: 0,
        endSec: 6.2,
        renderedFallbackCharacterId: 'narrator',
      },
    ]);
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
    expect(res.status).toBe(200);
    expect(res.body.segments[0].characterId).toBe('mayrin');
    expect(res.body.segments[0].renderedFallbackCharacterId).toBe('narrator');
  });

  it('omits renderedFallbackCharacterId for a normally-resolved segment', async () => {
    resetAudio();
    writeMp3();
    writeSegments([
      { groupIndex: 0, characterId: 'marlow', sentenceIds: [101], startSec: 0, endSec: 12.5 },
    ]);
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`);
    expect(res.body.segments[0].renderedFallbackCharacterId).toBeUndefined();
  });
});

/* Regression for bug #1290: a workspace nested under a dot-prefixed ancestor
   directory (e.g. a `.claude/worktrees/<name>/castwright-workspace` checkout,
   which is exactly how Claude Code's own parallel-agent worktrees are laid
   out) tripped `send`'s dotfile guard, and the route's catch-all turned that
   into a blank, unlogged 500 even though the file exists on disk and the
   JSON metadata endpoint for the same chapter serves fine. WORKSPACE_DIR is
   read once at module load (paths.ts), so this needs its own fresh module
   graph + Express app rather than reusing the top-level fixture. */
describe('workspace nested under a dot-prefixed directory (bug #1290)', () => {
  it('GET audio.mp3 still returns 200, not a dotfile-guard 500', async () => {
    const dottedRoot = mkdtempSync(join(tmpdir(), 'audiobook-dotfile-test-'));
    /* Setup runs inside the try too — WORKSPACE_DIR must be unset and
       dottedRoot deleted even if a setup step throws (e.g. mkdirSync /
       writeFileSync failing partway through), or a leaked env var / temp
       dir can poison a later test in the same worker process. */
    try {
      const workspaceRoot = join(dottedRoot, '.claude', 'worktrees', 'wiki-app-runner', 'castwright-workspace');
      mkdirSync(workspaceRoot, { recursive: true });

      vi.resetModules();
      process.env.WORKSPACE_DIR = workspaceRoot;
      const [{ chapterAudioRouter: dottedRouter }, { makeBookId: makeDottedBookId }] = await Promise.all([
        import('./chapter-audio.js'),
        import('../workspace/paths.js'),
      ]);

      const dottedBookId = makeDottedBookId(AUTHOR, SERIES, TITLE);
      const dottedBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
      const dottedAudioRoot = join(dottedBookDir, 'audio');
      mkdirSync(dottedAudioRoot, { recursive: true });
      mkdirSync(join(dottedBookDir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(dottedBookDir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: dottedBookId,
          manuscriptId: 'm_test',
          title: TITLE,
          author: AUTHOR,
          series: SERIES,
          seriesPosition: null,
          isStandalone: true,
          manuscriptFile: 'manuscript.txt',
          castConfirmed: true,
          chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG }],
          coverGradient: ['#000', '#fff'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(join(dottedBookDir, 'manuscript.txt'), 'placeholder');
      const buf = Buffer.alloc(4096, 0);
      buf[0] = 0xff;
      buf[1] = 0xf3;
      buf[2] = 0x40;
      buf[3] = 0xc0;
      writeFileSync(join(dottedAudioRoot, `${SLUG}.mp3`), buf);

      const dottedApp = express();
      dottedApp.use('/api/books', dottedRouter);

      const res = await request(dottedApp).get(`/api/books/${dottedBookId}/chapters/1/audio.mp3`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/audio\/mpeg/);
    } finally {
      delete process.env.WORKSPACE_DIR;
      rmSync(dottedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      vi.resetModules();
    }
  });
});

/* fs-10 (#412) — the synthetic narrator-voiced chapter-title beat is published
   rather than filtered. The published index must line up 1:1 with the on-disk
   index, because that is the index chapter-splice.ts resolves segmentIndices
   against (see the spec's §5). */
describe('fs-10 — title segment pass-through', () => {
  const TITLE_LED = [
    {
      groupIndex: -1,
      characterId: 'narrator',
      sentenceIds: [] as number[],
      startSec: 1.5,
      endSec: 3.5,
      kind: 'title',
    },
    { groupIndex: 0, characterId: 'marlow', sentenceIds: [101, 102], startSec: 5, endSec: 8.2 },
    { groupIndex: 1, characterId: 'oduvan', sentenceIds: [103], startSec: 8.2, endSec: 12.5 },
  ];

  beforeAll(() => {
    resetAudio();
    writeMp3();
    writePreviousMp3();
    writeChapterSegments(TITLE_LED);
    writeChapterSegments(TITLE_LED, `${SLUG}.previous.segments.json`);
  });

  afterAll(() => {
    resetAudio();
    writeChapterSegments(DEFAULT_SEGMENTS);
  });

  it('publishes the title row with kind: "title" and no sentenceId', async () => {
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`).expect(200);
    expect(res.body.segments[0]).toMatchObject({
      kind: 'title',
      characterId: 'narrator',
      start: 1.5,
      end: 3.5,
    });
    expect(res.body.segments[0].sentenceId).toBeUndefined();
  });

  it('keeps the published index aligned 1:1 with the on-disk index', async () => {
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`).expect(200);
    expect(res.body.segments).toHaveLength(TITLE_LED.length);
    /* Match by sentenceId, not by position alone — a positional-only check
       would still pass if someone re-added a filter AND a compensating shift.
       The title row's sentenceIds[0] is undefined, which is the assertion for k=0. */
    TITLE_LED.forEach((disk, k) => {
      expect(res.body.segments[k].sentenceId).toBe(disk.sentenceIds[0]);
      expect(res.body.segments[k].characterId).toBe(disk.characterId);
    });
  });

  it('omits kind on ordinary sentence-backed segments', async () => {
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio`).expect(200);
    expect(res.body.segments[1].kind).toBeUndefined();
    expect(res.body.segments[2].kind).toBeUndefined();
  });

  it('applies the same pass-through on the preserved /audio/previous variant', async () => {
    const res = await request(app)
      .get(`/api/books/${bookId}/chapters/1/audio/previous`)
      .expect(200);
    expect(res.body.segments).toHaveLength(TITLE_LED.length);
    expect(res.body.segments[0]).toMatchObject({ kind: 'title' });
    expect(res.body.segments[0].sentenceId).toBeUndefined();
  });
});

describe('chapter-audio sendFile callback: client abort vs real failure (#5669)', () => {
  /* Drive the callback directly: `res.sendFile` is stubbed to hand it a
     constructed error, then the response is ended so supertest returns. */
  function stubSendFile(err: Error) {
    return vi
      .spyOn(express.response, 'sendFile')
      .mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
        cb?.(err);
        if (!this.writableEnded) this.end();
      } as never);
  }

  beforeEach(() => {
    resetAudio();
    writeMp3();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetAudio();
  });

  it('a client abort (ECONNABORTED) is not logged at error level and does not throw', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dbgSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    stubSendFile(Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' }));
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`);
    expect(errSpy).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(dbgSpy).toHaveBeenCalledTimes(1);
  });

  it('a real send failure still logs at error level and answers its status', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSendFile(Object.assign(new Error('Not Found'), { status: 404 }));
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`);
    expect(res.status).toBe(404);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('[chapter-audio] sendFile failed for');
    expect(errSpy.mock.calls[0][1]).toEqual({ status: 404 });
  });

  it('a generic error still logs at error level with status 500', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stubSendFile(new Error('disk exploded'));
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`);
    expect(res.status).toBe(500);
    expect(String(errSpy.mock.calls[0][0])).toContain('sendFile failed');
    expect(errSpy.mock.calls[0][1]).toEqual({ status: 500 });
  });

  it('a file that cannot be opened answers a complete 500 without the path (#6918)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = `/api/books/${bookId}/chapters/1/audio.mp3`;
    const good = await request(app).get(url);
    failOpen(join(audioRoot, `${SLUG}.mp3`));
    const res = await request(app).get(url).set('Range', 'bytes=0-99');
    expect(res.status).toBe(500);
    /* None of the file's own headers survive. Express tags the JSON body itself. */
    expect(res.headers['content-range']).toBeUndefined();
    expect(res.headers['last-modified']).toBeUndefined();
    expect(res.headers.etag).not.toBe(good.headers.etag);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['accept-ranges']).toBeUndefined();
    expect(res.body).toEqual({ message: 'Files could not be read or written right now. Try again.' });
  });

  it('a file deleted just before the send answers 404 "not found" (#6918)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failOpen(join(audioRoot, `${SLUG}.mp3`), 'ENOENT');
    const res = await request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'Chapter audio not found.' });
  });

  it('a read that fails part-way closes the connection (#6918)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failRead(join(audioRoot, `${SLUG}.mp3`));
    await expect(
      request(app).get(`/api/books/${bookId}/chapters/1/audio.mp3`).timeout(5000),
    ).rejects.toThrow(/aborted/);
  });

  it('an unsatisfiable Range still answers 416 with the file size', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app)
      .get(`/api/books/${bookId}/chapters/1/audio.mp3`)
      .set('Range', 'bytes=99999999-');
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toMatch(/^bytes \*\/\d+$/);
  });

  it('a real mid-stream socket error (EPIPE) is not logged at error level (#5669)', async () => {
    /* No stub: a real sendFile streams a large file, and the server socket is
       destroyed with EPIPE after the first chunk. Express only maps ECONNRESET
       to "Request aborted"; an EPIPE reaches the callback status-less, before
       `req.aborted` / `res.destroyed` are set. */
    writeMp3(64 * 1024 * 1024);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    let gotSocket!: (s: import('node:net').Socket) => void;
    const serverSocket = new Promise<import('node:net').Socket>((r) => (gotSocket = r));
    let cbDone!: () => void;
    const callbackRan = new Promise<void>((r) => (cbDone = r));
    const orig = express.response.sendFile;
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      p: string,
      o: object,
      cb: (e?: Error) => void,
    ) {
      gotSocket(this.req.socket);
      return orig.call(this, p, o, (e?: Error) => {
        cb(e);
        cbDone();
      });
    } as never);
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolve, reject) => {
        const clientReq = http.get(
          { host: '127.0.0.1', port, path: `/api/books/${bookId}/chapters/1/audio.mp3` },
          (r) => {
            r.on('error', () => {});
            /* Anything but a 200 has no stream to break: the route answered
               early, or sendFile could not open the file. Fail with that answer,
               and warn it too, because retry:1 drops the first attempt's error
               when the retry passes (#6913). */
            if (r.statusCode !== 200) {
              let body = '';
              r.on('data', (c) => (body += c));
              r.on('close', () => {
                const answer = `expected 200, got ${r.statusCode}: ${body}`;
                console.warn(answer);
                reject(new Error(answer));
              });
              return;
            }
            r.once('data', () => {
              void serverSocket.then((s) => {
                s.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
                resolve();
              });
            });
          },
        );
        clientReq.on('error', () => resolve());
      });
      await callbackRan;
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    expect(errSpy).not.toHaveBeenCalled();
  });
});
