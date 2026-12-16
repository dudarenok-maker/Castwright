/* Integration tests for buildMp3Folder (plan 34 B1). Mirrors the
   build-mp3-zip test rig but inspects the on-disk per-chapter MP3s
   directly instead of unzipping. */

import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll, afterEach } from 'vitest';
import { encodePcmToAudio } from '../tts/mp3.js';
import { removeTakes, seedTakes } from '../test-utils/analysis-takes.js';
import { buildMp3Folder } from './build-mp3-folder.js';
import { ExportIncompleteError } from './build-mp3-zip.js';
import type { BookStateJson } from '../workspace/scan.js';

const ffmpegPresent = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();
const describeIfFfmpeg = ffmpegPresent ? describe : describe.skip;

function readId3Frame(mp3: Buffer, wantedId: 'TIT2' | 'TRCK' | 'TALB'): string | null {
  if (mp3[0] !== 0x49 || mp3[1] !== 0x44 || mp3[2] !== 0x33) return null;
  const tagSize =
    ((mp3[6] & 0x7f) << 21) | ((mp3[7] & 0x7f) << 14) | ((mp3[8] & 0x7f) << 7) | (mp3[9] & 0x7f);
  let p = 10;
  while (p < 10 + tagSize - 10) {
    const frameId = mp3.subarray(p, p + 4).toString('latin1');
    const frameSize = mp3.readUInt32BE(p + 4);
    if (frameSize === 0) break;
    if (frameId === wantedId) {
      const enc = mp3[p + 10];
      const text = mp3.subarray(p + 11, p + 10 + frameSize);
      if (enc === 0) return text.toString('latin1').replace(/\0+$/, '');
      if (enc === 3) return text.toString('utf8').replace(/\0+$/, '');
      if (enc === 1) return text.toString('utf16le').replace(/^﻿/, '').replace(/\0+$/, '');
    }
    p += 10 + frameSize;
  }
  return null;
}

function readId3TxxxFrame(mp3: Buffer, description: string): string | null {
  if (mp3[0] !== 0x49 || mp3[1] !== 0x44 || mp3[2] !== 0x33) return null;
  const tagSize =
    ((mp3[6] & 0x7f) << 21) | ((mp3[7] & 0x7f) << 14) | ((mp3[8] & 0x7f) << 7) | (mp3[9] & 0x7f);
  let p = 10;
  while (p < 10 + tagSize - 10) {
    const frameId = mp3.subarray(p, p + 4).toString('latin1');
    const frameSize = mp3.readUInt32BE(p + 4);
    if (frameSize === 0) break;
    if (frameId === 'TXXX') {
      const enc = mp3[p + 10];
      const body = mp3.subarray(p + 11, p + 10 + frameSize);
      const nul = enc === 1 ? body.indexOf(Buffer.from([0, 0])) : body.indexOf(0);
      if (nul >= 0) {
        const descBytes = body.subarray(0, nul);
        const desc = enc === 3 || enc === 0 ? descBytes.toString('latin1') : descBytes.toString('utf16le');
        if (desc === description) {
          const valueBytes = body.subarray(nul + (enc === 1 ? 2 : 1));
          return (enc === 3 || enc === 0
            ? valueBytes.toString('latin1')
            : valueBytes.toString('utf16le')
          ).replace(/\0+$/, '');
        }
      }
    }
    p += 10 + frameSize;
  }
  return null;
}

function makeState(over: Partial<BookStateJson> = {}): BookStateJson {
  return {
    bookId: 'demo__sa__test',
    manuscriptId: 'mns_test',
    title: 'the Coalfall Commission',
    author: 'Della Renwick',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: true,
    chapters: [
      { id: 1, title: 'Chapter 1 — Opening', slug: '01-chapter-1', duration: '0:00' },
      { id: 2, title: 'Chapter 2', slug: '02-chapter-2', duration: '0:00' },
      { id: 3, title: 'Front matter', slug: '00-front-matter', excluded: true },
    ],
    coverGradient: ['#abc', '#def'],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    narratorCredit: 'Anders Vale',
    genre: 'Fantasy',
    publicationDate: '2026',
    ...over,
  };
}

