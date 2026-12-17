/* Integration tests for buildM4b — drives real ffmpeg + ffprobe.
   Mirrors build-mp3-zip.test.ts in shape (synthetic book, tiny silent
   MP3s, real encoder pass). Asserts the output is a well-formed MP4
   with one AAC stream at 44.1 kHz mono and one chapter atom per
   non-excluded source chapter, with cumulative timestamps. */

import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  statSync,
  existsSync,
  readdirSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import sharp from 'sharp';
import { encodePcmToAudio } from '../tts/mp3.js';
import { removeTakes, seedTakes } from '../test-utils/analysis-takes.js';
import { reencodeToJpeg } from '../cover/reencode.js';
import {
  buildM4b,
  buildConcatList,
  escapeConcatSingleQuotes,
  escapeFfmetadata,
  escapeFfmetadataLine,
  ExportIncompleteError,
  probeDurationSec,
} from './build-m4b.js';
import type { BookStateJson } from '../workspace/scan.js';

/* Seams for the #4223 snapshot tests. Both default to pass-through, so every
   other test in this file runs against the real child_process / fs. */
const seams = vi.hoisted(() => ({
  onSpawn: null as null | ((cmd: string) => void),
  linkFails: false,
  onLink: null as null | (() => void),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((cmd: string, ...rest: unknown[]) => {
      seams.onSpawn?.(cmd);
      return (actual.spawn as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof actual.spawn,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: ((...a: Parameters<typeof actual.link>) => {
      seams.onLink?.();
      if (seams.linkFails) {
        return Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV' }));
      }
      return actual.link(...a);
    }) as typeof actual.link,
  };
});

const toolsPresent = (() => {
  try {
    const a = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
    const b = spawnSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
    return a && b;
  } catch {
    return false;
  }
})();
const describeIfTools = toolsPresent ? describe : describe.skip;

function makeState(overrides: Partial<BookStateJson> = {}): BookStateJson {
  return {
    bookId: 'demo__standalones__test-book',
    manuscriptId: 'mns_test',
    title: 'Test Book',
    author: 'Demo Author',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: true,
    chapters: [
      { id: 1, title: 'Chapter 1 — Opening', slug: '01-chapter-1', duration: '0:00' },
      { id: 2, title: 'Chapter 2', slug: '02-chapter-2', duration: '0:00' },
      { id: 3, title: 'Front matter', slug: '00-front-matter', excluded: true },
      { id: 4, title: 'Chapter 3', slug: '04-chapter-3', duration: '0:00' },
    ],
    coverGradient: ['#abc', '#def'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    narratorCredit: 'Jane Narrator',
    genre: 'Audiobook',
    publicationDate: '2025',
    ...overrides,
  };
}

interface FfprobeReport {
  streams: Array<{
    codec_type: string;
    codec_name?: string;
    channels?: number;
    sample_rate?: string;
    disposition?: Record<string, number>;
  }>;
  chapters: Array<{
    id: number;
    start: number;
    end: number;
    start_time: string;
    end_time: string;
    tags?: { title?: string };
  }>;
  format: { duration?: string; format_name?: string; tags?: Record<string, string> };
}

function ffprobeJson(path: string): FfprobeReport {
  const out = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_chapters', '-show_format', '-of', 'json', path],
    { encoding: 'utf8', windowsHide: true },
  );
  if (out.status !== 0) throw new Error(`ffprobe failed: ${out.stderr}`);
  return JSON.parse(out.stdout) as FfprobeReport;
}

/* Read the iTunes media-kind atom (`stik`) from an MP4 file.

   Primary path: `ffprobe -show_entries format_tags=media_type` — newer
   Gyan.FFmpeg builds surface this as the `media_type` format tag. Older
   builds drop it on the floor, so we walk the atom tree ourselves as a
   fallback. Both paths guard the same invariant: the audiobook
   media-kind atom survives the mp4 muxer.

   Voice-Android itself doesn't read `stik` (it treats every file in its
   library as an audiobook regardless), but Apple Books / Plex / BookPlayer
   do. If a future ffmpeg release silently stops writing this atom, the
   regression would only surface on those cross-app library moves — exactly
   the kind of slow-burn break this guard catches. */
function probeStik(m4bPath: string): number | null {
  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format_tags=media_type', '-of', 'json', m4bPath],
    { encoding: 'utf8', windowsHide: true },
  );
  if (probe.status === 0) {
    try {
      const parsed = JSON.parse(probe.stdout) as { format?: { tags?: { media_type?: string } } };
      const raw = parsed.format?.tags?.media_type;
      if (raw !== undefined) {
        const n = Number(raw);
        if (Number.isFinite(n)) return n;
      }
    } catch {
      /* fall through to raw atom scan */
    }
  }
  return readStikFromBuffer(readFileSync(m4bPath));
}

/* Recursive descent through MP4 atom tree to find a value at
   `moov/udta/meta/ilst/stik/data`.

   MP4 atoms are `[size:uint32 BE][type:4 ascii] <payload>`. size === 1
   means a 64-bit largesize follows; size === 0 means the atom runs to EOF.
   The `meta` atom is the odd one out — it has a 4-byte version/flags
   header before its children, so we skip those 4 bytes when descending
   into it. The `data` atom under iTunes ilst entries has an 8-byte
   prefix (4-byte type code, 4-byte locale) before the value bytes; for
   `stik` the value is a 1-byte unsigned int. */
function readStikFromBuffer(buf: Buffer): number | null {
  const stikContainer = findAtom(buf, 0, buf.length, ['moov', 'udta', 'meta', 'ilst', 'stik']);
  if (!stikContainer) return null;
  const data = findAtom(buf, stikContainer.start, stikContainer.end, ['data']);
  if (!data) return null;
  const valueStart = data.start + 8;
  if (valueStart >= data.end) return null;
  return buf.readUInt8(valueStart);
}

function findAtom(
  buf: Buffer,
  start: number,
  end: number,
  path: string[],
): { start: number; end: number } | null {
  if (path.length === 0) return { start, end };
  const [head, ...rest] = path;
  let off = start;
  while (off + 8 <= end) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    let atomLen: number;
    let headerLen = 8;
    if (size === 1) {
      if (off + 16 > end) return null;
      const hi = buf.readUInt32BE(off + 8);
      const lo = buf.readUInt32BE(off + 12);
      atomLen = hi * 0x100000000 + lo;
      headerLen = 16;
    } else if (size === 0) {
      atomLen = end - off;
    } else {
      atomLen = size;
    }
    if (atomLen < headerLen || off + atomLen > end) return null;
    if (type === head) {
      const childStart = off + headerLen + (head === 'meta' ? 4 : 0);
      return findAtom(buf, childStart, off + atomLen, rest);
    }
    off += atomLen;
  }
  return null;
}

describe('FFMETADATA line-break escaping (#5854)', () => {
  it('escapes a multi-line value as backslash + a real newline, never backslash + n', () => {
    expect(escapeFfmetadata('Para one.\nPara two.')).toBe('Para one.\\\nPara two.');
    expect(escapeFfmetadata('a\r\nb')).toBe('a\\\nb');
  });

  it('still escapes the control characters in a multi-line value', () => {
    expect(escapeFfmetadata('a=b;c#d\\e')).toBe('a\\=b\\;c\\#d\\\\e');
  });

  it('folds a line break and its surrounding whitespace in a single-line value into one space', () => {
    expect(escapeFfmetadataLine('The\nTide')).toBe('The Tide');
    expect(escapeFfmetadataLine('The \r\n\r\n  Tide')).toBe('The Tide');
  });

  it('still escapes the control characters in a single-line value', () => {
    expect(escapeFfmetadataLine('a=b;c#d\\e')).toBe('a\\=b\\;c\\#d\\\\e');
  });

  it("treats a lone CR as a line break, because ffmpeg's reader ends a line at one", () => {
    expect(escapeFfmetadata('a\rb')).toBe('a\\\nb');
    expect(escapeFfmetadata('a\r\r\nb')).toBe('a\\\n\\\nb');
    expect(escapeFfmetadataLine('The\rTide')).toBe('The Tide');
  });

  it('strips NUL, which ends a line in the reader', () => {
    expect(escapeFfmetadata('a\0b')).toBe('ab');
    expect(escapeFfmetadataLine('a\0b')).toBe('ab');
    expect(escapeFfmetadataLine('a \0\n b')).toBe('a b');
  });

  it('keeps a value from ending in a backslash byte by appending a space', () => {
    expect(escapeFfmetadata('Foo\\')).toBe('Foo\\\\ ');
    expect(escapeFfmetadataLine('C:\\')).toBe('C:\\\\ ');
    expect(escapeFfmetadata('Foo\\\\')).toBe('Foo\\\\\\\\ ');
    expect(escapeFfmetadata('Foo')).toBe('Foo');
  });
});

/* Pure string-logic tests — no ffmpeg/ffprobe required. Locks down the
   ffmpeg concat-demuxer escaping behaviour across the #2764 refactor that
   split it out of a nested template literal (see spawn-windows-hide.test.ts
   for why the nesting itself was the problem: it desynced that guard's quote
   tracking regardless of what the escaping regex contained, hiding the real
   ffprobe/ffmpeg spawn calls below in this same file from it). These tests
   exist so a future edit to the escaping logic that changes what gets
   escaped, or reintroduces the nested-template shape, fails loudly here
   rather than only showing up as a corrupted concat-list path fed to ffmpeg. */
describe('concat-list single-quote escaping (#2764 behaviour-preserving refactor)', () => {
  it('leaves a path with no single quotes untouched', () => {
    expect(escapeConcatSingleQuotes('/audio/book/chapter-01.mp3')).toBe(
      '/audio/book/chapter-01.mp3',
    );
  });

  it("escapes an embedded single quote as close-quote, escaped-literal-quote, reopen-quote ('\\'')", () => {
    expect(escapeConcatSingleQuotes("O'Brien's Book/ch01.mp3")).toBe(
      "O'\\''Brien'\\''s Book/ch01.mp3",
    );
  });

  it('escapes multiple embedded single quotes independently', () => {
    expect(escapeConcatSingleQuotes("a'b'c")).toBe("a'\\''b'\\''c");
  });

  it("buildConcatList wraps each escaped path in file '<path>' lines, one per line, trailing newline", () => {
    const result = buildConcatList(["/a/O'Brien.mp3", '/b/plain.mp3']);
    expect(result).toBe("file '/a/O'\\''Brien.mp3'\n" + "file '/b/plain.mp3'\n");
  });

  it('buildConcatList of an empty list is just a trailing newline', () => {
    expect(buildConcatList([])).toBe('\n');
  });
});

describeIfTools('buildM4b', () => {
  let tmpRoot: string;
  let bookDir: string;
  let outPath: string;

  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'build-m4b-'));
    bookDir = join(tmpRoot, 'book');
    mkdirSync(join(bookDir, 'audio'), { recursive: true });
    outPath = join(tmpRoot, 'out.m4b');

    /* 0.2 s of silence per chapter at 24 kHz mono → ~0.6 s total. Long
       enough that AAC priming + frame quantisation can't squish chapter
       boundaries to zero. */
    const slugs = ['01-chapter-1', '02-chapter-2', '04-chapter-3'];
    for (const slug of slugs) {
      const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
      writeFileSync(join(bookDir, 'audio', `${slug}.mp3`), mp3);
    }
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /* #4236 -- ffprobe's stderr names the input path; the rejection's message must not, and the
     stderr stays on the error for the export job's log. */
  it('probeDurationSec rejects with a path-free message and keeps the stderr on the error', async () => {
    const bad = join(tmpRoot, 'not-audio.mp3');
    writeFileSync(bad, 'this is not an mp3 at all');
    const err = await probeDurationSec(bad).then(
      () => null,
      (e: Error & { ffmpegStderr?: string }) => e,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/^ffprobe exited with code \d+/);
    expect(err!.message).not.toContain(tmpRoot);
    expect(err!.message).not.toContain('not-audio.mp3');
    expect(err!.ffmpegStderr).toContain('not-audio.mp3');
  });

  /* #4236 -- the non-positive-duration rejection must not carry the input path either. A WAV with a
     header and no samples probes as a zero-length file: ffprobe exits 0 and reports duration 0. */
  it('probeDurationSec rejects a zero-length file with a path-free message', async () => {
    const empty = join(tmpRoot, 'empty-audio.wav');
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36, 4);
    header.write('WAVEfmt ', 8, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(44100, 24);
    header.writeUInt32LE(88200, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(0, 40);
    writeFileSync(empty, header);
    const err = await probeDurationSec(empty).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/^ffprobe returned non-positive duration/);
    expect(err!.message).not.toContain(tmpRoot);
    expect(err!.message).not.toContain('empty-audio.wav');
  });
  it('produces an MP4 audio file with AAC mono 44.1 kHz and one chapter per non-excluded source', async () => {
    const result = await buildM4b({ bookDir, state: makeState(), outPath });

    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(result.chapterCount).toBe(3);
    expect(result.totalDurationSec).toBeGreaterThan(0);

    /* Sniff the MP4 'ftyp' box at byte 4..8. */
    const head = readFileSync(outPath).subarray(0, 16);
    expect(head.subarray(4, 8).toString('ascii')).toBe('ftyp');

    const probe = ffprobeJson(outPath);
    const audio = probe.streams.find((s) => s.codec_type === 'audio');
    expect(audio).toBeDefined();
    expect(audio?.codec_name).toBe('aac');
    expect(audio?.channels).toBe(1);
    expect(audio?.sample_rate).toBe('44100');

    expect(probe.chapters).toHaveLength(3);
    expect(probe.chapters[0].tags?.title).toBe('Chapter 1 — Opening');
    expect(probe.chapters[1].tags?.title).toBe('Chapter 2');
    expect(probe.chapters[2].tags?.title).toBe('Chapter 3');

    /* Monotonic, no gaps: each chapter's `end` equals the next's `start`. */
    for (let i = 1; i < probe.chapters.length; i++) {
      expect(probe.chapters[i].start).toBe(probe.chapters[i - 1].end);
    }
    expect(probe.chapters[0].start).toBe(0);

    const sumChapters = probe.chapters.reduce((acc, c) => acc + (c.end - c.start), 0);
    expect(sumChapters).toBeGreaterThan(0);
  }, 30_000);

  it('reads a chapter title with a line break back as one line, not with a literal n (#5854)', async () => {
    const base = makeState();
    const titledPath = join(tmpRoot, 'multiline-title.m4b');
    await buildM4b({
      bookDir,
      state: makeState({
        chapters: [{ ...base.chapters[0], title: 'The\nTide' }, ...base.chapters.slice(1)],
      }),
      outPath: titledPath,
    });
    expect(ffprobeJson(titledPath).chapters[0].tags?.title).toBe('The Tide');
  }, 30_000);

  it('keeps the line break of a two-paragraph description on the round trip (#5854)', async () => {
    const descPath = join(tmpRoot, 'multiline-desc.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ description: 'Para one.\nPara two.' }),
      outPath: descPath,
    });
    const tags = ffprobeJson(descPath).format.tags ?? {};
    const descKey = Object.keys(tags).find((k) => k.toLowerCase() === 'description');
    expect(descKey).toBeDefined();
    expect(tags[descKey as string]).toBe('Para one.\nPara two.');
    expect(tags.synopsis).toBe('Para one.\nPara two.');
  }, 30_000);

  it('folds a line break in a book-level tag into a space on the round trip (#5854)', async () => {
    const p = join(tmpRoot, 'multiline-book-tags.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ title: 'Top\nHalf', author: 'An\r\nAuthor', narratorCredit: null }),
      outPath: p,
    });
    const tags = ffprobeJson(p).format.tags ?? {};
    expect(tags.artist).toBe('An Author');
    expect(tags.title).toBe('Top Half');
    expect(tags.album).toBe('Top Half');
    expect(tags.album_artist).toBe('An Author');
  }, 30_000);

  it('reads a lone CR in a chapter title back as a space (#5854)', async () => {
    const base = makeState();
    const p = join(tmpRoot, 'cr-title.m4b');
    await buildM4b({
      bookDir,
      state: makeState({
        chapters: [{ ...base.chapters[0], title: 'The\rTide' }, ...base.chapters.slice(1)],
      }),
      outPath: p,
    });
    expect(ffprobeJson(p).chapters[0].tags?.title).toBe('The Tide');
  }, 30_000);

  it('keeps every line break of a CR / CRLF description and strips NUL (#5854)', async () => {
    const p = join(tmpRoot, 'cr-desc.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ description: 'Para one.\rPara two.\r\r\nEn\0ds' }),
      outPath: p,
    });
    const tags = ffprobeJson(p).format.tags ?? {};
    expect(tags.description).toBe('Para one.\nPara two.\n\nEnds');
    expect(tags.synopsis).toBe('Para one.\nPara two.\n\nEnds');
    expect(tags.comment).toContain('Castwright');
  }, 30_000);

  it('keeps the next tag when a book title ends in a backslash (#5854)', async () => {
    const p = join(tmpRoot, 'backslash-title.m4b');
    await buildM4b({ bookDir, state: makeState({ title: 'Foo\\' }), outPath: p });
    const tags = ffprobeJson(p).format.tags ?? {};
    expect(tags.title).toBe('Foo\\ ');
    expect(tags.artist).toBe('Jane Narrator');
  }, 30_000);

  it('keeps synopsis and the brand stamp when a description ends in a backslash (#5854)', async () => {
    const p = join(tmpRoot, 'backslash-desc.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ description: 'Ends with \\' }),
      outPath: p,
    });
    const tags = ffprobeJson(p).format.tags ?? {};
    expect(tags.description).toBe('Ends with \\ ');
    expect(tags.synopsis).toBe('Ends with \\ ');
    expect(tags.comment).toContain('Castwright');
  }, 30_000);

  it('refuses with ExportIncompleteError when a non-excluded chapter has no audio file', async () => {
    const incompleteDir = join(tmpRoot, 'incomplete', 'audio');
    mkdirSync(incompleteDir, { recursive: true });
    const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
    writeFileSync(join(incompleteDir, '01-chapter-1.mp3'), mp3);
    /* No audio at all for chapter 2 — precheck must reject. */

    await expect(
      buildM4b({
        bookDir: join(tmpRoot, 'incomplete'),
        state: makeState(),
        outPath: join(tmpRoot, 'incomplete.m4b'),
      }),
    ).rejects.toBeInstanceOf(ExportIncompleteError);
  }, 15_000);

  describe('a chapter with no narratable text (#3507)', () => {
    const manuscriptId = 'mns_3507_m4b';
    const state = () => makeState({ manuscriptId });
    let noAudioDir: string; // chapters 1 and 4 have audio; chapter 2 has none.

    beforeAll(async () => {
      noAudioDir = join(tmpRoot, 'no-text');
      mkdirSync(join(noAudioDir, 'audio'), { recursive: true });
      const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
      for (const slug of ['01-chapter-1', '04-chapter-3']) {
        writeFileSync(join(noAudioDir, 'audio', `${slug}.mp3`), mp3);
      }
    });

    afterEach(() => removeTakes(manuscriptId));

    it('is left out when it has no audio, with no chapter mark for it', async () => {
      await seedTakes(manuscriptId, { 1: 'words', 2: 'empty', 4: 'words' });
      const out = join(tmpRoot, 'no-text.m4b');
      const result = await buildM4b({ bookDir: noAudioDir, state: state(), outPath: out });

      expect(result.chapterCount).toBe(2);
      const probe = ffprobeJson(out);
      expect(probe.chapters.map((c) => c.tags?.title)).toEqual([
        'Chapter 1 — Opening',
        'Chapter 3',
      ]);
      expect(probe.chapters[1].start).toBe(probe.chapters[0].end);
    }, 30_000);

    it.each([
      ['has words', { 1: 'words', 2: 'words', 4: 'words' } as const, []],
      ['has a [] take and a failure record', { 1: 'words', 2: 'empty', 4: 'words' } as const, [2]],
    ])('still refuses a chapter with no audio that %s', async (_label, takes, failed) => {
      await seedTakes(manuscriptId, takes, failed);
      await expect(
        buildM4b({
          bookDir: noAudioDir,
          state: state(),
          outPath: join(tmpRoot, 'no-text-refused.m4b'),
        }),
      ).rejects.toMatchObject({ name: 'ExportIncompleteError', missing: ['02-chapter-2'] });
    }, 30_000);

    it('is still exported when it has audio', async () => {
      await seedTakes(manuscriptId, { 1: 'words', 2: 'empty', 4: 'words' });
      const result = await buildM4b({
        bookDir,
        state: state(),
        outPath: join(tmpRoot, 'no-text-with-audio.m4b'),
      });
      expect(result.chapterCount).toBe(3);
    }, 30_000);

    it('refuses and writes nothing when every chapter is no-text with no audio', async () => {
      await seedTakes(manuscriptId, { 1: 'empty', 2: 'empty', 4: 'empty' });
      const emptyDir = join(tmpRoot, 'all-no-text');
      mkdirSync(join(emptyDir, 'audio'), { recursive: true });
      const out = join(tmpRoot, 'all-no-text.m4b');

      await expect(
        buildM4b({ bookDir: emptyDir, state: state(), outPath: out }),
      ).rejects.toMatchObject({
        name: 'ExportIncompleteError',
        missing: ['01-chapter-1', '02-chapter-2', '04-chapter-3'],
      });
      expect(existsSync(out)).toBe(false);
    });
  });

  it('embeds the OpenLibrary cover (.audiobook/cover.jpg) as an attached_pic when present', async () => {
    /* Plan 36 A2: when the cover-art pipeline has cached a cover for
       this book, buildM4b passes it as a third ffmpeg input and writes
       the iTunes `covr` atom with attached_pic disposition. ffprobe
       should report a video stream with codec_name=mjpeg (or png) and
       disposition.attached_pic=1; the audio stream stays unchanged. */
    const coverDir = join(bookDir, '.audiobook');
    if (!existsSync(coverDir)) mkdirSync(coverDir, { recursive: true });
    /* Tiny 1x1 baseline JPEG. The bytes only need to round-trip
       through ffmpeg's image demuxer; pixel content is irrelevant. */
    const jpegBytes = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' +
        'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/9sAQwEBAQEBAQEBAQEBAQEB' +
        'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' +
        '/8AAEQgAAQABAwERAAIRAQMRAf/EABQAAQAAAAAAAAAAAAAAAAAAAAj/xAAUAQEAAAAAAAAA' +
        'AAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8Aov8A/9k=',
      'base64',
    );
    const coverPath = join(coverDir, 'cover.jpg');
    writeFileSync(coverPath, jpegBytes);

    const outPathCover = join(tmpRoot, 'with-cover.m4b');
    await buildM4b({ bookDir, state: makeState(), outPath: outPathCover });

    const probe = ffprobeJson(outPathCover);
    const video = probe.streams.find((s) => s.codec_type === 'video');
    expect(video).toBeDefined();
    expect(video?.codec_name).toMatch(/mjpeg|png/);
    expect(video?.disposition?.attached_pic).toBe(1);
    /* Audio stream still intact. */
    const audio = probe.streams.find((s) => s.codec_type === 'audio');
    expect(audio?.codec_name).toBe('aac');

    /* Clean up so the absence-test below sees no cover file. */
    rmSync(coverPath, { force: true });
  }, 30_000);

  it('exports a cover whose JPEG carries a trailing MPEG-TS stream only after the upload re-encode (#3535)', async () => {
    /* The #3535 failure: a tiny single-channel JPEG followed by a real TS
       stream auto-probes as mpegts, so the m4b mux fails when the bytes are
       stored verbatim. ffmpeg's native mpeg2video encoder is enough to build
       the tail (no libx264 needed). */
    const tsPath = join(tmpRoot, 'tail.ts');
    const gen = spawnSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc=d=1:s=64x64:r=10', '-c:v', 'mpeg2video', '-f', 'mpegts', tsPath],
      { encoding: 'utf8', windowsHide: true },
    );
    /* Fail loudly: a silent return here would make a broken generator look like a pass. */
    expect(gen.status, String(gen.stderr)).toBe(0);
    const jpeg = await sharp({
      create: { width: 1, height: 1, channels: 3, background: '#fff' },
    })
      .toColourspace('b-w')
      .jpeg()
      .toBuffer();
    const poisoned = Buffer.concat([jpeg, readFileSync(tsPath)]);

    const probeFormat = (path: string): string => {
      const r = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'csv=p=0', path],
        { encoding: 'utf8', windowsHide: true },
      );
      return String(r.stdout).trim();
    };

    const coverDir = join(bookDir, '.audiobook');
    mkdirSync(coverDir, { recursive: true });
    const coverPath = join(coverDir, 'cover.jpg');
    try {
      /* Verbatim: ffmpeg sees the TS stream and the mux fails. */
      writeFileSync(coverPath, poisoned);
      expect(probeFormat(coverPath)).toContain('mpegts');
      const failure = await buildM4b({
        bookDir,
        state: makeState(),
        outPath: join(tmpRoot, 'poisoned.m4b'),
      }).then(
        () => null,
        (e: Error & { ffmpegStderr?: string }) => e,
      );
      expect(failure?.message).toMatch(/^ffmpeg exited with code/);
      /* #4236 -- the message is path-free; the full stderr rides on `ffmpegStderr`. */
      expect(failure?.message).not.toContain(tmpRoot);
      expect(failure?.ffmpegStderr).toBeTruthy();

      /* After the upload path's re-encode the same bytes mux cleanly. */
      writeFileSync(coverPath, await reencodeToJpeg(poisoned, { tolerant: true }));
      expect(probeFormat(coverPath)).not.toContain('mpegts');
      const fixedOut = join(tmpRoot, 'fixed.m4b');
      await buildM4b({ bookDir, state: makeState(), outPath: fixedOut });
      const video = ffprobeJson(fixedOut).streams.find((st) => st.codec_type === 'video');
      expect(video?.disposition?.attached_pic).toBe(1);
    } finally {
      rmSync(coverPath, { force: true });
    }
  }, 60_000);

  it('still produces a valid M4B with no video stream when no cover is cached on disk', async () => {
    /* Negative path — the export pipeline must remain resilient to the
       common case (user hasn't picked a cover yet). No video stream
       should land in the output. */
    const coverPath = join(bookDir, '.audiobook', 'cover.jpg');
    if (existsSync(coverPath)) rmSync(coverPath, { force: true });

    const outPathNoCover = join(tmpRoot, 'no-cover.m4b');
    await buildM4b({ bookDir, state: makeState(), outPath: outPathNoCover });

    const probe = ffprobeJson(outPathNoCover);
    expect(probe.streams.find((s) => s.codec_type === 'video')).toBeUndefined();
    expect(probe.streams.find((s) => s.codec_type === 'audio')?.codec_name).toBe('aac');
  }, 30_000);

  it('embeds the description into the M4B desc / ldes atoms when state.description is set (plan 33)', async () => {
    /* The Listen view's metadata editor now carries a free-form
       description field. FFMETADATA's `description` → mp4 `desc` atom
       (short description) and `synopsis` → `ldes` atom (long description);
       both populated with the same value so Voice, Apple Books, Plex,
       BookPlayer all surface the rich text regardless of which atom
       each prefers. ffprobe demuxes the atoms back to format tags. */
    const longDesc =
      'A short summary of the audiobook with multi-line meta — ' +
      'comma, semicolon; equals=sign, hash# — all FFMETADATA control ' +
      'chars survive escaping. Travels into the desc + ldes atoms.';
    const descPath = join(tmpRoot, 'with-desc.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ description: longDesc }),
      outPath: descPath,
    });

    const probe = ffprobeJson(descPath);
    const tags = probe.format.tags ?? {};
    /* Most ffmpeg builds map both atoms back to lowercase keys. */
    const seen = Object.keys(tags).map((k) => k.toLowerCase());
    /* At minimum the description key MUST be present and equal to the
       original (modulo the literal-newline collapsing, which we didn't
       use here). Surface every key on failure so a future ffmpeg
       upgrade that renames the key surfaces clearly. */
    const descKey = seen.find((k) => k === 'description' || k === 'desc');
    expect(
      descKey,
      `expected description/desc in format tags; got: ${seen.join(', ')}`,
    ).toBeDefined();
    const descValue = tags[descKey as keyof typeof tags] as string;
    expect(descValue).toBe(longDesc);
  }, 30_000);

  it('embeds the "Rendered with Castwright · castwright.ai" comment atom', async () => {
    /* The FFMETADATA `comment` key maps to the M4B `©cmt` atom.
       ffprobe surfaces it as `comment` in format_tags. This stamp is
       unconditional — it does not depend on the narratorCredit value. */
    const commentPath = join(tmpRoot, 'with-castwright-comment.m4b');
    await buildM4b({ bookDir, state: makeState(), outPath: commentPath });
    const probe = ffprobeJson(commentPath);
    const tags = probe.format.tags ?? {};
    const commentKey = Object.keys(tags).find((k) => k.toLowerCase() === 'comment');
    expect(
      commentKey,
      `expected a comment tag; got keys: ${Object.keys(tags).join(', ')}`,
    ).toBeDefined();
    expect(tags[commentKey as string]).toBe('Rendered with Castwright · castwright.ai');
  }, 30_000);

  it('omits desc / ldes atoms when state.description is null or blank (plan 33)', async () => {
    const blankPath = join(tmpRoot, 'no-desc.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ description: '   ' }),
      outPath: blankPath,
    });
    const probe = ffprobeJson(blankPath);
    const tags = probe.format.tags ?? {};
    const seen = Object.keys(tags).map((k) => k.toLowerCase());
    expect(seen).not.toContain('description');
    expect(seen).not.toContain('desc');
    expect(seen).not.toContain('synopsis');
    expect(seen).not.toContain('ldes');
  }, 30_000);

  it('writes the iTunes audiobook media-kind atom (stik = 2) so cross-app players treat it as an audiobook', async () => {
    /* Regression guard for plan 33 (Voice export). FFMETADATA's
       `media_type=2` round-trips through the mp4 muxer as the `stik`
       atom under `moov/udta/meta/ilst`. A future ffmpeg upgrade that
       silently drops this mapping would still play fine on Voice-Android
       (it groups every file under "audiobooks" regardless), but Apple
       Books / Plex / BookPlayer would downgrade the file to "music" —
       and we'd ship that regression without noticing. */
    const stikPath = join(tmpRoot, 'stik.m4b');
    await buildM4b({ bookDir, state: makeState(), outPath: stikPath });
    const stik = probeStik(stikPath);
    expect(stik).toBe(2);
  }, 30_000);

  it('reports monotonic progress reaching 1 on completion', async () => {
    const ratios: number[] = [];
    await buildM4b({
      bookDir,
      state: makeState(),
      outPath: join(tmpRoot, 'progress.m4b'),
      onProgress: (r) => ratios.push(r),
    });
    expect(ratios.length).toBeGreaterThan(0);
    expect(ratios[ratios.length - 1]).toBe(1);
    /* Monotonic non-decreasing — ffmpeg writes -progress ticks as
       encoding advances. */
    for (let i = 1; i < ratios.length; i++) {
      expect(ratios[i]).toBeGreaterThanOrEqual(ratios[i - 1] - 1e-9);
    }
    expect(statSync(join(tmpRoot, 'progress.m4b')).size).toBeGreaterThan(0);
  }, 30_000);

  it('omits grouping/disc for a standalone book (fs-54)', async () => {
    const out = join(tmpRoot, 'standalone.m4b');
    await buildM4b({ bookDir, state: makeState(), outPath: out });
    const tags = ffprobeJson(out).format.tags ?? {};
    expect(tags.grouping).toBeUndefined();
    expect(tags.disc).toBeUndefined();
  });

  it('emits grouping without disc when seriesPosition is null on a real series book (fs-54)', async () => {
    const out = join(tmpRoot, 'series-noseq.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ series: 'The Coalfall Saga', seriesPosition: null, isStandalone: false }),
      outPath: out,
    });
    const tags = ffprobeJson(out).format.tags ?? {};
    expect(tags.grouping).toBe('The Coalfall Saga');
    expect(tags.disc).toBeUndefined();
  });

  it('emits grouping + disc when seriesPosition is set (fs-54)', async () => {
    const out = join(tmpRoot, 'series-seq.m4b');
    await buildM4b({
      bookDir,
      state: makeState({ series: 'The Coalfall Saga', seriesPosition: 2, isStandalone: false }),
      outPath: out,
    });
    const tags = ffprobeJson(out).format.tags ?? {};
    expect(tags.grouping).toBe('The Coalfall Saga');
    expect(tags.disc).toBe('2');
  });
});

