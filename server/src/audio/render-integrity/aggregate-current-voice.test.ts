/* #3524 — regression: the audition voice-check reference must be built (or
   kept) from a render in the character's CURRENT cast.json voice, not from the
   first chapter in book order.

   Repro (the review's): ch1 and ch2 both rendered on qwen-OLD, then the cast
   moves the character to qwen-NEW and ONLY ch2 is re-rendered. Before the fix
   `voiceInfoByChar` still came from ch1's (OLD) snapshot, so the persisted OLD
   audition matched and was reused verbatim, and every NEW-voice line in the
   re-rendered ch2 scored `voice-mismatch`.

   `auditionCentroid` is mocked at the module boundary (as in
   aggregate-audition-voice-reassign.test.ts); the assertion surface is its call
   count, the persisted `auditionVoice` identity, and ch2's verdict rows. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The axis the mocked audition "sounds like" — flipped between passes so the
// centroid it returns tracks the voice it was asked to render.
const { auditionSpy, audition } = vi.hoisted(() => {
  const state = { axis: 0 };
  const unit = (axis: number) => Float32Array.from(Array.from({ length: 8 }, (_, i) => (i === axis ? 1 : 0)));
  // A spread of jittered takes around the axis, so the audition's clean-band
  // thresholds are non-degenerate (one lone embedding gives a zero-width band).
  const take = (axis: number, k: number) => {
    const v = Array.from(unit(state.axis), (x) => x);
    v[(axis + 2) % 8] = k * 0.005;
    const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return Float32Array.from(v.map((x) => x / n));
  };
  return {
    audition: state,
    auditionSpy: vi.fn(async () => ({
      centroid: unit(state.axis),
      embeddings: Array.from({ length: 12 }, (_, k) => take(state.axis, k)),
      kind: 'audition' as const,
    })),
  };
});
// The server's saved default engine must play no part in scoring (#3524 pass 2); the engine
// tests below set it to something other than the engine rendered, to prove it is ignored.
const { defaultModelKey } = vi.hoisted(() => ({ defaultModelKey: { value: 'qwen3-tts-0.6b' } }));
vi.mock('../../workspace/user-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/user-settings.js')>()),
  getResolvedTtsModelKey: () => defaultModelKey.value,
}));
vi.mock('./audition-centroid.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./audition-centroid.js')>()),
  auditionCentroid: auditionSpy,
}));

import { scoreBook } from './aggregate.js';
import { writeEmbeddings, EMBEDDINGS_VERSION } from './embeddings-io.js';
import { readCentroids, writeCentroids } from './centroids-io.js';
import { qwenVoicesDir, qwenVoiceSidecarPath } from '../../workspace/paths.js';
import { readVerdicts, deriveBookOutline } from './verdicts-io.js';
import { buildAudioQaReport } from '../qa-report.js';
import { castIdHistoryPath } from '../../store/cast-id-history.js';
import { withBookOpAtDir } from '../../workspace/book-op-lock.js';

const CHAPTERS = [
  { id: 1, slug: 'ch1' },
  { id: 2, slug: 'ch2' },
];

// Unit vector on one axis with a tiny deterministic jitter (dim 8).
const vec = (axis: number, i: number) => {
  const v = new Array(8).fill(0);
  v[axis] = 1;
  v[(axis + 2) % 8] = i * 0.005;
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return Float32Array.from(v.map((x) => x / n));
};

/** Write one chapter with 3 'thurid' anchors (below CENTROID_MIN_N=10 → the
 *  audition path) whose embeddings sit on `axis` and whose snapshot records
 *  `resolvedVoiceName`. */
async function writeChapter(dir: string, slug: string, chapterId: number, axis: number, voice: string) {
  mkdirSync(join(dir, 'audio'), { recursive: true });
  const rows = Array.from({ length: 3 }, (_, i) => ({
    characterId: 'thurid',
    sentenceIds: [i],
    vec: vec(axis, i),
  }));
  await writeEmbeddings(join(dir, 'audio', `${slug}.embeddings.json`), rows, EMBEDDINGS_VERSION);
  writeFileSync(
    join(dir, 'audio', `${slug}.segments.json`),
    JSON.stringify({
      chapterId,
      modelKey: 'qwen3-tts-1.7b',
      segments: rows.map((r) => ({
        characterId: 'thurid',
        sentenceIds: r.sentenceIds,
        renderedFallbackEngine: null,
        renderedModelKey: 'qwen3-tts-1.7b', // #4225: a known anchor tier, so the audition row is reusable
      })),
      characterSnapshots: {
        thurid: { voiceEngine: 'qwen', modelKey: 'qwen3-tts-1.7b', resolvedVoiceName: voice },
      },
    }),
  );
}

/** cast.json gives thurid a designed Qwen voice: a `libraryUuid` slot resolves
 *  to `qwen-<libraryUuid>` via pickVoiceForEngine. */
function writeCast(dir: string, libraryUuid: string) {
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        {
          id: 'thurid',
          name: 'Thurid',
          overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid } },
        },
      ],
    }),
  );
}

describe('scoreBook — the audition reference follows the current cast voice (#3524)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });

  it('rebuilds the audition from the NEW voice after a partial re-render, so the re-rendered chapter is not voice-mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-cur-voice-'));
    writeCast(dir, 'old');
    await writeChapter(dir, 'ch1', 1, 0, 'qwen-old');
    await writeChapter(dir, 'ch2', 2, 0, 'qwen-old');

    // Pass 1 — both chapters on OLD.
    await scoreBook(dir, CHAPTERS);
    expect(auditionSpy).toHaveBeenCalledTimes(1);
    expect((await readCentroids(dir))!['thurid'].auditionVoice?.voiceName).toBe('qwen-old');

    // The cast moves to NEW; only ch2 is re-rendered under it (far-off vectors).
    writeCast(dir, 'new');
    await writeChapter(dir, 'ch2', 2, 1, 'qwen-new');
    audition.axis = 1;

    // Pass 2 — partial re-render of ch2.
    await scoreBook(dir, CHAPTERS, ['ch2']);
    expect(auditionSpy).toHaveBeenCalledTimes(2);
    expect((await readCentroids(dir))!['thurid'].auditionVoice?.voiceName).toBe('qwen-new');

    const ch2 = await readVerdicts(join(dir, 'audio', 'ch2.render-integrity.json'));
    expect(ch2).not.toBeNull();
    expect(ch2!.length).toBeGreaterThan(0);
    expect(ch2!.filter((r) => r.verdict === 'voice-mismatch')).toEqual([]);
  });

  it('keeps first-chapter-wins for a character with no cast.json row (no current voice known)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-cur-voice-nocast-'));
    await writeChapter(dir, 'ch1', 1, 0, 'qwen-old');
    await writeChapter(dir, 'ch2', 2, 0, 'qwen-old');

    await scoreBook(dir, CHAPTERS);
    expect(auditionSpy).toHaveBeenCalledTimes(1);

    // ch2 re-rendered on a different voice, but with no cast row there is no
    // "current voice" to prefer: ch1's snapshot still wins, the OLD audition is reused.
    await writeChapter(dir, 'ch2', 2, 1, 'qwen-new');
    audition.axis = 1;
    await scoreBook(dir, CHAPTERS, ['ch2']);

    expect(auditionSpy).toHaveBeenCalledTimes(1);
    expect((await readCentroids(dir))!['thurid'].auditionVoice?.voiceName).toBe('qwen-old');
  });
});