describeIfFfmpeg('buildMp3Folder', () => {
  let tmpRoot: string;
  let bookDir: string;

  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'build-mp3-folder-'));
    bookDir = join(tmpRoot, 'book');
    mkdirSync(join(bookDir, 'audio'), { recursive: true });

    const slugs = ['01-chapter-1', '02-chapter-2'];
    for (const slug of slugs) {
      const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
      writeFileSync(join(bookDir, 'audio', `${slug}.mp3`), mp3);
    }
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('writes one tagged MP3 per non-excluded chapter, ordered by id, with NN- filenames', async () => {
    const outDir = join(tmpRoot, 'export-1', 'the Coalfall Commission');
    const result = await buildMp3Folder({ bookDir, state: makeState(), outDir });

    expect(result.entries).toHaveLength(2);
    expect(result.totalBytes).toBeGreaterThan(0);

    const names = readdirSync(outDir)
      .filter((n) => n.endsWith('.mp3'))
      .sort();
    expect(names).toEqual(['01 - Chapter 1 - Opening.mp3', '02 - Chapter 2.mp3']);

    const ch1 = readFileSync(join(outDir, names[0]));
    expect(readId3Frame(ch1, 'TIT2')).toBe('Chapter 1 — Opening');
    expect(readId3Frame(ch1, 'TALB')).toBe('the Coalfall Commission');
    expect(readId3Frame(ch1, 'TRCK')).toBe('1/2');

    const ch2 = readFileSync(join(outDir, names[1]));
    expect(readId3Frame(ch2, 'TIT2')).toBe('Chapter 2');
    expect(readId3Frame(ch2, 'TRCK')).toBe('2/2');
  }, 30_000);

  it('refuses with ExportIncompleteError when a non-excluded chapter has no audio file', async () => {
    const incompleteAudio = join(tmpRoot, 'incomplete-book', 'audio');
    mkdirSync(incompleteAudio, { recursive: true });
    const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
    writeFileSync(join(incompleteAudio, '01-chapter-1.mp3'), mp3);
    /* No audio at all for chapter 2 — precheck must reject. */

    await expect(
      buildMp3Folder({
        bookDir: join(tmpRoot, 'incomplete-book'),
        state: makeState(),
        outDir: join(tmpRoot, 'export-incomplete', 'the Coalfall Commission'),
      }),
    ).rejects.toBeInstanceOf(ExportIncompleteError);
  }, 15_000);

  describe('a chapter with no narratable text (#3507)', () => {
    const manuscriptId = 'mns_3507_mp3folder';
    const state = () =>
      makeState({
        manuscriptId,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-chapter-1' },
          { id: 2, title: 'Ornament', slug: '02-ornament' },
          { id: 3, title: 'Chapter 2', slug: '02-chapter-2' },
        ],
      });
    const mp3Names = (dir: string) =>
      readdirSync(dir)
        .filter((n) => n.endsWith('.mp3'))
        .sort();

    afterEach(() => removeTakes(manuscriptId));

    it('is left out when it has no audio, with contiguous numbering', async () => {
      await seedTakes(manuscriptId, { 1: 'words', 2: 'empty', 3: 'words' });
      const outDir = join(tmpRoot, 'export-no-text', 'book');
      await buildMp3Folder({ bookDir, state: state(), outDir });

      expect(mp3Names(outDir)).toEqual(['01 - Chapter 1.mp3', '02 - Chapter 2.mp3']);
      expect(
        mp3Names(outDir).map((n) => readId3Frame(readFileSync(join(outDir, n)), 'TRCK')),
      ).toEqual(['1/2', '2/2']);
    }, 30_000);

    it.each([
      ['has words', { 1: 'words', 2: 'words', 3: 'words' } as const, []],
      ['has a [] take and a failure record', { 1: 'words', 2: 'empty', 3: 'words' } as const, [2]],
    ])('still refuses a chapter with no audio that %s', async (_label, takes, failed) => {
      await seedTakes(manuscriptId, takes, failed);
      await expect(
        buildMp3Folder({
          bookDir,
          state: state(),
          outDir: join(tmpRoot, 'export-no-text-refused', 'book'),
        }),
      ).rejects.toMatchObject({ name: 'ExportIncompleteError', missing: ['02-ornament'] });
    }, 30_000);

    it('is still exported when it has audio', async () => {
      await seedTakes(manuscriptId, { 1: 'empty', 2: 'words' });
      const result = await buildMp3Folder({
        bookDir,
        state: makeState({ manuscriptId }),
        outDir: join(tmpRoot, 'export-no-text-with-audio', 'book'),
      });
      expect(result.entries).toHaveLength(2);
    }, 30_000);

    it('refuses and writes nothing when every chapter is no-text with no audio', async () => {
      await seedTakes(manuscriptId, { 1: 'empty', 2: 'empty' });
      const emptyDir = join(tmpRoot, 'all-no-text-book');
      mkdirSync(join(emptyDir, 'audio'), { recursive: true });
      const outDir = join(tmpRoot, 'export-all-no-text', 'book');

      await expect(
        buildMp3Folder({ bookDir: emptyDir, state: makeState({ manuscriptId }), outDir }),
      ).rejects.toMatchObject({
        name: 'ExportIncompleteError',
        missing: ['01-chapter-1', '02-chapter-2'],
      });
      expect(existsSync(outDir)).toBe(false);
    });
  });

  it('overwrites the destination directory on rerun so stale chapter files do not survive', async () => {
    const outDir = join(tmpRoot, 'export-rerun', 'the Coalfall Commission');
    /* Plant a stale file inside the destination first — represents a
       previous run that produced more chapters than this one. The
       builder must rm-and-recreate, not just write-through. */
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, '99 - Stale Chapter.mp3'), Buffer.from('stale'));

    await buildMp3Folder({ bookDir, state: makeState(), outDir });

    const names = readdirSync(outDir)
      .filter((n) => n.endsWith('.mp3'))
      .sort();
    expect(names).toEqual(['01 - Chapter 1 - Opening.mp3', '02 - Chapter 2.mp3']);
    expect(existsSync(join(outDir, '99 - Stale Chapter.mp3'))).toBe(false);
  }, 30_000);

  it('reports monotonic progress reaching 1 on completion', async () => {
    const outDir = join(tmpRoot, 'export-progress', 'the Coalfall Commission');
    const ratios: number[] = [];
    await buildMp3Folder({
      bookDir,
      state: makeState(),
      outDir,
      onProgress: (r) => ratios.push(r),
    });
    expect(ratios.length).toBeGreaterThan(0);
    expect(ratios[ratios.length - 1]).toBe(1);
    for (let i = 1; i < ratios.length; i++) {
      expect(ratios[i]).toBeGreaterThanOrEqual(ratios[i - 1] - 1e-9);
    }
  }, 30_000);

  it('writes series + series-part TXXX frames when the book is in a series (fs-54)', async () => {
    const outDir = join(tmpRoot, 'export-series', 'Book Two');
    await buildMp3Folder({
      bookDir,
      state: makeState({ series: 'The Coalfall Saga', seriesPosition: 2, isStandalone: false }),
      outDir,
    });
    const names = readdirSync(outDir)
      .filter((n) => n.endsWith('.mp3'))
      .sort();
    const ch1 = readFileSync(join(outDir, names[0]));
    expect(readId3TxxxFrame(ch1, 'series')).toBe('The Coalfall Saga');
    expect(readId3TxxxFrame(ch1, 'series-part')).toBe('2');
  });

  it('omits series TXXX frames for a standalone book (fs-54)', async () => {
    const outDir = join(tmpRoot, 'export-no-series', 'the Coalfall Commission');
    await buildMp3Folder({ bookDir, state: makeState(), outDir });
    const names = readdirSync(outDir)
      .filter((n) => n.endsWith('.mp3'))
      .sort();
    const ch1 = readFileSync(join(outDir, names[0]));
    expect(readId3TxxxFrame(ch1, 'series')).toBeNull();
  });

  describe('Audiobookshelf sidecars (fs-54)', () => {
    it('writes metadata.json with core fields and no series for a standalone book', async () => {
      const outDir = join(tmpRoot, 'export-meta-standalone', 'the Coalfall Commission');
      await buildMp3Folder({ bookDir, state: makeState(), outDir });
      const meta = JSON.parse(readFileSync(join(outDir, 'metadata.json'), 'utf8'));
      expect(meta.title).toBe('the Coalfall Commission');
      expect(meta.authors).toEqual(['Della Renwick']);
      expect(meta.narrators).toEqual(['Anders Vale']);
      expect(meta.genres).toEqual(['Fantasy']);
      expect(meta.language).toBe('en');
      expect(meta.series).toBeUndefined();
    });

    it('includes a series entry without sequence when seriesPosition is null on a real series book', async () => {
      const outDir = join(tmpRoot, 'export-meta-series-noseq', 'Book Two');
      await buildMp3Folder({
        bookDir,
        state: makeState({ series: 'The Coalfall Saga', seriesPosition: null, isStandalone: false }),
        outDir,
      });
      const meta = JSON.parse(readFileSync(join(outDir, 'metadata.json'), 'utf8'));
      expect(meta.series).toEqual([{ name: 'The Coalfall Saga' }]);
    });

    it('includes series + sequence when seriesPosition is set', async () => {
      const outDir = join(tmpRoot, 'export-meta-series-seq', 'Book Two');
      await buildMp3Folder({
        bookDir,
        state: makeState({ series: 'The Coalfall Saga', seriesPosition: 2, isStandalone: false }),
        outDir,
      });
      const meta = JSON.parse(readFileSync(join(outDir, 'metadata.json'), 'utf8'));
      expect(meta.series).toEqual([{ name: 'The Coalfall Saga', sequence: 2 }]);
    });

    it('omits narrators when narratorCredit is the Castwright brand default', async () => {
      const outDir = join(tmpRoot, 'export-meta-brand-narrator', 'the Coalfall Commission');
      await buildMp3Folder({ bookDir, state: makeState({ narratorCredit: 'Castwright' }), outDir });
      const meta = JSON.parse(readFileSync(join(outDir, 'metadata.json'), 'utf8'));
      expect(meta.narrators).toEqual([]);
    });

    it('copies cover.jpg into outDir when a cover exists on disk', async () => {
      /* Must be a real, decodable JPEG — buildMp3Folder feeds coverJpegPath
         into ffmpeg as an -i input for every chapter's APIC frame (existing
         behavior, unchanged by this task), and ffmpeg rejects a bogus image
         before writeAudiobookshelfSidecars ever runs. Same 1x1 JPEG fixture
         already used by id3-tags.test.ts's cover-embedding tests. */
      const jpegBytes = Buffer.from(
        '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' +
          'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/9sAQwEBAQEBAQEBAQEBAQEB' +
          'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' +
          '/8AAEQgAAQABAwERAAIRAQMRAf/EABQAAQAAAAAAAAAAAAAAAAAAAAj/xAAUAQEAAAAAAAAA' +
          'AAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8Aov8A/9k=',
        'base64',
      );
      mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
      const coverSrc = join(bookDir, '.audiobook', 'cover.jpg');
      writeFileSync(coverSrc, jpegBytes);
      try {
        const outDir = join(tmpRoot, 'export-meta-cover', 'the Coalfall Commission');
        await buildMp3Folder({ bookDir, state: makeState(), outDir });
        expect(existsSync(join(outDir, 'cover.jpg'))).toBe(true);
      } finally {
        rmSync(coverSrc, { force: true });
      }
    });

    it('omits cover.jpg when no cover exists on disk', async () => {
      const outDir = join(tmpRoot, 'export-meta-no-cover', 'the Coalfall Commission');
      await buildMp3Folder({ bookDir, state: makeState(), outDir });
      expect(existsSync(join(outDir, 'cover.jpg'))).toBe(false);
    });
  });
});
