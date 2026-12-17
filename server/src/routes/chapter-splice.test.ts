/* Integration tests for the fs-26 splice router (remix / gain path). Set
   WORKSPACE_DIR to a tempdir before importing the modules (paths.ts reads it at
   load time), scaffold a book with a REAL rendered chapter (encoded via the
   actual encoder), then drive the splice through supertest and assert the
   targeted character's region got louder while the chapter stays intact.

   Real ffmpeg throughout (encode + decode + gain) — no mocks at the audio
   boundary, matching the rest of the audio suite. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import { trackInflight } from '../test-utils/inflight-requests.js';

const AUTHOR = 'Splice Author';
const SERIES = 'Standalones';
const TITLE = 'Splice Story';
const SLUG = 'chapter-one';
const SR = 24_000;

/* #5988: each splice case decodes/encodes a real mp3 through ffmpeg. Under 20 busy-loop processes
   on a 16-CPU box (2026-12-16; 3 runs) this file plus queue-mutex and chapter-take.commit had
   2-14 cases time out at the 15 s default, and the slowest case here took 12-28 s; an idle box
   runs each in ~1 s, so the raise is for contended CI/dev boxes. A timed-out case's request keeps
   running (vitest only aborts its `signal`), so afterEach waits for every request the app has
   accepted before the next case starts (it cannot catch a body that has not sent its request yet). */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let workspaceRoot: string;
let audioRoot: string;
let inflight: ReturnType<typeof trackInflight>;
/** supertest's request(), tracked from the moment it is sent (see inflight-requests.ts). */
const request = (target: Express) => inflight.request(target);
let app: Express;
let bookId: string;
let decodeAudioToPcm: (b: Buffer, sr: number) => Promise<Buffer>;
let spliceTriggeredBy: (mode: 'remix' | 'rerecord', name: string) => string;

/** Constant-amplitude int16 mono PCM. */
function tone(durationSec: number, amp: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    // a low-freq sine so loudnorm has real signal to measure
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

/** Mean absolute amplitude over a [startSec, endSec) slice of mono PCM. */
function avgAbsRange(pcm: Buffer, startSec: number, endSec: number): number {
  const a = Math.round(startSec * SR);
  const b = Math.min(Math.round(endSec * SR), pcm.length / 2);
  let sum = 0;
  let count = 0;
  for (let i = a; i < b; i += 1) {
    sum += Math.abs(pcm.readInt16LE(i * 2));
    count += 1;
  }
  return count ? sum / count : 0;
}

/* fs-10 (#412, review fix) — regression: the splice route resolves
   `segmentIndices` against the ON-DISK segments array (where a title-led
   chapter's title beat occupies index 0), not the published/filtered one.
   Mock the two GPU-backed calls so the ownership + isRerecordableSegment gate
   below is exercised without a live sidecar. `loadAnalysisCache` is gated on
   manuscriptId so the "fails a valid re-record gracefully when no analysis is
   cached" case above (manuscriptId 'm_test') keeps its original empty-cache
   behaviour untouched. */
const TITLE_LED_MANUSCRIPT_ID = 'm_title_led';
/* #1972 — a manuscript whose analysis cache has moved the targeted sentence
   to a DIFFERENT character than segments.json (the on-disk fixture below)
   records for it, reproducing the attribution-source disagreement. */
const DIVERGENT_MANUSCRIPT_ID = 'm_divergent';
/* #3362 🟠B — one cast character spelled two ways across a chapter's segments. */
const MIXED_SPELLING_MANUSCRIPT_ID = 'm_mixed_spelling';
/* plan 287 T5 — the real, disk-backed cache, so the edits rebuild is observable. */
const REBUILD_MANUSCRIPT_ID = 'm_splice_rebuild';
/* plan 290 — the real, disk-backed cache, so the marker-gated overlay is observable. */
const MARKER_MANUSCRIPT_ID = 'm_splice_marker';
vi.mock('../store/analysis-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/analysis-cache.js')>();
  return {
    ...actual,
    loadAnalysisCache: vi.fn(async (manuscriptId: string) => {
      if (manuscriptId === REBUILD_MANUSCRIPT_ID || manuscriptId === MARKER_MANUSCRIPT_ID) {
        return actual.loadAnalysisCache(manuscriptId);
      }
      if (manuscriptId === TITLE_LED_MANUSCRIPT_ID) {
        return { chapters: { 1: [{ id: 1, characterId: 'amy', text: 'The first body line.' }] } };
      }
      if (manuscriptId === MIXED_SPELLING_MANUSCRIPT_ID) {
        return {
          chapters: {
            1: [1, 2, 3, 4].map((id) => ({ id, characterId: 'the_torment', text: `Torment line ${id}.` }))
              .concat([{ id: 5, characterId: 'the-torment', text: 'Torment line 5.' }])
              .concat([{ id: 6, characterId: 'amy', text: 'Amy line.' }])
              .concat([{ id: 7, characterId: 'the-torment', text: 'Legacy line.' }]),
          },
        };
      }
      if (manuscriptId === DIVERGENT_MANUSCRIPT_ID) {
        // segments.json (below) says sentence 5 belongs to 'castor'; the
        // current analysis says it's the narrator's — the two disagree.
        return { chapters: { 1: [{ id: 5, characterId: 'narrator', text: 'Actually narration.' }] } };
      }
      return { chapters: {} };
    }),
  };
});
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return {
    ...actual,
    // Re-synth returns a short 0.3s tone regardless of input — only used by
    // the title-led index-mapping case below, which cares about WHICH segment
    // got replaced, not the audio content.
    synthesiseChapter: vi.fn(async () => ({
      pcm: tone(0.3, 9000),
      sampleRate: SR,
      segments: [],
      durationSec: 0.3,
    })),
  };
});

/* M2 (#1972 follow-up) — spy-wrap the real export (same pattern as the
   canonicalModelKeyForEngine spy below) so a test can assert the divergence
   refusal fires WITHOUT displacing a concurrent in-flight generation job —
   the side effect the fix hoists the check above. */
vi.mock('./generation.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./generation.js')>();
  return { ...real, abortInFlightChapterJob: vi.fn(real.abortInFlightChapterJob) };
});

/* #1839 finding 3 — the route used to carry its own local canonicalModelKeyForEngine
   lambda (pinning every 'qwen' resolution to the 0.6B constant) instead of calling
   the shared server/src/tts/model-keys.ts mapper. Spy-wrap the real export so a
   test can assert the route's `resolveForEngine` actually DELEGATES to it, mirroring
   the same regression net added in chapter-qa-repair.test.ts. */
vi.mock('../tts/model-keys.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tts/model-keys.js')>();
  return { ...real, canonicalModelKeyForEngine: vi.fn(real.canonicalModelKeyForEngine) };
});

/* #3362 pass-6 (🟡1) — spy-wrap the real export (same pattern as the other
   spies above) so a test can assert what THIS ROUTE actually threads through
   as `resynthesizedIndices`, instead of only inferring it from finalize's
   own downstream behaviour. Every prior test in this file calls the real
   prepareChapterAudio through this spy unchanged — it wraps, it doesn't
   replace. The commit is spied on the same way (the review it is asked to
   record). */
vi.mock('../audio/finalize-chapter-write.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../audio/finalize-chapter-write.js')>();
  return { ...real, prepareChapterAudio: vi.fn(real.prepareChapterAudio) };
});
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return { ...real, commitTake: vi.fn(real.commitTake) };
});

/* #5593 — spy-wrap the real decode (same pattern as the spies above) so one
   case can hand the route a base that decodes far shorter than its segments. */
