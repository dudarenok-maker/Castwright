/* M4B packer — Phase B of the audiobook export pipeline.

   Concats the per-chapter MP3s into a single AAC-LC file with
   QuickTime-style chapter atoms via an FFMETADATA sidecar. PocketBook
   surfaces the resulting `.m4b` under Audiobooks (not Music), with
   chapter UI and resume-position state — see
   `docs/features/archive/32-audiobook-export.md`.

   Re-encodes (unlike Phase A's MP3.ZIP which is `-c:a copy`): 24 kHz
   mono MP3 → 44.1 kHz mono AAC-LC @ 96 kbps. The re-encode tolerates
   any source sample-rate mismatch (concat-demux + stream-copy is the
   classic source of click-at-boundary glitches; the re-encode path
   sidesteps that entirely).

   Refuses with `ExportIncompleteError` (re-exported from
   build-mp3-zip.ts) when any chapter `exportableChapters` returns lacks a
   current `.mp3`. Callers turn that into a 409 with a "Regenerate missing
   chapters" hint, identical to the MP3.ZIP path. */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, stat, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { audioDir, coverImagePath } from '../workspace/paths.js';
import { findChapterAudio, liveAudioPath } from '../workspace/chapter-take.js';
import { ffmpegFailure } from '../tts/ffmpeg-failure.js';
import { ExportIncompleteError } from './build-mp3-zip.js';
import { exportableChapters } from './exportable-chapters.js';
import { artistForExport } from './narrator-credit.js';
import type { BookStateJson } from '../workspace/scan.js';

export { ExportIncompleteError } from './build-mp3-zip.js';

export interface BuildM4bOptions {
  bookDir: string;
  state: BookStateJson;
  outPath: string;
  /** Optional progress callback — fires as ffmpeg writes `-progress` ticks
      to stdout. Ratio is 0..1 over the *total* expected duration. */
  onProgress?: (ratio: number) => void;
  /** Optional cancellation signal — checked between probe iterations and
      before the ffmpeg spawn; the running ffmpeg is killed via SIGTERM
      if the signal trips mid-mux. */
  signal?: AbortSignal;
}

export interface BuildM4bResult {
  sizeBytes: number;
  chapterCount: number;
  totalDurationSec: number;
}

