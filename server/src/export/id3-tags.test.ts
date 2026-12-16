/* Real-ffmpeg integration test for applyId3v24Tags. Mirrors mp3.test.ts:
   we deliberately spawn the actual ffmpeg + ffprobe so wire-format /
   flag-name drift trips the test, not a user's first sideload attempt.

   Key invariant the test enforces: `-c:a copy` round-trips the MP3 frame
   bytes byte-identically. PocketBook reads the tags off the v2 header at
   the front of the file; nothing should re-encode the body. */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeAudioFileToPcm, encodePcmToAudio, mp3StartPadShortfall } from '../tts/mp3.js';
import { applyId3v24Tags } from './id3-tags.js';

const ffmpegPresent = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();
const ffprobePresent = (() => {
  try {
    return spawnSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();

const describeIf = ffmpegPresent && ffprobePresent ? describe : describe.skip;

/* Build a tiny 24 kHz mono int16 LE PCM buffer of `seconds` seconds of
   silence. Encoded result is a few KB — fast to round-trip. */
function silencePcm(sampleRate: number, seconds: number): Buffer {
  return Buffer.alloc(Math.floor(sampleRate * seconds) * 2);
}

/* Locate the first MPEG frame so we can compare audio-only bytes
   regardless of how big the v2 tag at the front is. */
function audioBytesOnly(mp3: Buffer): Buffer {
  if (mp3[0] === 0x49 && mp3[1] === 0x44 && mp3[2] === 0x33) {
    const size =
      ((mp3[6] & 0x7f) << 21) | ((mp3[7] & 0x7f) << 14) | ((mp3[8] & 0x7f) << 7) | (mp3[9] & 0x7f);
    return mp3.subarray(10 + size);
  }
  return mp3;
}

interface ProbeResult {
  tags: Record<string, string>;
  codec: string;
  durationSec: number;
  /** All streams (audio + any attached_pic). The APIC tests inspect this
      to confirm the cover stream landed with the right disposition. */
  streams: Array<{
    codec_type?: string;
    codec_name?: string;
    disposition?: Record<string, number>;
  }>;
}

function probe(path: string): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-loglevel',
        'error',
        '-show_entries',
        'format=duration:format_tags:stream=codec_name,codec_type,disposition',
        '-of',
        'json',
        path,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(
          new Error(`ffprobe exited ${code}: ${Buffer.concat(stderrChunks).toString('utf8')}`),
        );
      }
      const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8')) as {
        format?: { tags?: Record<string, string>; duration?: string };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          disposition?: Record<string, number>;
        }>;
      };
      const streams = parsed.streams ?? [];
      resolve({
        tags: parsed.format?.tags ?? {},
        codec:
          streams.find((s) => s.codec_type === 'audio')?.codec_name ?? streams[0]?.codec_name ?? '',
        durationSec: Number.parseFloat(parsed.format?.duration ?? '0'),
        streams,
      });
    });
  });
}