/* #3524 child 2 — the IN-BOOK anchor pool follows the current cast voice.
   12 lines per chapter (≥ CENTROID_MIN_N = 10) so each chapter alone is enough
   for the in-book path; `stamp` is the per-segment voice stamp (`voiceName`),
   or null for a legacy unstamped segment that falls back to the chapter's
   snapshot `resolvedVoiceName`. */
async function writeBulkChapter(
  dir: string,
  slug: string,
  chapterId: number,
  axis: number | Float32Array,
  snapshotVoice: string,
  stamp: string | null,
) {
  mkdirSync(join(dir, 'audio'), { recursive: true });
  const rows = Array.from({ length: 12 }, (_, i) => ({
    characterId: 'thurid',
    sentenceIds: [i],
    // Identical vectors per chapter ("one angle"): any jitter would put the
    // lowest-cosine NEW line under the in-book severe-edge percentile by design.
    vec: typeof axis === 'number' ? vec(axis, 0) : axis,
  }));
  await writeEmbeddings(join(dir, 'audio', `${slug}.embeddings.json`), rows, EMBEDDINGS_VERSION);
  writeFileSync(
    join(dir, 'audio', `${slug}.segments.json`),
    JSON.stringify({
      chapterId,
      modelKey: 'qwen3-tts-1.7b',
      segments: rows.map((r) => ({
        characterId: 'thurid',
        sentenceIds: r.sentenceIds,
        renderedFallbackEngine: null,
        ...(stamp != null ? { voiceName: stamp } : {}),
      })),
      characterSnapshots: {
        thurid: { voiceEngine: 'qwen', modelKey: 'qwen3-tts-1.7b', resolvedVoiceName: snapshotVoice },
      },
    }),
  );
}

const cos = (a: number[], b: Float32Array) => a.reduce((s, x, i) => s + x * b[i], 0);

describe('scoreBook — in-book anchors pool only from the current cast voice (#3524)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });

  it('builds the in-book centroid from the NEW-voice lines only and records inBookVoiceName', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-inbook-cur-'));
    writeCast(dir, 'new');
    await writeBulkChapter(dir, 'ch1', 1, 0, 'qwen-old', 'qwen-old');
    await writeBulkChapter(dir, 'ch2', 2, 1, 'qwen-new', 'qwen-new');

    await scoreBook(dir, CHAPTERS);

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBe('qwen-new');
    expect(cos(row.centroid, vec(1, 3))).toBeGreaterThan(0.99);
    const ch2 = await readVerdicts(join(dir, 'audio', 'ch2.render-integrity.json'));
    expect(ch2!.length).toBeGreaterThan(0);
    expect(ch2!.filter((r) => r.verdict === 'voice-mismatch')).toEqual([]);
  });

  it('resolves an unstamped legacy line through its chapter snapshot voice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-inbook-legacy-'));
    writeCast(dir, 'new');
    await writeBulkChapter(dir, 'ch1', 1, 0, 'qwen-old', null); // legacy, snapshot OLD → not an anchor
    await writeBulkChapter(dir, 'ch2', 2, 1, 'qwen-new', null); // legacy, snapshot NEW → anchor

    await scoreBook(dir, CHAPTERS);

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBe('qwen-new');
    expect(cos(row.centroid, vec(1, 3))).toBeGreaterThan(0.99);
  });

  it('pools every line and records no inBookVoiceName for a character with no cast.json row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-inbook-nocast-'));
    // OLD at 0°, NEW at 20° in the axis-0/1 plane: close enough to stay one
    // unimodal pool, far enough that pooling both (centroid at 10°) is
    // distinguishable from NEW alone (cosine 1).
    const rad = (20 * Math.PI) / 180;
    const newVec = Float32Array.from([Math.cos(rad), Math.sin(rad), 0, 0, 0, 0, 0, 0]);
    await writeBulkChapter(dir, 'ch1', 1, 0, 'qwen-old', 'qwen-old');
    await writeBulkChapter(dir, 'ch2', 2, newVec, 'qwen-new', 'qwen-new');

    await scoreBook(dir, CHAPTERS);

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBeUndefined();
    expect(cos(row.centroid, newVec)).toBeGreaterThan(0.97);
    expect(cos(row.centroid, newVec)).toBeLessThan(0.995);
  });
});

/* #3524 child 4 — a line rendered under a voice the character no longer has is
   `inconclusive`, never scored against the current-voice reference; and a
   character with no line in its current voice yet gets no new reference. */
describe('scoreBook — old-voice lines score inconclusive (#3524)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });

  async function repro(dir: string) {
    writeCast(dir, 'old');
    await writeChapter(dir, 'ch1', 1, 0, 'qwen-old');
    await writeChapter(dir, 'ch2', 2, 0, 'qwen-old');
    await scoreBook(dir, CHAPTERS);
    writeCast(dir, 'new');
    await writeChapter(dir, 'ch2', 2, 1, 'qwen-new');
    audition.axis = 1;
    return scoreBook(dir, CHAPTERS, ['ch2']);
  }

  it('writes every ch1 (old-voice) row inconclusive and counts no mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-old-voice-'));
    const result = await repro(dir);

    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.length).toBe(3);
    for (const r of ch1!) {
      expect(r.verdict).toBe('inconclusive');
      expect(r.fixable).toBe(false);
    }
    const ch2 = await readVerdicts(join(dir, 'audio', 'ch2.render-integrity.json'));
    expect(ch2!.filter((r) => r.verdict === 'voice-mismatch')).toEqual([]);
    expect(result.mismatchCount).toBe(0);
  });

  it('flags ch1 as inconclusive in the book outline, not as an issue', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-old-voice-outline-'));
    await repro(dir);

    const outline = await deriveBookOutline(dir, CHAPTERS);
    expect(outline.inconclusiveChapterIds).toContain(1);
    expect(outline.issues.filter((r) => r.chapterId === 1)).toEqual([]);
  });

  it('builds no reference for a character with no current-voice line yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-no-cur-line-'));
    writeCast(dir, 'old');
    await writeChapter(dir, 'ch1', 1, 0, 'qwen-old');
    await writeChapter(dir, 'ch2', 2, 0, 'qwen-old');
    await scoreBook(dir, CHAPTERS);
    expect(auditionSpy).toHaveBeenCalledTimes(1);

    writeCast(dir, 'new'); // reassigned, nothing re-rendered
    const scored: string[] = [];
    await scoreBook(dir, CHAPTERS, undefined, { onCharacterScored: (id) => scored.push(id) });

    expect(auditionSpy).toHaveBeenCalledTimes(1);
    // The stale old-voice audition is replaced by a marker row: no usable reference.
    const row = (await readCentroids(dir))!['thurid'];
    expect(row.referenceKind).toBe('too-short');
    expect(row.noCurrentVoiceReference).toBe(true);
    expect(scored).toEqual(['thurid']);
    for (const slug of ['ch1', 'ch2']) {
      const rows = await readVerdicts(join(dir, 'audio', `${slug}.render-integrity.json`));
      expect(rows!.length).toBe(3);
      for (const r of rows!) {
        expect(r.verdict).toBe('inconclusive');
        expect(r.referenceKind).toBe('too-short');
      }
    }
  });

  it('still scores old lines against the reference when the character has no cast.json row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-old-voice-nocast-'));
    await writeChapter(dir, 'ch1', 1, 0, 'qwen-old');
    await writeChapter(dir, 'ch2', 2, 0, 'qwen-old');
    await scoreBook(dir, CHAPTERS);

    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.length).toBe(3);
    expect(ch1!.every((r) => r.verdict !== 'inconclusive')).toBe(true);
  });
});

