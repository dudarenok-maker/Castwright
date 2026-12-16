/* srv-29 — unit coverage for the shared chapter-write tail. The generation
   route converged onto finalizeChapterAudioWrite and passes its no-progress
   watchdog `bumpProgress` as `onEncoded`; this pins the callback contract:
   it fires exactly once, AFTER the encode returns and BEFORE the audio file
   lands on disk (so the watchdog bump records the long encode step at the same
   point the inlined `bumpProgress()` used to).

   Real ffmpeg encode against a tempdir workspace — no mocks at the audio
   boundary, matching the rest of the audio suite. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureLoudnessFile } from './measure-loudness.js';
import { resolveLoudnormOptions } from '../tts/loudnorm.js';
import { formatDuration } from './format-duration.js';

const AUTHOR = 'Finalize Author';
const SERIES = 'Standalones';
const TITLE = 'Finalize Story';
const SLUG = 'chapter-one';
const SR = 24_000;

/* plan 274 T8 — the committed golden-fixture PCM (real synthesised speech,
   captured by the golden-audio harness), NOT a synthetic tone. §1.8's
   five-ceiling measurement was run against this exact fixture, and it is
   the only signal in this repo known to reproduce the requested/measured
   true-peak gap: a pure sine tone's low crest factor lands loudnorm's
   output nowhere near the ceiling regardless of amplitude (verified before
   writing this test), while this fixture's speech-like dynamics measure
   requested -1.5 / real -1.2, matching §1.8's row exactly. */
const HERE = dirname(fileURLToPath(import.meta.url));
const goldenChapterPcm = readFileSync(join(HERE, '..', 'tts', '__fixtures__', 'golden-chapter.pcm'));
const goldenChapterDurationSec = goldenChapterPcm.length / 2 / SR;

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let bookId: string;
let finalizeChapterAudioWrite: typeof import('../test-utils/finalize-chapter-audio-write.js').finalizeChapterAudioWrite;