vi.mock('../tts/mp3.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tts/mp3.js')>();
  return { ...real, decodeAudioToPcm: vi.fn(real.decodeAudioToPcm) };
});

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-splice-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { chapterSpliceRouter, spliceTriggeredBy: fn } = await import('./chapter-splice.js');
  spliceTriggeredBy = fn;
  const { makeBookId } = await import('../workspace/paths.js');
  const mp3 = await import('../tts/mp3.js');
  decodeAudioToPcm = mp3.decodeAudioToPcm;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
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
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:02' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
        { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
      ],
    }),
  );

  /* Real chapter: 1s loud Amy + 1s quiet Castor, encoded via the actual MP3
     encoder so the route's decode→gain→re-encode pipeline runs for real. */
  const amy = tone(1.0, 12000);
  const castor = tone(1.0, 3000);
  const chapterPcm = Buffer.concat([amy, castor]);
  const mp3Bytes = await mp3.encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
  writeFileSync(join(audioRoot, `${SLUG}.mp3`), mp3Bytes);
  writeFileSync(
    join(audioRoot, `${SLUG}.segments.json`),
    JSON.stringify({
      bookId,
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      durationSec: 2.0,
      sampleRate: SR,
      modelKey: 'kokoro-v1',
      synthesizedAt: new Date().toISOString(),
      segments: [
        { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
        { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1.0, endSec: 2.0 },
      ],
    }),
  );

  app = express();
  inflight = trackInflight(app);
  app.use(express.json());
  app.use('/api/books', chapterSpliceRouter);
});

afterEach(async () => {
  await inflight.settle();
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Pull the `data:` JSON frames out of an SSE response body. */
function parseSse(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice('data: '.length)));
}

describe('POST /:bookId/chapters/:chapterId/splice (remix)', () => {
  it('boosts the target character region and preserves the chapter', async ({ signal }) => {
    const before = await decodeAudioToPcm(readFileSync(join(audioRoot, `${SLUG}.mp3`)), SR);
    signal.throwIfAborted(); // a timed-out attempt must not splice the retry's chapter
    const castorBefore = avgAbsRange(before, 1.05, 1.95);
    const amyBefore = avgAbsRange(before, 0.05, 0.95);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 10 });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'splice_complete');
    expect(done, `expected splice_complete, got ${res.text}`).toBeTruthy();
    expect(done!.hasPreviousAudio).toBe(true);

    // Prior take preserved for A/B + rollback.
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(true);
    expect(existsSync(join(audioRoot, `${SLUG}.previous.segments.json`))).toBe(true);

    const after = await decodeAudioToPcm(readFileSync(join(audioRoot, `${SLUG}.mp3`)), SR);
    const castorAfter = avgAbsRange(after, 1.05, 1.95);
    const amyAfter = avgAbsRange(after, 0.05, 0.95);

    // Castor got materially louder; her gain RELATIVE to Amy increased.
    expect(castorAfter).toBeGreaterThan(castorBefore * 1.5);
    expect(castorAfter / amyAfter).toBeGreaterThan(castorBefore / amyBefore);

    // Duration unchanged by a pure gain (within a frame of MP3 slack).
    expect(Math.abs(after.length - before.length) / (SR * 2)).toBeLessThan(0.1);
  });

  /* #3362 pass-6 (🟡1) — a remix never calls synthesiseChapter (it's a gain
     change, not a re-synthesis), so it must thread an EMPTY
     resynthesizedIndices to prepareChapterAudio, freezing identity for
     every segment in the chapter. Nothing in this file previously asserted
     what the route actually passes — mutation M2 (dropping the wiring
     entirely: tsc now rejects the omission, but at runtime an absent field
     reads as "nothing re-synthesised", the opposite of 'all') stayed green. */
  it('threads an EMPTY resynthesizedIndices to prepare — nothing was actually re-synthesised (🟡1)', async () => {
    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    const prepareSpy = vi.mocked(finalizeMod.prepareChapterAudio);
    prepareSpy.mockClear();

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 8 });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'splice_complete'), `expected splice_complete, got ${res.text}`).toBe(true);

    expect(prepareSpy).toHaveBeenCalledTimes(1);
    const call = prepareSpy.mock.calls[0][0];
    expect(Array.from(call.resynthesizedIndices as Iterable<number>)).toEqual([]);
  });

  it('plan 286 — passes the splice review to the commit and threads reviewOutcome onto splice_complete', async () => {
    const takeMod = await import('../workspace/chapter-take.js');
    const real = (
      await vi.importActual<typeof import('../workspace/chapter-take.js')>('../workspace/chapter-take.js')
    ).commitTake;
    const spy = vi.mocked(takeMod.commitTake);
    spy.mockClear();
    spy.mockImplementationOnce(async (...args) => {
      const result = await real(...args);
      return result.outcome === 'committed' ? { ...result, reviewOutcome: 'failed' as const } : result;
    });

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 3 });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2].review).toEqual({ characterId: 'castor', triggeredBy: 'Loudness fix (Castor)' });
    expect(parseSse(res.text).find((e) => e.type === 'splice_complete')!.reviewOutcome).toBe('failed');
  });

  it('plan 286 — spliceTriggeredBy uses the first name', () => {
    expect(spliceTriggeredBy('remix', 'Eliza Carrick')).toBe('Loudness fix (Eliza)');
    expect(spliceTriggeredBy('rerecord', 'narrator')).toBe('Re-record (narrator)');
  });

  it('plan 286 — the splice_complete line always carries reviewOutcome: a splice records its review', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 3 });
    const line = res.text.split('\n').find((l) => l.startsWith('data: ') && l.includes('"splice_complete"'));
    expect(line, res.text).toBeTruthy();
    /* A splice always has live audio to preserve (this file's own remix test asserts the
       .previous.mp3), so finalize records the entry. */
    expect(JSON.parse(line!.slice('data: '.length)).reviewOutcome).toBe('recorded');
    expect(line).not.toContain('reviewRecorded'); // the wire guard Task 7 kept
  });

  it('rejects a remix for a character with no segments', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'nobody', gainDb: 6 });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'chapter_failed')).toBe(true);
  });

  it('rejects an out-of-range gain', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 99 });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'chapter_failed')).toBe(true);
  });

  it('rejects a re-record with an invalid modelKey', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'castor', modelKey: 'not-a-model' });
    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'chapter_failed');
    expect(failed).toBeTruthy();
    expect(String(failed!.errorReason)).toMatch(/modelKey/i);
  });

  it('fails a valid re-record gracefully when no analysis is cached', async () => {
    // No analysis cache exists for this fixture book, so the re-record can't
    // find the sentences to re-synthesise → clean chapter_failed (not a crash).
    // M2 (#1972 follow-up) — this check now runs BEFORE splice_start is ever
    // sent (it's resolved ahead of the abort/register/decode side effects),
    // so a refused splice is a true no-op: no splice_start, nothing decoded.
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'castor', modelKey: 'kokoro-v1' });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'splice_start')).toBe(false);
    expect(events.some((e) => e.type === 'chapter_failed')).toBe(true);
  });
});

describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — the edits rebuild keeps an excluded take (plan 287)', () => {
  it("a re-record keeps an excluded chapter's cached take (the route passes state.json's excluded ids)", async () => {
    const { saveAnalysisCache, loadAnalysisCache, clearAnalysisCache } = await vi.importActual<
      typeof import('../store/analysis-cache.js')
    >('../store/analysis-cache.js');
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const original = readFileSync(statePath, 'utf8');
    const state = JSON.parse(original);
    state.manuscriptId = REBUILD_MANUSCRIPT_ID;
    state.chapters = [...state.chapters, { id: 2, title: 'Chapter 2', slug: '02-two', excluded: true }];
    writeFileSync(statePath, JSON.stringify(state));
    const line = { id: 1, chapterId: 1, characterId: 'amy', text: 'The first body line.' };
    const excludedTake = [{ id: 9, chapterId: 2, characterId: 'amy', text: 'Front matter.' }];
    await saveAnalysisCache(REBUILD_MANUSCRIPT_ID, { chapters: { 1: [line], 2: excludedTake } });
    /* The edits never carry an excluded chapter. */
    writeFileSync(editsPath, JSON.stringify({ sentences: [line] }));
    try {
      await request(app)
        .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
        /* Castor's sentence (id 2) is not in the rebuilt analysis: the route
           refuses after the rebuild and before any side effect (M2), so the
           shared audio fixture is untouched. */
        .send({ mode: 'rerecord', characterId: 'castor', modelKey: 'kokoro-v1' });
      const after = await loadAnalysisCache(REBUILD_MANUSCRIPT_ID);
      expect(after.chapters[2]).toEqual(excludedTake);
    } finally {
      writeFileSync(statePath, original);
      rmSync(editsPath, { force: true });
      await clearAnalysisCache(REBUILD_MANUSCRIPT_ID);
    }
  });
});