/** Per-line stamped chapter: each line carries its own `voiceName`/`baseVoiceName`
 *  (as a real render stamps them) and the chapter snapshot names `snapshotVoice`. */
type Line = { sid: number; axis: number; jitter: number; voice: string; fallback?: string | null };
async function writeChapterLines(dir: string, slug: string, chapterId: number, lines: Line[], snapshotVoice: string, charId = 'thurid', engine = 'qwen', snapModelKey = engine === 'qwen' ? 'qwen3-tts-1.7b' : 'coqui-xtts-v2', renderedAt?: string, resolvedAs?: string) {
  mkdirSync(join(dir, 'audio'), { recursive: true });
  const rows = lines.map((l) => ({ characterId: charId, sentenceIds: [l.sid], vec: vec(l.axis, l.jitter) }));
  await writeEmbeddings(join(dir, 'audio', `${slug}.embeddings.json`), rows, EMBEDDINGS_VERSION);
  writeFileSync(
    join(dir, 'audio', `${slug}.segments.json`),
    JSON.stringify({
      chapterId,
      modelKey: 'qwen3-tts-1.7b',
      segments: lines.map((l) => ({
        characterId: charId,
        sentenceIds: [l.sid],
        renderedFallbackEngine: l.fallback ?? null,
        voiceName: l.voice,
        baseVoiceName: l.voice,
        // A fresh re-render of a merged character: the raw id stays on the line, the stamp is the canonical one.
        ...(resolvedAs ? { resolvedCharacterId: resolvedAs } : {}),
      })),
      characterSnapshots: {
        [resolvedAs ?? charId]: { voiceEngine: engine, modelKey: snapModelKey, resolvedVoiceName: snapshotVoice, ...(renderedAt ? { renderedAt } : {}) },
      },
    }),
  );
}

describe('scoreBook — fallback lines and partial re-records (#3524 review pass 1)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });

  it('a Kokoro-fallback line of a designed-voice character is still scored acoustically (voice-mismatch, fixable), not inconclusive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-fallback-cast-'));
    writeCast(dir, 'h');
    // The fallback line is stamped with the FALLBACK engine's voice (synthesise-chapter.ts).
    const lines: Line[] = [{ sid: 100, axis: 5, jitter: 0, voice: 'af_heart', fallback: 'kokoro' }];
    for (let i = 0; i < 12; i++) lines.push({ sid: i, axis: 0, jitter: i, voice: 'qwen-h' });
    await writeChapterLines(dir, 'ch1', 1, lines, 'qwen-h');
    // `writeCast` pins the id to 'thurid'; the lines above use it too.

    await scoreBook(dir, [{ id: 1, slug: 'ch1' }]);
    const rows = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    const fb = rows!.find((r) => r.sentenceIds[0] === 100)!;
    expect(fb.verdict).toBe('voice-mismatch');
    expect(fb.fixable).toBe(true);
  });

  it('a partial re-record that leaves the chapter snapshot on the OLD voice still rebuilds the audition from the NEW voice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-partial-rerecord-'));
    writeCast(dir, 'old');
    const old3: Line[] = [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice: 'qwen-old' }));
    await writeChapterLines(dir, 'ch1', 1, old3, 'qwen-old');
    await writeChapterLines(dir, 'ch2', 2, old3, 'qwen-old');
    await scoreBook(dir, CHAPTERS);
    expect(auditionSpy).toHaveBeenCalledTimes(1);

    // The cast moves to NEW; a Fix-audio splice re-records ch2 lines 0-1 (stamped NEW);
    // line 2 is untouched, so finalize's last-wins snapshot still names OLD.
    writeCast(dir, 'new');
    await writeChapterLines(
      dir,
      'ch2',
      2,
      [
        { sid: 0, axis: 1, jitter: 0, voice: 'qwen-new' },
        { sid: 1, axis: 1, jitter: 1, voice: 'qwen-new' },
        { sid: 2, axis: 0, jitter: 2, voice: 'qwen-old' },
      ],
      'qwen-old',
    );
    audition.axis = 1;
    await scoreBook(dir, CHAPTERS, ['ch2']);

    expect(auditionSpy).toHaveBeenCalledTimes(2);
    expect((await readCentroids(dir))!['thurid'].auditionVoice?.voiceName).toBe('qwen-new');
    const ch2 = await readVerdicts(join(dir, 'audio', 'ch2.render-integrity.json'));
    const by = Object.fromEntries(ch2!.map((r) => [r.sentenceIds[0], r]));
    expect(by[0].verdict).not.toBe('voice-mismatch');
    expect(by[1].verdict).not.toBe('voice-mismatch');
    expect(by[2].verdict).toBe('inconclusive');
  });

  it('#3676 — a too-short row built from the OLD voice is re-auditioned after a partial re-record leaves the snapshot on OLD', async () => {
    auditionSpy.mockImplementationOnce((async () => ({ kind: 'too-short' as const })) as never);
    const dir = mkdtempSync(join(tmpdir(), 'spk-partial-tooshort-'));
    writeCast(dir, 'old');
    const old3: Line[] = [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice: 'qwen-old' }));
    await writeChapterLines(dir, 'ch1', 1, old3, 'qwen-old');
    await scoreBook(dir, [CHAPTERS[0]]);
    expect(auditionSpy).toHaveBeenCalledTimes(1);
    expect((await readCentroids(dir))!['thurid'].auditionVoice?.voiceName).toBe('qwen-old');

    writeCast(dir, 'new');
    await writeChapterLines(
      dir,
      'ch1',
      1,
      [
        { sid: 0, axis: 1, jitter: 0, voice: 'qwen-new' },
        { sid: 1, axis: 0, jitter: 1, voice: 'qwen-old' },
        { sid: 2, axis: 0, jitter: 2, voice: 'qwen-old' },
      ],
      'qwen-old',
    );
    await scoreBook(dir, [CHAPTERS[0]]);
    expect(auditionSpy).toHaveBeenCalledTimes(2);
    expect((auditionSpy.mock.calls[1] as unknown[])[0]).toMatchObject({ voiceName: 'qwen-new' });
  });
});

