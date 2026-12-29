import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomic } from '../workspace/state-io.js';
import { audioDir, dotAudiobook, castJsonPath } from '../workspace/paths.js';
import { writeVerdicts, writeAttempted, attemptedPath } from './render-integrity/verdicts-io.js';
import { scoreBook } from './render-integrity/aggregate.js';
import { writeEmbeddings, EMBEDDINGS_VERSION } from './render-integrity/embeddings-io.js';
import { castIdHistoryPath } from '../store/cast-id-history.js';
import { writeCentroids } from './render-integrity/centroids-io.js';
import { buildAudioQaReport } from './qa-report.js';
import * as configModule from '../config/resolver.js';
import { takeSuffixPath } from '../workspace/chapter-take.js';

async function makeBook(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qa-report-'));
  await mkdir(audioDir(dir), { recursive: true });
  return dir;
}

function seg(overrides: Record<string, unknown> = {}) {
  return {
    groupIndex: 0,
    characterId: 'wren',
    sentenceIds: [1],
    startSec: 0,
    endSec: 1,
    ...overrides,
  };
}

describe('buildAudioQaReport', () => {
  it('reports full coverage on a clean, fully-gated book', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1',
      chapterId: 1,
      chapterTitle: 'One',
      durationSec: 10,
      sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b',
      synthesizedAt: new Date(0).toISOString(),
      segments: [
        seg({ qa: { status: 'ok', reasons: [], rms: 0.1, longestSilenceSec: 0, durationSec: 1, expectedSec: 1 } }),
      ],
      characterSnapshots: { wren: { voiceEngine: 'qwen' } },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);

    expect(report.chaptersRendered).toBe(1);
    expect(report.totalLines).toBe(1);
    expect(report.acoustic.linesChecked).toBe(1);
    expect(report.acoustic.linesRerecorded).toBe(0);
    expect(report.asr.linesVerified).toBe(0); // ASR field absent on this fixture → not verified
    expect(report.voiceDrift.chaptersEligible).toBe(1); // wren is qwen-voiced
    expect(report.voiceDrift.chaptersScored).toBe(0); // no render-integrity.json written
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0); // gate genuinely off, not an embed failure
  });

  it('speakerCheckEnabled follows the live qa.speaker.enabled gate (#4454)', async () => {
    const dir = await makeBook();
    for (const gate of [false, true]) {
      const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(gate);
      try {
        const report = await buildAudioQaReport(dir, []);
        expect(report.voiceDrift.speakerCheckEnabled).toBe(gate);
      } finally {
        configSpy.mockRestore();
      }
    }
  });

  it('reports chaptersEligible = 0 for an all-Kokoro book, distinct from not-run', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'kokoro', synthesizedAt: new Date(0).toISOString(),
      segments: [seg()],
      characterSnapshots: { wren: { voiceEngine: 'kokoro' } },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(0);
    expect(report.voiceDrift.charactersOnRoster).toBe(0);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0); // nothing eligible to check
  });

  it('counts sentenceIds, not segment-group counts, for lines', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ sentenceIds: [1, 2, 3] })], // one group, three sentences
      characterSnapshots: { wren: { voiceEngine: 'qwen' } },
    });
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.totalLines).toBe(3);
  });

  it('sets attribution to legacy-unattributed when a voice-mismatch row has no chapterId', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg()],
      characterSnapshots: { wren: { voiceEngine: 'qwen' } },
    });
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      {
        characterId: 'wren', sentenceIds: [1], verdict: 'voice-mismatch', cosine: 0.3,
        severity: 'severe', fixable: true, expectedEngine: 'qwen', renderedEngine: 'qwen',
        referenceKind: 'in-book', windowed: false,
        // no chapterId — simulates a pre-fs-51 render
      },
    ]);
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.attribution).toBe('legacy-unattributed');
  });

  it('attributes an eligible-but-unscored chapter to chaptersEmbedFailed once the gate is demonstrably on elsewhere', async () => {
    const dir = await makeBook();
    // Chapter 1: eligible AND scored — proves the gate is on for this book.
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg()],
      characterSnapshots: { wren: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'wren', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'wren', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    // Chapter 2: eligible, and ATTEMPTED (scoreBook began processing it), but
    // no verdict file — an isolated embed failure, not "off" (the gate is
    // confirmed on by chapter 1's verdict file above, and by ch2's own sentinel).
    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'oduvan' })],
      characterSnapshots: { oduvan: { voiceEngine: 'qwen' } },
    });
    await writeAttempted(attemptedPath(audioDir(dir), 'ch2'));

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(2);
    expect(report.voiceDrift.chaptersScored).toBe(1);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(1);
  });

  it('distinguishes a fleet-wide embedding failure (gate ran, attempted every chapter, all failed) from the gate being off', async () => {
    // fs-51 correctness fix: before this fix, chaptersEmbedFailed was gated on
    // `chaptersScored > 0`, so a book where the voice-drift gate ran and
    // attempted EVERY eligible chapter but failed to embed ALL of them was
    // indistinguishable from the gate never having run at all — both produced
    // chaptersScored === 0 and chaptersEmbedFailed === 0. The attempted
    // sentinel (written unconditionally by scoreBook's per-chapter loop,
    // regardless of embed outcome) makes this real: both chapters here are
    // eligible AND attempted, but neither has a verdict file.
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg()],
      characterSnapshots: { wren: { voiceEngine: 'qwen' } },
    });
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));

    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'oduvan' })],
      characterSnapshots: { oduvan: { voiceEngine: 'qwen' } },
    });
    await writeAttempted(attemptedPath(audioDir(dir), 'ch2'));

    // No verdict files anywhere — same on-disk shape as "gate off" EXCEPT
    // for the two attempted sentinels above.
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(2);
    expect(report.voiceDrift.chaptersScored).toBe(0);
    // Fleet-wide failure now reads distinctly nonzero — previously this was 0,
    // identical to the genuinely-off case in the first test above.
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(2);
  });

  it('does not count a sibling chapter still mid-finalize (segments.json written, embeddings.json not yet) toward chaptersEmbedFailed (GH #1436)', async () => {
    // GH #1436: scoreBook used to stamp the "attempted" sentinel for EVERY
    // chapter in the book on EVERY chapter-done event — including a
    // concurrently-rendering sibling whose segments.json had landed (so it
    // looks "eligible") but whose embeddings.json hadn't (finalize-chapter-
    // write.ts writes segments BEFORE embeddings). That produced a transient
    // false ALARM: chaptersEmbedFailed counted a chapter that was simply
    // still finishing its own render as an embed failure. This test fixes
    // the on-disk shape to what the corrected scoreBook now produces: ch2
    // has NO attempted sentinel (its own attempt genuinely hasn't happened
    // yet) even though its segments.json already exists.
    const dir = await makeBook();
    // ch1: fully processed — proves the gate is genuinely on for this book.
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg()],
      characterSnapshots: { wren: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'wren', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'wren', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);

    // ch2: still mid-render — segments.json landed (eligible, stochastic
    // character) but no attempted sentinel and no verdict file, because its
    // OWN embeddings write (and thus its own scoreBook attempt) hasn't
    // happened yet.
    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'oduvan' })],
      characterSnapshots: { oduvan: { voiceEngine: 'qwen' } },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(2);
    expect(report.voiceDrift.chaptersScored).toBe(1);
    // Before the fix, ch1's scoreBook run would have wrongly stamped ch2
    // "attempted" too (it was in the full book-wide chapters list), making
    // this 1 — a false alarm for a chapter that was simply still rendering.
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0);
  });

  it('classifies a mid-book engine switch book-wide (first chapter wins), matching scoreBook — a character voiced by Kokoro in ch1 then switched to Qwen in ch2 is NOT eligible in ch2', async () => {
    // PR #1433 review finding: qa-report.ts's eligibility loop used to
    // classify each chapter's stochastic characters from THAT chapter's own
    // characterSnapshots.voiceEngine — a per-chapter re-derivation that can
    // disagree with scoreBook's actual book-wide, first-chapter-wins
    // classification (aggregate.ts's configuredEngineByChar). A character
    // voiced by Kokoro in the chapter they first appear in, later switched to
    // Qwen, was incorrectly read as "eligible in the later chapter" here even
    // though scoreBook classifies that character Kokoro book-wide and never
    // scores them anywhere — see the companion scoreBook test in
    // aggregate.test.ts for the matching scoring-side assertion.
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'kokoro-v1', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'hero' })],
      characterSnapshots: { hero: { voiceEngine: 'kokoro' } },
    });
    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'hero' })],
      characterSnapshots: { hero: { voiceEngine: 'qwen' } },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);

    // Book-wide classification (first chapter wins) says hero == kokoro, so
    // hero is never on the stochastic roster and NEITHER chapter is eligible
    // — matching what scoreBook will actually attempt to score.
    expect(report.voiceDrift.chaptersEligible).toBe(0);
    expect(report.voiceDrift.charactersOnRoster).toBe(0);
  });

  it('never produces an orphaned voice-mismatch when a character\'s first-ever chapter is missing its embeddings sibling (PR #1433 round-2 review finding)', async () => {
    // fs-51 PR #1433 round-2 finding: qa-report.ts's classifier
    // (resolveConfiguredEngineByChar) is fed the FULL segments.json
    // population via loadSegmentsFiles, regardless of embeddings
    // availability. scoreBook's OWN classifier call used to be fed a
    // DIFFERENT, embeddings-filtered chapter list — so the two could
    // disagree about which chapter is "first" for a character whose
    // first-ever rendered chapter has no embeddings sibling, producing a
    // self-contradictory report: a voice-mismatch row for a character the
    // same report's roster says was never checked.
    //
    // Fixture: hero renders Kokoro in ch1 (segments.json only, embeddings
    // write failed/never happened) then Qwen in ch2 (segments.json AND
    // embeddings.json — fully processable). This is a REAL on-disk run of
    // scoreBook (not a hand-crafted verdict file), so it exercises both
    // call sites' actual classifier inputs end-to-end.
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'kokoro-v1', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'hero' })],
      characterSnapshots: { hero: { voiceEngine: 'kokoro' } },
      // deliberately NO embeddings.json sibling written for ch1
    });

    // 10 clean anchor vectors clustered at angle 0 (clears CENTROID_MIN_N so
    // scoreBook takes the 'in-book' reference path, not the too-thin
    // fallback) plus one deliberately drifted vector at sentenceId 99 — a
    // genuine 'voice-mismatch' under the pre-fix bug, not a masking
    // 'inconclusive' verdict.
    const angleVec = (theta: number) => Float32Array.from([Math.cos(theta), Math.sin(theta), 0, 0, 0, 0, 0, 0]);
    const rows2: { characterId: string; sentenceIds: number[]; vec: Float32Array }[] = [];
    for (let i = 0; i < 10; i++) rows2.push({ characterId: 'hero', sentenceIds: [i], vec: angleVec(0.02 * i) });
    rows2.push({ characterId: 'hero', sentenceIds: [99], vec: angleVec(1.2) }); // drifted
    await writeEmbeddings(join(audioDir(dir), 'ch2.embeddings.json'), rows2, EMBEDDINGS_VERSION);
    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: rows2.map((r) => seg({ characterId: 'hero', sentenceIds: r.sentenceIds })),
      characterSnapshots: { hero: { voiceEngine: 'qwen' } },
    });

    // Run the REAL scoreBook against this fixture — with the round-2 fix,
    // it agrees with qa-report.ts that hero is kokoro book-wide (ch1 wins)
    // and never scores hero, so it writes no verdict file for ch2.
    await scoreBook(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);

    // Both call sites agree: hero is kokoro book-wide, never on the roster.
    expect(report.voiceDrift.charactersOnRoster).toBe(0);
    expect(report.voiceDrift.chaptersEligible).toBe(0);
    // No orphaned mismatch row: scoreBook wrote no verdict file for ch2, so
    // there is nothing for the roster to disagree with.
    expect(report.voiceDrift.mismatches).toEqual([]);
  });

  it('does not count a segment toward acoustic.chaptersFlagged when qa is clean and suspect is unset', async () => {
    // Companion to the chapter-qa-repair.ts fix: a repair rejected PURELY by
    // the acoustic/voice-drift cosine gate (signal-QA genuinely clean) must
    // leave the segment's `suspect` field unset, not `true` — this segment
    // shape (qa.status 'ok', suspect absent) is exactly what that fix now
    // writes for that case, and it must not inflate this count.
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'kokoro-v1', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ qa: { status: 'ok', reasons: [], rms: 0.1, longestSilenceSec: 0, durationSec: 1, expectedSec: 1 } })],
      characterSnapshots: { wren: { voiceEngine: 'kokoro' } },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.acoustic.chaptersFlagged).toBe(0);
  });

  it('still counts a segment toward acoustic.chaptersFlagged for a genuine signal-QA/ASR suspect', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'kokoro-v1', synthesizedAt: new Date(0).toISOString(),
      segments: [
        seg({
          qa: { status: 'suspect', reasons: ['long_silence'], rms: 0.001, longestSilenceSec: 5, durationSec: 6, expectedSec: 1 },
          suspect: true,
        }),
      ],
      characterSnapshots: { wren: { voiceEngine: 'kokoro' } },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.acoustic.chaptersFlagged).toBe(1);
  });
});

