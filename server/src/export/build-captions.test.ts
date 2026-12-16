import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  copyFileSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { unlink } from 'node:fs/promises';
import { removeTakes, seedTakes } from '../test-utils/analysis-takes.js';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePcmToAudio } from '../tts/mp3.js';
import { buildCaptions, ExportIncompleteError } from './build-captions.js';
import { probeDurationSec } from './build-m4b.js';
import { transcribeSegment } from '../tts/transcribe-client.js';
import type { BookStateJson } from '../workspace/scan.js';

/* Task-7-fix — probeDurationSec is mocked so the multi-chapter cumulative-
   offset test below isn't at the mercy of mp3-encoder padding drift when
   asserting exact cue timestamps (build-captions.ts is this module's only
   importer of probeDurationSec — see build-m4b.ts). transcribeSegment is
   mocked the same way caption-cues.test.ts mocks it (the ASR sidecar
   transport boundary); decodeAudioToPcm/readFile still run for real against
   this file's real ffmpeg-encoded fixture audio. */
vi.mock('./build-m4b.js', () => ({ probeDurationSec: vi.fn(async () => 0) }));
vi.mock('../tts/transcribe-client.js', () => ({ transcribeSegment: vi.fn() }));

/* Behavioral regression for the ZipFile-level `zip.on('error', rejectBuild)`
   listener that build-captions.ts's per-chapter branch picks up via
   `createZipWritePipeline` (build-mp3-zip.ts:159) — shared with buildMp3Zip
   and buildCodecZip, not a build-captions.ts-local listener. Real yazl
   never routes an addBuffer-path failure through ZipFile's own 'error'
   event (only addFile/addReadStream's read-stream-error and
   byte-count-mismatch paths do — see node_modules/yazl/index.js), so there
   is no code-path-only way to provoke a genuine internal yazl error here.
   Instead we intercept the `ZipFile` export itself and give it a
   test-controlled way to emit 'error' on the INSTANCE, at a moment chosen
   to mirror how yazl's own internal error emissions actually happen: from
   an async callback (an fs.stat callback, a stream 'end' handler), never
   synchronously during construction.

   That timing choice is load-bearing, not cosmetic: `new Promise((resolve,
   reject) => { const zip = new ZipFile(); ... })`'s executor runs
   synchronously, and the Promise constructor auto-catches any *synchronous*
   throw inside its executor and turns it into a rejection — with or
   without `zip.on('error', reject)` ever being wired. Emitting synchronously
   from the constructor would "pass" even with the fix line deleted, for the
   wrong reason (JS's own executor-throw-to-rejection, not build-captions.ts's
   deliberate forwarding). Scheduling the emit via `process.nextTick` moves
   it outside that synchronous frame — same as yazl's real internal error
   sites — so an absent `zip.on('error', reject)` reproduces the real bug:
   the emit has zero listeners, Node throws it as a process-level
   `uncaughtException`, and `buildCaptions`'s promise never settles.
   `process.nextTick` (rather than `setImmediate`) also wins the race
   against yazl's own real completion path deterministically: it's
   scheduled at ZipFile construction time, before the per-chapter loop's
   `addBuffer` calls even run, and Node drains the entire nextTick queue —
   FIFO, so ours fires first — before any zlib thread-pool callback
   (`addBuffer`'s own deflate step) can complete. */
let triggerZipFileError: Error | null = null;
vi.mock('yazl', async (importOriginal) => {
  const real = await importOriginal<typeof import('yazl')>();
  class TestZipFile extends real.ZipFile {
    constructor() {
      super();
      if (triggerZipFileError) {
        const err = triggerZipFileError;
        process.nextTick(() => {
          this.emit('error', err);
        });
      }
    }
  }
  return { ...real, ZipFile: TestZipFile };
});

const ffmpegPresent = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
const describeIfFfmpeg = ffmpegPresent ? describe : describe.skip;