describe('scoreBook — a character with no current-voice line is not pending forever (#3524)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });
  const CH1 = [CHAPTERS[0]];

  it('A: reassigned before it was ever scored — one pass clears charactersPending, lines stay inconclusive, a later current-voice line rebuilds a real reference', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-pending-reassigned-'));
    writeCast(dir, 'new');
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice: 'qwen-old' })), 'qwen-old');

    await scoreBook(dir, CH1);
    const report = await buildAudioQaReport(dir, CH1);
    expect(report.voiceDrift.charactersPending).toEqual([]);
    // #3680 — the silently-"checked" character is LISTED as needing a re-render.
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['thurid']);
    const marked = (await readCentroids(dir))!['thurid'];
    expect(marked.noCurrentVoiceReference).toBe(true);
    const rows = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(rows!.every((r) => r.verdict === 'inconclusive')).toBe(true);
    expect(auditionSpy).not.toHaveBeenCalled();

    // The chapter is re-rendered in the new voice: the marked row is not reused.
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 1, jitter: sid, voice: 'qwen-new' })), 'qwen-new');
    audition.axis = 1;
    await scoreBook(dir, CH1);
    const rebuilt = (await readCentroids(dir))!['thurid'];
    expect(rebuilt.noCurrentVoiceReference).toBeUndefined();
    expect(rebuilt.referenceKind).toBe('audition');
    expect(rebuilt.auditionVoice?.voiceName).toBe('qwen-new');
    // #3680 — once re-rendered in the new voice the list empties again.
    const after = await buildAudioQaReport(dir, CH1);
    expect(after.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(after.voiceDrift.charactersPending).toEqual([]);
  });

  it('#3680 pass 1: reverting the voice WITHOUT a re-render makes the stale marker pending (Resume offered), not "needs a re-render"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-marker-stale-revert-'));
    writeCast(dir, 'new');
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice: 'qwen-old' })), 'qwen-old');
    await scoreBook(dir, CH1);
    expect((await readCentroids(dir))!['thurid'].noCurrentVoiceReference).toBe(true);
    expect((await buildAudioQaReport(dir, CH1)).voiceDrift.charactersNeedingRerender).toEqual(['thurid']);

    // The user reverts the cast voice; nothing is re-rendered or re-scored.
    writeCast(dir, 'old');
    const stale = await buildAudioQaReport(dir, CH1);
    expect(stale.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(stale.voiceDrift.charactersPending).toEqual(['thurid']);

    // A score-only pass (what Resume runs) clears the marker.
    await scoreBook(dir, CH1);
    const after = await buildAudioQaReport(dir, CH1);
    expect(after.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(after.voiceDrift.charactersPending).toEqual([]);
  });

  /* #3680 pass 2 — the marker is per render KEY. `marlow` absorbed a retired key (`ren`, or the
     catch-all `unknown-male`): ch1's lines sit under the retired key in the OLD voice, ch2's under
     `marlow` in her current voice and were checked. She is listed because of ch1 only, and the
     report must say so: re-rendering ch2 would not clear it, re-rendering ch1 does. */
  it.each(['ren', 'unknown-male'])('#3680 pass 2: a merged character with a healthy own key is listed for the chapters of the marked key %s only', async (retired) => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-marker-merged-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({
      characters: [{ id: 'marlow', name: 'Marlow', overrideTtsVoices: { qwen: { name: 'M', libraryUuid: 'mv' } } }],
    }));
    writeFileSync(castIdHistoryPath(dir), JSON.stringify({ schema: 1, supersededBy: { [retired]: 'marlow' } }));
    const lines = (voice: string): Line[] => [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice }));
    await writeChapterLines(dir, 'ch1', 1, lines('qwen-rv'), 'qwen-rv', retired);
    await writeChapterLines(dir, 'ch2', 2, lines('qwen-mv'), 'qwen-mv', 'marlow');

    await scoreBook(dir, CHAPTERS);
    const centroids = (await readCentroids(dir))!;
    expect(centroids[retired].noCurrentVoiceReference).toBe(true);
    expect(centroids['marlow'].noCurrentVoiceReference).toBeUndefined();
    const report = await buildAudioQaReport(dir, CHAPTERS);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['marlow']);
    // Only ch1 holds the marked key's lines: the listing names it, never ch2.
    expect(report.voiceDrift.charactersNeedingRerenderChapters).toEqual({ marlow: [1] });

    // Re-rendering the NAMED chapter the way finalize writes it: the fresh lines are keyed under
    // the canonical id (resolveSpeakingId), so no line is left under the retired key and it
    // leaves the roster. The listing clears; the retired key's stored marker is not rewritten.
    await writeChapterLines(dir, 'ch1', 1, lines('qwen-mv'), 'qwen-mv', retired, 'qwen', undefined, undefined, 'marlow');
    await scoreBook(dir, CHAPTERS);
    const after = await buildAudioQaReport(dir, CHAPTERS);
    expect(after.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(after.voiceDrift.charactersNeedingRerenderChapters).toEqual({});
  });

  it('#3680 pass 3: a retired key spanning two chapters keeps its marker after one production-shaped re-render, and the listing shrinks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-marker-merged-span-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({
      characters: [{ id: 'marlow', name: 'Marlow', overrideTtsVoices: { qwen: { name: 'M', libraryUuid: 'mv' } } }],
    }));
    writeFileSync(castIdHistoryPath(dir), JSON.stringify({ schema: 1, supersededBy: { ren: 'marlow' } }));
    const chapters = [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }, { id: 3, slug: 'ch3' }];
    const lines = (voice: string): Line[] => [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice }));
    await writeChapterLines(dir, 'ch1', 1, lines('qwen-rv'), 'qwen-rv', 'ren');
    await writeChapterLines(dir, 'ch2', 2, lines('qwen-mv'), 'qwen-mv', 'marlow');
    await writeChapterLines(dir, 'ch3', 3, lines('qwen-rv'), 'qwen-rv', 'ren');
    await scoreBook(dir, chapters);
    expect((await buildAudioQaReport(dir, chapters)).voiceDrift.charactersNeedingRerenderChapters).toEqual({ marlow: [1, 3] });

    // Re-render ch1 only: fresh lines are keyed under the canonical id, ch3 still holds `ren`.
    await writeChapterLines(dir, 'ch1', 1, lines('qwen-mv'), 'qwen-mv', 'ren', 'qwen', undefined, undefined, 'marlow');
    await scoreBook(dir, chapters);
    expect((await readCentroids(dir))!['ren'].noCurrentVoiceReference).toBe(true);
    const after = await buildAudioQaReport(dir, chapters);
    expect(after.voiceDrift.charactersNeedingRerender).toEqual(['marlow']);
    expect(after.voiceDrift.charactersNeedingRerenderChapters).toEqual({ marlow: [3] });
  });

  it('#3680 pass 3: two marked keys of one person list their chapters ascending, once each', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-marker-two-keys-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({
      characters: [{ id: 'marlow', name: 'Marlow', overrideTtsVoices: { qwen: { name: 'M', libraryUuid: 'mv' } } }],
    }));
    writeFileSync(castIdHistoryPath(dir), JSON.stringify({ schema: 1, supersededBy: { ren: 'marlow' } }));
    const chapters = [{ id: 1, slug: 'ch1' }, { id: 2, slug: 'ch2' }, { id: 3, slug: 'ch3' }];
    const lines = (voice: string): Line[] => [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice }));
    await writeChapterLines(dir, 'ch1', 1, lines('qwen-rv'), 'qwen-rv', 'ren');
    await writeChapterLines(dir, 'ch2', 2, lines('qwen-om'), 'qwen-om', 'marlow');
    await writeChapterLines(dir, 'ch3', 3, lines('qwen-rv'), 'qwen-rv', 'ren');
    await scoreBook(dir, chapters);
    const centroids = (await readCentroids(dir))!;
    expect(centroids['ren'].noCurrentVoiceReference).toBe(true);
    expect(centroids['marlow'].noCurrentVoiceReference).toBe(true);
    const report = await buildAudioQaReport(dir, chapters);
    expect(report.voiceDrift.charactersNeedingRerenderChapters).toEqual({ marlow: [1, 2, 3] });
  });

  it('B: rendered entirely on the fallback engine — one pass clears charactersPending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-pending-allfallback-'));
    writeCast(dir, 'h');
    await writeChapterLines(
      dir, 'ch1', 1,
      [0, 1, 2].map((sid) => ({ sid, axis: 5, jitter: sid, voice: 'af_heart', fallback: 'kokoro' })),
      'af_heart',
    );
    await scoreBook(dir, CH1);
    const report = await buildAudioQaReport(dir, CH1);
    expect(report.voiceDrift.charactersPending).toEqual([]);
    expect(auditionSpy).not.toHaveBeenCalled();
  });

  it('#3680 pass 3: a fallback-only character (cast voice never changed) is listed with its chapter, so the card copy must name no cause', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-listed-allfallback-'));
    writeCast(dir, 'h');
    await writeChapterLines(
      dir, 'ch1', 1,
      [0, 1, 2].map((sid) => ({ sid, axis: 5, jitter: sid, voice: 'af_heart', fallback: 'kokoro' })),
      'af_heart',
    );
    await scoreBook(dir, CH1);
    const report = await buildAudioQaReport(dir, CH1);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['thurid']);
    expect(report.voiceDrift.charactersNeedingRerenderChapters).toEqual({ thurid: [1] });
  });
});