export async function buildM4b(opts: BuildM4bOptions): Promise<BuildM4bResult> {
  const { bookDir, state, outPath, onProgress, signal } = opts;

  const chapters = await exportableChapters(bookDir, state);

  /* Same precheck as buildMp3Zip — both formats require a current MP3
     for every chapter the export covers. Surface ALL missing slugs in one
     shot. */
  const root = audioDir(bookDir);
  const missing: string[] = [];
  const resolved: Array<{ chapter: (typeof chapters)[number]; mp3Path: string }> = [];
  for (const chapter of chapters) {
    const audio = findChapterAudio(root, chapter.slug);
    if (!audio) {
      missing.push(chapter.slug);
      continue;
    }
    resolved.push({ chapter, mp3Path: audio.path });
  }
  if (missing.length > 0) throw new ExportIncompleteError(missing);

  const stagingDir = `${outPath}.staging-${process.pid}-${Date.now()}`;
  await mkdir(stagingDir, { recursive: true });

  try {
    /* Snapshot every chapter MP3 into the staging dir BEFORE probing, then
       probe and concat from the snapshots. An m4b export is a long job that
       holds no book-op, so a chapter render can commit between the probe
       and the concat; reading the live files twice would ship the new audio
       under the old durations (#4223). A hard link is free on the same
       volume and keeps the old bytes when a render replaces the live file;
       fall back to a copy when linking isn't possible. */
    const snapshots: string[] = [];
    for (let i = 0; i < resolved.length; i++) {
      signal?.throwIfAborted();
      const snapshotPath = liveAudioPath(stagingDir, `chapter-${i}`, 'mp3');
      try {
        await link(resolved[i].mp3Path, snapshotPath);
      } catch {
        await copyFile(resolved[i].mp3Path, snapshotPath);
      }
      snapshots.push(snapshotPath);
    }

    /* Probe each MP3 for its exact duration. We can't derive chapter
       ends from the post-encode probe — AAC priming samples and concat
       padding shift offsets by a few ms per chapter, which is enough to
       show wrong durations in some players. The per-source-MP3 duration
       is the source of truth for the chapter timestamps. */
    const durationsSec: number[] = [];
    for (const snapshotPath of snapshots) {
      signal?.throwIfAborted();
      durationsSec.push(await probeDurationSec(snapshotPath));
    }
    signal?.throwIfAborted();
    const totalDurationSec = durationsSec.reduce((a, b) => a + b, 0);

    const ffmetadataPath = join(stagingDir, 'FFMETADATA.txt');
    const concatPath = join(stagingDir, 'concat.txt');

    await writeFile(
      ffmetadataPath,
      buildFfmetadata(
        state,
        resolved.map((r) => r.chapter),
        durationsSec,
      ),
      'utf8',
    );
    await writeFile(concatPath, buildConcatList(snapshots), 'utf8');

    /* Plan 36 A2: pipe the cached OpenLibrary cover into the M4B as the
       iTunes `covr` atom when one exists for this book. The cover-art
       pipeline writes `<bookDir>/.audiobook/cover.jpg` after a successful
       fetch; if the file is absent (no cover picked, or DELETE cleared
       it) we skip the input entirely so the export still ships — same
       resilience PocketBook / Voice / Apple Books / BookPlayer rely on. */
    const cover = coverImagePath(bookDir);
    const coverPath = existsSync(cover) ? cover : null;

    await runFfmpegMux({
      concatPath,
      ffmetadataPath,
      coverPath,
      outPath,
      totalDurationSec,
      onProgress,
      signal,
    });

    const finalStat = await stat(outPath);
    return {
      sizeBytes: finalStat.size,
      chapterCount: resolved.length,
      totalDurationSec,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ---- FFMETADATA + concat list -------------------------------------- */

/* The FFMETADATA spec uses `=`, `;`, `#`, `\`, and newline as control
   characters; backslash-prefix them in tag values. The reader treats
   backslash + `n` as the letter `n`, so a line break is written as a
   backslash followed by a real newline (#5854). Only the multi-line tags
   (description / synopsis) keep their line breaks; every other tag goes
   through `escapeFfmetadataLine`, which folds them into one space (we
   never want a multi-line chapter title — most players truncate at the
   first newline anyway). */
export function escapeFfmetadata(value: string): string {
  const escaped = value
    .replace(/\0/g, '') // NUL ends a line in the reader
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\r\n|\r|\n/g, '\\\n'); // a lone CR ends a line too
  /* The reader decides a line continues from the raw previous BYTE, not
     from escape state, so a value whose last byte is a backslash (even an
     escaped `\\`) swallows the next line. Pad with one space instead. */
  return escaped.endsWith('\\') ? `${escaped} ` : escaped;
}

export function escapeFfmetadataLine(value: string): string {
  return escapeFfmetadata(value.replace(/\0/g, '').replace(/\s*(?:\r\n|\r|\n)+\s*/g, ' '));
}

function buildFfmetadata(
  state: BookStateJson,
  chapters: BookStateJson['chapters'],
  durationsSec: number[],
): string {
  const lines: string[] = [';FFMETADATA1'];

  const artist = artistForExport(state);
  lines.push(`title=${escapeFfmetadataLine(state.title)}`);
  lines.push(`artist=${escapeFfmetadataLine(artist)}`);
  lines.push(`album=${escapeFfmetadataLine(state.title)}`);
  lines.push(`album_artist=${escapeFfmetadataLine(state.author)}`);
  if (state.genre) lines.push(`genre=${escapeFfmetadataLine(state.genre)}`);
  if (state.publicationDate) lines.push(`date=${escapeFfmetadataLine(state.publicationDate)}`);
  /* fs-54 — series metadata via the MP4 `grouping` (©grp) / `disc` (©disk)
     atoms — the closest ffmpeg-recognized fields for "which collection" /
     "position in that collection". There is no dedicated MP4 series atom,
     and an arbitrary `series=`/`series-part=` key (or a `----:` freeform
     atom) is silently dropped by ffmpeg's mov muxer (verified against real
     ffmpeg — unlike the ID3 muxer's TXXX fallback in id3-tags.ts, mov has
     no generic unknown-key fallback). Gate is `!isStandalone && !!series`,
     NOT presence of `series` alone: a standalone book still carries a real
     (non-empty) string in that field, so `isStandalone` — the codebase's
     own established discriminator (server/src/routes/cast-design.ts:555,
     qwen-voice.ts:565, single-design.ts:260) — is the correct gate. `disc`
     is an independently-optional sub-field: a real series book can have a
     null `seriesPosition` when its source has no numeric index
     (server/src/parsers/epub.ts). */
  const hasSeries = state.isStandalone !== true && !!state.series?.trim();
  if (hasSeries) {
    lines.push(`grouping=${escapeFfmetadataLine(state.series)}`);
    if (state.seriesPosition != null) {
      lines.push(`disc=${escapeFfmetadataLine(String(state.seriesPosition))}`);
    }
  }
  /* Plan 33 — long-form "about this audiobook" copy. ffmpeg's mp4 muxer
     maps `description` → iTunes `desc` atom (short description) and
     `synopsis` → `ldes` atom (long description). Both M4B-reader apps
     surface different fields; populate both with the same value when
     a description is set so Voice, Plex, Apple Books all show rich
     text regardless of which atom each prefers. */
  const desc = state.description && state.description.trim();
  if (desc) {
    lines.push(`description=${escapeFfmetadata(desc)}`);
    lines.push(`synopsis=${escapeFfmetadata(desc)}`);
  }
  /* Castwright brand stamp — the `comment` / `©cmt` atom surfaces in
     Apple Books / Plex / Voice-Android "info" panels. The comment stamp
     always carries the brand regardless of the artist/narrator setting. */
  lines.push(`comment=${escapeFfmetadataLine('Rendered with Castwright · castwright.ai')}`);
  /* iTunes audiobook media kind — flips Apple/QuickTime players from
     'Music' to 'Audiobook'. Harmless on players that ignore it. */
  lines.push(`media_type=2`);
  lines.push('');

  let cursorMs = 0;
  for (let i = 0; i < chapters.length; i++) {
    const durMs = Math.max(1, Math.round(durationsSec[i] * 1000));
    const start = cursorMs;
    const end = cursorMs + durMs;
    lines.push('[CHAPTER]');
    lines.push('TIMEBASE=1/1000');
    lines.push(`START=${start}`);
    lines.push(`END=${end}`);
    lines.push(`title=${escapeFfmetadataLine(chapters[i].title)}`);
    lines.push('');
    cursorMs = end;
  }

  return lines.join('\n');
}

/* ffmpeg concat-demuxer escape for a single path: embedded single-quotes
   become '\'' (close-quote, escaped-literal-quote, reopen-quote). Split out
   of buildConcatList below so the outer template literal never nests a
   second template literal inside its own ${...} interpolation — a nested
   backtick-in-backtick, independent of the regex it contained, desyncs the
   spawn-windows-hide guard's naive (non-nesting-aware) quote scanner and
   hides real spawn calls later in this file from it (#2747/#2764: mutation-
   tested — deleting windowsHide from either the ffprobe or ffmpeg spawn below
   now reddens the guard; before this restructuring it did not, regardless of
   the regex fix, because the guard never got far enough to see either call).
   The regex below also escapes its single-quote as ', not a literal
   quote char, so the regex literal itself is unambiguous to that same
   scanner if it is ever reached at top level (see the guard's own tests for
   that case). Both changes are behaviour-preserving: the escaped runtime
   string is still '\''. */
export function escapeConcatSingleQuotes(p: string): string {
  return p.replace(/\u0027/g, "'\\''");
}

/* Concat demuxer file: one `file '<path>'` per chapter. Single-quotes
   are the only delimiter that survives backslashes on Windows; embedded
   single-quotes escape as `'\''`. */
export function buildConcatList(paths: string[]): string {
  return paths.map((p) => `file '${escapeConcatSingleQuotes(p)}'`).join('\n') + '\n';
}

/* ---- ffprobe / ffmpeg child-process helpers ------------------------ */

export function probeDurationSec(mp3Path: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const args = [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=nw=1:nk=1',
      mp3Path,
    ];
    const child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));
    child.on('error', (err) =>
      reject(
        new Error(
          `Failed to spawn ffprobe: ${err.message}. ` +
            `Install ffmpeg and ensure ffprobe is on PATH (winget install Gyan.FFmpeg).`,
        ),
      ),
    );
    child.on('close', (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        /* #4236 -- stderr and mp3Path are absolute paths; the message is path-free, the
           full stderr rides on `ffmpegStderr`. */
        return reject(ffmpegFailure('ffprobe', code, stderr));
      }
      const raw = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) {
        return reject(new Error(`ffprobe returned non-positive duration: ${raw}`));
      }
      resolve(num);
    });
  });
}