/* Plan 290 (#3837) — the re-record's edits overlay goes through
   refreshCacheFromEdits with the route's state: while state.json carries the
   stale-evidence marker the cache is left exactly as it is; with no marker the
   edits are overlaid. */
describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — the stale-evidence marker gates the edits overlay (plan 290)', () => {
  const line = { id: 1, chapterId: 1, characterId: 'amy', text: 'The first body line.' };
  const edited = { ...line, characterId: 'narrator' };

  async function rerecordWith(marker: boolean): Promise<{ before: Buffer; after: Buffer; chapter1: unknown }> {
    const { saveAnalysisCache, loadAnalysisCache, clearAnalysisCache, cachePath } = await vi.importActual<
      typeof import('../store/analysis-cache.js')
    >('../store/analysis-cache.js');
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const original = readFileSync(statePath, 'utf8');
    const state = JSON.parse(original);
    state.manuscriptId = MARKER_MANUSCRIPT_ID;
    if (marker) state.sentencesPredateChapters = true;
    writeFileSync(statePath, JSON.stringify(state));
    await saveAnalysisCache(MARKER_MANUSCRIPT_ID, { chapters: { 1: [line] } });
    writeFileSync(editsPath, JSON.stringify({ sentences: [edited] }));
    try {
      const before = readFileSync(cachePath(MARKER_MANUSCRIPT_ID));
      await request(app)
        .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
        /* Castor's sentence (id 2) is in neither take: the route refuses after
           the overlay and before any side effect, so the shared audio fixture
           is untouched. */
        .send({ mode: 'rerecord', characterId: 'castor', modelKey: 'kokoro-v1' });
      const after = readFileSync(cachePath(MARKER_MANUSCRIPT_ID));
      return { before, after, chapter1: (await loadAnalysisCache(MARKER_MANUSCRIPT_ID)).chapters[1] };
    } finally {
      writeFileSync(statePath, original);
      rmSync(editsPath, { force: true });
      await clearAnalysisCache(MARKER_MANUSCRIPT_ID);
    }
  }

  it('on a marker-set book, leaves the analysis cache file byte-unchanged', async () => {
    const r = await rerecordWith(true);
    expect(r.after.equals(r.before)).toBe(true);
  });

  it('on a marker-free book, overlays the edits', async () => {
    const r = await rerecordWith(false);
    expect(r.chapter1).toEqual([edited]);
  });
});

describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — fs-10 title-led index mapping', () => {
  let titleLedBookId: string;
  let titleLedAudioRoot: string;

  beforeAll(async () => {
    const [{ makeBookId: makeId }, mp3] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
    ]);
    const author = 'Title-Led Author';
    const series = 'Standalones';
    const title = 'Title-Led Story';
    titleLedBookId = makeId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    titleLedAudioRoot = join(bookDir, 'audio');
    mkdirSync(titleLedAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: titleLedBookId,
        manuscriptId: TITLE_LED_MANUSCRIPT_ID,
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:02' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
          { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
        ],
      }),
    );

    /* Title-led on-disk array: index 0 is the synthetic chapter-title beat
       (amy's characterId, no sentences), index 1 is amy's first real body
       line, index 2 belongs to another character — mirrors a book where the
       narrator and a re-recordable character are the same person, so
       ownership alone can't tell the title beat apart from a real line. */
    const chapterPcm = Buffer.concat([tone(0.2, 12000), tone(1.0, 9000), tone(1.0, 3000)]);
    const mp3Bytes = await mp3.encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(titleLedAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(titleLedAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: titleLedBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 2.2,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: -1, characterId: 'amy', sentenceIds: [], startSec: 0, endSec: 0.2, kind: 'title' },
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0.2, endSec: 1.2 },
          { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1.2, endSec: 2.2 },
        ],
      }),
    );
  });

  it('targets the first BODY line (index 1) and re-records it, leaving the title beat untouched', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'splice_complete');
    expect(done, `expected splice_complete, got ${res.text}`).toBeTruthy();

    const segFile = JSON.parse(readFileSync(join(titleLedAudioRoot, `${SLUG}.segments.json`), 'utf8')) as {
      segments: Array<{ kind?: string; startSec: number; endSec: number; characterId: string }>;
    };
    // The title beat (segment 0) is untouched — same timing, still kind:'title'.
    expect(segFile.segments[0]).toMatchObject({ kind: 'title', startSec: 0, endSec: 0.2 });
    // The body segment (segment 1) is the one that changed — it now reflects
    // the mocked re-record's 0.3s length (was 1.0s), proving the request
    // targeted index 1, not the title at index 0.
    expect(segFile.segments[1].endSec - segFile.segments[1].startSec).toBeCloseTo(0.3, 5);
  });

  /* #4066 — a splice re-synthesises on the GPU but never enters generation's
     inFlightByBook, so the route's own `registerSplice` is the only thing that
     makes the VRAM-eviction gate see it. Hold the mocked synth open mid-job and
     read the gate. Mutation: replacing the route's registerSplice call with a
     no-op leaves the gate false mid-job. */
  it('#4066 — the gate reads active while a re-record is mid-synth, and inactive after', async () => {
    const gate = await import('../gpu/active-generation-gate.js');
    const synthMock = vi.mocked((await import('../tts/synthesise-chapter.js')).synthesiseChapter);
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    synthMock.mockImplementationOnce((async () => {
      started();
      await held;
      return { pcm: tone(0.3, 9000), sampleRate: SR, segments: [], durationSec: 0.3 };
    }) as never);
    expect(gate.isAnyGenerationActive()).toBe(false);

    const inflight = request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] })
      .then((r) => r);
    await startedP;
    // Read, release, THEN assert: a failed assertion must not leave the held request open for the
    // afterEach (and every later case behind it) to wait on.
    const activeMidJob = gate.isAnyGenerationActive();
    release();
    expect(activeMidJob).toBe(true);
    const res = await inflight;
    expect(res.text).toContain('splice_complete');
    expect(gate.isAnyGenerationActive()).toBe(false);
  });

  /* #3362 pass-6 (🟡1) — a rerecord's resynthesizedIndices must be EXACTLY
     the on-disk indices this call re-synthesised (`targetIndices`, fs-10's
     own index mapping) — never omitted, never every segment. Mutation M2
     (dropping the wiring) is a compile error now, and at runtime an absent
     field reads as "nothing re-synthesised"; it stayed green before this
     test existed. */
  it('threads EXACTLY the resynthesized index (index 1, the mapped body line) to prepare (🟡1)', async () => {
    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    const prepareSpy = vi.mocked(finalizeMod.prepareChapterAudio);
    prepareSpy.mockClear();

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'splice_complete'), `expected splice_complete, got ${res.text}`).toBe(true);

    expect(prepareSpy).toHaveBeenCalledTimes(1);
    const call = prepareSpy.mock.calls[0][0];
    expect(Array.from(call.resynthesizedIndices as Iterable<number>)).toEqual([1]);
  });

  /* #3362 pass-7 🟠H — the take's embedding row (synthesiseChapter's own
     `embeddings`, the same pass a full render uses) must reach finalize as
     `reembeddedRows`, or the stale-row drop leaves the re-recorded character
     with no centroid. A take with no embedding (gate off / embed failed) just
     contributes nothing — the splice still completes. */
  it('threads the re-recorded take\'s embedding rows to prepare as reembeddedRows (🟠H); none when the embed pass produced none', async ({ signal }) => {
    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    const prepareSpy = vi.mocked(finalizeMod.prepareChapterAudio);
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    const row = { characterId: 'amy', sentenceIds: [1], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) };

    prepareSpy.mockClear();
    synthMock.mockImplementationOnce(async () => ({
      pcm: tone(0.3, 9000),
      sampleRate: SR,
      segments: [],
      durationSec: 0.3,
      rerecordMs: 0,
      transcribeMs: 0,
      embedMs: 0,
      embeddings: [row],
    }));
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
    expect(parseSse(res.text).some((e) => e.type === 'splice_complete'), `got ${res.text}`).toBe(true);
    expect(prepareSpy.mock.calls[0][0].reembeddedRows).toEqual([row]);

    signal.throwIfAborted(); // a timed-out body must not send its second splice into the next case
    prepareSpy.mockClear();
    const res2 = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
    expect(parseSse(res2.text).some((e) => e.type === 'splice_complete'), `got ${res2.text}`).toBe(true);
    expect(prepareSpy.mock.calls[0][0].reembeddedRows).toEqual([]);
  });

  /* #3362 pass-9 🟠I — every fixture above gives the segment the SAME id the
     analysis cache carries, which is why the bug hid. After a cast merge the
     cache (and so the synth's fresh embedding row) carries the merge TARGET
     ('amy') while the segment keeps its render-time raw id ('amyold'): the row
     must still replace the dropped one, under the segment's own id. */
  it('a re-record after a cast merge keeps the take\'s fresh embedding row (keyed by the analysis id, stored under the segment\'s raw id) (🟠I)', async () => {
    const { readEmbeddings, writeEmbeddings, EMBEDDINGS_VERSION } = await import('../audio/render-integrity/embeddings-io.js');
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    const bookDir = join(titleLedAudioRoot, '..');
    const segPath = join(titleLedAudioRoot, `${SLUG}.segments.json`);
    const embPath = join(titleLedAudioRoot, `${SLUG}.embeddings.json`);
    const histPath = join(bookDir, '.audiobook', 'cast-id-history.json');
    const originalSegs = readFileSync(segPath, 'utf8');
    try {
      const file = JSON.parse(originalSegs) as { segments: Array<{ characterId: string; resolvedCharacterId?: string; sentenceIds: number[] }> };
      file.segments[1].characterId = 'amyold';
      // The route's ownership check matches on the stamped canonical id; set it
      // here rather than inheriting it from an earlier test's splice write.
      file.segments[1].resolvedCharacterId = 'amy';
      writeFileSync(segPath, JSON.stringify(file));
      writeFileSync(histPath, JSON.stringify({ schema: 1, supersededBy: { amyold: 'amy' } }));
      await writeEmbeddings(
        embPath,
        [{ characterId: 'amyold', sentenceIds: [1], vec: Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]) }],
        EMBEDDINGS_VERSION,
      );
      const fresh = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
      synthMock.mockImplementationOnce(async () => ({
        pcm: tone(0.3, 9000),
        sampleRate: SR,
        segments: [],
        durationSec: 0.3,
        rerecordMs: 0,
        transcribeMs: 0,
        embedMs: 0,
        embeddings: [{ characterId: 'amy', sentenceIds: [1], vec: fresh }],
      }));
      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
        .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
      expect(parseSse(res.text).some((e) => e.type === 'splice_complete'), `got ${res.text}`).toBe(true);
      const after = await readEmbeddings(embPath);
      expect(after!.rows.length).toBe(1);
      expect(after!.rows[0].characterId).toBe('amyold');
      expect(Array.from(after!.rows[0].vec)).toEqual(Array.from(fresh));
    } finally {
      writeFileSync(segPath, originalSegs);
      rmSync(histPath, { force: true });
      rmSync(embPath, { force: true });
    }
  });

  /* #1888 — synthesiseChapter (the repair's own synth call) DOES compute
     voiceSubstitutedFrom correctly per segment; this pins that the value
     actually survives onto the persisted segment through the splice route's
     synth closure + buildSynthReplacements + spliceChapterSegments, AND that
     a later clean re-record CLEARS a stale prior substitution flag rather
     than preserving it (the easy bug to introduce while fixing the drop). */
  it('threads voiceSubstitutedFrom from a re-record onto the persisted segment, and clears it on a later clean re-record (#1888)', async ({ signal }) => {
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);

    synthMock.mockImplementationOnce(async () => ({
      pcm: tone(0.3, 9000),
      sampleRate: SR,
      segments: [
        { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.3, voiceSubstitutedFrom: 'Requested Voice' },
      ],
      durationSec: 0.3,
      rerecordMs: 0,
      transcribeMs: 0,
      embedMs: 0,
    }));

    const res1 = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
    expect(
      parseSse(res1.text).find((e) => e.type === 'splice_complete'),
      `expected splice_complete, got ${res1.text}`,
    ).toBeTruthy();

    let segFile = JSON.parse(readFileSync(join(titleLedAudioRoot, `${SLUG}.segments.json`), 'utf8')) as {
      segments: Array<{ voiceSubstitutedFrom?: string }>;
    };
    expect(segFile.segments[1].voiceSubstitutedFrom).toBe('Requested Voice');

    signal.throwIfAborted(); // as above: no second splice from a timed-out body
    synthMock.mockImplementationOnce(async () => ({
      pcm: tone(0.3, 9000),
      sampleRate: SR,
      segments: [{ groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.3 }],
      durationSec: 0.3,
      rerecordMs: 0,
      transcribeMs: 0,
      embedMs: 0,
    }));

    const res2 = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
    expect(
      parseSse(res2.text).find((e) => e.type === 'splice_complete'),
      `expected splice_complete, got ${res2.text}`,
    ).toBeTruthy();

    segFile = JSON.parse(readFileSync(join(titleLedAudioRoot, `${SLUG}.segments.json`), 'utf8')) as {
      segments: Array<{ voiceSubstitutedFrom?: string }>;
    };
    expect(segFile.segments[1].voiceSubstitutedFrom).toBeUndefined();
  });

  /* #3362 pass 11 🟠A — a re-record's take always has a definite answer for
     "did THIS take fall back", exactly like voiceSubstitutedFrom, so
     renderedFallbackEngine/renderedFallbackCharacterId must be overwritten
     unconditionally: a clean take clears a stale Kokoro stamp, a fallback take
     stamps the fresh one onto a previously clean segment. */
  it('a clean re-record clears a stale renderedFallbackEngine/CharacterId, so the line counts as a Qwen line again (#3362)', async () => {
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    const { renderedSegmentVoices } = await import('../audio/segments-io.js');
    const segPath = join(titleLedAudioRoot, `${SLUG}.segments.json`);
    const originalSegs = readFileSync(segPath, 'utf8');
    try {
      const before = JSON.parse(originalSegs);
      before.segments[1].renderedFallbackEngine = 'kokoro';
      before.segments[1].renderedFallbackCharacterId = 'narrator';
      /* #3362 pass-13 🟡B — the Cast pill reads the per-character SNAPSHOT
         (collectRenderedFallbackEngines), not the segment: seed the snapshot's
         stamp too so the route-level result pins it clearing. */
      before.characterSnapshots = {
        ...before.characterSnapshots,
        amy: { ...before.characterSnapshots?.amy, renderedFallbackEngine: 'kokoro' },
      };
      writeFileSync(segPath, JSON.stringify(before));
      const { collectRenderedFallbackEngines } = await import('../audio/segments-io.js');
      const chaptersForPill = [{ id: 1, slug: SLUG }];
      const titleLedBookDir = join(titleLedAudioRoot, '..');
      expect(await collectRenderedFallbackEngines(titleLedBookDir, chaptersForPill)).toEqual({ amy: 'kokoro' });
      const pillAfter = () => collectRenderedFallbackEngines(titleLedBookDir, chaptersForPill);

      synthMock.mockImplementationOnce(async () => ({
        pcm: tone(0.3, 9000),
        sampleRate: SR,
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.3, voiceName: 'qwen-amy' },
        ],
        durationSec: 0.3,
        rerecordMs: 0,
        transcribeMs: 0,
        embedMs: 0,
      }));
      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
        .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
      expect(parseSse(res.text).some((e) => e.type === 'splice_complete'), `got ${res.text}`).toBe(true);

      const segFile = JSON.parse(readFileSync(segPath, 'utf8')) as {
        segments: Array<{ characterId: string; voiceName?: string; renderedFallbackEngine?: string; renderedFallbackCharacterId?: string }>;
      };
      expect(segFile.segments[1].voiceName).toBe('qwen-amy');
      expect('renderedFallbackEngine' in segFile.segments[1]).toBe(false);
      expect('renderedFallbackCharacterId' in segFile.segments[1]).toBe(false);
      const snaps = (JSON.parse(readFileSync(segPath, 'utf8')) as { characterSnapshots?: Record<string, { renderedFallbackEngine?: string }> })
        .characterSnapshots;
      expect(snaps?.amy?.renderedFallbackEngine).toBeUndefined();
      expect(await pillAfter()).toEqual({});
      // Downstream: the per-line voice drift / Voices split no longer skips it.
      expect(renderedSegmentVoices(segFile.segments as never, segFile.segments[1].characterId)).toContain('qwen-amy');
    } finally {
      writeFileSync(segPath, originalSegs);
    }
  });

  it('a fallback re-record stamps the new take\'s renderedFallbackEngine/CharacterId onto a clean segment (#3362)', async () => {
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    const segPath = join(titleLedAudioRoot, `${SLUG}.segments.json`);
    const originalSegs = readFileSync(segPath, 'utf8');
    try {
      synthMock.mockImplementationOnce(async () => ({
        pcm: tone(0.3, 9000),
        sampleRate: SR,
        segments: [
          {
            groupIndex: 0,
            characterId: 'amy',
            sentenceIds: [1],
            startSec: 0,
            endSec: 0.3,
            voiceName: 'af_bella',
            renderedFallbackEngine: 'kokoro',
            renderedFallbackCharacterId: 'narrator',
          },
        ],
        durationSec: 0.3,
        rerecordMs: 0,
        transcribeMs: 0,
        embedMs: 0,
      }));
      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
        .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });
      expect(parseSse(res.text).some((e) => e.type === 'splice_complete'), `got ${res.text}`).toBe(true);

      const segFile = JSON.parse(readFileSync(segPath, 'utf8')) as {
        segments: Array<{ renderedFallbackEngine?: string; renderedFallbackCharacterId?: string }>;
      };
      expect(segFile.segments[1].renderedFallbackEngine).toBe('kokoro');
      expect(segFile.segments[1].renderedFallbackCharacterId).toBe('narrator');
    } finally {
      writeFileSync(segPath, originalSegs);
    }
  });

  it('rejects targeting the title beat (index 0) directly with the title-only error', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [0] });

    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'chapter_failed');
    expect(failed).toBeTruthy();
    expect(String(failed!.errorReason)).toBe(
      'No re-recordable lines for this character in this chapter (title-only).',
    );
  });

  it('#1839 finding 3 — resolveForEngine("qwen") delegates to the shared canonicalModelKeyForEngine mapper, not a local hardcoded copy', async () => {
    const synth = await import('../tts/synthesise-chapter.js');
    const synthesiseChapterMock = vi.mocked(synth.synthesiseChapter);
    synthesiseChapterMock.mockClear();

    const modelKeys = await import('../tts/model-keys.js');
    const spy = vi.mocked(modelKeys.canonicalModelKeyForEngine);
    spy.mockClear();

    // Primary run engine is Kokoro (non-Qwen) so a per-character Qwen route is
    // a providerCache MISS and must fall through to the mapper — the only
    // reachable path that actually calls resolveForEngine('qwen').
    await request(app)
      .post(`/api/books/${encodeURIComponent(titleLedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1', segmentIndices: [1] });

    expect(synthesiseChapterMock).toHaveBeenCalled();
    const opts = synthesiseChapterMock.mock.calls[synthesiseChapterMock.mock.calls.length - 1][0] as {
      resolveForEngine: (e: string) => { modelKey: string };
    };
    spy.mockClear();
    const resolved = opts.resolveForEngine('qwen');

    // The old local lambda never touched the shared export at all — this call
    // count is exactly what distinguishes "we deleted the duplicate table" from
    // "we still have a local copy that happens to agree on this input".
    expect(spy).toHaveBeenCalledWith('qwen', 'kokoro-v1');
    expect(resolved.modelKey).toBe('qwen3-tts-0.6b');
  });
});

/* fs-38 Wave 3c (fix wave, Task 6) — mirrors generation.ts's fs-2 force-to-Qwen
   loop test: a cloned character riding the book default on a non-English book
   must RETARGET to the eligible clone-capable engine carrying the clone, not
   get blindly forced onto 'qwen'. Only reachable through the rerecord branch
   (chapter-splice.ts only runs the language-force loop there — remix never
   touches ttsEngine). Reuses TITLE_LED_MANUSCRIPT_ID so the module-level
   loadAnalysisCache mock returns real sentence data for this fixture's
   chapter. */
describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — fs-38 Wave 3c cloned-character retarget', () => {
  let cloneBookId: string;
  let cloneAudioRoot: string;

  beforeAll(async () => {
    const [{ makeBookId: makeId }, mp3] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
    ]);
    const author = 'Clone Retarget Author';
    const series = 'Standalones';
    const title = 'Clone Retarget Story';
    cloneBookId = makeId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    cloneAudioRoot = join(bookDir, 'audio');
    mkdirSync(cloneAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: cloneBookId,
        manuscriptId: TITLE_LED_MANUSCRIPT_ID,
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'es',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:01' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'amy',
            name: 'Amy',
            gender: 'female',
            attributes: [],
            overrideTtsVoices: {
              coqui: { name: 'Cloned Voice', libraryUuid: 'uuid-coqui', provenance: 'cloned' },
            },
          },
        ],
      }),
    );

    const chapterPcm = tone(1.0, 12000);
    const mp3Bytes = await mp3.encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(cloneAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(cloneAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: cloneBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
        ],
      }),
    );
  });

  it('retargets a coqui-cloned character to coqui on an es book, instead of forcing qwen', async () => {
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    synthMock.mockClear();

    // modelKey 'kokoro-v1' → request default engine 'kokoro' (not clone-capable,
    // not eligible for 'es' either) — proves the retarget comes from the
    // character's own cloned slot, not the request default.
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(cloneBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'splice_complete');
    expect(done, `expected splice_complete, got ${res.text}`).toBeTruthy();

    expect(synthMock).toHaveBeenCalled();
    const lastArgs = synthMock.mock.calls[synthMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; ttsEngine?: string }>;
    };
    const amy = lastArgs.cast.find((c) => c.id === 'amy');
    /* The regression this fix closes: pre-fix this was 'qwen' (forced), or
       (with the naive "just skip it" fix) left unset entirely — both wrong. */
    expect(amy?.ttsEngine).toBeDefined();
    expect(amy?.ttsEngine).not.toBe('qwen');
    expect(amy?.ttsEngine).toBe('coqui');
  });

  it('keeps a doubly-cloned character on the request default (qwen) when both engines qualify', async () => {
    writeFileSync(
      join(join(workspaceRoot, 'books', 'Clone Retarget Author', 'Standalones', 'Clone Retarget Story'), '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'amy',
            name: 'Amy',
            gender: 'female',
            attributes: [],
            overrideTtsVoices: {
              qwen: { name: 'Qwen Clone', libraryUuid: 'uuid-qwen', provenance: 'cloned' },
              coqui: { name: 'Coqui Clone', libraryUuid: 'uuid-coqui', provenance: 'cloned' },
            },
          },
        ],
      }),
    );

    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    synthMock.mockClear();

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(cloneBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'splice_complete');
    expect(done, `expected splice_complete, got ${res.text}`).toBeTruthy();

    expect(synthMock).toHaveBeenCalled();
    const lastArgs = synthMock.mock.calls[synthMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; ttsEngine?: string }>;
    };
    const amy = lastArgs.cast.find((c) => c.id === 'amy');
    expect(amy?.ttsEngine).toBe('qwen');
  });

  /* #5766 — a `designed` slot over a `cloned` + revoked library entry on an es
     book. The route must relabel it BEFORE the language pass, so the revoked
     refusal (enforced by the real `synthesiseChapter`, mocked here) is what the
     render meets, not a `voice_language_mismatch` clear + a swap to another
     voice. Asserted on the cast handed to `synthesiseChapter` and the frames
     emitted. */
  it('#5766 relabels a revoked linked copy as cloned instead of clearing it with a language warning', async () => {
    const { writeEntry } = await import('../workspace/voice-library.js');
    await writeEntry({
      voiceUuid: 'lib-linked-revoked',
      name: 'Revoked copy',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      consent: {
        personName: 'Real Person',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Real Person',
        revokedAt: '2026-02-01T00:00:00.000Z',
      },
    });
    writeFileSync(
      join(join(workspaceRoot, 'books', 'Clone Retarget Author', 'Standalones', 'Clone Retarget Story'), '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'amy',
            name: 'Amy',
            gender: 'female',
            attributes: [],
            overrideTtsVoices: {
              qwen: { name: 'qwen-lib-linked-revoked', libraryUuid: 'lib-linked-revoked', provenance: 'designed' },
            },
          },
        ],
      }),
    );

    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    synthMock.mockClear();

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(cloneBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    expect(events.find((e) => e.code === 'voice_language_mismatch')).toBeUndefined();
    expect(synthMock).toHaveBeenCalled();
    const lastArgs = synthMock.mock.calls[synthMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; overrideTtsVoices?: Record<string, { libraryUuid?: string; provenance?: string }> }>;
    };
    const slot = lastArgs.cast.find((c) => c.id === 'amy')?.overrideTtsVoices?.qwen;
    expect(slot?.libraryUuid).toBe('lib-linked-revoked');
    expect(slot?.provenance).toBe('cloned');
  });
});

/* #1972 — splice mixed two attribution sources: target SELECTION came from
   segments.json (the chapter's last render), while sentence + voice
   resolution came from the analysis cache, matched by sentence id. When the
   analysis moved a sentence to a different character since that render, a
   "re-record character A" rendered character B's line in character B's
   voice, spliced into A's time slot — a silent substitution. The fix refuses
   the WHOLE splice the moment any targeted segment's segFile characterId
   disagrees with the current analysis's characterId for the same
   sentenceIds, instead of rendering anything. */
describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — #3362 🟠B target selection by resolved cast id', () => {
  let mixedBookId: string;

  beforeAll(async () => {
    const [{ makeBookId: makeId }, mp3] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
    ]);
    const author = 'Mixed Spelling Author';
    const series = 'Standalones';
    const title = 'Mixed Spelling Story';
    mixedBookId = makeId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    const mixedAudioRoot = join(bookDir, 'audio');
    mkdirSync(mixedAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: mixedBookId,
        manuscriptId: MIXED_SPELLING_MANUSCRIPT_ID,
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:04' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'the_torment', name: 'The Torment', gender: 'female', attributes: [] },
          { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
        ],
      }),
    );
    const mp3Bytes = await mp3.encodePcmToAudio(
      Buffer.concat(Array.from({ length: 7 }, () => tone(0.5, 9000))),
      SR,
      { format: 'mp3', quality: 2 },
    );
    writeFileSync(join(mixedAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    const seg = (i: number, characterId: string, resolvedCharacterId?: string) => ({
      groupIndex: i,
      characterId,
      ...(resolvedCharacterId ? { resolvedCharacterId } : {}),
      sentenceIds: [i + 1],
      startSec: i * 0.5,
      endSec: (i + 1) * 0.5,
    });
    writeFileSync(
      join(mixedAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: mixedBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 3.5,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          seg(0, 'the_torment', 'the_torment'),
          seg(1, 'the_torment', 'the_torment'),
          seg(2, 'the_torment', 'the_torment'),
          seg(3, 'the_torment', 'the_torment'),
          // Same cast character, other spelling, stamped to the cast id; LAST of its lines.
          seg(4, 'the-torment', 'the_torment'),
          seg(5, 'amy', 'amy'),
          // Legacy line: other spelling, NO stamp — deliberately not resolved.
          seg(6, 'the-torment'),
        ],
      }),
    );
  });

  async function rerecord(body: Record<string, unknown>): Promise<number[] | null> {
    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    const prepareSpy = vi.mocked(finalizeMod.prepareChapterAudio);
    prepareSpy.mockClear();
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(mixedBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', modelKey: 'kokoro-v1', ...body });
    const events = parseSse(res.text);
    if (!events.some((e) => e.type === 'splice_complete')) return null;
    return Array.from(prepareSpy.mock.calls[0][0].resynthesizedIndices as Iterable<number>);
  }

  it('a cast-id request selects every line stamped to that cast character, whatever its raw spelling; never another character or an unstamped legacy spelling', async () => {
    expect(await rerecord({ characterId: 'the_torment' })).toEqual([0, 1, 2, 3, 4]);
  });

  it('a raw-id request (Listen per-line marker) still selects its own line', async () => {
    expect(await rerecord({ characterId: 'the-torment', segmentIndices: [4] })).toEqual([4]);
  });

  it('a raw-id request selects lines with that raw id (stamped or not), not lines merely stamped to a different raw spelling', async () => {
    expect(await rerecord({ characterId: 'the-torment' })).toEqual([4, 6]);
  });

  it("refuses segmentIndices naming a different character's line", async () => {
    expect(await rerecord({ characterId: 'the_torment', segmentIndices: [5] })).toBeNull();
  });
});

describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — #1972 attribution-source divergence', () => {
  let divergentBookId: string;
  let divergentAudioRoot: string;

  beforeAll(async () => {
    const [{ makeBookId: makeId }, mp3] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
    ]);
    const author = 'Divergent Author';
    const series = 'Standalones';
    const title = 'Divergent Story';
    divergentBookId = makeId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    divergentAudioRoot = join(bookDir, 'audio');
    mkdirSync(divergentAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: divergentBookId,
        manuscriptId: DIVERGENT_MANUSCRIPT_ID,
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:01' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
          { id: 'narrator', name: 'Narrator', gender: 'neutral', attributes: [] },
        ],
      }),
    );

    const chapterPcm = tone(1.0, 12000);
    const mp3Bytes = await mp3.encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(divergentAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(divergentAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: divergentBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        // segments.json says sentence 5 is castor's — the mocked analysis
        // cache (DIVERGENT_MANUSCRIPT_ID, above) says sentence 5 is the
        // narrator's. The two sources disagree.
        segments: [{ groupIndex: 0, characterId: 'castor', sentenceIds: [5], startSec: 0, endSec: 1.0 }],
      }),
    );
  });

  it('refuses the whole splice — nothing is synthesised, and the message names the divergence', async () => {
    const synthMod = await import('../tts/synthesise-chapter.js');
    const synthMock = vi.mocked(synthMod.synthesiseChapter);
    synthMock.mockClear();

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(divergentBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'castor', modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'chapter_failed');
    expect(failed, `expected chapter_failed, got ${res.text}`).toBeTruthy();
    expect(events.some((e) => e.type === 'splice_complete')).toBe(false);

    // Nothing was rendered — the divergence check runs BEFORE any synth call.
    expect(synthMock).not.toHaveBeenCalled();

    // The message states: the chapter predates the current analysis, HOW MANY
    // segments changed owner, and what to do about it.
    const reason = String(failed!.errorReason);
    expect(reason).toMatch(/rendered before the current analysis/i);
    expect(reason).toMatch(/1 of 1/);
    expect(reason).toMatch(/different character/i);
    expect(reason).toMatch(/re-run analysis|full chapter generation/i);
    // n1 — names the actual sentenceId → newOwner pair, not just a count.
    expect(reason).toMatch(/5 → narrator/);

    // The chapter's audio/segments files are untouched by the refusal.
    expect(existsSync(join(divergentAudioRoot, `${SLUG}.previous.mp3`))).toBe(false);
  });

  it('#1972 M2 — refuses BEFORE displacing any in-flight generation job for this chapter (a refused splice is a true no-op)', async () => {
    const genMod = await import('./generation.js');
    const abortMock = vi.mocked(genMod.abortInFlightChapterJob);
    abortMock.mockClear();

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(divergentBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'castor', modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'chapter_failed')).toBe(true);
    // The regression: this used to fire unconditionally before the
    // divergence check ran, so a refused splice still killed a real
    // in-flight generation of the same chapter.
    expect(abortMock).not.toHaveBeenCalled();
    // Nothing was ever announced as starting, either.
    expect(events.some((e) => e.type === 'splice_start')).toBe(false);
  });

  it('leaves a remix (gain-only) UNAFFECTED by the divergence — remix never consults the analysis cache', async () => {
    // Remix only re-gains EXISTING audio; it never resolves sentences/voice
    // from the analysis cache, so the same stale segFile/analysis mismatch
    // that must refuse a re-record has nothing to disagree about here.
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(divergentBookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 6 });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'splice_complete');
    expect(done, `expected splice_complete, got ${res.text}`).toBeTruthy();
  });
});

describe('POST /:bookId/chapters/:chapterId/splice (remix) — #2128 castHistorySeq carry-forward', () => {
  let seqBookId: string;
  let seqAudioRoot: string;

  beforeAll(async () => {
    const [{ makeBookId: makeId }, mp3] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
    ]);
    const author = 'Seq Splice Author';
    const series = 'Standalones';
    const title = 'Seq Splice Story';
    seqBookId = makeId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    seqAudioRoot = join(bookDir, 'audio');
    mkdirSync(seqAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: seqBookId,
        manuscriptId: 'm_seq_splice_test',
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:01' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: [{ id: 'amy', name: 'Amy', gender: 'female', attributes: [] }] }),
    );

    const chapterPcm = tone(1.0, 12000);
    const mp3Bytes = await mp3.encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(seqAudioRoot, `${SLUG}.mp3`), mp3Bytes);
  });

  /** Overwrites the live segments file directly (bypassing the route) so each
      test controls the exact prior `castHistorySeq` state a remix carries
      forward from. Returns the written object so a test can assert against
      its own `synthesizedAt` rather than a magic string. */
  function writeSeqSegments(castHistorySeq: number | undefined): Record<string, unknown> {
    const base = {
      bookId: seqBookId,
      chapterId: 1,
      chapterTitle: 'Chapter 1',
      durationSec: 1.0,
      sampleRate: SR,
      modelKey: 'kokoro-v1',
      synthesizedAt: new Date(0).toISOString(),
      segments: [{ groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 }],
      ...(castHistorySeq === undefined ? {} : { castHistorySeq }),
    };
    writeFileSync(join(seqAudioRoot, `${SLUG}.segments.json`), JSON.stringify(base));
    return base;
  }

  it('carries the prior castHistorySeq forward and never refreshes it (#2128)', async () => {
    const prior = writeSeqSegments(3);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(seqBookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'amy', gainDb: 6 });
    const events = parseSse(res.text);
    expect(
      events.some((e) => e.type === 'splice_complete'),
      `expected splice_complete, got ${res.text}`,
    ).toBe(true);

    const after = JSON.parse(readFileSync(join(seqAudioRoot, `${SLUG}.segments.json`), 'utf8'));
    // A partial rewrite must NOT launder a stale row into looking current.
    expect(after.castHistorySeq).toBe(3);
    // `synthesizedAt` still refreshes — that is its existing, unchanged meaning.
    expect(after.synthesizedAt).not.toBe(prior.synthesizedAt);
  });

  /* Round-1 review M2 — the `3` above is truthy, so a `segFile.castHistorySeq
     || undefined` coercion at the call site would pass that test too. A
     SEPARATE prior value of `0` is the only fixture that can catch it
     (Constraint 5: `0` is a valid castHistorySeq, not an absent one) —
     folding this into the `3` test above would also blunt Step 7's mutation
     pass, which relies on `3` staying distinguishable from the `castIdHistory
     .seq ?? 0` mutant's own `0` output. */
  it('carries forward a prior castHistorySeq of 0 without truthiness-collapsing it (#2128)', async () => {
    writeSeqSegments(0);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(seqBookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'amy', gainDb: 6 });
    const events = parseSse(res.text);
    expect(
      events.some((e) => e.type === 'splice_complete'),
      `expected splice_complete, got ${res.text}`,
    ).toBe(true);

    const after = JSON.parse(readFileSync(join(seqAudioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(after).toHaveProperty('castHistorySeq', 0);
  });

  it('omits castHistorySeq when the prior file had none (#2128)', async () => {
    const prior = writeSeqSegments(undefined);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(seqBookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'amy', gainDb: 6 });
    const events = parseSse(res.text);
    expect(
      events.some((e) => e.type === 'splice_complete'),
      `expected splice_complete, got ${res.text}`,
    ).toBe(true);

    const after = JSON.parse(readFileSync(join(seqAudioRoot, `${SLUG}.segments.json`), 'utf8'));
    expect(after).not.toHaveProperty('castHistorySeq');
    // Round-1 review M3 — without this, a route that never rewrote the file
    // at all would satisfy the assertion above just as well. Proves a real
    // re-render happened, exactly like the carry-forward test's sibling check.
    expect(after.synthesizedAt).not.toBe(prior.synthesizedAt);
  });
});
describe('POST /:bookId/chapters/:chapterId/splice — unset book language (Task 6 #2246)', () => {
  /* Pre-flight tier regression: a book that never stated a language must
     answer a real HTTP 409 `{ error: 'language_unset' }` BEFORE the SSE
     stream opens — never silently splice as English. The displayed message
     is the fixed client-facing sentence and carries no filesystem path. */
  let unsetBookId: string;
  let unsetAudioRoot: string;

  beforeAll(async () => {
    const [{ makeBookId: makeId }, mp3] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
    ]);
    const author = 'Unset-Lang Author';
    const series = 'Standalones';
    const title = 'Unset-Lang Story';
    unsetBookId = makeId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    unsetAudioRoot = join(bookDir, 'audio');
    mkdirSync(unsetAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    /* Deliberately NO `language` key — the field is absent (a legacy book). */
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: unsetBookId,
        manuscriptId: 'm_unset_lang',
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:01' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
          { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
        ],
      }),
    );
    const chapterPcm = Buffer.concat([tone(0.5, 12000), tone(0.5, 3000)]);
    const mp3Bytes = await mp3.encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(unsetAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(unsetAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: unsetBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 0.5 },
          { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 0.5, endSec: 1.0 },
        ],
      }),
    );
  });

  it('answers 409 { error: "language_unset" } before the stream opens', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(unsetBookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 10 });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'language_unset' });
  });

  it('the control: the same book WITH a language set reaches the stream (not a 409)', async () => {
    const statePath = join(workspaceRoot, 'books', 'Unset-Lang Author', 'Standalones', 'Unset-Lang Story', '.audiobook', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.language = 'en';
    writeFileSync(statePath, JSON.stringify(state));
    try {
      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(unsetBookId)}/chapters/1/splice`)
        .send({ mode: 'remix', characterId: 'castor', gainDb: 10 });
      expect(res.status).not.toBe(409);
      const events = parseSse(res.text);
      expect(events.some((e) => e.type === 'splice_complete')).toBe(true);
    } finally {
      delete state.language;
      writeFileSync(statePath, JSON.stringify(state));
    }
  });
});