describe("scoreBook — the current voice's engine is the one the character last rendered on, not the first chapter's (#3524)", () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
    defaultModelKey.value = 'qwen3-tts-0.6b';
  });

  it('after a default switch Coqui → Qwen, a character with no ttsEngine is referenced from its Qwen voice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-engine-switch-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'thurid',
            name: 'Thurid',
            overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid: 'hq' }, coqui: { name: 'Ana Florence' } },
          },
        ],
      }),
    );
    // ch1 rendered while the book default was Coqui; ch2 after it switched to Qwen.
    const coqui: Line[] = Array.from({ length: 12 }, (_, i) => ({ sid: i, axis: 3, jitter: i, voice: 'Ana Florence' }));
    const qwen: Line[] = Array.from({ length: 12 }, (_, i) => ({ sid: i, axis: 0, jitter: i, voice: 'qwen-hq' }));
    await writeChapterLines(dir, 'ch1', 1, coqui, 'Ana Florence', 'thurid', 'coqui');
    await writeChapterLines(dir, 'ch2', 2, qwen, 'qwen-hq', 'thurid', 'qwen');

    await scoreBook(dir, CHAPTERS);

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBe('qwen-hq');
    const ch2 = await readVerdicts(join(dir, 'audio', 'ch2.render-integrity.json'));
    expect(ch2!.some((r) => r.verdict !== 'inconclusive')).toBe(true);
    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.every((r) => r.verdict === 'inconclusive')).toBe(true);
  });

  it('a partial re-record under the new engine builds the audition in the current voice\'s engine and tier, not the old snapshot\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-engine-override-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'thurid',
            name: 'Thurid',
            overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid: 'hq' }, coqui: { name: 'Ana Florence' } },
          },
        ],
      }),
    );
    // finalize's real shape: the snapshot stamps the FRESH render's engine (Qwen) and tier, with
    // `resolvedVoiceName` last-wins over the untouched Coqui line; two lines were re-recorded on Qwen.
    await writeChapterLines(
      dir,
      'ch1',
      1,
      [
        { sid: 0, axis: 1, jitter: 0, voice: 'qwen-hq' },
        { sid: 1, axis: 1, jitter: 1, voice: 'qwen-hq' },
        { sid: 2, axis: 3, jitter: 2, voice: 'Ana Florence' },
      ],
      'Ana Florence',
      'thurid',
      'qwen',
      'qwen3-tts-0.6b',
    );
    audition.axis = 1;
    await scoreBook(dir, [CHAPTERS[0]]);

    expect(auditionSpy).toHaveBeenCalledTimes(1);
    expect((auditionSpy.mock.calls[0] as unknown[])[0]).toMatchObject({
      voiceName: 'qwen-hq',
      modelKey: 'qwen3-tts-0.6b',
    });
  });
});

/* #3524 pass 2 — A(i): generation forces a non-English book's un-pinned characters
   onto Qwen (or their cloned engine) whatever the default engine is, so scoring must
   resolve the engine the same way. */
function writeCastRow(dir: string, row: Record<string, unknown>) {
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [{ id: 'thurid', name: 'Thurid', ...row }] }));
}
/** 12 on-axis lines in `voice` plus one off-axis outlier (sid 99). */
const withOutlier = (voice: string): Line[] => [
  ...Array.from({ length: 12 }, (_, i) => ({ sid: i, axis: 0, jitter: i, voice })),
  { sid: 99, axis: 5, jitter: 0, voice },
];

describe('scoreBook — a non-English book scores against the engine generation actually retargets to (#3524 pass 2 A(i))', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
    defaultModelKey.value = 'coqui-xtts-v2';
  });

  it('explicit default Coqui, un-pinned character on a non-English book: the current voice is the Qwen voice, so the outlier is voice-mismatch (not the marker)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-nonenglish-retarget-'));
    writeCastRow(dir, { overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid: 'h' } } });
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'state.json'), JSON.stringify({ language: 'ru' }));
    await writeChapterLines(dir, 'ch1', 1, withOutlier('qwen-h'), 'qwen-h');

    // A run keyed to Coqui: only the non-English retarget points the engine back at Qwen.
    await scoreBook(dir, [CHAPTERS[0]], undefined, { runModelKey: 'coqui-xtts-v2' });

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.noCurrentVoiceReference).toBeUndefined();
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBe('qwen-h');
    const rows = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(rows!.find((r) => r.sentenceIds[0] === 99)!.verdict).toBe('voice-mismatch');
  });
});

/* #3524 pass 2 A(ii) — "the engine actually rendered": the character's own `ttsEngine`,
   else the scoring run's model key, else (Resume scoring, no run) the engine stamped on its
   most recently rendered lines. The server's saved default plays no part. */
describe('scoreBook — the current engine is the one actually rendered, not the server default (#3524 pass 2 A(ii))', () => {
  const BOTH_SLOTS = {
    overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid: 'hq' }, coqui: { name: 'Ana Florence' } },
  };
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
    defaultModelKey.value = 'qwen3-tts-0.6b'; // the server default is Qwen; the book was rendered on Coqui
  });

  async function coquiBook(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'spk-session-engine-'));
    writeCastRow(dir, BOTH_SLOTS);
    await writeChapterLines(dir, 'ch1', 1, withOutlier('Ana Florence'), 'Ana Florence', 'thurid', 'coqui');
    return dir;
  }
  const expectRealCoquiReference = async (dir: string) => {
    const row = (await readCentroids(dir))!['thurid'];
    expect(row.noCurrentVoiceReference).toBeUndefined();
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBe('Ana Florence');
    const rows = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(rows!.find((r) => r.sentenceIds[0] === 99)!.verdict).toBe('voice-mismatch');
  };

  it("scoring that follows a render uses that run's model key: a Coqui-rendered book under a Qwen server default builds a real Coqui reference", async () => {
    const dir = await coquiBook();
    await scoreBook(dir, [CHAPTERS[0]], undefined, { runModelKey: 'coqui-xtts-v2' });
    await expectRealCoquiReference(dir);
  });

  it("Resume scoring (no run key) resolves the engine from the character's most recently rendered lines", async () => {
    const dir = await coquiBook();
    await scoreBook(dir, [CHAPTERS[0]]);
    await expectRealCoquiReference(dir);
  });

  it('a settings default that reads kokoro (remote sidecar not yet polled as Qwen-installed) cannot overwrite a real reference with a marker', async () => {
    const dir = await coquiBook();
    defaultModelKey.value = 'kokoro-v1';
    await scoreBook(dir, [CHAPTERS[0]]);
    await expectRealCoquiReference(dir);
    await scoreBook(dir, [CHAPTERS[0]]); // a second pass keeps the real reference
    await expectRealCoquiReference(dir);
  });

  it("the character's own ttsEngine wins over the run key", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-own-engine-'));
    writeCastRow(dir, { ...BOTH_SLOTS, ttsEngine: 'coqui' });
    await writeChapterLines(dir, 'ch1', 1, withOutlier('Ana Florence'), 'Ana Florence', 'thurid', 'coqui');
    await scoreBook(dir, [CHAPTERS[0]], undefined, { runModelKey: 'qwen3-tts-0.6b' });
    await expectRealCoquiReference(dir);
  });
});