/** Constant-frequency int16 mono PCM so loudnorm has real signal to measure. */
function tone(durationSec: number, amp: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

beforeEach(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-finalize-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [{ finalizeChapterAudioWrite: fn }, { makeBookId }] = await Promise.all([
    import('../test-utils/finalize-chapter-audio-write.js'),
    import('../workspace/paths.js'),
  ]);
  finalizeChapterAudioWrite = fn;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  mkdirSync(audioRoot, { recursive: true });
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
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:00' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const baseInput = () => {
  const pcm = tone(1.0, 12000);
  return {
    bookId,
    bookDir,
    chapter: { id: 1, slug: SLUG, title: 'Chapter 1' },
    pcm,
    sampleRate: SR,
    durationSec: 1.0,
    segments: [
      { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
    ],
    cast: [{ id: 'amy', name: 'Amy', gender: 'female' as const, attributes: [] }],
    /* #3362 finding 3 — the caller's own resolved history, not a disk read.
       Tests that need a non-empty history pass their own override. */
    castIdHistory: { schema: 1 as const, supersededBy: {} },
    defaultEngine: 'kokoro' as const,
    modelKey: 'kokoro-v1' as const,
    audioFormat: 'mp3' as const,
    resynthesizedIndices: 'all' as const,
  };
};

describe('finalizeChapterAudioWrite onEncoded', () => {
  it('fires the callback exactly once, after the encode and before the audio write', async () => {
    let calls = 0;
    let audioFileExistedWhenCalled: boolean | null = null;
    const audioPath = join(audioRoot, `${SLUG}.mp3`);

    await finalizeChapterAudioWrite({
      ...baseInput(),
      onEncoded: () => {
        calls += 1;
        // The atomic write (temp → rename) happens AFTER onEncoded, so the
        // live <slug>.mp3 must not exist yet at this point.
        audioFileExistedWhenCalled = existsSync(audioPath);
      },
    });

    expect(calls).toBe(1);
    expect(audioFileExistedWhenCalled).toBe(false);
    // The render still landed once finalize returned.
    expect(existsSync(audioPath)).toBe(true);
  });

  it('completes normally when no onEncoded callback is supplied', async () => {
    const result = await finalizeChapterAudioWrite(baseInput());
    expect(result.segmentCount).toBe(1);
    expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
  });
});

/* J1 (#4333, spec §7 Phase 1 step 2) - the job writer names its take through the
   take module; the on-disk names stay exactly today's, with no `*.tmp-*` left. */
describe('finalizeChapterAudioWrite take names (J1, #4333)', () => {
  it('an m4a render leaves exactly <slug>.m4a and its three sidecars, no temp file', async () => {
    await finalizeChapterAudioWrite({ ...baseInput(), audioFormat: 'aac-m4a' });
    expect(readdirSync(audioRoot).sort()).toEqual([
      `${SLUG}.lufs.json`,
      `${SLUG}.m4a`,
      `${SLUG}.peaks.json`,
      `${SLUG}.segments.json`,
    ]);
  });
});

describe('finalizeChapterAudioWrite engine stamp (false-drift fix)', () => {
  const readChapter = async () => {
    const { readJson } = await import('../workspace/state-io.js');
    const state = await readJson<{ chapters: Array<Record<string, unknown>> }>(
      join(bookDir, '.audiobook', 'state.json'),
    );
    return state!.chapters.find((c) => c.id === 1)!;
  };

  it('stamps the ACTUAL rendered engine, not the request default, for a uniform chapter', async () => {
    // Narrator-only chapter whose narrator renders on Qwen (per-character
    // engine), regenerated while the project default + request is Kokoro.
    const pcm = tone(1.0, 12000);
    const { audioModelKey } = await finalizeChapterAudioWrite({
      ...baseInput(),
      pcm,
      segments: [
        { groupIndex: 0, characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1.0 },
      ],
      cast: [{ id: 'narrator', name: 'Narrator', gender: 'neutral', attributes: [], ttsEngine: 'qwen' }],
      defaultEngine: 'kokoro',
      modelKey: 'kokoro-v1',
    });

    expect(audioModelKey).toBe('qwen3-tts-0.6b');
    const ch = await readChapter();
    expect(ch.audioModelKey).toBe('qwen3-tts-0.6b');
    expect(ch.audioEngines).toEqual({ qwen: 1 });
  });

  it('records the per-engine breakdown and keeps the request key for a mixed chapter', async () => {
    const pcm = tone(1.0, 12000);
    const { audioModelKey } = await finalizeChapterAudioWrite({
      ...baseInput(),
      pcm,
      segments: [
        { groupIndex: 0, characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 0.5 },
        { groupIndex: 1, characterId: 'wren', sentenceIds: [2], startSec: 0.5, endSec: 1.0 },
      ],
      cast: [
        { id: 'narrator', name: 'Narrator', gender: 'neutral', attributes: [] },
        { id: 'wren', name: 'Wren', gender: 'female', attributes: [], ttsEngine: 'qwen' },
      ],
      defaultEngine: 'kokoro',
      modelKey: 'kokoro-v1',
    });

    expect(audioModelKey).toBe('kokoro-v1');
    const ch = await readChapter();
    expect(ch.audioModelKey).toBe('kokoro-v1');
    expect(ch.audioEngines).toEqual({ kokoro: 1, qwen: 1 });
  });
});

describe('finalizeChapterAudioWrite loudness sidecar (ops-36 finding 10)', () => {
  it('persists a REAL ebur128 measurement, not loudnorm self-reports', async () => {
    await finalizeChapterAudioWrite(baseInput());

    const lufsPath = join(audioRoot, `${SLUG}.lufs.json`);
    const audioPath = join(audioRoot, `${SLUG}.mp3`);
    const sidecar = JSON.parse(readFileSync(lufsPath, 'utf8'));
    const real = await measureLoudnessFile(audioPath);

    expect(real).not.toBeNull();
    expect(sidecar.i).toBeCloseTo(real!.i, 1);
    expect(sidecar.lra).toBeCloseTo(real!.lra, 1);
    expect(sidecar.tp).toBeCloseTo(real!.tp, 1);
    /* The regression this locks: loudnorm reports tp as the REQUESTED ceiling,
       which is not a measurement and can sit below the sample peak. Derived
       from resolveLoudnormOptions() rather than hardcoded, so a moved
       AUDIO_LOUDNORM_TP doesn't quietly turn this inert. This assertion is
       INDEPENDENT of `measureLoudnessFile` (unlike the toBeCloseTo checks
       above, which compare the sidecar to the same function under test): a
       self-report would read EXACTLY the requested ceiling, so a
       consistently-wrong parser that just echoed the ceiling back would fail
       here even though it would pass the toBeCloseTo checks. */
    const { tp: requestedCeiling } = resolveLoudnormOptions();
    expect(sidecar.tp).not.toBe(requestedCeiling);
    // loudnorm's own state still comes from loudnorm.
    expect(sidecar.normalizationType).toBeDefined();
  });
});

describe('finalizeChapterAudioWrite measurementSource provenance (plan 274 T4)', () => {
  afterEach(() => {
    vi.doUnmock('./measure-loudness.js');
    vi.resetModules();
  });

  it('stamps "ebur128" when the real re-measurement succeeds', async () => {
    await finalizeChapterAudioWrite(baseInput());

    const lufsPath = join(audioRoot, `${SLUG}.lufs.json`);
    const sidecar = JSON.parse(readFileSync(lufsPath, 'utf8'));
    expect(sidecar.measurementSource).toBe('ebur128');
  });

  it('stamps "loudnorm" when the real re-measurement fails (fallback to loudnorm self-reports)', async () => {
    vi.resetModules();
    vi.doMock('./measure-loudness.js', () => ({
      measureLoudnessFile: async () => null,
    }));

    const { finalizeChapterAudioWrite: finalizeMocked } = await import('../test-utils/finalize-chapter-audio-write.js');
    await finalizeMocked(baseInput());

    const lufsPath = join(audioRoot, `${SLUG}.lufs.json`);
    const sidecar = JSON.parse(readFileSync(lufsPath, 'utf8'));
    expect(sidecar.measurementSource).toBe('loudnorm');
    // Sanity: this is the real re-measurement failing, not a forced Shape B —
    // loudnorm's own second-pass parse still succeeded normally.
    expect(sidecar.normalizationType).toBeDefined();
  });
});

describe('finalizeChapterAudioWrite QA vs sidecar (plan 274 T3 — the two surfaces can never disagree)', () => {
  it('QA truePeakDb matches the sidecar tp exactly, and neither is the requested ceiling', async () => {
    const { audioQa } = await finalizeChapterAudioWrite(baseInput());

    const lufsPath = join(audioRoot, `${SLUG}.lufs.json`);
    const sidecar = JSON.parse(readFileSync(lufsPath, 'utf8'));

    // One number, two surfaces.
    expect(audioQa.truePeakDb).toBe(sidecar.tp);
    // ...and it is a real measurement, not the ceiling loudnorm was asked for.
    expect(audioQa.truePeakDb).not.toBe(resolveLoudnormOptions().tp);
  });
});

describe('finalizeChapterAudioWrite QA clip check — the centrepiece (plan 274 T8)', () => {
  afterEach(() => {
    delete process.env.QA_CLIP_TP_DB;
  });

  it('stays quiet at defaults, then fires once the threshold moves into the requested/measured gap', async () => {
    /* Clean arm: default ceiling (resolveLoudnormOptions().tp), default
       QA_CLIP_TP_DB (-0.1). Both arms run at DEFAULT loudnorm config — more
       faithful to production audio than moving the ceiling (plan §1.8: there
       is no ceiling where `requested < -0.1 <= measured`, so the fix has to
       move the THRESHOLD into the gap, not the ceiling). */
    const goldenInput = {
      ...baseInput(),
      pcm: goldenChapterPcm,
      durationSec: goldenChapterDurationSec,
    };
    const { audioQa: cleanQa } = await finalizeChapterAudioWrite(goldenInput);
    const lufsPath = join(audioRoot, `${SLUG}.lufs.json`);
    const sidecar = JSON.parse(readFileSync(lufsPath, 'utf8'));
    const measured: number = sidecar.tp;
    const { tp: requested } = resolveLoudnormOptions();

    expect(cleanQa.status).toBe('ok');
    expect(cleanQa.reasons.some((r) => /clip/i.test(r))).toBe(false);
    // Non-vacuousness: the clean arm reads the REAL measured peak, not the
    // requested ceiling loudnorm was asked for (plan 274 T2).
    expect(cleanQa.truePeakDb).toBeCloseTo(measured, 5);
    expect(cleanQa.truePeakDb).not.toBe(requested);

    /* Self-calibrating guard (plan §1.8 / risk register: "medium" — ffmpeg-
       version drift could silently close this window). If the measured
       peak has drifted down to within 0.1 dB of the requested ceiling on
       THIS ffmpeg build, there is no threshold left that can discriminate
       clipping from clean without also tripping the clean arm above — fail
       LOUDLY, don't silently skip and let a green run masquerade as proof. */
    if (measured <= requested + 0.1) {
      throw new Error(
        `plan 274 T8: the true-peak overshoot window has collapsed on this ` +
          `ffmpeg build (requested=${requested}, measured=${measured}). This ` +
          `test can no longer discriminate the clip check — investigate ` +
          `before trusting a green result here.`,
      );
    }

    /* Clipping arm: the SAME audio, the SAME ceiling — only QA_CLIP_TP_DB
       moves, into the gap between the requested ceiling and the real
       measured peak. This is the only variable that changes between arms. */
    process.env.QA_CLIP_TP_DB = String(measured - 0.05);
    const { audioQa: clipQa } = await finalizeChapterAudioWrite(goldenInput);
    expect(clipQa.status).toBe('suspect');
    expect(clipQa.reasons.some((r) => /clip/i.test(r))).toBe(true);
  });

  /* Covers T1's probe risk: `tmpAudio` has no real extension
     (`<slug>.<ext>.tmp-<pid>-<ts>`), so ffmpeg must probe by content for
     every format the encoder supports, not just the ones easy to sniff. */
  it.each(['mp3', 'aac-m4a', 'opus'] as const)(
    'measures a real true peak for %s at the extensionless temp path',
    async (format) => {
      const { audioQa } = await finalizeChapterAudioWrite({
        ...baseInput(),
        pcm: goldenChapterPcm,
        durationSec: goldenChapterDurationSec,
        audioFormat: format,
      });
      expect(audioQa.truePeakDb).not.toBeNull();
    },
  );
});

describe('finalizeChapterAudioWrite resolvedVoiceName carry-forward (C1, #1972 follow-up)', () => {
  it('carries resolvedVoiceName forward from the PRIOR segments file when this run synthesised nothing for a speaking character (a defensive gap-fill, not a remix — #3362 pass-6 🟡4: a genuine remix passes resynthesizedIndices: [] and is pinned by R2/R4 in finalize-chapter-write-refinalize.test.ts instead)', async () => {
    // A LEGACY (pre-#1972) prior render: characterSnapshots carries
    // resolvedVoiceName but the segment itself carries no voiceName field at
    // all — the shape every chapter rendered before this PR has on disk.
    writeFileSync(
      join(audioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 }],
        characterSnapshots: { amy: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-amy-legacy' } },
      }),
    );

    // #3362 pass-6 🟡4 — this is a FULL run (baseInput()'s default
    // resynthesizedIndices: 'all'; not a remix, which would pass an empty
    // set): amy speaks and was resynthesised, but this defensive fixture's
    // segment carries no voiceName/baseVoiceName of its own, exercising the
    // C1 gap-fill's prior-file lookup rather than the pass-5 untouched-
    // segment carry-forward a real remix goes through.
    await finalizeChapterAudioWrite(baseInput());

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.amy.resolvedVoiceName).toBe('kokoro-amy-legacy');
  });

  it('does NOT carry forward a stale voice for a character this run DID synthesise for — the fresh voiceName wins', async () => {
    writeFileSync(
      join(audioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0, voiceName: 'kokoro-amy-STALE' },
        ],
        characterSnapshots: { amy: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-amy-STALE' } },
      }),
    );

    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [
        { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0, voiceName: 'kokoro-amy-FRESH' },
      ],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.amy.resolvedVoiceName).toBe('kokoro-amy-FRESH');
  });

  it('carries forward a voice for a character NOT targeted by a partial rerecord, while the targeted character gets its fresh voice', async () => {
    // Prior render: amy + wren both have a resolvedVoiceName on disk.
    writeFileSync(
      join(audioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.5 },
          { groupIndex: 1, characterId: 'wren', sentenceIds: [2], startSec: 0.5, endSec: 1.0 },
        ],
        characterSnapshots: {
          amy: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-amy-legacy' },
          wren: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-wren-legacy' },
        },
      }),
    );

    // This run only re-recorded wren (index 1); amy (index 0) is untouched.
    // #3362 pass-6 🟡4 — resynthesizedIndices is now explicit rather than
    // relying on baseInput()'s 'all' default, so this actually exercises the
    // partial-split freeze (pass-5 untouched carry-forward for amy, fresh
    // resolution for wren) instead of coincidentally passing via the C1
    // gap-fill, which a full-default run would also have hit.
    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [
        { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.5 },
        { groupIndex: 1, characterId: 'wren', sentenceIds: [2], startSec: 0.5, endSec: 1.0, voiceName: 'kokoro-wren-FRESH' },
      ],
      cast: [
        { id: 'amy', name: 'Amy', gender: 'female' as const, attributes: [] },
        { id: 'wren', name: 'Wren', gender: 'female' as const, attributes: [] },
      ],
      resynthesizedIndices: [1],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.amy.resolvedVoiceName).toBe('kokoro-amy-legacy');
    expect(segFile.characterSnapshots.wren.resolvedVoiceName).toBe('kokoro-wren-FRESH');
  });

  it('#3362 finding 5 — carries forward a prior snapshot stored under a since-retired id, found via the canonical id it now resolves to', async () => {
    // Prior render wrote the snapshot under 'retired_char' — the id it had
    // BEFORE `retireCharacterId` folded it into 'live_char'.
    writeFileSync(
      join(audioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'retired_char', sentenceIds: [1], startSec: 0, endSec: 1.0 }],
        characterSnapshots: { retired_char: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-retired-legacy' } },
      }),
    );

    // This run's segment already carries the raw pre-#1972 shape: its
    // characterId resolves to 'live_char' through the retirement, but
    // carries no voiceName of its own. #3362 pass-6 🟡4 — a FULL run
    // (baseInput()'s default resynthesizedIndices: 'all'), not a remix; it
    // exercises C1's priorSnapshotsByCanonicalId lookup, which needs the
    // segment resolved FRESH (a remix would freeze it at its raw untouched
    // key instead — see the C1 describe block above for that distinction).
    await finalizeChapterAudioWrite({
      ...baseInput(),
      castIdHistory: { schema: 1, supersededBy: { retired_char: 'live_char' } },
      segments: [{ groupIndex: 0, characterId: 'retired_char', sentenceIds: [1], startSec: 0, endSec: 1.0 }],
      cast: [{ id: 'live_char', name: 'Live Char', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.live_char.resolvedVoiceName).toBe('kokoro-retired-legacy');
  });

  it('#3362 finding 5 — prefers the prior snapshot stored under the exact canonical id over one reached only via a retired alias', async () => {
    // Prior file has BOTH a retired alias and the canonical key itself for
    // the same character, with the ALIAS listed first — the canonical entry
    // must still win, so this only passes if the exact-key preference is
    // actually consulted rather than "first entry seen wins" (which the
    // canonical-first ordering used to mask, since Object.entries visits
    // insertion order and the guard's `!has(canonicalId)` alone would have
    // let the first-seen alias stick).
    writeFileSync(
      join(audioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'live_char', sentenceIds: [1], startSec: 0, endSec: 1.0 }],
        characterSnapshots: {
          retired_char: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-retired-alias' },
          live_char: { voiceEngine: 'kokoro', resolvedVoiceName: 'kokoro-live-canonical' },
        },
      }),
    );

    await finalizeChapterAudioWrite({
      ...baseInput(),
      castIdHistory: { schema: 1, supersededBy: { retired_char: 'live_char' } },
      segments: [{ groupIndex: 0, characterId: 'live_char', sentenceIds: [1], startSec: 0, endSec: 1.0 }],
      cast: [{ id: 'live_char', name: 'Live Char', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.live_char.resolvedVoiceName).toBe('kokoro-live-canonical');
  });
});