interface RunFfmpegMuxOptions {
  concatPath: string;
  ffmetadataPath: string;
  /** Optional path to a JPEG/PNG cover. When present, ffmpeg adds it as a
      third input and writes the iTunes `covr` atom + `attached_pic`
      disposition. Stream-copied — no re-encode of the cover bytes. */
  coverPath: string | null;
  outPath: string;
  totalDurationSec: number;
  onProgress?: (ratio: number) => void;
  signal?: AbortSignal;
}

function runFfmpegMux(opts: RunFfmpegMuxOptions): Promise<void> {
  const { concatPath, ffmetadataPath, coverPath, outPath, totalDurationSec, onProgress, signal } =
    opts;
  const totalUs = Math.max(1, Math.round(totalDurationSec * 1_000_000));

  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
      );
      return;
    }
    /* Inputs: concat-demuxed MP3s [0], FFMETADATA sidecar [1], and
       optionally the cover JPEG [2]. When the cover is present we map
       its video stream into the output with `attached_pic` disposition
       so iOS / Apple / Plex / BookPlayer treat it as the album art
       rather than a video track. Stream-copied (-c:v copy) — the source
       JPEG bytes are preserved verbatim. */
    const args = [
      '-y',
      '-loglevel',
      'error',
      '-progress',
      'pipe:1',
      '-nostats',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatPath,
      '-i',
      ffmetadataPath,
      ...(coverPath ? ['-i', coverPath] : []),
      '-map',
      '0:a',
      ...(coverPath ? ['-map', '2:v', '-c:v', 'copy', '-disposition:v:0', 'attached_pic'] : []),
      '-map_metadata',
      '1',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-ar',
      '44100',
      '-ac',
      '1',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outPath,
    ];
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stderrChunks: Buffer[] = [];

    /* Bridge AbortSignal → child process. ffmpeg responds to SIGTERM on
       Windows by exiting non-zero (the close handler below resolves
       reject) — combined with the `cancelled` flag we set here, the
       caller can distinguish an abort from a real failure. */
    let cancelledByAbort = false;
    const onAbort = () => {
      cancelledByAbort = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* already exited */
      }
    };
    signal?.addEventListener('abort', onAbort);

    let stdoutBuf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (!onProgress) return;
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const key = line.slice(0, eq).trim();
        const value = line.slice(eq + 1).trim();
        /* `out_time_us` is microseconds (the trailing `_us` is correct
           despite the historical `_ms` alias also being present — both
           are microseconds in current ffmpeg builds; we prefer `_us`). */
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const us = Number(value);
          if (Number.isFinite(us) && us >= 0) {
            const ratio = Math.min(1, Math.max(0, us / totalUs));
            onProgress(ratio);
          }
        } else if (key === 'progress' && value === 'end') {
          onProgress(1);
        }
      }
    });
    child.stderr.on('data', (c) => stderrChunks.push(c));

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(
        new Error(
          `Failed to spawn ffmpeg: ${err.message}. ` +
            `Install ffmpeg and ensure it is on PATH (winget install Gyan.FFmpeg).`,
        ),
      );
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (cancelledByAbort) {
        return reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('Aborted', 'AbortError'),
        );
      }
      if (code === 0) return resolve();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      reject(ffmpegFailure('ffmpeg', code, stderr));
    });
  });
}