describeIfTools('buildM4b chapter-audio snapshot (#4223)', () => {
  let tmpRoot: string;
  let bookDir: string;
  let outPath: string;

  beforeEach(async () => {
    seams.onSpawn = null;
    seams.linkFails = false;
    tmpRoot = mkdtempSync(join(tmpdir(), 'build-m4b-snap-'));
    bookDir = join(tmpRoot, 'book');
    mkdirSync(join(bookDir, 'audio'), { recursive: true });
    outPath = join(tmpRoot, 'out.m4b');
    for (const slug of ['01-chapter-1', '02-chapter-2', '04-chapter-3']) {
      const mp3 = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 });
      writeFileSync(join(bookDir, 'audio', `${slug}.mp3`), mp3);
    }
  });

  afterAll(() => {
    seams.onSpawn = null;
    seams.linkFails = false;
    seams.onLink = null;
  });

  const stagingLeft = () => readdirSync(tmpRoot).filter((n) => n.includes('.staging-'));

  it('chapter marks match the audio that was concatenated when a live file is swapped after the probe', async () => {
    /* A committing render replaces the live file (new file renamed over the
       old path) with audio 5x longer, right as the concat ffmpeg spawns —
       i.e. after every probe. */
    const longer = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 1.0), 24_000, { quality: 9 });
    let swapped = false;
    seams.onSpawn = (cmd) => {
      if (cmd !== 'ffmpeg' || swapped) return;
      swapped = true;
      const tmp = join(bookDir, 'audio', '01-chapter-1.mp3.new');
      writeFileSync(tmp, longer);
      renameSync(tmp, join(bookDir, 'audio', '01-chapter-1.mp3'));
    };

    await buildM4b({ bookDir, state: makeState(), outPath });
    expect(swapped).toBe(true);

    const probe = ffprobeJson(outPath);
    const lastEnd = Math.max(...probe.chapters.map((c) => Number(c.end_time)));
    expect(Math.abs(Number(probe.format.duration) - lastEnd)).toBeLessThan(0.15);
  });

  it('chapter marks match the audio that was concatenated when a live file is swapped before the probe', async () => {
    /* The mirror image of the swap above: the replacement lands right as the
       FIRST ffprobe spawns, i.e. between the snapshot and the probes. Marks
       derived by probing the live path would then come from the new take
       while the concat still carries the snapshot's old audio. */
    const longer = await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 1.0), 24_000, { quality: 9 });
    let swapped = false;
    seams.onSpawn = (cmd) => {
      if (cmd !== 'ffprobe' || swapped) return;
      swapped = true;
      const tmp = join(bookDir, 'audio', '01-chapter-1.mp3.new');
      writeFileSync(tmp, longer);
      renameSync(tmp, join(bookDir, 'audio', '01-chapter-1.mp3'));
    };

    await buildM4b({ bookDir, state: makeState(), outPath });
    expect(swapped).toBe(true);

    const probe = ffprobeJson(outPath);
    /* Each snapshot is 0.2 s. Marks probed from the swapped live file would
       put chapter 2 at 1.0 s (the muxer then drops or clamps the marks past
       the audio's end, so the last end alone cannot show it). */
    expect(probe.chapters).toHaveLength(3);
    probe.chapters.forEach((c, i) => {
      expect(Math.abs(Number(c.start_time) - i * 0.2)).toBeLessThan(0.15);
    });
    const lastEnd = Math.max(...probe.chapters.map((c) => Number(c.end_time)));
    expect(Math.abs(Number(probe.format.duration) - lastEnd)).toBeLessThan(0.15);
  });

  it('still builds when hard-linking is impossible (copy fallback)', async () => {
    seams.linkFails = true;
    const result = await buildM4b({ bookDir, state: makeState(), outPath });
    expect(result.chapterCount).toBe(3);
    expect(statSync(outPath).size).toBeGreaterThan(0);
  });

  it('leaves no staging dir or snapshot behind on success', async () => {
    await buildM4b({ bookDir, state: makeState(), outPath });
    expect(stagingLeft()).toEqual([]);
  });

  it('leaves no staging dir or snapshot behind when the export fails after snapshotting', async () => {
    const ac = new AbortController();
    seams.onSpawn = (cmd) => {
      if (cmd === 'ffprobe') ac.abort();
    };
    await expect(
      buildM4b({ bookDir, state: makeState(), outPath, signal: ac.signal }),
    ).rejects.toThrow();
    expect(stagingLeft()).toEqual([]);
  });

  it('leaves no staging dir or snapshot behind when the export is aborted mid-snapshot', async () => {
    const ac = new AbortController();
    seams.onSpawn = null;
    seams.onLink = () => ac.abort();
    await expect(
      buildM4b({ bookDir, state: makeState(), outPath, signal: ac.signal }),
    ).rejects.toThrow();
    seams.onLink = null;
    expect(stagingLeft()).toEqual([]);
  });
});

if (!toolsPresent) {
  console.warn('[build-m4b.test.ts] ffmpeg/ffprobe missing — skipping M4B integration tests.');
}