describe("scoreBook — the audition renders at the character's Qwen tier (#3524 pass 2 B)", () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 1;
    defaultModelKey.value = 'qwen3-tts-0.6b';
  });

  it('a character pinned to 1.7B, moved from Coqui to Qwen with a partial re-record, auditions at 1.7B (not the canonical 0.6B)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-tier-pinned-'));
    writeCastRow(dir, {
      ttsEngine: 'qwen',
      ttsModelKey: 'qwen3-tts-1.7b',
      overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid: 'hq' }, coqui: { name: 'Ana Florence' } },
    });
    // ch1 still on Coqui; in ch2 lines 0-1 were re-recorded on Qwen at the character's 1.7B tier and
    // line 2 was left untouched — finalize stamps the fresh render's engine/tier on the snapshot, with
    // `resolvedVoiceName` last-wins over the untouched line.
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 3, jitter: sid, voice: 'Ana Florence' })), 'Ana Florence', 'thurid', 'coqui');
    await writeChapterLines(
      dir, 'ch2', 2,
      [
        { sid: 0, axis: 1, jitter: 0, voice: 'qwen-hq' },
        { sid: 1, axis: 1, jitter: 1, voice: 'qwen-hq' },
        { sid: 2, axis: 3, jitter: 2, voice: 'Ana Florence' },
      ],
      'Ana Florence', 'thurid', 'qwen', 'qwen3-tts-1.7b',
    );

    await scoreBook(dir, CHAPTERS);

    expect(auditionSpy).toHaveBeenCalledTimes(1);
    expect((auditionSpy.mock.calls[0] as unknown[])[0]).toMatchObject({ voiceName: 'qwen-hq', modelKey: 'qwen3-tts-1.7b' });
  });
});

describe('scoreBook — a transient audition failure keeps a marked character pending (#3524 pass 2 C)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
    defaultModelKey.value = 'qwen3-tts-0.6b';
  });
  const CH1 = [CHAPTERS[0]];

  it('drops the no-current-voice marker so the character stays in charactersPending while retries continue, then a retry that succeeds builds a real reference', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-marker-transient-'));
    writeCast(dir, 'new');
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice: 'qwen-old' })), 'qwen-old');
    await scoreBook(dir, CH1);
    expect((await readCentroids(dir))!['thurid'].noCurrentVoiceReference).toBe(true);

    // The chapter is re-rendered in the new voice, but the audition's synth fails transiently.
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 1, jitter: sid, voice: 'qwen-new' })), 'qwen-new');
    auditionSpy.mockImplementationOnce((async () => null) as never);
    await scoreBook(dir, CH1);

    expect((await readCentroids(dir))?.['thurid']).toBeUndefined();
    expect((await buildAudioQaReport(dir, CH1)).voiceDrift.charactersPending).toEqual(['thurid']);

    audition.axis = 1;
    await scoreBook(dir, CH1);
    const rebuilt = (await readCentroids(dir))!['thurid'];
    expect(rebuilt.noCurrentVoiceReference).toBeUndefined();
    expect(rebuilt.referenceKind).toBe('audition');
  });
});

/* #3524 pass 3 — "most recent" is a per-character render stamp (`renderedAt`), not a file mtime;
   the run key applies only to characters the run rendered; the audition tier comes from the
   snapshot that supplied the stamped engine. */
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const BOTH = { overrideTtsVoices: { qwen: { name: 'Thurid voice', libraryUuid: 'hq' }, coqui: { name: 'Ana Florence' } } };
const coquiLines = (): Line[] => withOutlier('Ana Florence');
const qwenLines = (): Line[] => withOutlier('qwen-hq').map((l) => ({ ...l, axis: l.axis === 0 ? 3 : l.axis }));

describe("scoreBook — the stamped engine is the character's most recent RENDER, not the newest file (#3524 pass 3 P1)", () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
    defaultModelKey.value = 'qwen3-tts-0.6b';
  });

  it("orders by the per-character renderedAt stamp: ch1's Coqui render is newer than ch2's Qwen one even though ch2 is later in book order and newer on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-recency-stamp-'));
    writeCastRow(dir, BOTH);
    await writeChapterLines(dir, 'ch1', 1, coquiLines(), 'Ana Florence', 'thurid', 'coqui', undefined, T2);
    await writeChapterLines(dir, 'ch2', 2, qwenLines(), 'qwen-hq', 'thurid', 'qwen', undefined, T1);

    await scoreBook(dir, CHAPTERS);

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.inBookVoiceName).toBe('Ana Florence');
    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.find((r) => r.sentenceIds[0] === 99)!.verdict).toBe('voice-mismatch');
  });

  it('a legacy snapshot with no stamp falls back to book order (the later chapter wins)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-recency-legacy-'));
    writeCastRow(dir, BOTH);
    await writeChapterLines(dir, 'ch1', 1, coquiLines(), 'Ana Florence', 'thurid', 'coqui');
    await writeChapterLines(dir, 'ch2', 2, qwenLines(), 'qwen-hq', 'thurid', 'qwen');

    await scoreBook(dir, CHAPTERS);

    expect((await readCentroids(dir))!['thurid'].inBookVoiceName).toBe('qwen-hq');
  });

  it('a legacy (unstamped) snapshot sorts OLDEST: a stamped Coqui render beats a later-in-book legacy Qwen one (the upgrade shape)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-recency-legacy-oldest-'));
    writeCastRow(dir, BOTH);
    await writeChapterLines(dir, 'ch1', 1, coquiLines(), 'Ana Florence', 'thurid', 'coqui', undefined, T1);
    await writeChapterLines(dir, 'ch2', 2, qwenLines(), 'qwen-hq', 'thurid', 'qwen');

    await scoreBook(dir, CHAPTERS);

    expect((await readCentroids(dir))!['thurid'].inBookVoiceName).toBe('Ana Florence');
  });
});