let bookDir: string;
let state: BookStateJson;

function silencePcm(seconds: number, sampleRate = 24000): Buffer {
  return Buffer.alloc(Math.floor(seconds * sampleRate) * 2);
}

beforeAll(async () => {
  bookDir = mkdtempSync(join(tmpdir(), 'build-captions-test-'));
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });

  state = {
    bookId: 'bk_test',
    title: 'The Coalfall Test',
    author: 'Test Author',
    chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
  } as BookStateJson;

  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({
    characters: [{ id: 'narrator', name: 'Narrator' }, { id: 'mira', name: 'Mira' }],
  }));
  writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({
    sentences: [
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'It was a dark night.' },
      { id: 2, chapterId: 1, characterId: 'mira', text: 'Who goes there?' },
    ],
  }));
  writeFileSync(join(bookDir, 'audio', '01-chapter-one.segments.json'), JSON.stringify({
    bookId: 'bk_test',
    chapterId: 1,
    chapterTitle: 'Chapter One',
    durationSec: 3,
    sampleRate: 24000,
    modelKey: 'kokoro-v1',
    synthesizedAt: new Date().toISOString(),
    segments: [
      { groupIndex: 0, characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1.5 },
      { groupIndex: 1, characterId: 'mira', sentenceIds: [2], startSec: 1.5, endSec: 3 },
    ],
  }));

  const pcm = silencePcm(3);
  const mp3 = await encodePcmToAudio(pcm, 24000, { format: 'mp3', quality: 2 });
  writeFileSync(join(bookDir, 'audio', '01-chapter-one.mp3'), mp3);
});