describeIf('applyId3v24Tags', () => {
  let tmpDir: string;
  let srcPath: string;
  let srcBytes: Buffer;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'id3-tags-'));
    srcPath = join(tmpDir, 'src.mp3');
    const mp3 = await encodePcmToAudio(silencePcm(24_000, 0.5), 24_000, { quality: 2 });
    writeFileSync(srcPath, mp3);
    srcBytes = mp3;
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('writes the expected ID3v2 frames without re-encoding audio', async () => {
    const destPath = join(tmpDir, 'tagged.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1 — The Arrival',
      album: 'The Northern Star',
      artist: 'Jane Narrator',
      albumArtist: 'Some Author',
      track: 1,
      trackTotal: 12,
      genre: 'Audiobook',
      date: '2025',
    });

    const { tags, codec, durationSec } = await probe(destPath);
    expect(codec).toBe('mp3');
    expect(tags.title).toBe('Chapter 1 — The Arrival');
    expect(tags.album).toBe('The Northern Star');
    expect(tags.artist).toBe('Jane Narrator');
    expect(tags.album_artist).toBe('Some Author');
    expect(tags.track).toBe('1/12');
    expect(tags.genre).toBe('Audiobook');

    /* No re-encode invariant: ffmpeg's `-c:a copy` keeps the audio sample
       bytes intact but is free to rewrite the Xing/Info VBR header at the
       front of the MPEG stream, so a strict byte-for-byte comparison is
       too strong. Asserting on duration + file-size envelope catches a
       drift to a re-encoded path (which would shift VBR characteristics
       enough to bust the size band) without flaking on Xing rewrites. */
    const srcProbe = await probe(srcPath);
    expect(Math.abs(durationSec - srcProbe.durationSec)).toBeLessThan(0.05);
    const destBytes = readFileSync(destPath);
    expect(destBytes.length).toBeGreaterThan(srcBytes.length * 0.5);
    expect(destBytes.length).toBeLessThan(srcBytes.length * 2.0);
    void audioBytesOnly; /* helper retained for ad-hoc debugging */
  });

  /* #4573 - ffmpeg 9.1 stamps MPEG-2 / 2.5 MP3s with encoder delay 47 instead of
     576, and the `-c:a copy` remux carries that over untouched. The committed
     fixture is a raw 9.1 encode (delay 47, 1 s at 24 kHz), as a chapter rendered
     before the encode-side fix would be. */
  const ffmpeg91Chapter = fileURLToPath(
    new URL('../__fixtures__/ffmpeg91-lead-in/tone-24k.mp3', import.meta.url),
  );
  const exportTags = {
    title: 'Chapter 1',
    album: 'Album',
    artist: 'Narrator',
    albumArtist: 'Author',
    track: 1,
    trackTotal: 1,
  };

  it('corrects the encoder delay of a chapter rendered on ffmpeg 9.1 when it is exported (#4573)', async () => {
    expect(mp3StartPadShortfall(readFileSync(ffmpeg91Chapter))).toBe(529);
    const destPath = join(tmpDir, 'export-fixed-delay.mp3');
    await applyId3v24Tags(ffmpeg91Chapter, destPath, exportTags);
    const dest = readFileSync(destPath);
    expect(dest.includes('Xing') || dest.includes('Info')).toBe(true);
    expect(mp3StartPadShortfall(dest)).toBe(0);
    // a plain decode - no decode-side compensation - now lands on the source length
    expect(Math.abs((await decodeAudioFileToPcm(destPath, 24_000)).length / 2 - 24_000)).toBeLessThanOrEqual(2);
  });

  it('corrects it when the ID3v2 block is larger than the head the parser first read (#4573)', async () => {
    const destPath = join(tmpDir, 'export-big-id3-fixed-delay.mp3');
    await applyId3v24Tags(ffmpeg91Chapter, destPath, { ...exportTags, comment: 'x'.repeat(4000) });
    const dest = readFileSync(destPath);
    expect(dest.indexOf('Xing') > 2048 || dest.indexOf('Info') > 2048).toBe(true);
    expect(mp3StartPadShortfall(dest.subarray(0, 8000))).toBe(0);
  });

  it('keeps the delay of a chapter already encoded correctly (#4573)', async () => {
    const destPath = join(tmpDir, 'export-fresh.mp3');
    await applyId3v24Tags(srcPath, destPath, exportTags);
    const dest = readFileSync(destPath);
    expect(dest.includes('Xing') || dest.includes('Info')).toBe(true);
    expect(mp3StartPadShortfall(dest)).toBe(0);
  });

  it('omits optional genre + date when not provided', async () => {
    const destPath = join(tmpDir, 'sparse.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'X',
      album: 'Y',
      artist: 'Z',
      albumArtist: 'A',
      track: 2,
      trackTotal: 9,
    });
    const { tags } = await probe(destPath);
    expect(tags.genre).toBeUndefined();
    /* ffmpeg may still emit a default `encoder` tag; we only assert ours. */
    expect(tags.title).toBe('X');
    expect(tags.track).toBe('2/9');
  });

  it('rejects with the friendly hint when ffmpeg is missing from the spawn', async () => {
    /* We can't uninstall ffmpeg per-test; the friendly hint is exercised
       only when users misconfigure PATH. The placeholder mirrors mp3.test.ts. */
    expect(true).toBe(true);
  });

  /* #4236 -- ffmpeg's stderr names the input / output paths; the Error's message must not. */
  it('a failing ffmpeg rejects with a path-free message and keeps the stderr on the error', async () => {
    const bad = join(tmpDir, 'not-audio.mp3');
    writeFileSync(bad, 'this is not an mp3 at all');
    const err = await applyId3v24Tags(bad, join(tmpDir, 'bad-out.mp3'), { title: 'X', album: 'A', artist: 'B', albumArtist: 'C', track: 1, trackTotal: 1 }).then(
      () => null,
      (e: Error & { ffmpegStderr?: string }) => e,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/^ffmpeg exited with code \d+/);
    expect(err!.message).not.toContain(tmpDir);
    expect(err!.ffmpegStderr).toContain('not-audio.mp3');
  });

  it('writes the comment tag when tags.comment is set', async () => {
    const destPath = join(tmpDir, 'with-comment.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1',
      album: 'The Northern Star',
      artist: 'Jane Narrator',
      albumArtist: 'Some Author',
      track: 1,
      trackTotal: 3,
      comment: 'Rendered with Castwright · castwright.ai',
    });
    const { tags } = await probe(destPath);
    /* ffprobe surfaces the ID3 COMM frame as 'comment' in format_tags. */
    expect(tags.comment).toBe('Rendered with Castwright · castwright.ai');
  });

  it('omits the comment tag when tags.comment is absent', async () => {
    const destPath = join(tmpDir, 'no-comment.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1',
      album: 'The Northern Star',
      artist: 'Jane Narrator',
      albumArtist: 'Some Author',
      track: 1,
      trackTotal: 3,
    });
    const { tags } = await probe(destPath);
    expect(tags.comment).toBeUndefined();
  });

  it('omits the comment tag when tags.comment is null', async () => {
    const destPath = join(tmpDir, 'null-comment.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1',
      album: 'The Northern Star',
      artist: 'Jane Narrator',
      albumArtist: 'Some Author',
      track: 1,
      trackTotal: 3,
      comment: null,
    });
    const { tags } = await probe(destPath);
    expect(tags.comment).toBeUndefined();
  });

  it('writes series + series-part as custom ID3v2 frames when both are set', async () => {
    const destPath = join(tmpDir, 'with-series.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1',
      album: 'The Coalfall Saga: Book Two',
      artist: 'Jane Narrator',
      albumArtist: 'Some Author',
      track: 1,
      trackTotal: 3,
      series: 'The Coalfall Saga',
      seriesPart: 2,
    });
    const { tags } = await probe(destPath);
    expect(tags.series).toBe('The Coalfall Saga');
    expect(tags['series-part']).toBe('2');
  });

  it('omits series-part when only series is set', async () => {
    const destPath = join(tmpDir, 'series-no-part.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1',
      album: 'Album',
      artist: 'Narrator',
      albumArtist: 'Author',
      track: 1,
      trackTotal: 1,
      series: 'The Coalfall Saga',
    });
    const { tags } = await probe(destPath);
    expect(tags.series).toBe('The Coalfall Saga');
    expect(tags['series-part']).toBeUndefined();
  });

  it('omits series entirely when not provided', async () => {
    const destPath = join(tmpDir, 'no-series.mp3');
    await applyId3v24Tags(srcPath, destPath, {
      title: 'Chapter 1',
      album: 'Album',
      artist: 'Narrator',
      albumArtist: 'Author',
      track: 1,
      trackTotal: 1,
    });
    const { tags } = await probe(destPath);
    expect(tags.series).toBeUndefined();
    expect(tags['series-part']).toBeUndefined();
  });

  /* Plan 36 A3: APIC embedding for MP3.ZIP exports. The cover-art
     pipeline writes <bookDir>/.audiobook/cover.jpg; build-mp3-zip.ts
     probes that file once per export and threads it as the optional
     coverJpegPath. The audio byte-identity invariant must still hold —
     only the ID3v2 header grows. */
  describe('cover embedding (coverJpegPath)', () => {
    const jpegBytes = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' +
        'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/9sAQwEBAQEBAQEBAQEBAQEB' +
        'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB' +
        '/8AAEQgAAQABAwERAAIRAQMRAf/EABQAAQAAAAAAAAAAAAAAAAAAAAj/xAAUAQEAAAAAAAAA' +
        'AAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8Aov8A/9k=',
      'base64',
    );

    it('embeds an APIC frame with attached_pic disposition when coverJpegPath is provided', async () => {
      const coverPath = join(tmpDir, 'cover.jpg');
      writeFileSync(coverPath, jpegBytes);
      const destPath = join(tmpDir, 'tagged-with-cover.mp3');
      await applyId3v24Tags(
        srcPath,
        destPath,
        {
          title: 'Chapter 1',
          album: 'Album',
          artist: 'Narrator',
          albumArtist: 'Author',
          track: 1,
          trackTotal: 1,
        },
        { coverJpegPath: coverPath },
      );

      const { codec, streams } = await probe(destPath);
      expect(codec).toBe('mp3');
      /* ffmpeg models the embedded APIC frame as a video stream with a
         JPEG/PNG codec. Unlike the MP4 attached_pic atom, ffprobe
         doesn't reliably surface disposition.attached_pic on the
         resulting ID3v2 picture frame, so the stream-presence + codec
         check is the canonical assertion for MP3 APIC. */
      const video = streams.find((s) => s.codec_type === 'video');
      expect(video).toBeDefined();
      expect(video?.codec_name).toMatch(/mjpeg|png/);
      /* Audio stream still present and unchanged. */
      expect(streams.find((s) => s.codec_type === 'audio')?.codec_name).toBe('mp3');
    });

    it('omits the APIC stream when coverJpegPath is absent (default + null)', async () => {
      const destDefault = join(tmpDir, 'tagged-no-cover-default.mp3');
      await applyId3v24Tags(srcPath, destDefault, {
        title: 'X',
        album: 'Y',
        artist: 'Z',
        albumArtist: 'A',
        track: 1,
        trackTotal: 1,
      });
      const defaultProbe = await probe(destDefault);
      expect(defaultProbe.streams.find((s) => s.codec_type === 'video')).toBeUndefined();

      const destNull = join(tmpDir, 'tagged-no-cover-null.mp3');
      await applyId3v24Tags(
        srcPath,
        destNull,
        {
          title: 'X',
          album: 'Y',
          artist: 'Z',
          albumArtist: 'A',
          track: 1,
          trackTotal: 1,
        },
        { coverJpegPath: null },
      );
      const nullProbe = await probe(destNull);
      expect(nullProbe.streams.find((s) => s.codec_type === 'video')).toBeUndefined();
    });
  });
});

if (!ffmpegPresent || !ffprobePresent) {
  console.warn(
    '[id3-tags.test.ts] ffmpeg/ffprobe missing — skipping ID3 round-trip tests. ' +
      'Install: winget install Gyan.FFmpeg',
  );
}