describe("scoreBook — the run's model key applies only to characters the run rendered (#3524 pass 3 P2)", () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
    defaultModelKey.value = 'qwen3-tts-0.6b';
  });

  function castTwo(dir: string) {
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'villain', name: 'Villain', overrideTtsVoices: { qwen: { name: 'V', libraryUuid: 'hv' } } },
          { id: 'side', name: 'Side', overrideTtsVoices: { coqui: { name: 'Damien Black' } } },
        ],
      }),
    );
  }

  it('a Coqui run that renders one chapter without villain leaves villain on its own Qwen reference and keeps its outlier voice-mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-runkey-scope-'));
    castTwo(dir);
    await writeChapterLines(dir, 'ch1', 1, withOutlier('qwen-hv'), 'qwen-hv', 'villain', 'qwen');
    await writeChapterLines(dir, 'ch2', 2, [0, 1, 2].map((sid) => ({ sid: 200 + sid, axis: 6, jitter: sid, voice: 'Damien Black' })), 'Damien Black', 'side', 'coqui');

    await scoreBook(dir, CHAPTERS, ['ch2'], { runModelKey: 'coqui-xtts-v2' });

    const row = (await readCentroids(dir))!['villain'];
    expect(row.noCurrentVoiceReference).toBeUndefined();
    expect(row.inBookVoiceName).toBe('qwen-hv');
    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.find((r) => r.sentenceIds[0] === 99)!.verdict).toBe('voice-mismatch');
  });

  it('a character the run DID render uses the run key over its other chapters\' stamps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-runkey-rendered-'));
    writeCastRow(dir, BOTH);
    // ch1 (not in this run) carries the NEWER stamp on Qwen; ch2 is the run's chapter, on Coqui.
    await writeChapterLines(dir, 'ch1', 1, qwenLines(), 'qwen-hq', 'thurid', 'qwen', undefined, T2);
    await writeChapterLines(dir, 'ch2', 2, coquiLines(), 'Ana Florence', 'thurid', 'coqui', undefined, T1);

    await scoreBook(dir, CHAPTERS, ['ch2'], { runModelKey: 'coqui-xtts-v2' });

    expect((await readCentroids(dir))!['thurid'].inBookVoiceName).toBe('Ana Florence');
  });

  it("the audition tier honours the run key only for a character the run rendered: a Coqui run of a chapter thurid is not in leaves thurid's audition at its rendered 1.7B", async () => {
    defaultModelKey.value = 'qwen3-tts-1.7b';
    audition.axis = 1;
    const dir = mkdtempSync(join(tmpdir(), 'spk-runkey-tier-scope-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'thurid', name: 'Thurid', ...BOTH },
          { id: 'side', name: 'Side', overrideTtsVoices: { coqui: { name: 'Damien Black' } } },
        ],
      }),
    );
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 3, jitter: sid, voice: 'Ana Florence' })), 'Ana Florence', 'thurid', 'coqui');
    await writeChapterLines(
      dir, 'ch2', 2,
      [
        { sid: 0, axis: 1, jitter: 0, voice: 'qwen-hq' },
        { sid: 1, axis: 1, jitter: 1, voice: 'qwen-hq' },
        { sid: 2, axis: 3, jitter: 2, voice: 'Ana Florence' },
      ],
      'Ana Florence', 'thurid', 'qwen', 'qwen3-tts-1.7b',
    );
    // ch3 holds only `side`: the run renders it and never touches thurid.
    await writeChapterLines(dir, 'ch3', 3, [0, 1, 2].map((sid) => ({ sid: 300 + sid, axis: 6, jitter: sid, voice: 'Damien Black' })), 'Damien Black', 'side', 'coqui');

    await scoreBook(dir, [...CHAPTERS, { id: 3, slug: 'ch3' }], ['ch3'], { runModelKey: 'coqui-xtts-v2' });

    const thuridCalls = (auditionSpy.mock.calls as unknown[][]).filter((c) => (c[0] as { voiceName: string }).voiceName === 'qwen-hq');
    expect(thuridCalls).toHaveLength(1);
    expect(thuridCalls[0][0]).toMatchObject({ modelKey: 'qwen3-tts-1.7b' });
  });
});

describe("scoreBook — Resume auditions at the tier of the snapshot that supplied the stamped engine (#3524 pass 3 P3)", () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 1;
    defaultModelKey.value = 'qwen3-tts-1.7b';
  });

  it('an un-pinned character re-recorded on Qwen at a 1.7B run default auditions at 1.7B on Resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-resume-tier-'));
    writeCastRow(dir, BOTH);
    await writeChapterLines(dir, 'ch1', 1, [0, 1, 2].map((sid) => ({ sid, axis: 3, jitter: sid, voice: 'Ana Florence' })), 'Ana Florence', 'thurid', 'coqui');
    await writeChapterLines(
      dir, 'ch2', 2,
      [
        { sid: 0, axis: 1, jitter: 0, voice: 'qwen-hq' },
        { sid: 1, axis: 1, jitter: 1, voice: 'qwen-hq' },
        { sid: 2, axis: 3, jitter: 2, voice: 'Ana Florence' },
      ],
      'Ana Florence', 'thurid', 'qwen', 'qwen3-tts-1.7b',
    );

    await scoreBook(dir, CHAPTERS);

    expect(auditionSpy).toHaveBeenCalledTimes(1);
    expect((auditionSpy.mock.calls[0] as unknown[])[0]).toMatchObject({ voiceName: 'qwen-hq', modelKey: 'qwen3-tts-1.7b' });
  });
});

/* #6707 — a voice copied to a new name sounds as its source: a line rendered under the source
   name BEFORE the copy is a line in the current voice; one rendered after it is not. */
describe('scoreBook — lines rendered before the voice was copied (#6707)', () => {
  const COPIED = '2026-02-01T00:00:00.000Z';

  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });

  /** One chapter rendered on qwen-src; the cast now names `qwen-<uuid>`, a copy of it. */
  async function copiedBook(uuid: string, renderedAt?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'spk-copied-'));
    writeCast(dir, uuid);
    mkdirSync(qwenVoicesDir(), { recursive: true });
    writeFileSync(
      qwenVoiceSidecarPath(`qwen-${uuid}`),
      JSON.stringify({ copiedFrom: ['qwen-src'], copiedAt: { 'qwen-src': COPIED } }),
    );
    await writeBulkChapter(dir, 'ch1', 1, 0, 'qwen-src', 'qwen-src');
    if (renderedAt) {
      const path = join(dir, 'audio', 'ch1.segments.json');
      const file = JSON.parse(readFileSync(path, 'utf8'));
      file.characterSnapshots.thurid.renderedAt = renderedAt;
      writeFileSync(path, JSON.stringify(file));
    }
    return dir;
  }

  const MARKER = {
    characterId: 'thurid', centroid: [], cleanMean: 0, pSevere: 0, pBand: 0,
    referenceKind: 'too-short' as const, noCurrentVoiceReference: true as const,
  };

  const EARLIER = [
    ['before the copy', '2026-01-01T00:00:00.000Z'],
    ['by a render with no time (before any copy was made)', undefined],
  ] as const;

  it.each(EARLIER)('scores a source-name line rendered %s as the current voice', async (_when, renderedAt) => {
    const dir = await copiedBook('copy-before', renderedAt);

    await scoreBook(dir, CHAPTERS);

    const row = (await readCentroids(dir))!['thurid'];
    expect(row.noCurrentVoiceReference).toBeUndefined();
    expect(row.referenceKind).toBe('in-book');
    expect(row.inBookVoiceName).toBe('qwen-copy-before');
    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.length).toBe(12);
    expect(ch1!.filter((r) => r.verdict === 'inconclusive')).toEqual([]);
  });

  it.each(EARLIER)('the report counts a source-name line rendered %s too', async (_when, renderedAt) => {
    const dir = await copiedBook('copy-before', renderedAt);

    // A marker left by an earlier pass is stale: pending, never "needs a re-render".
    await writeCentroids(dir, [MARKER]);
    const report = await buildAudioQaReport(dir, CHAPTERS);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(report.voiceDrift.charactersPending).toEqual(['thurid']);
  });

  it('does not count a source-name line rendered after the copy, in the scoring or the report', async () => {
    const dir = await copiedBook('copy-after', '2026-03-01T00:00:00.000Z');

    await scoreBook(dir, CHAPTERS);

    expect((await readCentroids(dir))!['thurid'].noCurrentVoiceReference).toBe(true);
    const ch1 = await readVerdicts(join(dir, 'audio', 'ch1.render-integrity.json'));
    expect(ch1!.filter((r) => r.verdict !== 'inconclusive')).toEqual([]);
    const report = await buildAudioQaReport(dir, CHAPTERS);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual(['thurid']);
  });
});