/* #4225 — both splice modes hand every line they did not re-record to the real finalize with its
   rendered model key (or the absence of one) intact. */
describe('POST /:bookId/chapters/:chapterId/splice — per-segment rendered model key (#4225)', () => {
  const T06 = 'qwen3-tts-0.6b';
  const T17 = 'qwen3-tts-1.7b';
  const author = 'Tier Stamp Author';
  const series = 'Standalones';
  const title = 'Tier Stamp Story';
  let stampBookId: string;
  let segPath: string;

  /* Castor owns lines 0 (stamped), 1 (stamped) and 2 (legacy, no stamp); Amy owns line 3. */
  const line = (i: number, characterId: string, extra: object) => ({
    groupIndex: i,
    characterId,
    sentenceIds: [40 + i],
    startSec: i,
    endSec: i + 1,
    voiceName: `qwen-${characterId}`,
    resolvedCharacterId: characterId,
    ...extra,
  });
  const prior = [
    line(0, 'castor', { renderedModelKey: T06 }),
    line(1, 'castor', { renderedModelKey: T06 }),
    line(2, 'castor', {}),
    line(3, 'amy', { renderedModelKey: T06 }),
  ];

  beforeEach(async () => {
    const [{ makeBookId }, mp3] = await Promise.all([import('../workspace/paths.js'), import('../tts/mp3.js')]);
    stampBookId = makeBookId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    const stampAudioRoot = join(bookDir, 'audio');
    segPath = join(stampAudioRoot, `${SLUG}.segments.json`);
    rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    mkdirSync(stampAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: stampBookId,
        manuscriptId: 'm_tier_stamp',
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:04' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: ['castor', 'amy'].map((id) => ({
          id,
          name: id,
          gender: 'female',
          attributes: [],
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: `${id}-voice`, libraryUuid: id } },
        })),
      }),
    );
    /* The half second of tail keeps the decoded length clear of the last segment's end. */
    const mp3Bytes = await mp3.encodePcmToAudio(tone(4.5, 6000), SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(stampAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      segPath,
      JSON.stringify({
        bookId: stampBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 4.5,
        sampleRate: SR,
        modelKey: T06,
        synthesizedAt: new Date().toISOString(),
        segments: prior,
        characterSnapshots: {
          castor: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-castor', modelKey: T06 },
          amy: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-amy', modelKey: T06 },
        },
      }),
    );
  });

  async function splice(body: object): Promise<Array<Record<string, unknown>>> {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(stampBookId)}/chapters/1/splice`)
      .send(body);
    expect(
      parseSse(res.text).some((e) => e.type === 'splice_complete'),
      `expected splice_complete, got ${res.text}`,
    ).toBe(true);
    return JSON.parse(readFileSync(segPath, 'utf8')).segments;
  }

  it('rerecord of one segment stamps it with the re-record key; every other entry stays byte-identical', async () => {
    const [{ loadAnalysisCache }, { synthesiseChapter }] = await Promise.all([
      import('../store/analysis-cache.js'),
      import('../tts/synthesise-chapter.js'),
    ]);
    vi.mocked(loadAnalysisCache).mockResolvedValueOnce({
      chapters: { 1: [{ id: 41, chapterId: 1, characterId: 'castor', text: 'Yes.' }] },
    });
    /* As long as the line it replaces, so no later line is retimed. */
    vi.mocked(synthesiseChapter).mockResolvedValueOnce({
      pcm: tone(1.0, 9000),
      sampleRate: SR,
      segments: [],
      durationSec: 1.0,
      rerecordMs: 0,
      transcribeMs: 0,
      embedMs: 0,
    });

    const after = await splice({ mode: 'rerecord', characterId: 'castor', segmentIndices: [1], modelKey: T17 });

    expect(after).toHaveLength(4);
    expect(after[1]).toHaveProperty('renderedModelKey', T17);
    for (const i of [0, 2, 3]) expect(JSON.stringify(after[i])).toBe(JSON.stringify(prior[i]));
    expect(after[2]).not.toHaveProperty('renderedModelKey');
  });

  it('remix re-synthesises nothing: every entry keeps its prior stamp and the legacy one stays unstamped', async () => {
    const after = await splice({ mode: 'remix', characterId: 'castor', gainDb: 6 });

    expect(after.map((s) => JSON.stringify(s))).toEqual(prior.map((s) => JSON.stringify(s)));
    expect(after[2]).not.toHaveProperty('renderedModelKey');
  });
});

/* #4233 — the catch-all's `chapter_failed` frame must never carry a node fs
   error's or a lock timeout's own message: both embed the absolute workspace
   path, and this app is served over LAN HTTPS. */
describe('POST /:bookId/chapters/:chapterId/splice — curated failure frame (#4233)', () => {
  const ABS = 'C:/Users/secret/books/x/chapter-one.mp3';

  async function failPrepareWith(err: unknown): Promise<string> {
    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    vi.mocked(finalizeMod.prepareChapterAudio).mockRejectedValueOnce(err);
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
      .send({ mode: 'remix', characterId: 'castor', gainDb: 3 });
    const failed = parseSse(res.text).find((e) => e.type === 'chapter_failed');
    expect(failed, `expected chapter_failed, got ${res.text}`).toBeTruthy();
    return failed!.errorReason as string;
  }

  it.each(['EBUSY', 'ENOSPC'])('an fs %s error carrying an absolute path answers a path-free sentence', async (code) => {
    const err = Object.assign(new Error(`${code}: operation failed, open '${ABS}'`), { code, syscall: 'open', path: ABS });
    const reason = await failPrepareWith(err);
    expect(reason).not.toContain(ABS);
    expect(reason).not.toMatch(/secret|[A-Za-z]:/);
    expect(reason).not.toContain(code);
  });

  it('a lock acquisition timeout answers the curated contention sentence', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const reason = await failPrepareWith(new LockAcquisitionTimeoutError(`state-json:${ABS}`, 10_000));
    expect(reason).toBe(LOCK_CONTENTION_REQUEST_ERROR);
    expect(reason).not.toContain(ABS);
  });

  it('a plain error keeps its own message behind the Splice failed prefix', async () => {
    expect(await failPrepareWith(new Error('encoder exploded'))).toBe('Splice failed: encoder exploded');
  });
});

/* #5593 — a base take that decodes far shorter than segments.json says would
   clamp every offset to the end of the tiny buffer and "succeed" with a chapter
   that is only the re-recorded run. It must be refused before any synthesis or
   file write. */
describe('POST /:bookId/chapters/:chapterId/splice (rerecord) — short decoded base (#5593)', () => {
  let shortBookId: string;
  let shortAudioRoot: string;

  beforeAll(async () => {
    const [{ makeBookId }, mp3, { mintTakeId }] = await Promise.all([
      import('../workspace/paths.js'),
      import('../tts/mp3.js'),
      import('../workspace/chapter-take.js'),
    ]);
    const author = 'Short Base Author';
    const series = 'Standalones';
    const title = 'Short Base Story';
    shortBookId = makeBookId(author, series, title);
    const bookDir = join(workspaceRoot, 'books', author, series, title);
    shortAudioRoot = join(bookDir, 'audio');
    mkdirSync(shortAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: shortBookId,
        manuscriptId: TITLE_LED_MANUSCRIPT_ID,
        title,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '3:47' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: [{ id: 'amy', name: 'Amy', gender: 'female', attributes: [] }] }),
    );
    const mp3Bytes = await mp3.encodePcmToAudio(tone(1.0, 9000), SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(shortAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(shortAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: shortBookId,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        /* Already identified, so the base read has no legacy id to stamp. */
        takeId: mintTakeId(),
        durationSec: 227,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 227 }],
      }),
    );
  });

  it('fails before synthesising and leaves the live take byte-identical', async () => {
    const mp3 = await import('../tts/mp3.js');
    const synthMock = vi.mocked((await import('../tts/synthesise-chapter.js')).synthesiseChapter);
    const prepareSpy = vi.mocked((await import('../audio/finalize-chapter-write.js')).prepareChapterAudio);
    synthMock.mockClear();
    prepareSpy.mockClear();
    const audioPath = join(shortAudioRoot, `${SLUG}.mp3`);
    const segPath = join(shortAudioRoot, `${SLUG}.segments.json`);
    const audioBefore = readFileSync(audioPath);
    const segBefore = readFileSync(segPath);
    const abortMock = vi.mocked((await import('./generation.js')).abortInFlightChapterJob);
    abortMock.mockClear();
    vi.mocked(mp3.decodeAudioToPcm).mockResolvedValueOnce(tone(3, 9000));

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(shortBookId)}/chapters/1/splice`)
      .send({ mode: 'rerecord', characterId: 'amy', modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'chapter_failed');
    expect(failed, `expected chapter_failed, got ${res.text}`).toBeTruthy();
    expect(failed!.errorReason).toContain('Generate the chapter again');
    expect(failed!.errorReason).toContain('could not be read back in full (about 3 s of');
    /* The refusal advises regenerating, so it must not kill a running render first. */
    expect(abortMock).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'splice_complete')).toBe(false);
    expect(synthMock).not.toHaveBeenCalled();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(readFileSync(audioPath).equals(audioBefore)).toBe(true);
    expect(readFileSync(segPath).equals(segBefore)).toBe(true);
    /* No `.previous` take, journal or staging file: only the two fixtures. */
    expect(readdirSync(shortAudioRoot).sort()).toEqual([`${SLUG}.mp3`, `${SLUG}.segments.json`]);
  });
});