afterAll(() => {
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describeIfFfmpeg('buildCaptions', () => {
  it('builds a whole-book .srt with cumulative offsets from manuscript-edits.json text', async () => {
    const outPath = join(bookDir, 'out.srt');
    const result = await buildCaptions({
      bookDir,
      state,
      captionFileFormat: 'srt',
      captionGranularity: 'sentence',
      captionScope: 'whole-book',
      outPath,
    });
    expect(result.sizeBytes).toBeGreaterThan(0);
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(outPath, 'utf8');
    expect(text).toContain('Narrator: It was a dark night.');
    expect(text).toContain('Mira: Who goes there?');
    expect(text).toContain('00:00:00,000 --> 00:00:01,500');
    // The fixture's segments.json carries no textHash (pre-#1105 shape) —
    // sentence/line granularity can't verify it's still current.
    expect(result.warning).toMatch(/couldn\u0027t fully verify/);
  });

  it('sets no warning when every segment carries a matching textHash', async () => {
    const { textHashForStale } = await import('../audio/segments-io.js');
    const freshDir = mkdtempSync(join(tmpdir(), 'build-captions-fresh-'));
    mkdirSync(join(freshDir, 'audio'), { recursive: true });
    mkdirSync(join(freshDir, '.audiobook'), { recursive: true });
    try {
      writeFileSync(join(freshDir, '.audiobook', 'cast.json'), JSON.stringify({
        characters: [{ id: 'narrator', name: 'Narrator' }],
      }));
      writeFileSync(join(freshDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({
        sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Fresh sentence.' }],
      }));
      writeFileSync(join(freshDir, 'audio', '01-chapter-one.segments.json'), JSON.stringify({
        bookId: 'bk_fresh',
        chapterId: 1,
        chapterTitle: 'Chapter One',
        durationSec: 1,
        sampleRate: 24000,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          {
            groupIndex: 0,
            characterId: 'narrator',
            sentenceIds: [1],
            startSec: 0,
            endSec: 1,
            textHash: textHashForStale('Fresh sentence.'),
          },
        ],
      }));
      const pcm = silencePcm(1);
      const mp3 = await encodePcmToAudio(pcm, 24000, { format: 'mp3', quality: 2 });
      writeFileSync(join(freshDir, 'audio', '01-chapter-one.mp3'), mp3);

      const result = await buildCaptions({
        bookDir: freshDir,
        state: { ...state, chapters: [state.chapters[0]] } as BookStateJson,
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'whole-book',
        outPath: join(freshDir, 'out.srt'),
      });
      expect(result.warning).toBeUndefined();
    } finally {
      rmSync(freshDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('builds a per-chapter .zip with one entry per chapter', async () => {
    const outPath = join(bookDir, 'out.zip');
    const result = await buildCaptions({
      bookDir,
      state,
      captionFileFormat: 'vtt',
      captionGranularity: 'line',
      captionScope: 'per-chapter',
      outPath,
    });
    expect(result.sizeBytes).toBeGreaterThan(0);
  });

  /* Finding 1 (independent review of the crash fix): the per-chapter zip
     branch (the SECOND per-chapter loop, which packs already-computed
     cues into the zip) accepted a `signal` option in BuildCaptionsOptions
     but never consulted it anywhere in its own write path — an abort
     landing after cue computation but before/during the zip write did
     nothing; the build ran to completion regardless. Fixed by adding the
     same `signal?.throwIfAborted()` check between chapters that the other
     two zip builders already had.

     Aborting from `onProgress` — fired once per chapter by the FIRST loop
     (cue computation), which already called `throwIfAborted()` even
     before this fix — lands the abort exactly between the two loops: by
     the time execution reaches the per-chapter zip section, `signal` is
     already aborted, but the FIRST loop's own (pre-existing) check can no
     longer catch it because that loop has already exited. This isolates
     the SECOND loop's gap specifically. Confirmed: reverting the fix
     makes this pass with a COMPLETED zip instead of rejecting — this is
     not a vacuous abort-before-anything-runs test.

     N4 (third review pass): an earlier version of this test also asserted
     `existsSync(outPath)` was `false` — dropped here. That assertion was
     weak, not a genuine "the write stopped mid-flight" proof: this abort
     lands before the per-chapter branch has added a single zip entry, in
     the same synchronous window as `createZipWritePipeline`'s own
     `createWriteStream` call, so Node's async `fs.open()` behind the write
     stream never got far enough to matter either way — the file's absence
     said nothing about whether teardown actually worked. The rejection
     itself, asserted above, is what Finding 1's fix is actually
     responsible for. */
  it('rejects instead of completing when the signal aborts between cue computation and the zip write (per-chapter scope)', async () => {
    const controller = new AbortController();
    const outPath = join(bookDir, 'aborted-per-chapter.zip');
    await expect(
      buildCaptions({
        bookDir,
        state,
        captionFileFormat: 'vtt',
        captionGranularity: 'line',
        captionScope: 'per-chapter',
        outPath,
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  /* Same abort shape as above, plus the route's cleanup order
     (routes/export.ts's inner catch): reject first, THEN `unlink(outPath)`
     (ENOENT swallowed), then wait. N4's dropped `existsSync` check was weak
     only because it ran without that `unlink` first. Done in the route's
     order it is the regression assertion: without
     `await pipeline.donePromise.catch(() => {})` in the catch, the builder
     rethrows before the write stream's deferred create lands, the route's
     `unlink` hits ENOENT, and the 0-byte file then appears and is orphaned. */
  it('leaves no file behind once the route unlinks after an abort rejection (per-chapter scope)', async () => {
    const controller = new AbortController();
    const outPath = join(bookDir, 'aborted-per-chapter-orphan.zip');
    await expect(
      buildCaptions({
        bookDir,
        state,
        captionFileFormat: 'vtt',
        captionGranularity: 'line',
        captionScope: 'per-chapter',
        outPath,
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await unlink(outPath).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(outPath)).toBe(false);
  });

  it('forwards a ZipFile-level internal error to the rejection instead of crashing the process (per-chapter scope)', async () => {
    /* Behavioral regression for zip.on('error', reject) in the per-chapter
       branch — see the vi.mock('yazl', ...) comment at the top of this file
       for why the injected error is emitted via process.nextTick rather
       than synchronously, and why that's what makes this test exercise
       build-captions.ts's own forwarding rather than the Promise
       constructor's unrelated executor-throw-to-rejection behavior. */
    const injected = new Error('mock yazl internal validation failure (ZipFile-level)');
    let escaped: unknown = null;
    const onUncaught = (err: unknown) => {
      escaped = err;
    };
    process.on('uncaughtException', onUncaught);
    triggerZipFileError = injected;
    const outPath = join(bookDir, 'zipfile-level-error-test.zip');
    try {
      // De-raced (see build-mp3-zip.test.ts's identical sibling test for
      // the full history): no more `Promise.race` against a hand-rolled
      // timer — this one previously raced an 8s timer, itself bumped up
      // from 1s with no recorded incident explaining the specific value
      // (git history shows only the bump, not a measured prior flake).
      // Racing unrelated real work under contention is exactly the shape
      // that ever needed a bump in the first place. With the listener
      // wired, the injected error rejects buildCaptions's own promise with
      // the SAME error object; without it, the promise never settles, and
      // this assertion fails by vitest's own (generous, centrally
      // configured via testTimeout in vitest.config.ts) test timeout
      // instead — the correct red for "never settles".
      await expect(
        buildCaptions({
          bookDir,
          state,
          captionFileFormat: 'srt',
          captionGranularity: 'sentence',
          captionScope: 'per-chapter',
          outPath,
        }),
      ).rejects.toBe(injected);
    } finally {
      process.off('uncaughtException', onUncaught);
      triggerZipFileError = null;
    }
    // The other half of the regression: the injected error must have been
    // forwarded to the rejection, NOT escaped as a raw uncaught exception.
    // If this is non-null, an error on the ZipFile object crashed the
    // process instead of being caught by the error listener.
    expect(escaped).toBeNull();
  });

  it('throws ExportIncompleteError when a chapter has no audio file', async () => {
    const brokenState = {
      ...state,
      chapters: [...state.chapters, { id: 2, title: 'Missing', slug: '02-missing' }],
    } as BookStateJson;
    await expect(
      buildCaptions({
        bookDir,
        state: brokenState,
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'whole-book',
        outPath: join(bookDir, 'broken.srt'),
      }),
    ).rejects.toBeInstanceOf(ExportIncompleteError);
  });

  describe('a chapter with no narratable text (#3507)', () => {
    const manuscriptId = 'mns_3507_captions';
    /* Chapter 1 is the fixture book's rendered chapter; 2 has no audio; 3 is
       given a copy of chapter 1's take below. */
    const threeChapters = (): BookStateJson =>
      ({
        ...state,
        manuscriptId,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Ornament', slug: '02-ornament' },
          { id: 3, title: 'Chapter Two', slug: '03-chapter-two' },
        ],
      }) as BookStateJson;
    const build = (bookState: BookStateJson, outPath: string, dir = bookDir) =>
      buildCaptions({
        bookDir: dir,
        state: bookState,
        captionFileFormat: 'srt',
        captionGranularity: 'line',
        captionScope: 'per-chapter',
        outPath,
      });
    /* Entry names from the zip's central directory (46-byte records). */
    const zipNames = (zipPath: string): string[] => {
      const zip = readFileSync(zipPath);
      const names: string[] = [];
      let p = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      while (p >= 0 && p + 46 <= zip.length && zip.readUInt32LE(p) === 0x02014b50) {
        const nameLen = zip.readUInt16LE(p + 28);
        names.push(zip.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
        p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
      }
      return names;
    };

    beforeAll(() => {
      copyFileSync(
        join(bookDir, 'audio', '01-chapter-one.mp3'),
        join(bookDir, 'audio', '03-chapter-two.mp3'),
      );
      /* No segments, so no cue needs manuscript text for chapter 3. */
      writeFileSync(
        join(bookDir, 'audio', '03-chapter-two.segments.json'),
        JSON.stringify({ chapterId: 3, chapterTitle: 'Chapter Two', segments: [] }),
      );
    });

    afterEach(() => removeTakes(manuscriptId));

    it('is left out when it has no audio, with contiguous numbering', async () => {
      await seedTakes(manuscriptId, { 1: 'words', 2: 'empty', 3: 'words' });
      const out = join(bookDir, 'no-text.zip');
      await build(threeChapters(), out);

      expect(zipNames(out)).toEqual(['01 - Chapter One.srt', '02 - Chapter Two.srt']);
    });

    it.each([
      ['has words', { 1: 'words', 2: 'words', 3: 'words' } as const, []],
      ['has a [] take and a failure record', { 1: 'words', 2: 'empty', 3: 'words' } as const, [2]],
    ])('still refuses a chapter with no audio that %s', async (_label, takes, failed) => {
      await seedTakes(manuscriptId, takes, failed);
      await expect(
        build(threeChapters(), join(bookDir, 'no-text-refused.zip')),
      ).rejects.toMatchObject({ name: 'ExportIncompleteError', missing: ['02-ornament'] });
    });

    it('is still exported when it has audio', async () => {
      await seedTakes(manuscriptId, { 1: 'words', 3: 'empty' });
      const bookState = threeChapters();
      bookState.chapters.splice(1, 1);
      const out = join(bookDir, 'no-text-with-audio.zip');
      await build(bookState, out);

      expect(zipNames(out)).toEqual(['01 - Chapter One.srt', '02 - Chapter Two.srt']);
    });

    it('refuses and writes nothing when every chapter is no-text with no audio', async () => {
      await seedTakes(manuscriptId, { 1: 'empty', 2: 'empty', 3: 'empty' });
      const emptyDir = mkdtempSync(join(tmpdir(), 'build-captions-no-text-'));
      try {
        const out = join(emptyDir, 'all-no-text.zip');
        await expect(build(threeChapters(), out, emptyDir)).rejects.toMatchObject({
          name: 'ExportIncompleteError',
          missing: ['01-chapter-one', '02-ornament', '03-chapter-two'],
        });
        expect(existsSync(out)).toBe(false);
      } finally {
        rmSync(emptyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  });

  it('throws a clear error when manuscript-edits.json is missing', async () => {
    const bareDir = mkdtempSync(join(tmpdir(), 'build-captions-bare-'));
    mkdirSync(join(bareDir, 'audio'), { recursive: true });
    mkdirSync(join(bareDir, '.audiobook'), { recursive: true });
    try {
      await expect(
        buildCaptions({
          bookDir: bareDir,
          state: { ...state, chapters: [] } as BookStateJson,
          captionFileFormat: 'srt',
          captionGranularity: 'sentence',
          captionScope: 'whole-book',
          outPath: join(bareDir, 'x.srt'),
        }),
      ).rejects.toThrow(/manuscript-edits\.json/);
    } finally {
      rmSync(bareDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('offsets chapter 2 cues by chapter 1s probed duration in a multi-chapter whole-book export', async () => {
    const multiDir = mkdtempSync(join(tmpdir(), 'build-captions-multi-'));
    mkdirSync(join(multiDir, 'audio'), { recursive: true });
    mkdirSync(join(multiDir, '.audiobook'), { recursive: true });
    try {
      writeFileSync(join(multiDir, '.audiobook', 'cast.json'), JSON.stringify({
        characters: [{ id: 'narrator', name: 'Narrator' }],
      }));
      writeFileSync(join(multiDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narrator', text: 'Chapter one line.' },
          { id: 2, chapterId: 2, characterId: 'narrator', text: 'Chapter two line.' },
        ],
      }));
      writeFileSync(join(multiDir, 'audio', '01-chapter-one.segments.json'), JSON.stringify({
        bookId: 'bk_multi',
        chapterId: 1,
        chapterTitle: 'Chapter One',
        durationSec: 2,
        sampleRate: 24000,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 2 }],
      }));
      writeFileSync(join(multiDir, 'audio', '02-chapter-two.segments.json'), JSON.stringify({
        bookId: 'bk_multi',
        chapterId: 2,
        chapterTitle: 'Chapter Two',
        durationSec: 1,
        sampleRate: 24000,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'narrator', sentenceIds: [2], startSec: 0.5, endSec: 1 }],
      }));
      // probeDurationSec is mocked at the top of this file — these audio
      // files only need to exist for findChapterAudio's existsSync probe;
      // their content is never read.
      writeFileSync(join(multiDir, 'audio', '01-chapter-one.mp3'), Buffer.from('dummy'));
      writeFileSync(join(multiDir, 'audio', '02-chapter-two.mp3'), Buffer.from('dummy'));

      // Chapter 1 (processed first, chapters sorted by id) probes to 10s;
      // chapter 2 probes to 4s but that value is never consumed (no chapter
      // 3 to offset).
      vi.mocked(probeDurationSec).mockResolvedValueOnce(10).mockResolvedValueOnce(4);

      const multiState = {
        ...state,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        ],
      } as BookStateJson;

      const outPath = join(multiDir, 'multi.srt');
      await buildCaptions({
        bookDir: multiDir,
        state: multiState,
        captionFileFormat: 'srt',
        captionGranularity: 'sentence',
        captionScope: 'whole-book',
        outPath,
      });

      const { readFileSync } = await import('node:fs');
      const text = readFileSync(outPath, 'utf8');
      // Chapter 1 is first — cursorSec is still 0, so its cue keeps its own
      // raw timing.
      expect(text).toContain('00:00:00,000 --> 00:00:02,000');
      // Chapter 2's cue is raw startSec/endSec 0.5/1.0 in its segments.json,
      // but the cumulative-offset loop must push it out by chapter 1's
      // probed 10s duration: 10.5 --> 11.0, not its own raw timestamps.
      expect(text).toContain('00:00:10,500 --> 00:00:11,000');
      expect(text).not.toContain('00:00:00,500 --> 00:00:01,000');
    } finally {
      rmSync(multiDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('sets no warning in word mode even when segments would be flagged hasUnverifiableTextHash', async () => {
    // The shared bookDir fixture's 01-chapter-one.segments.json segments
    // carry no textHash (pre-#1105 shape) — in sentence/line mode this
    // trips the warning (see the first test above). Word mode must never
    // set it, proving the `captionGranularity !== 'word'` guard actually
    // suppresses the check rather than the check merely never firing.
    vi.mocked(transcribeSegment).mockResolvedValueOnce({
      text: '',
      language: 'en',
      avgLogprob: -0.1,
      noSpeechProb: 0.01,
      compressionRatio: 1.0,
      words: [
        { word: 'It', start: 0, end: 0.4 },
        { word: 'was.', start: 0.4, end: 1.0 },
      ],
    });

    const result = await buildCaptions({
      bookDir,
      state,
      captionFileFormat: 'srt',
      captionGranularity: 'word',
      captionScope: 'whole-book',
      outPath: join(bookDir, 'word-warning-check.srt'),
    });

    expect(result.warning).toBeUndefined();
  });

  it('rejects rather than swallowing the error when the ASR call fails in word mode', async () => {
    vi.mocked(transcribeSegment).mockRejectedValueOnce(new Error('sidecar unreachable'));

    await expect(
      buildCaptions({
        bookDir,
        state,
        captionFileFormat: 'srt',
        captionGranularity: 'word',
        captionScope: 'whole-book',
        outPath: join(bookDir, 'word-asr-failure.srt'),
      }),
    ).rejects.toThrow('sidecar unreachable');
  });
});