describe('finalizeChapterAudioWrite resolvedVoiceName strips the emotion-variant suffix (M1, #1972 follow-up)', () => {
  it('stamps the BASE voice, not an emotion-suffixed variant, even when the LAST segment for a character is emotion-tagged', async () => {
    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [
        { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.5, voiceName: 'qwen-amy', baseVoiceName: 'qwen-amy' },
        { groupIndex: 1, characterId: 'amy', sentenceIds: [2], startSec: 0.5, endSec: 1.0, voiceName: 'qwen-amy__angry', baseVoiceName: 'qwen-amy' },
      ],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.amy.resolvedVoiceName).toBe('qwen-amy');
  });

  it('falls back to the exact voiceName when baseVoiceName is absent (an un-migrated caller)', async () => {
    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [{ groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0, voiceName: 'qwen-amy' }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots.amy.resolvedVoiceName).toBe('qwen-amy');
  });
});

/* #3362 — the snapshot map must be keyed by the canonical cast id even when a
   segment's raw characterId only reaches the cast row through the resolver's
   normalised-id tier, and a REJECTED pair must still produce no entry. */
describe('finalizeChapterAudioWrite characterSnapshots canonical-id keying (#3362)', () => {
  it('stamps the snapshot under the canonical cast id when the segment id only matches via the normalised-id tier', async () => {
    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [
        { groupIndex: 0, characterId: 'the-torment', sentenceIds: [1], startSec: 0, endSec: 1.0, voiceName: 'kokoro-the-torment' },
      ],
      cast: [{ id: 'the_torment', name: 'The Torment', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots['the_torment']).toBeDefined();
    expect(segFile.characterSnapshots['the_torment'].resolvedVoiceName).toBe('kokoro-the-torment');
    expect(segFile.characterSnapshots['the-torment']).toBeUndefined();
  });

  it('stamps the fallback engine under the canonical cast id when the segment id only matches via the normalised-id tier', async () => {
    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [
        {
          groupIndex: 0,
          characterId: 'the-torment',
          sentenceIds: [1],
          startSec: 0,
          endSec: 1.0,
          voiceName: 'kokoro-the-torment',
          renderedFallbackEngine: 'kokoro',
        },
      ],
      cast: [{ id: 'the_torment', name: 'The Torment', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots['the_torment']).toBeDefined();
    expect(segFile.characterSnapshots['the_torment'].renderedFallbackEngine).toBe('kokoro');
    expect(segFile.characterSnapshots['the-torment']).toBeUndefined();
  });

  it('produces NO snapshot entry under either key when the only path from the segment id to the cast row is a rejected pair', async () => {
    await finalizeChapterAudioWrite({
      ...baseInput(),
      // #3362 finding 3 — passed directly as the render's own resolved
      // history, not written to disk for finalize to re-read.
      castIdHistory: { schema: 1, supersededBy: {}, rejectedPairs: [{ from: 'the-torment', to: 'the_torment' }] },
      segments: [
        { groupIndex: 0, characterId: 'the-torment', sentenceIds: [1], startSec: 0, endSec: 1.0 },
      ],
      cast: [{ id: 'the_torment', name: 'The Torment', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots['the_torment']).toBeUndefined();
    expect(segFile.characterSnapshots['the-torment']).toBeUndefined();
  });
});

/* #3362 pass-4 fix (🟠D / owner design a) — finalize stamps each segment
   with the SAME canonical id it resolved to build `characterSnapshots`, so
   render-integrity scoring, qa-report.ts and chapter-qa-repair.ts can join a
   row to its snapshot through the segment itself instead of re-resolving
   the raw id through the CURRENT (mutable) cast + cast-id-history at
   scoring/repair time. See aggregate.ts's `resolveRowCharId` doc comment. */
describe('finalizeChapterAudioWrite stamps resolvedCharacterId on each segment (#3362 pass-4)', () => {
  it('stamps the history-tier render-time resolution: segment "mayrin" stamped "mairin"', async () => {
    await finalizeChapterAudioWrite({
      ...baseInput(),
      castIdHistory: { schema: 1, supersededBy: { mayrin: 'mairin' } },
      segments: [
        { groupIndex: 0, characterId: 'mayrin', sentenceIds: [1], startSec: 0, endSec: 1.0, voiceName: 'kokoro-mairin' },
      ],
      cast: [{ id: 'mairin', name: 'Mairin', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.segments[0].characterId).toBe('mayrin');
    expect(segFile.segments[0].resolvedCharacterId).toBe('mairin');
    expect(segFile.characterSnapshots['mairin']).toBeDefined();
  });

  it('does NOT stamp a segment whose id never resolves into this chapter\'s own characterSnapshots', async () => {
    // No cast row for 'amy' at all — resolveSpeakingId falls back to the raw
    // id, which never appears as a characterSnapshots key.
    await finalizeChapterAudioWrite({
      ...baseInput(),
      segments: [
        { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
      ],
      cast: [],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.segments[0].characterId).toBe('amy');
    expect(segFile.segments[0].resolvedCharacterId).toBeUndefined();
    expect(segFile.characterSnapshots['amy']).toBeUndefined();
  });

  it('stamps a segment whose raw id already matches its cast id exactly, with the same (identity) value', async () => {
    await finalizeChapterAudioWrite(baseInput());

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.segments[0].characterId).toBe('amy');
    expect(segFile.segments[0].resolvedCharacterId).toBe('amy');
  });
});

/* #3362 finding 3 — finalize must resolve against the `castIdHistory` the
   CALLER passes (the state the render actually resolved segments' ids
   against), never a fresh `loadCastIdHistory(bookDir)` read of whatever is
   on disk by the time the write tail runs. A mid-render edit (e.g. the user
   rejecting a pair from the Cast banner while generation is still in
   flight) can leave disk newer than the render's own resolver input; a
   re-read would resolve against that newer, wrong state. */
describe('finalizeChapterAudioWrite resolves against the caller-supplied history, not a fresh disk read (#3362 finding 3)', () => {
  it('keeps the canonical-id snapshot from the history it was given, even when disk now says the pair is rejected', async () => {
    // Disk holds a NEWER history (H1) than what this render resolved
    // against: the pair has since been rejected.
    writeFileSync(
      join(bookDir, '.audiobook', 'cast-id-history.json'),
      JSON.stringify({ schema: 1, supersededBy: {}, rejectedPairs: [{ from: 'the-torment', to: 'the_torment' }] }),
    );

    await finalizeChapterAudioWrite({
      ...baseInput(),
      // This render's OWN resolver input (H0): the pair is still linked,
      // matching via the normalised-id tier.
      castIdHistory: { schema: 1, supersededBy: {} },
      segments: [
        { groupIndex: 0, characterId: 'the-torment', sentenceIds: [1], startSec: 0, endSec: 1.0, voiceName: 'kokoro-the-torment' },
      ],
      cast: [{ id: 'the_torment', name: 'The Torment', gender: 'female' as const, attributes: [] }],
    });

    const segFile = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(segFile.characterSnapshots['the_torment']).toBeDefined();
    expect(segFile.characterSnapshots['the-torment']).toBeUndefined();
  });
});

describe('finalizeChapterAudioWrite castHistorySeq stamp (#2128)', () => {
  const segPath = () => join(audioRoot, `${SLUG}.segments.json`);

  it('writes the castHistorySeq the caller resolved against (#2128)', async () => {
    await finalizeChapterAudioWrite({ ...baseInput(), castHistorySeq: 7 });
    const written = JSON.parse(readFileSync(segPath(), 'utf8'));
    expect(written.castHistorySeq).toBe(7);
  });

  it('writes castHistorySeq 0 as a real value, not an omission (#2128)', async () => {
    await finalizeChapterAudioWrite({ ...baseInput(), castHistorySeq: 0 });
    const written = JSON.parse(readFileSync(segPath(), 'utf8'));
    expect(written).toHaveProperty('castHistorySeq', 0);
  });

  it('omits castHistorySeq entirely when the caller supplies none', async () => {
    await finalizeChapterAudioWrite(baseInput());
    const written = JSON.parse(readFileSync(segPath(), 'utf8'));
    expect(written).not.toHaveProperty('castHistorySeq');
  });
});

describe('finalizeChapterAudioWrite QA — three-shape fail-soft (plan 274 T2)', () => {
  afterEach(() => {
    vi.doUnmock('./measure-loudness.js');
    vi.doUnmock('../tts/loudnorm.js');
    vi.resetModules();
  });

  it('does not judge QA on Shape B\'s pre-filter loudness (spurious near-silent guard)', async () => {
    // Force the real ebur128 re-measurement to fail (`realLoudness === null`)
    // AND force loudnormStats into Shape B: the second-pass JSON parse
    // throws, so `mp3.ts` falls back to the provisional pre-filter stats
    // (input_i/input_lra/input_tp) while still stamping `twoPass: true` and
    // leaving `normalizationType` undefined — the discriminator for Shape B
    // (plan §1.9).
    vi.resetModules();
    vi.doMock('./measure-loudness.js', () => ({
      measureLoudnessFile: async () => null,
    }));
    vi.doMock('../tts/loudnorm.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../tts/loudnorm.js')>();
      return {
        ...actual,
        parseLoudnormSecondPassJson: () => {
          throw new Error('forced Shape B: second-pass JSON unparseable');
        },
      };
    });

    const { finalizeChapterAudioWrite: finalizeMocked } = await import('../test-utils/finalize-chapter-audio-write.js');

    // Quiet-but-not-silent continuous tone: PRE-filter input loudness sits
    // well below the -40 LUFS near-silent floor, but loudnorm still
    // normalises the actual encoded output to ~-16 LUFS. Shape B's fallback
    // keeps the PRE-filter figure (input_i) in loudnormStats — if QA judged
    // on that unconditionally, it would spuriously trip `nearSilentLufs`
    // even though the real rendered output is fine (plan §1.9/§1.10).
    const pcm = tone(1.0, 100);
    const { audioQa } = await finalizeMocked({ ...baseInput(), pcm });

    expect(audioQa.measuredLufs).toBeNull();
    expect(audioQa.reasons.some((r) => /near-silent/i.test(r))).toBe(false);

    const lufsPath = join(audioRoot, `${SLUG}.lufs.json`);
    const sidecar = JSON.parse(readFileSync(lufsPath, 'utf8'));
    // Confirms the fixture actually landed in Shape B — otherwise this test
    // would be vacuous.
    expect(sidecar.twoPass).toBe(true);
    expect(sidecar.normalizationType).toBeUndefined();
  });
});

describe('finalizeChapterAudioWrite review tri-state (plan 285)', () => {
  const revisionsPath = () => join(bookDir, '.audiobook', 'revisions.json');
  const readPending = () =>
    existsSync(revisionsPath()) ? JSON.parse(readFileSync(revisionsPath(), 'utf8')).pending : undefined;
  const REVIEW = { characterId: 'amy', triggeredBy: 'Amy voice change' };
  const seedEntry = (chapterId: number, id: string) =>
    writeFileSync(
      revisionsPath(),
      JSON.stringify({
        schema: 1,
        fileId: '000000000000001-aaaaaaaa',
        rev: 1,
        pending: [
          { id, chapterId, characterId: 'amy', playable: true, hasPreviousAudio: true, segments: [], origin: 'server' },
        ],
      }),
    );
  const writePriorTake = () => writeFileSync(join(audioRoot, `${SLUG}.mp3`), 'PRIOR-TAKE');

  afterEach(() => {
    vi.doUnmock('../workspace/revisions-store.js');
    vi.resetModules();
  });

  it('undefined: leaves revisions.json alone and the result carries no reviewOutcome', async () => {
    writePriorTake();
    const result = await finalizeChapterAudioWrite(baseInput());
    expect(existsSync(revisionsPath())).toBe(false);
    expect('reviewOutcome' in result).toBe(false);
  });

  it('object + preserved: upserts one server entry for the chapter', async () => {
    writePriorTake();
    const result = await finalizeChapterAudioWrite({ ...baseInput(), review: REVIEW });
    expect(result.reviewOutcome).toBe('recorded');
    const pending = readPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      chapterId: 1,
      characterId: 'amy',
      triggeredBy: 'Amy voice change',
      oldDuration: '0:00',
      newDuration: formatDuration(1.0),
      playable: true,
      hasPreviousAudio: true,
      origin: 'server',
      segments: [],
    });
    /* The id is derived from the new take's, so recording it twice is a no-op. */
    const { takeId } = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(pending[0].id).toBe(`revision:1:${takeId}`);
  });

  it('object + preserved: stamps the entry with the chapter uuid and the render stamp state.json carries (#3400)', async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const st = JSON.parse(readFileSync(statePath, 'utf8'));
    st.chapters[0].uuid = 'uuid-ch-1';
    writeFileSync(statePath, JSON.stringify(st));
    writePriorTake();
    await finalizeChapterAudioWrite({ ...baseInput(), review: REVIEW });
    const after = JSON.parse(readFileSync(statePath, 'utf8'));
    const [entry] = readPending();
    expect(entry.chapterUuid).toBe('uuid-ch-1');
    expect(entry.renderedAt).toBeTruthy();
    expect(entry.renderedAt).toBe(after.chapters[0].audioRenderedAt);
  });

  it('object + first render (nothing preserved): drops any stale entry, records nothing', async () => {
    seedEntry(1, 'revision:1:500');
    const result = await finalizeChapterAudioWrite({ ...baseInput(), review: REVIEW });
    expect(result.reviewOutcome).toBe('none');
    expect(readPending()).toEqual([]);
  });

  it("null: drops the chapter's entry even when the prior take was preserved", async () => {
    writePriorTake();
    seedEntry(1, 'revision:1:500');
    const result = await finalizeChapterAudioWrite({ ...baseInput(), review: null });
    expect(result.reviewOutcome).toBe('none');
    expect(readPending()).toEqual([]);
  });

  it('runs the store call AFTER the audio rename and the state.json write', async () => {
    writePriorTake();
    const seen: { duration?: string; audioExists?: boolean } = {};
    vi.resetModules();
    vi.doMock('../workspace/revisions-store.js', async (importOriginal) => {
      const real = await importOriginal<typeof import('../workspace/revisions-store.js')>();
      return {
        ...real,
        recordPending: async (...args: Parameters<typeof real.recordPending>) => {
          const st = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
          seen.duration = st.chapters[0].duration;
          seen.audioExists = existsSync(join(audioRoot, `${SLUG}.mp3`));
          return real.recordPending(...args);
        },
      };
    });
    const { finalizeChapterAudioWrite: finalizeMocked } = await import('../test-utils/finalize-chapter-audio-write.js');
    await finalizeMocked({ ...baseInput(), review: REVIEW });
    // The fixture duration is '0:00'; the stamped one is formatDuration(1.0) === '00:01'.
    expect(seen).toEqual({ duration: '00:01', audioExists: true });
  });

  it('a store failure → reviewOutcome:failed; the take still lands; no store text in the result', async () => {
    writePriorTake();
    vi.resetModules();
    vi.doMock('../workspace/revisions-store.js', async (importOriginal) => {
      const real = await importOriginal<typeof import('../workspace/revisions-store.js')>();
      const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
      return {
        ...real,
        recordPending: async () => {
          throw new LockAcquisitionTimeoutError('revisions:C:/SECRET-WORKSPACE/book', 10_000);
        },
      };
    });
    const { finalizeChapterAudioWrite: finalizeMocked } = await import('../test-utils/finalize-chapter-audio-write.js');
    const result = await finalizeMocked({ ...baseInput(), review: REVIEW });
    expect(result.reviewOutcome).toBe('failed');
    expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
    expect(JSON.stringify(result)).not.toContain('SECRET-WORKSPACE');
  });
});