describe('scoreBook — only a Qwen voice has a copy record (#6707)', () => {
  it('completes with a Coqui voice whose name holds a path separator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spk-coqui-name-'));
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [{ id: 'thurid', name: 'Thurid', ttsEngine: 'coqui', overrideTtsVoices: { coqui: { name: 'studio/Ana' } } }],
      }),
    );
    await writeBulkChapter(dir, 'ch1', 1, 0, 'studio/Ana', 'studio/Ana');
    const path = join(dir, 'audio', 'ch1.segments.json');
    writeFileSync(path, readFileSync(path, 'utf8').replace('"voiceEngine":"qwen"', '"voiceEngine":"coqui"'));

    await scoreBook(dir, CHAPTERS);

    expect((await readCentroids(dir))!['thurid'].inBookVoiceName).toBe('studio/Ana');
  });
});

/* #6716 — a backup carries no `embeddings.json`, so a restored chapter's lines were never
   measured. A character with no measured line anywhere gets no no-current-voice marker. */
describe('scoreBook — a character with no measured line (#6716)', () => {
  beforeEach(() => {
    auditionSpy.mockClear();
    audition.axis = 0;
  });

  const MARKER = {
    characterId: 'thurid', centroid: [], cleanMean: 0, pSevere: 0, pBand: 0,
    referenceKind: 'too-short' as const, noCurrentVoiceReference: true as const,
  };
  const OTHER = Array.from({ length: 12 }, (_, sid) => ({ sid, axis: 1, jitter: 0, voice: 'qwen-other' }));

  /** ch1 holds thurid's only lines and no embeddings (restored); ch2 is newly rendered. */
  async function restoredBook(voice = 'qwen-new'): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'spk-restored-'));
    writeCast(dir, 'new');
    const lines = [0, 1, 2].map((sid) => ({ sid, axis: 0, jitter: sid, voice }));
    await writeChapterLines(dir, 'ch1', 1, lines, voice);
    rmSync(join(dir, 'audio', 'ch1.embeddings.json'));
    await writeChapterLines(dir, 'ch2', 2, OTHER, 'qwen-other', 'other');
    return dir;
  }

  it.each(['qwen-new', 'qwen-old'])('gets no marker and no audition, and is neither pending nor listed (restored lines in %s)', async (voice) => {
    const dir = await restoredBook(voice);
    const scored: string[] = [];
    await scoreBook(dir, CHAPTERS, ['ch2'], { onCharacterScored: (id) => scored.push(id) });

    expect((await readCentroids(dir))!['thurid']).toBeUndefined();
    expect(auditionSpy).not.toHaveBeenCalled();
    expect(scored).toEqual(['other']);
    const report = await buildAudioQaReport(dir, CHAPTERS);
    expect(report.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(report.voiceDrift.charactersPending).toEqual([]);
  });

  it('the report ignores a saved marker at once, and the next scoring removes it', async () => {
    const dir = await restoredBook();
    await writeCentroids(dir, [MARKER]);

    const before = await buildAudioQaReport(dir, CHAPTERS);
    expect(before.voiceDrift.charactersNeedingRerender).toEqual([]);
    expect(before.voiceDrift.charactersNeedingRerenderChapters).toEqual({});
    expect(before.voiceDrift.charactersPending).toEqual(['other']);

    await scoreBook(dir, CHAPTERS, ['ch2']);
    expect((await readCentroids(dir))!['thurid']).toBeUndefined();
  });

  it('removes the saved marker when no character in the book has a measured line to score', async () => {
    const dir = await restoredBook();
    // ch2's embeddings are readable but empty (every line under the duration floor).
    await writeEmbeddings(join(dir, 'audio', 'ch2.embeddings.json'), [], EMBEDDINGS_VERSION);
    await writeCentroids(dir, [MARKER]);
    const onRosterKnown = vi.fn();

    await scoreBook(dir, CHAPTERS, ['ch2'], { onRosterKnown });

    expect((await readCentroids(dir))!['thurid']).toBeUndefined();
    // Nothing to compare, so no "0 to verify" is announced.
    expect(onRosterKnown).not.toHaveBeenCalled();
  });

  it('still reports a chapter whose take changed during a pass with nobody to score', async () => {
    const dir = await restoredBook();
    await writeEmbeddings(join(dir, 'audio', 'ch2.embeddings.json'), [], EMBEDDINGS_VERSION);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const segments = join(dir, 'audio', 'ch1.segments.json');
    let calls = 0;

    /* Call 1 is the pre-read span, call 2 the attempted-marker span. ch1 is refused there; ch2
       stays in the pass, which then finds nobody to score. */
    const result = await scoreBook(dir, CHAPTERS, ['ch1', 'ch2'], {
      commit: (fn) => {
        calls++;
        if (calls === 2) {
          const body = JSON.parse(readFileSync(segments, 'utf8'));
          writeFileSync(segments, JSON.stringify({ ...body, takeId: 'cccccccccccccccc' }));
        }
        return withBookOpAtDir(dir, fn);
      },
    });
    vi.restoreAllMocks();

    expect(result.casMismatchedSlugs).toEqual(['ch1']);
  });

  it('keeps the saved marker of a character with measured lines while it removes others', async () => {
    const dir = await restoredBook();
    writeCast(dir, 'new');
    await writeChapterLines(dir, 'ch1', 1, [{ sid: 0, axis: 0, jitter: 0, voice: 'qwen-old' }], 'qwen-old');
    await writeCentroids(dir, [MARKER, { ...MARKER, characterId: 'gone' }]);
    let atStart: Record<string, unknown> = {};

    // `onRosterKnown` runs after the removal and before any character is scored again.
    await scoreBook(dir, CHAPTERS, ['ch2'], {
      onRosterKnown: () => {
        atStart = JSON.parse(readFileSync(join(dir, 'audio', 'render-integrity.centroids.json'), 'utf8'));
      },
    });

    expect(Object.keys(atStart)).toEqual(['thurid']);
  });

  it('leaves a saved real reference alone', async () => {
    const dir = await restoredBook();
    const real = {
      characterId: 'thurid', centroid: [1, 0, 0, 0, 0, 0, 0, 0], cleanMean: 0.9, pSevere: 0.5, pBand: 0.7,
      referenceKind: 'in-book' as const, inBookVoiceName: 'qwen-new',
    };
    await writeCentroids(dir, [real]);

    await scoreBook(dir, CHAPTERS, ['ch2']);

    expect((await readCentroids(dir))!['thurid']).toEqual(real);
  });

  it('embeddings of another take do not count, in the scoring or the report', async () => {
    const dir = await restoredBook();
    await writeChapterLines(dir, 'ch1', 1, [{ sid: 0, axis: 0, jitter: 0, voice: 'qwen-old' }], 'qwen-old');
    const path = join(dir, 'audio', 'ch1.segments.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), takeId: 'a-later-take' }));
    await writeCentroids(dir, [MARKER]);

    const before = await buildAudioQaReport(dir, CHAPTERS);
    expect(before.voiceDrift.charactersNeedingRerender).toEqual([]);

    await scoreBook(dir, CHAPTERS, ['ch2']);
    expect((await readCentroids(dir))!['thurid']).toBeUndefined();
    expect((await buildAudioQaReport(dir, CHAPTERS)).voiceDrift.charactersPending).toEqual([]);
  });
});