describe('qa-report — srv-36 hardening: embeddings-sourced roster + charactersPending', () => {
  it("a character present in a chapter's snapshot but with ZERO embedding rows there does not block that chapter from being fully scored", async () => {
    // ch1: narrator has embedding rows AND a verdict row. mairin appears in
    // the snapshot (she speaks in ch1) but every one of her lines there fell
    // under the duration floor — no embedding row for her in THIS chapter,
    // even though she resolved fine elsewhere in the book.
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'mairin' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, mairin: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'narrator', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
      { characterId: 'mairin', centroid: [0, 1, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.chaptersScored).toBe(1); // NOT stuck at 0
  });

  it('charactersPending lists a stochastic character with no row in centroids.json yet, and excludes a terminally too-short one', async () => {
    // ch1: narrator (resolved, in centroids.json), ren (no row at all — still
    // mid-retry-cycle), pell-hollis (a terminal too-short row in centroids.json).
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' }), seg({ characterId: 'pell-hollis' })],
      characterSnapshots: {
        narrator: { voiceEngine: 'qwen' },
        ren: { voiceEngine: 'qwen' },
        'pell-hollis': { voiceEngine: 'qwen' },
      },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'ren', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'pell-hollis', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
      { characterId: 'pell-hollis', centroid: [0, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0, pSevere: 0, pBand: 0, referenceKind: 'too-short' },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.charactersPending).toEqual(['ren']);
    expect(report.voiceDrift.charactersPending).not.toContain('pell-hollis');
  });

  it('does not count a character with no measured line as checked (#6716)', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' }), seg({ characterId: 'pell' })],
      characterSnapshots: {
        narrator: { voiceEngine: 'qwen' }, ren: { voiceEngine: 'qwen' }, pell: { voiceEngine: 'qwen' },
      },
    });
    // ren's only line is under the duration floor: no embedding row.
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'pell', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    // pell's line is measured, but its only verdict is too-short.
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'pell', sentenceIds: [1], verdict: 'inconclusive', cosine: 0, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'too-short', windowed: false, chapterId: 1 },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.charactersOnRoster).toBe(3);
    expect(report.voiceDrift.charactersChecked).toBe(1);
  });

  it('charactersNeedingRerender lists only no-current-voice marker rows (#3680): not real rows, not unscored characters', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [
        seg({ characterId: 'narrator' }), seg({ characterId: 'ren' }),
        seg({ characterId: 'thurid', voiceName: 'qwen-old', baseVoiceName: 'qwen-old' }),
        seg({ characterId: 'pell', voiceName: 'qwen-old', baseVoiceName: 'qwen-old' }),
      ],
      characterSnapshots: {
        narrator: { voiceEngine: 'qwen' },
        ren: { voiceEngine: 'qwen' },
        thurid: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-old' },
        pell: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-old' },
      },
    });
    // The marker is only true while the CURRENT cast voice has no rendered line: thurid's
    // cast voice is qwen-new, her one rendered line is qwen-old (#3680 pass 1).
    await mkdir(dotAudiobook(dir), { recursive: true });
    await writeJsonAtomic(castJsonPath(dir), {
      characters: [
        { id: 'thurid', name: 'Thurid', overrideTtsVoices: { qwen: { name: 'T', libraryUuid: 'new' } } },
        // pell is in the same position (a current voice with no line in it) but her row is a plain
        // terminal too-short row, NOT the marker: she must not be listed.
        { id: 'pell', name: 'Pell', overrideTtsVoices: { qwen: { name: 'P', libraryUuid: 'new' } } },
      ],
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'thurid', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'ren', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'pell', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
      { characterId: 'thurid', centroid: [0, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0, pSevere: 0, pBand: 0, referenceKind: 'too-short', noCurrentVoiceReference: true },
      { characterId: 'pell', centroid: [0, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0, pSevere: 0, pBand: 0, referenceKind: 'too-short' },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['thurid']);
    expect(report.voiceDrift.charactersNeedingRerender).not.toContain('pell');
    expect(report.voiceDrift.charactersPending).toEqual(['ren']);
    expect(report.voiceDrift.charactersPending).not.toContain('thurid');
    expect(report.voiceDrift.charactersNeedingRerender).not.toContain('narrator');
    expect(report.voiceDrift.charactersNeedingRerender).not.toContain('ren');
  });

  /** #3680 pass 1 — a book where the cast row is `marlow` (voice qwen-new) and `ren` was merged into her
   *  (`supersededBy: { ren: 'marlow' }`); each chapter renders under the key it had at render time. */
  async function mergedBook(chapterKeys: string[]): Promise<string> {
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    await writeJsonAtomic(castJsonPath(dir), {
      characters: [{ id: 'marlow', name: 'Marlow', overrideTtsVoices: { qwen: { name: 'M', libraryUuid: 'new' } } }],
    });
    await writeJsonAtomic(castIdHistoryPath(dir), { schema: 1, supersededBy: { ren: 'marlow' } });
    for (const [i, key] of chapterKeys.entries()) {
      const slug = `ch${i + 1}`;
      await writeJsonAtomic(join(audioDir(dir), `${slug}.segments.json`), {
        bookId: 'b1', chapterId: i + 1, chapterTitle: 'C', durationSec: 10, sampleRate: 24000,
        modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
        segments: [seg({ characterId: key, voiceName: 'qwen-old', baseVoiceName: 'qwen-old' })],
        characterSnapshots: { [key]: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-old' } },
      });
      await writeEmbeddings(join(audioDir(dir), `${slug}.embeddings.json`), [
        { characterId: key, sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      ], EMBEDDINGS_VERSION);
    }
    await writeCentroids(
      dir,
      chapterKeys.map((characterId) => ({
        characterId, centroid: [0, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0, pSevere: 0, pBand: 0,
        referenceKind: 'too-short' as const, noCurrentVoiceReference: true,
      })),
    );
    return dir;
  }

  it('charactersNeedingRerender lists a merged character by its CURRENT cast id, not its retired frozen-render key (#3680 pass 1)', async () => {
    const dir = await mergedBook(['ren']);
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['marlow']);
  });

  it('charactersNeedingRerender names a character once when both its retired and its current key are marked (#3680 pass 1)', async () => {
    const dir = await mergedBook(['ren', 'marlow']);
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['marlow']);
  });

  it('a retired catch-all bucket key resolves like the render resolver does: render-only history is read as it is (#3680 pass 1)', async () => {
    const dir = await mergedBook(['unknown-male']);
    await writeJsonAtomic(castIdHistoryPath(dir), { schema: 1, supersededBy: { 'unknown-male': 'marlow' } });
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['marlow']);
  });

  it('a marker whose cast row is gone is stale: pending (Resume clears it), never listed as needing a re-render (#3680 pass 2)', async () => {
    const dir = await mergedBook(['ren']);
    // Same book, but the cast row was removed: no current voice, so the marker cannot be true.
    await writeJsonAtomic(castJsonPath(dir), { characters: [] });
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(report.voiceDrift.charactersNeedingRerenderChapters).toEqual({});
    expect(report.voiceDrift.charactersPending).toEqual(['ren']);
  });

  it('chaptersEmbedFailed excludes a chapter whose only unscored roster character is in charactersPending', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, ren: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'ren', sentenceIds: [1], vec: Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'narrator', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    // narrator scored; ren has no centroids row at all — still pending.
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0);
  });

  /* #4454 pass 2 — the pinned builder shape the frontend `checkedSoFar` row is seeded from
     (src/lib/qa-report-classify.test.ts, e2e/qa-report.spec.ts): a pending character that
     speaks in every eligible chapter zeroes BOTH chapter counts however much was checked. */
  it('a pending character in every eligible chapter zeroes chaptersScored and chaptersEmbedFailed while characters are checked and a mismatch stands', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, ren: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'ren', sentenceIds: [1], vec: Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'narrator', sentenceIds: [1], verdict: 'voice-mismatch', cosine: 0.2, severity: 'severe', fixable: true, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift).toMatchObject({
      chaptersEligible: 1,
      chaptersScored: 0,
      chaptersEmbedFailed: 0,
      charactersOnRoster: 2,
      charactersChecked: 2,
      charactersPending: ['ren'],
      chaptersWithVerdicts: 1,
    });
    expect(report.voiceDrift.mismatches.map((m) => m.characterId)).toEqual(['narrator']);
  });

  /* #4454 pass 3 — the pinned builder shape the frontend `gateOff` cases are seeded from
     (src/lib/qa-report-classify.test.ts, src/components/qa-report-card.test.tsx,
     e2e/qa-report.spec.ts): a book that was never scored still reports charactersChecked as the
     WHOLE roster (every character has a measured line and no too-short verdict), so only chaptersWithVerdicts (0 here) tells it apart. */
  it('a never-scored book reports every roster character as checked AND pending, with no mismatch', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, ren: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'ren', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift).toMatchObject({
      chaptersEligible: 1,
      chaptersScored: 0,
      chaptersEmbedFailed: 0,
      charactersOnRoster: 2,
      charactersChecked: 2,
      chaptersWithVerdicts: 0,
      mismatches: [],
      inconclusiveCount: 0,
    });
    expect([...report.voiceDrift.charactersPending].sort()).toEqual(['narrator', 'ren']);
  });

  /* #4454 pass 4 — the partly-scored shape with NOTHING else standing (no mismatch, no
     inconclusive): narrator has a voice-match verdict, ren is pending. Pinned so the frontend's
     `checkedSoFar` case (src/lib/qa-report-classify.test.ts) is seeded from what the builder
     emits, and so the evidence side of the gate-off condition is exercised on its own. */
  async function seedPartlyScored(dir: string) {
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, ren: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'ren', sentenceIds: [1], vec: Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'narrator', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
    ]);
  }

  it('a partly-scored book (narrator has a voice-match verdict, ren pending, nothing standing) reports one chapter with a verdict', async () => {
    const dir = await makeBook();
    await seedPartlyScored(dir);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift).toMatchObject({
      chaptersEligible: 1,
      chaptersScored: 0,
      chaptersEmbedFailed: 0,
      chaptersWithVerdicts: 1,
      charactersOnRoster: 2,
      charactersChecked: 2,
      charactersPending: ['ren'],
      mismatches: [],
      inconclusiveCount: 0,
    });
  });

  /* #4454 pass 5 — chaptersWithVerdicts is read from the verdict FILE, not from the attempted
     marker: a scoring pass that was interrupted or failed leaves the marker with no verdict rows. */
  it('an attempted marker with no verdict file reports no chapter with a verdict', async () => {
    const dir = await makeBook();
    await seedPartlyScored(dir);
    await rm(join(audioDir(dir), 'ch1.render-integrity.json'));

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift).toMatchObject({ chaptersEligible: 1, chaptersWithVerdicts: 0 });
  });

  /* #4454 pass 5 — a chapter that is not eligible (book-wide classification moved its only
     character off qwen after an earlier scoring pass) can still carry verdict rows on disk; it
     must not count. */
  it('a non-eligible chapter that still has verdict rows is not counted', async () => {
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' } },
    });
    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'kokoro', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'hero' })],
      characterSnapshots: { hero: { voiceEngine: 'kokoro' } },
    });
    await writeVerdicts(join(audioDir(dir), 'ch2.render-integrity.json'), [
      { characterId: 'hero', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 2 },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift).toMatchObject({ chaptersEligible: 1, chaptersWithVerdicts: 0 });
  });

  /* #4454 pass 4 — the book-level centroids file outlives a chapter restructure, so
     `charactersPending` cannot say what was checked in the audio as it stands: score with the
     check on, turn it off, merge/split the chapter (the relabel drop group removes the chapter's per-chapter files), and
     re-render with no embeddings. Every roster character still has a centroids row, so none is
     pending; only chaptersWithVerdicts (read from the per-chapter verdict file the restructure
     deleted) reads 0. The frontend pins this exact literal as `gateOff`
     (src/lib/qa-report-classify.test.ts 'restructured and re-rendered with the check off'). */
  it('a book scored, then restructured and re-rendered with the check off, reports no chapter with a verdict although the centroids outlive it', async () => {
    const dir = await makeBook();
    await seedPartlyScored(dir);
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'narrator', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
      { characterId: 'ren', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
      { characterId: 'ren', centroid: [0, 1, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
    ]);

    const before = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(before.voiceDrift).toMatchObject({ chaptersScored: 1, chaptersWithVerdicts: 1, charactersPending: [] });

    // The restructure's delete op, then a re-render with the check off: segments only, no embeddings.
    for (const suffix of ['embeddings.json', 'render-integrity.json', 'render-integrity-attempted.json'] as const) {
      await rm(takeSuffixPath(audioDir(dir), 'ch1', suffix), { force: true });
    }
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'ren' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, ren: { voiceEngine: 'qwen' } },
    });

    const configSpy = vi.spyOn(configModule, 'configValue').mockReturnValue(false);
    try {
      const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
      expect(report.voiceDrift).toMatchObject({
        speakerCheckEnabled: false,
        chaptersEligible: 1,
        chaptersScored: 0,
        chaptersEmbedFailed: 0,
        chaptersWithVerdicts: 0,
        charactersOnRoster: 2,
        charactersChecked: 0,
        charactersPending: [],
        mismatches: [],
        inconclusiveCount: 0,
      });
    } finally {
      configSpy.mockRestore();
    }
  });

  it('chaptersEmbedFailed DOES count a chapter whose only unscored roster character is terminally capped (not in charactersPending)', async () => {
    // Deliberately hand-authored disk state (NOT a state a single scoreBook
    // run produces on its own — that's the point: this test exercises the
    // qa-report's OWN roster-vs-verdict comparison in isolation from
    // scoreBook's write ordering).
    //   - ch1.embeddings.json: rows for BOTH narrator and pell-hollis.
    //   - ch1.segments.json: characterSnapshots for both, both classified
    //     stochastic (qwen) — this makes rosterByChapter = {narrator, pell-hollis}.
    //   - ch1.render-integrity-attempted.json: present (attempted).
    //   - ch1.render-integrity.json: verdict rows for narrator ONLY (simulates
    //     "narrator's per-character write landed, pell-hollis's per-character
    //     write for this chapter has NOT landed yet or was lost") —
    //     verdictCharactersByChapter.get(1) = {narrator} only.
    //   - render-integrity.centroids.json: narrator resolved (in-book) AND
    //     pell-hollis resolved too-short (a terminal row — present in
    //     centroids.json, so NOT in charactersPending).
    // Net effect: pell-hollis is on the roster, has a terminal centroid row
    // (not pending), but her verdict row for ch1 is missing — the chapter is
    // genuinely stuck, not "still working." That's what should count as
    // embed-failed.
    const dir = await makeBook();
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'narrator' }), seg({ characterId: 'pell-hollis' })],
      characterSnapshots: { narrator: { voiceEngine: 'qwen' }, 'pell-hollis': { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'narrator', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      { characterId: 'pell-hollis', sentenceIds: [1], vec: Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'narrator', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);
    await writeCentroids(dir, [
      { characterId: 'narrator', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7, referenceKind: 'in-book' },
      { characterId: 'pell-hollis', centroid: [0, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0, pSevere: 0, pBand: 0, referenceKind: 'too-short' },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(1);
  });
});

describe('buildAudioQaReport — canonical cast-id roster join (#3362 review finding)', () => {
  it('resolves a raw embedding-row characterId to the canonical cast id before joining against configuredEngineByChar, so a fully-scored chapter reads as scored (not embed-failed)', async () => {
    // Repro (PR #3375 review pass 1): characterSnapshots is canonical-keyed
    // since finalize-chapter-write #3370 ('the_torment', resolved from the
    // raw 'the-torment' via the normalised-id tier), but embeddings.json rows
    // are frozen at synth time and still carry the RAW 'the-torment' id.
    // `configuredEngineByChar` (built from characterSnapshots) is therefore
    // canonical-keyed too. Before this fix, `configuredEngineByChar.get(row.
    // characterId)` looked up the raw id and found nothing, so
    // `rosterByChapter` for this chapter was built from the WRONG (raw) id —
    // it could never match `verdictCharactersByChapter` (sourced from the
    // render-integrity.json rows, which aggregate.ts's own #3362 fix now
    // persists under the canonical id), so the chapter never counted as
    // "fully scored" despite a real, complete verdict row existing for it.
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    await writeJsonAtomic(castJsonPath(dir), {
      characters: [{ id: 'the_torment', name: 'The Torment', gender: 'female', attributes: [] }],
    });

    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      // segments.json's own segments[] carry the RAW id, PLUS the
      // `resolvedCharacterId` stamp finalize-chapter-write.ts writes (#3362
      // pass-4 fix) — the roster join now reads that stamp back instead of
      // re-deriving it from a resolver at report time.
      segments: [seg({ characterId: 'the-torment', resolvedCharacterId: 'the_torment' })],
      // characterSnapshots IS canonical-keyed (#3370).
      characterSnapshots: { the_torment: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'the-torment', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    // The verdict row is stamped with the CANONICAL id — the persisted shape
    // aggregate.ts's own #3362 fix now writes.
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'the_torment', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(1);
    // The chapter's roster (from embeddings, resolved) matches its verdict
    // rows (canonical) — fully scored, not stuck.
    expect(report.voiceDrift.chaptersScored).toBe(1);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0);
    expect(report.voiceDrift.charactersOnRoster).toBe(1);
    expect(report.voiceDrift.charactersChecked).toBe(1);
  });

  it('keeps a chapter rendered under a character id retired AFTER rendering scored under its render-time identity, not embed-failed (#3362 review pass 2, 🟠A)', async () => {
    // ch1 rendered as 'bob'; a later cast merge retires 'bob' in favour of
    // 'robert' (cast.json now only has 'robert'). Resolving the embedding
    // row through the book's CURRENT cast + cast-id-history (review pass 1's
    // fix) would move it onto 'robert', which `configuredEngineByChar`
    // (sourced from ch1's own, still-'bob'-keyed characterSnapshots) has no
    // entry for — the roster join fails, and the chapter reads as
    // embed-failed despite a real, complete verdict row existing for it.
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    await writeJsonAtomic(castJsonPath(dir), {
      characters: [{ id: 'robert', name: 'Robert', gender: 'male', attributes: [] }],
    });
    await writeJsonAtomic(join(dotAudiobook(dir), 'cast-id-history.json'), {
      schema: 1, supersededBy: { bob: 'robert' },
    });

    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'bob' })],
      characterSnapshots: { bob: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'bob', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'bob', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(1);
    expect(report.voiceDrift.chaptersScored).toBe(1);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0);
    expect(report.voiceDrift.charactersOnRoster).toBe(1);
    expect(report.voiceDrift.charactersChecked).toBe(1);
  });

  it('never reports chaptersScored > chaptersEligible when a chapter rendered before #3362 (no characterSnapshots entry at all) resolves its raw embeddings row onto a LATER chapter\'s canonical snapshot key (review pass 2 🟡 finding 1)', async () => {
    // ch1 rendered BEFORE this PR: it never got a characterSnapshots entry
    // for the drifted-spelling character at all (not even under the raw
    // id) — so ch1 is not eligibleChapterIds-eligible by the snapshot-based
    // test. ch2 rendered AFTER this PR and has the canonical entry. Both
    // chapters' embeddings.json rows carry the same RAW spelling. ch1's
    // segment carries no `resolvedCharacterId` stamp at all (no snapshot
    // entry to resolve against at render time) — a book-wide resolver used
    // to let it borrow ch2's canonical stamp instead, putting ch1 on
    // rosterByChapter, and (once a real verdict exists for it) on
    // chaptersScored, despite ch1 never counting as eligible. Before the fix
    // this produced "2 of 1 eligible chapters scored". #3362 pass-4 fix: the
    // join now reads each row's OWN segment's stamp (or the raw id,
    // unresolved) — it can never reach across into a sibling chapter's.
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    await writeJsonAtomic(castJsonPath(dir), {
      characters: [{ id: 'the_torment', name: 'The Torment', gender: 'female', attributes: [] }],
    });

    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'the-torment' })],
      characterSnapshots: {}, // pre-#3362 chapter: no snapshot entry at all
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'the-torment', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'the_torment', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);

    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      // #3362 pass-4 fix — ch2's stamp, matching what finalize actually
      // wrote for it.
      segments: [seg({ characterId: 'the-torment', resolvedCharacterId: 'the_torment' })],
      characterSnapshots: { the_torment: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch2.embeddings.json'), [
      { characterId: 'the-torment', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch2'));
    await writeVerdicts(join(audioDir(dir), 'ch2.render-integrity.json'), [
      { characterId: 'the_torment', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 2 },
    ]);

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(1); // only ch2 has a snapshot entry for it
    expect(report.voiceDrift.chaptersScored).toBeLessThanOrEqual(report.voiceDrift.chaptersEligible);
    expect(report.voiceDrift.chaptersScored).toBe(1); // ch1 must not count: it has no roster row for this character
  });

  it('clamps chaptersScored to chaptersEligible when a stamp dangles (names a key absent from its own chapter\'s snapshot) — #3362 review 🟡C', async () => {
    // ch1's segment carries a stamp naming 'the_torment' but ch1's own
    // snapshot lacks that key (a hand-edited / corrupt file that violates
    // finalize's write invariant). The roster join follows the stamp, so ch1
    // lands on rosterByChapter and — with a verdict row present — would count
    // as scored while never eligible. Without the clamp: scored 2 > eligible 1.
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    for (const [id, snaps] of [[1, {}], [2, { the_torment: { voiceEngine: 'qwen' } }]] as const) {
      await writeJsonAtomic(join(audioDir(dir), `ch${id}.segments.json`), {
        bookId: 'b1', chapterId: id, chapterTitle: `C${id}`, durationSec: 10, sampleRate: 24000,
        modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
        segments: [seg({ characterId: 'the-torment', resolvedCharacterId: 'the_torment' })],
        characterSnapshots: snaps,
      });
      await writeEmbeddings(join(audioDir(dir), `ch${id}.embeddings.json`), [
        { characterId: 'the-torment', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
      ], EMBEDDINGS_VERSION);
      await writeAttempted(attemptedPath(audioDir(dir), `ch${id}`));
      await writeVerdicts(join(audioDir(dir), `ch${id}.render-integrity.json`), [
        { characterId: 'the_torment', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: id },
      ]);
    }
    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }]);
    expect(report.voiceDrift.chaptersEligible).toBe(1);
    expect(report.voiceDrift.chaptersScored).toBe(1);
  });

  it('reads the roster join off each row\'s own segment stamp — a cast-id-history write AFTER render never moves the roster (#3362 pass-4, 🟠D)', async () => {
    // Same history-bridged shape as aggregate.test.ts's S4: cast [mairin],
    // segment raw 'mayrin' stamped 'mairin' at render time. AFTER that,
    // 'mairin' is renamed to 'mairin-oakes' — cast.json and
    // cast-id-history.json both move; the stamp does not.
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: [seg({ characterId: 'mayrin', resolvedCharacterId: 'mairin' })],
      characterSnapshots: { mairin: { voiceEngine: 'qwen' } },
    });
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), [
      { characterId: 'mayrin', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) },
    ], EMBEDDINGS_VERSION);
    await writeAttempted(attemptedPath(audioDir(dir), 'ch1'));
    await writeVerdicts(join(audioDir(dir), 'ch1.render-integrity.json'), [
      { characterId: 'mairin', sentenceIds: [1], verdict: 'voice-match', cosine: 0.9, severity: null, fixable: false, expectedEngine: 'qwen', renderedEngine: 'qwen', referenceKind: 'in-book', windowed: false, chapterId: 1 },
    ]);

    // AFTER render: rename recorded on disk.
    await writeJsonAtomic(castJsonPath(dir), {
      characters: [{ id: 'mairin-oakes', name: 'Mairin Oakes', gender: 'female', attributes: [] }],
    });
    await writeJsonAtomic(join(dotAudiobook(dir), 'cast-id-history.json'), {
      schema: 1, supersededBy: { mayrin: 'mairin-oakes', mairin: 'mairin-oakes' },
    });

    const report = await buildAudioQaReport(dir, [{ id: 1, slug: 'ch1' }]);
    // Still scored under 'mairin' — the roster join never re-derives
    // through the renamed cast/history, so the chapter reads as fully
    // scored (not embed-failed) regardless of the rename.
    expect(report.voiceDrift.chaptersEligible).toBe(1);
    expect(report.voiceDrift.chaptersScored).toBe(1);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0);
    expect(report.voiceDrift.charactersOnRoster).toBe(1);
    expect(report.voiceDrift.charactersChecked).toBe(1);
  });

  it('scopes each row\'s roster join to its OWN chapter\'s snapshot — unstamped rows under an id that is a real cast id only in another chapter never join the roster (#3362 pass-9 minor 1)', async () => {
    // ch1 is eligible through `wren` (12 stamped rows) and ALSO carries 6
    // unstamped, narrator-voiced rows under 'mairin' — an id that is a real
    // snapshot key only in ch2. scoreBook joins those rows against ch1's own
    // snapshot (no `mairin` there) and never scores them for ch1. The report
    // must agree: were the roster join scoped to the union of every chapter's
    // snapshots, ch1's roster would gain `mairin`, which scoreBook never
    // scored for ch1, and ch1 would flip to embed-failed.
    const dir = await makeBook();
    await mkdir(dotAudiobook(dir), { recursive: true });
    const vec = (t: number) => Float32Array.from([Math.cos(t), Math.sin(t), 0, 0, 0, 0, 0, 0]);
    const ch1Rows = [
      ...Array.from({ length: 12 }, (_, i) => ({ characterId: 'wren', sentenceIds: [i], vec: vec(1.0 + 0.01 * i) })),
      ...Array.from({ length: 6 }, (_, i) => ({ characterId: 'mairin', sentenceIds: [100 + i], vec: vec(Math.PI / 2 + 0.02 * i) })),
    ];
    await writeEmbeddings(join(audioDir(dir), 'ch1.embeddings.json'), ch1Rows, EMBEDDINGS_VERSION);
    await writeJsonAtomic(join(audioDir(dir), 'ch1.segments.json'), {
      bookId: 'b1', chapterId: 1, chapterTitle: 'One', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: ch1Rows.map((r) => seg({
        characterId: r.characterId, sentenceIds: r.sentenceIds, renderedFallbackEngine: null,
        ...(r.characterId === 'wren' ? { resolvedCharacterId: 'wren' } : {}),
      })),
      characterSnapshots: {
        wren: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-wren', modelKey: 'qwen3-tts-0.6b' },
        narrator: { voiceEngine: 'kokoro', resolvedVoiceName: 'af_bella' },
      },
    });
    const ch2Rows = Array.from({ length: 12 }, (_, i) => ({ characterId: 'mairin', sentenceIds: [i], vec: vec(0.02 * i) }));
    await writeEmbeddings(join(audioDir(dir), 'ch2.embeddings.json'), ch2Rows, EMBEDDINGS_VERSION);
    await writeJsonAtomic(join(audioDir(dir), 'ch2.segments.json'), {
      bookId: 'b1', chapterId: 2, chapterTitle: 'Two', durationSec: 10, sampleRate: 24000,
      modelKey: 'qwen3-tts-0.6b', synthesizedAt: new Date(0).toISOString(),
      segments: ch2Rows.map((r) => seg({
        characterId: 'mairin', sentenceIds: r.sentenceIds, renderedFallbackEngine: null, resolvedCharacterId: 'mairin',
      })),
      characterSnapshots: { mairin: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-mairin', modelKey: 'qwen3-tts-0.6b' } },
    });
    const chapters = [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }];
    await scoreBook(dir, chapters);

    const report = await buildAudioQaReport(dir, chapters);
    expect(report.voiceDrift.chaptersEligible).toBe(2);
    expect(report.voiceDrift.chaptersScored).toBe(2);
    expect(report.voiceDrift.chaptersEmbedFailed).toBe(0);
  });
});
