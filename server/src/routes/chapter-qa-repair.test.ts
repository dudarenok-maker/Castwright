/* Integration tests for the audio-QA repair router. Mirrors the fs-26 splice
   harness: WORKSPACE_DIR → tempdir before import, scaffold a book with a REAL
   rendered chapter (one healthy segment + one dead/silent segment, encoded via
   the actual encoder), then drive the repair through supertest.

   The dry-run SCAN is the new logic under test and needs no sidecar — it reads
   the rendered PCM back and flags the silent segment. The non-dry-run re-record
   path's synth+splice mechanics are covered by the segment-qa gate +
   build-synth-replacement + splice-chapter unit tests; here we only assert it
   degrades gracefully when there's nothing to re-synthesise from. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

/* #5988: real-ffmpeg cases; under 20 busy-loop processes on a 16-CPU box (2026-12-16) this file and its sibling
   had 8 of 79 cases time out at the 15 s default (an idle box runs each in about 1 s). Same raise as
   chapter-splice.test.ts. */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import { trackInflight } from '../test-utils/inflight-requests.js';

const AUTHOR = 'Repair Author';
const SERIES = 'Standalones';
const TITLE = 'Repair Story';
const SLUG = 'chapter-one';
const SR = 24_000;

/* fs-51 — the re-record path re-synthesises with a mocked engine so the
   "accepted verdict lands on the segment" / "failed repair still marks
   suspect" tests below don't need a live sidecar. Only the manuscript id
   used by those fixtures gets a canned analysis cache below; every other
   manuscriptId (this file's original fixture) still falls through to the
   real, disk-backed loadAnalysisCache — preserving the existing "no cached
   analysis" test's behavior unchanged. */
const VERDICT_MANUSCRIPT_ID = 'm_verdict_test';
// Short text (low duration-drift `expectedSec`) so the 0.5s re-record fixtures
// below land inside segment-qa's duration-ratio window regardless of it being
// the accepted (healthy) or failed (silent) take — only the RMS/silence check
// should decide acceptance in these tests, not an incidental duration flag.
// C2 (#1972 follow-up) — every fixture using this manuscript id targets
// sentence id 2 on segFile's 'castor' segment, so `characterId` must AGREE
// with that or the new divergence guard (findDivergentSentences) treats
// every one of these re-records as attribution-diverged and diverts it to
// `stillSuspect` before it ever reaches `buildSynthReplacements` — a real
// analysis cache always carries `characterId` (schema-required), so this is
// just completing an under-specified fixture, not loosening the guard.
const VERDICT_SENTENCES = [{ id: 2, characterId: 'castor', text: 'Yes.' }];
/* C2 (#1972 follow-up) — a manuscript whose CURRENT analysis has moved the
   flagged segment's sentence id to a DIFFERENT character than segFile's
   last render records — the same attribution-source disagreement #1972
   fixed for chapter-splice.ts, reached here via the repair path instead. */
const DIVERGENT_QA_MANUSCRIPT_ID = 'm_qa_divergent';

vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return { ...real, synthesiseChapter: vi.fn() };
});

/* #1839 finding 3 — the route used to carry its own local canonicalModelKeyForEngine
   lambda (pinning every 'qwen' resolution to the 0.6B constant) instead of calling
   the shared server/src/tts/model-keys.ts mapper. Spy-wrap the real export so a
   test can assert the route's `resolveForEngine` actually DELEGATES to it — the
   only way to observe the local-lambda-vs-shared-mapper distinction, since (as
   verified for this fix) their outputs happen to coincide on every input reachable
   through this route today; only the "was the real one called" signal would have
   caught the old local copy. */
// #3524 — the Qwen in-book tests need Qwen reported installed so the repair doesn't skip as engine-unavailable.
vi.mock('../workspace/user-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/user-settings.js')>()),
  getLastKnownQwenInstallState: () => 'ready',
}));
/* #5766 — spy-wrap the current-voice helpers so a test can assert the repair route threads
   the book language into them (the way scoreBook does). Wraps, doesn't replace. */
vi.mock('../audio/render-integrity/current-voice.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../audio/render-integrity/current-voice.js')>();
  return {
    ...real,
    currentCastModelKey: vi.fn(real.currentCastModelKey),
    currentCastVoiceName: vi.fn(real.currentCastVoiceName),
  };
});
vi.mock('../tts/model-keys.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tts/model-keys.js')>();
  return { ...real, canonicalModelKeyForEngine: vi.fn(real.canonicalModelKeyForEngine) };
});

/* #3362 pass-6 (🟡1) — spy-wrap the real export so a test can assert what
   THIS ROUTE actually threads through as `resynthesizedIndices`, mirroring
   chapter-splice.test.ts's own spy. Wraps, doesn't replace — every other
   test in this file still exercises the real prepare and commit. */
vi.mock('../audio/finalize-chapter-write.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../audio/finalize-chapter-write.js')>();
  return { ...real, prepareChapterAudio: vi.fn(real.prepareChapterAudio) };
});
vi.mock('./take-commit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./take-commit.js')>();
  return { ...real, commitRenderedTake: vi.fn(real.commitRenderedTake) };
});

/* #5593 — spy-wrap the decode so one test can hand the route a short base; every
   other test still decodes for real. */
vi.mock('../tts/mp3.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../tts/mp3.js')>();
  return { ...real, decodeAudioToPcm: vi.fn(real.decodeAudioToPcm) };
});

/* Only exercised by the "acoustic-only rejection" describe block below (which
   turns on qa.speaker.autoRepair via SEG_SPK_AUTO_REPAIR for its own tests) —
   returns a vector orthogonal to that block's centroid fixture, so its
   cosine check reliably lands below cleanMean regardless of the take. */
vi.mock('../tts/embed-client.js', () => ({
  embedSegment: vi.fn(async () => {
    const v = new Float32Array(192).fill(0);
    v[1] = 1.0;
    return v;
  }),
}));

vi.mock('../store/analysis-cache.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store/analysis-cache.js')>();
  return {
    ...real,
    loadAnalysisCache: vi.fn(async (manuscriptId: string) => {
      if (manuscriptId === VERDICT_MANUSCRIPT_ID) {
        return { chapters: { 1: VERDICT_SENTENCES } };
      }
      if (manuscriptId === DIVERGENT_QA_MANUSCRIPT_ID) {
        // segFile (below) says sentence 2 belongs to 'castor'; the current
        // analysis says it's 'amy''s — the two disagree.
        return { chapters: { 1: [{ id: 2, characterId: 'amy', text: 'Actually amy.' }] } };
      }
      return real.loadAnalysisCache(manuscriptId);
    }),
  };
});

let workspaceRoot: string;
let audioRoot: string;
let app: Express;
let inflight: ReturnType<typeof trackInflight>;
/** supertest's request(), tracked from the moment it is sent (see inflight-requests.ts). */
const request = (target: Express) => inflight.request(target);
let bookId: string;

function tone(durationSec: number, amp: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-qa-repair-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { chapterQaRepairRouter } = await import('./chapter-qa-repair.js');
  const { makeBookId } = await import('../workspace/paths.js');
  const mp3 = await import('../tts/mp3.js');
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
      manuscriptId: 'm_repair_test',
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

  /* Real chapter: 1s loud Amy (healthy) + 1s of DEAD SILENCE for Castor (a
     dropped generation). Encoded via the real MP3 encoder so the route's
     decode→scan pipeline runs against true bytes. */
  const amy = tone(1.0, 12000);
  const castorSilent = Buffer.alloc(SR * 2); // 1s of zeros
  const chapterPcm = Buffer.concat([amy, castorSilent]);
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
  app.use('/api/books', chapterQaRepairRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/* #5988: a timed-out case's request keeps running; wait for it so it cannot reach the next case. */
afterEach(async () => {
  await inflight.settle();
});

function parseSse(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice('data: '.length)));
}

describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (dry-run scan)', () => {
  it('flags the dead/silent segment and leaves the audio untouched', async () => {
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: true });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got ${res.text}`).toBeTruthy();
    expect(done!.dryRun).toBe(true);

    const flagged = done!.flagged as Array<{ segmentIndex: number; reasons: string[] }>;
    expect(flagged).toHaveLength(1);
    expect(flagged[0].segmentIndex).toBe(1); // Castor's silent segment
    expect(flagged[0].reasons.some((r) => /silent/i.test(r))).toBe(true);
    expect(done!.repaired).toEqual([]);

    // Dry run writes nothing — no rollback snapshot created.
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
  });
});

describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (repair) — the edits rebuild keeps an excluded take (plan 287)', () => {
  it("a repair keeps an excluded chapter's cached take (the route passes state.json's excluded ids)", async () => {
    const { saveAnalysisCache, loadAnalysisCache, clearAnalysisCache } = await vi.importActual<
      typeof import('../store/analysis-cache.js')
    >('../store/analysis-cache.js');
    const manuscriptId = 'm_qa_repair_rebuild';
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const original = readFileSync(statePath, 'utf8');
    const state = JSON.parse(original);
    state.manuscriptId = manuscriptId;
    state.chapters = [...state.chapters, { id: 2, title: 'Chapter 2', slug: '02-two', excluded: true }];
    writeFileSync(statePath, JSON.stringify(state));
    const line = { id: 1, chapterId: 1, characterId: 'amy', text: 'Amy line.' };
    const excludedTake = [{ id: 9, chapterId: 2, characterId: 'amy', text: 'Front matter.' }];
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [line], 2: excludedTake } });
    /* The edits never carry an excluded chapter. */
    writeFileSync(editsPath, JSON.stringify({ sentences: [line] }));
    try {
      /* The flagged (silent) segment's sentence (id 2) is not in the rebuilt
         analysis, so the repair refuses after the rebuild and before any audio
         is touched. */
      await request(app)
        .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio-qa-repair`)
        .send({ dryRun: false, modelKey: 'kokoro-v1' });
      const after = await loadAnalysisCache(manuscriptId);
      expect(after.chapters[2]).toEqual(excludedTake);
    } finally {
      writeFileSync(statePath, original);
      rmSync(editsPath, { force: true });
      await clearAnalysisCache(manuscriptId);
    }
  });
});

/* Plan 290 (#3837) — the repair's edits overlay goes through
   refreshCacheFromEdits with the route's state: while state.json carries the
   stale-evidence marker the cache is left exactly as it is; with no marker the
   edits are overlaid. */
describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (repair) — the stale-evidence marker gates the edits overlay (plan 290)', () => {
  const manuscriptId = 'm_qa_repair_marker';
  const line = { id: 1, chapterId: 1, characterId: 'amy', text: 'Amy line.' };
  const edited = { ...line, characterId: 'castor' };

  async function repairWith(marker: boolean): Promise<{ before: Buffer; after: Buffer; chapter1: unknown }> {
    const { saveAnalysisCache, loadAnalysisCache, clearAnalysisCache, cachePath } = await vi.importActual<
      typeof import('../store/analysis-cache.js')
    >('../store/analysis-cache.js');
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const original = readFileSync(statePath, 'utf8');
    const state = JSON.parse(original);
    state.manuscriptId = manuscriptId;
    if (marker) state.sentencesPredateChapters = true;
    writeFileSync(statePath, JSON.stringify(state));
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [line] } });
    writeFileSync(editsPath, JSON.stringify({ sentences: [edited] }));
    try {
      const before = readFileSync(cachePath(manuscriptId));
      /* The flagged segment's sentence (id 2) is in neither take, so the repair
         refuses after the overlay and before any audio is touched. */
      await request(app)
        .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio-qa-repair`)
        .send({ dryRun: false, modelKey: 'kokoro-v1' });
      const after = readFileSync(cachePath(manuscriptId));
      return { before, after, chapter1: (await loadAnalysisCache(manuscriptId)).chapters[1] };
    } finally {
      writeFileSync(statePath, original);
      rmSync(editsPath, { force: true });
      await clearAnalysisCache(manuscriptId);
    }
  }

  it('on a marker-set book, leaves the analysis cache file byte-unchanged', async () => {
    const r = await repairWith(true);
    expect(r.after.equals(r.before)).toBe(true);
  });

  it('on a marker-free book, overlays the edits', async () => {
    const r = await repairWith(false);
    expect(r.chapter1).toEqual([edited]);
  });
});

describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (repair)', () => {
  it('fails gracefully when flagged segments have no cached analysis to re-synthesise', async () => {
    // No analysis cache for this fixture, so the re-record can't find sentences
    // → clean chapter_failed (not a crash). The scan still runs first.
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'qa_scan' || e.type === 'splice_start')).toBe(true);
    expect(events.some((e) => e.type === 'chapter_failed')).toBe(true);
  });

  it('rejects an unknown book', async () => {
    const res = await request(app)
      .post('/api/books/nope/chapters/1/audio-qa-repair')
      .send({ dryRun: true });
    const events = parseSse(res.text);
    expect(events.some((e) => e.type === 'chapter_failed')).toBe(true);
  });
});

describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (fs-51 verdict persistence)', () => {
  /* `workspace/paths.js` resolves WORKSPACE_ROOT from process.env.WORKSPACE_DIR
     at MODULE LOAD time — the outer beforeAll above already imported it (after
     setting the env var) once, so this second dynamic import just returns the
     same cached, correctly-rooted module. A static top-level import would run
     before the env var is set and lock in the wrong root. */
  let makeBookId: (author: string, series: string, title: string) => string;
  let audioDirFn: (bookDir: string) => string;
  let encodePcmToAudio: (pcm: Buffer, sr: number, opts: { format: 'mp3'; quality: number }) => Promise<Buffer>;
  // Test-only mock reference — the real synthesiseChapter's opts/result types
  // aren't worth reproducing here just to type a vi.mocked() handle.
  let synthesiseChapterMock: any;

  beforeAll(async () => {
    const paths = await import('../workspace/paths.js');
    const mp3 = await import('../tts/mp3.js');
    const synth = await import('../tts/synthesise-chapter.js');
    makeBookId = paths.makeBookId;
    audioDirFn = paths.audioDir;
    encodePcmToAudio = mp3.encodePcmToAudio;
    synthesiseChapterMock = vi.mocked(synth.synthesiseChapter);
  });

  /** Scaffold a fresh book (own directory, so parallel it()s never share
      audio/segments files) with segment 0 healthy ('amy') and segment 1
      dead-silent ('castor') — the silent one is what the signal scan flags
      and the repair loop re-records. */
  let scaffoldSeq = 0;
  async function scaffoldVerdictBook(
    baseTitle: string,
  ): Promise<{ bookId: string; chapterSlug: string; bookTitle: string }> {
    /* Unique per call (#5988): a timed-out attempt's late fixture writes (after its ffmpeg encode) go to ITS
       directory, never onto the retry's book. */
    const bookTitle = `${baseTitle} ${++scaffoldSeq}`;
    const author = 'Verdict Author';
    const series = 'Standalones';
    const slug = 'chapter-one';
    const id = makeBookId(author, series, bookTitle);

    const bookDir = join(workspaceRoot, 'books', author, series, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug, duration: '0:02' }],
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

    const amy = tone(1.0, 12000);
    const castorSilent = Buffer.alloc(SR * 2); // 1s of dead silence — flagged by the signal scan
    const chapterPcm = Buffer.concat([amy, castorSilent]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${slug}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${slug}.segments.json`),
      JSON.stringify({
        bookId: id,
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

    return { bookId: id, chapterSlug: slug, bookTitle };
  }

  function readSegmentsJson(bookTitle: string, chapterSlug: string): {
    segments: Array<{
      qa?: { status: string; reasons: string[] };
      suspect?: boolean;
      qaRetries?: number;
      voiceSubstitutedFrom?: string;
    }>;
  } {
    const bookDir = join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle);
    const segPath = join(audioDirFn(bookDir), `${chapterSlug}.segments.json`);
    return JSON.parse(readFileSync(segPath, 'utf8'));
  }

  it('writes the accepted take verdict onto the repaired segment, not the stale pre-repair one', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted on attempt 1
      sampleRate: SR,
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Accepted Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    const segFile = readSegmentsJson(bookTitle, chapterSlug);
    expect(segFile.segments[1].suspect).toBeUndefined();
    expect(segFile.segments[1].qa?.status).toBe('ok');
    expect(segFile.segments[1].qaRetries).toBeGreaterThan(0);
  });

  it('#6724 — the repaired segment takes the new take\'s render stamps; one not set is removed', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
      segments: [{ textHash: 'newhash' }],
    }));
    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Stamped Story');
    const bookDir = join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle);
    const segPath = join(audioDirFn(bookDir), `${chapterSlug}.segments.json`);
    const file = JSON.parse(readFileSync(segPath, 'utf8'));
    for (const seg of file.segments) {
      Object.assign(seg, { textHash: 'oldhash', instructHash: 'oldinstruct', quarantined: true });
    }
    writeFileSync(segPath, JSON.stringify(file));

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });
    expect(res.text).toContain('qa_repair_complete');

    const [untouched, repaired] = JSON.parse(readFileSync(segPath, 'utf8')).segments;
    expect(untouched).toMatchObject({ textHash: 'oldhash', instructHash: 'oldinstruct', quarantined: true });
    expect(repaired.textHash).toBe('newhash');
    expect(repaired.instructHash).toBeUndefined();
    expect(repaired.quarantined).toBeUndefined();
  });

  it('#6724 — the stamps are those of the spliced take, not of a later worse one', async () => {
    synthesiseChapterMock.mockReset();
    const takes = [
      { textHash: 'first', quarantined: true },
      /* A decode-cap hit adds a QA reason, so this take loses to the first. */
      { textHash: 'second', decodeCapHit: true },
    ];
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: Buffer.alloc(SR),
      sampleRate: SR,
      segments: [takes[synthesiseChapterMock.mock.calls.length - 1]],
    }));
    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Two Takes Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1', maxRerecords: 2 });
    expect(res.text).toContain('qa_repair_complete');

    expect(synthesiseChapterMock).toHaveBeenCalledTimes(2);
    const repaired = readSegmentsJson(bookTitle, chapterSlug).segments[1];
    expect(repaired).toMatchObject({ textHash: 'first', quarantined: true });
    expect(repaired).not.toHaveProperty('decodeCapHit');
  });

  it('#6724 — a sentence with no audio keeps the repaired line marked as edited', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
      segments: [{ textHash: 'newhash' }],
    }));
    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Split Story');
    const segPath = join(
      audioDirFn(join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle)),
      `${chapterSlug}.segments.json`,
    );
    const file = JSON.parse(readFileSync(segPath, 'utf8'));
    file.segments[1].textHash = 'oldhash';
    writeFileSync(segPath, JSON.stringify(file));
    VERDICT_SENTENCES.push({ ...VERDICT_SENTENCES[0], id: 3, text: 'Never heard.' });

    try {
      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
        .send({ dryRun: false, modelKey: 'kokoro-v1' });
      expect(res.text).toContain('qa_repair_complete');
    } finally {
      VERDICT_SENTENCES.pop();
    }

    expect(readSegmentsJson(bookTitle, chapterSlug).segments[1]).toMatchObject({
      textHash: 'missing-audio',
    });
  });

  /* #4066 — a QA repair re-synthesises on the GPU but never enters
     generation's inFlightByBook, so the route's own `registerSplice` is the
     only thing that makes the VRAM-eviction gate see it. Hold the mocked synth
     open mid-job and read the gate. Mutation: replacing the route's
     registerSplice call with a no-op leaves the gate false mid-job. */
  it('#4066 — the gate reads active while a repair is mid-synth, and inactive after', async () => {
    const gate = await import('../gpu/active-generation-gate.js');
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => {
      started();
      await held;
      return { pcm: tone(0.5, 12000), sampleRate: SR };
    });

    const { bookId: id } = await scaffoldVerdictBook('Gate Story');
    expect(gate.isAnyGenerationActive()).toBe(false);

    const inflight = request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' })
      .then((r) => r);
    await startedP;
    // Read, release, THEN assert: a failed assertion must not leave the held request open for the
    // afterEach (and every later case behind it) to wait on.
    const activeMidJob = gate.isAnyGenerationActive();
    release();
    expect(activeMidJob).toBe(true);
    const res = await inflight;
    expect(res.text).toContain('qa_repair_complete');
    expect(gate.isAnyGenerationActive()).toBe(false);
  });

  /* #3362 pass-6 (🟡1) — the repair loop targets segment 1 only (castor's
     silent line); segment 0 (amy) is never flagged. finalize must receive
     EXACTLY [1] as resynthesizedIndices — not every segment, not none.
     Mutation M3 (dropping the wiring) stayed green before this test
     existed. This fixture has no divergent candidate, so it does NOT
     discriminate M4 (passing every candidate index, including the diverged
     ones this repair left untouched) — the divergent-attribution test in
     the C2 describe block below pins that one. */
  it('threads EXACTLY the repaired segment index to prepare, never the untouched ones (🟡1)', async ({ signal }) => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted on attempt 1
      sampleRate: SR,
    }));

    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    const finalizeSpy = vi.mocked(finalizeMod.prepareChapterAudio);
    finalizeSpy.mockClear();

    const { bookId: id } = await scaffoldVerdictBook('Wiring Story');
    signal.throwIfAborted(); // a timed-out body must not send its request into the next case

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });
    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    expect(finalizeSpy).toHaveBeenCalledTimes(1);
    const call = finalizeSpy.mock.calls[0][0];
    expect(Array.from(call.resynthesizedIndices as Iterable<number>)).toEqual([1]);
  });

  /* #3362 pass-7 🟠H — the spliced take's embedding rows (synthesiseChapter's
     own embed pass) reach finalize as `reembeddedRows`, so the stale-row drop
     doesn't strand the character without a centroid. */
  it('threads the spliced take\'s embedding rows to prepare as reembeddedRows (🟠H)', async ({ signal }) => {
    const row = { characterId: 'castor', sentenceIds: [2], vec: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]) };
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
      embeddings: [row],
    }));

    const finalizeMod = await import('../audio/finalize-chapter-write.js');
    const finalizeSpy = vi.mocked(finalizeMod.prepareChapterAudio);
    finalizeSpy.mockClear();

    const { bookId: id } = await scaffoldVerdictBook('Reembed Story');
    signal.throwIfAborted();
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });
    expect(parseSse(res.text).find((e) => e.type === 'qa_repair_complete'), res.text).toBeTruthy();

    expect(finalizeSpy).toHaveBeenCalledTimes(1);
    expect(finalizeSpy.mock.calls[0][0].reembeddedRows).toEqual([row]);
  });

  it('plan 286 — passes review:null to the commit and threads reviewOutcome onto qa_repair_complete', async ({ signal }) => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({ pcm: tone(0.5, 12000), sampleRate: SR }));
    const takeCommit = await import('./take-commit.js');
    const real = (await vi.importActual<typeof import('./take-commit.js')>('./take-commit.js'))
      .commitRenderedTake;
    const spy = vi.mocked(takeCommit.commitRenderedTake);
    spy.mockClear();
    spy.mockImplementationOnce(async (input) => ({
      ...(await real(input))!,
      reviewOutcome: 'failed' as const,
    }));

    const { bookId: id } = await scaffoldVerdictBook('Review Dark Story');
    signal.throwIfAborted();
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].opts.review).toBeNull();
    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect(done!.reviewOutcome).toBe('failed');
  });

  /* #4233 — the catch-all's `chapter_failed` frame must never carry a node fs
     error's or a lock timeout's own message (both embed the absolute path). */
  describe('curated failure frame (#4233)', () => {
    const ABS = 'C:/Users/secret/books/x/chapter-one.mp3';

    async function failPrepareWith(err: unknown): Promise<string> {
      synthesiseChapterMock.mockReset();
      synthesiseChapterMock.mockImplementation(async () => ({ pcm: tone(0.5, 12000), sampleRate: SR }));
      const fin = await import('../audio/finalize-chapter-write.js');
      vi.mocked(fin.prepareChapterAudio).mockRejectedValueOnce(err);
      const { bookId: id } = await scaffoldVerdictBook(`Curated Fail ${Math.random().toString(36).slice(2, 8)}`);
      const res = await request(app)
        .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
        .send({ dryRun: false, modelKey: 'kokoro-v1' });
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

    it('a plain error keeps its own message behind the Audio-QA repair failed prefix', async () => {
      expect(await failPrepareWith(new Error('encoder exploded'))).toBe('Audio-QA repair failed: encoder exploded');
    });
  });

  /* dryRun true is the route's default (read-only scan), so its refusal is the one most users see. */
  it.each([false, true])('#5593 — a decoded base shorter than its segments fails before any re-record and leaves the take byte-identical (dryRun %s)', async (dryRun) => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({ pcm: tone(0.5, 12000), sampleRate: SR }));
    const mp3 = await import('../tts/mp3.js');
    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Short Decode Story');
    const thisAudioRoot = audioDirFn(join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle));
    const audioPath = join(thisAudioRoot, `${chapterSlug}.mp3`);
    const segPath = join(thisAudioRoot, `${chapterSlug}.segments.json`);
    const segFile = JSON.parse(readFileSync(segPath, 'utf8'));
    /* Already identified, so the base read has no legacy id to stamp. */
    segFile.takeId = (await import('../workspace/chapter-take.js')).mintTakeId();
    segFile.durationSec = 227;
    segFile.segments[0].endSec = 100;
    segFile.segments[1] = { ...segFile.segments[1], startSec: 100, endSec: 227 };
    writeFileSync(segPath, JSON.stringify(segFile));
    const audioBefore = readFileSync(audioPath);
    const segBefore = readFileSync(segPath);
    vi.mocked(mp3.decodeAudioToPcm).mockResolvedValueOnce(tone(3, 12000));

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const failed = events.find((e) => e.type === 'chapter_failed');
    expect(failed, `expected chapter_failed, got ${res.text}`).toBeTruthy();
    expect(failed!.errorReason).toContain('Generate the chapter again');
    expect(failed!.errorReason).not.toMatch(/splic/i);
    expect(synthesiseChapterMock).not.toHaveBeenCalled();
    expect(readFileSync(audioPath).equals(audioBefore)).toBe(true);
    expect(readFileSync(segPath).equals(segBefore)).toBe(true);
  });

  it('a failed repair (never becomes acceptable) still marks the segment suspect:true, not undefined', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: Buffer.alloc(Math.round(0.5 * SR) * 2), // dead silence on EVERY attempt — never acceptable
      sampleRate: SR,
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Failed Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done!.repaired as number[]).includes(1)).toBe(false);

    // The regression this closes: a still-bad repair must persist suspect:true,
    // not leave the field cleared to undefined by buildSynthReplacements's
    // unconditional freshVerdict construction (fs-51 Task 3 review finding).
    const segFile = readSegmentsJson(bookTitle, chapterSlug);
    expect(segFile.segments[1].suspect).toBe(true);
    expect(segFile.segments[1].qa?.status).toBe('suspect');
    expect(segFile.segments[1].qaRetries).toBeGreaterThan(0);
  });

  /* #5578 — a re-record the engine reports as running to its decode cap is a
     runaway whatever its duration looks like (a capped take on a long line is a
     fixed 163.84 s that the ratio check passes). Mutation: dropping the
     `decodeCapHit` argument from the route's evaluateSegmentPcm call accepts it. */
  it('#5578 — a re-record that hit the decode cap is not accepted as repaired and stays suspect', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud and right-length: only the engine's cap signal says it is bad
      sampleRate: SR,
      segments: [{ decodeCapHit: true }],
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Capped Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1), 'a capped re-record was accepted as repaired').toBe(false);
    expect((done!.stillSuspect as number[]).includes(1), 'a capped re-record is not still-suspect').toBe(true);

    const segFile = readSegmentsJson(bookTitle, chapterSlug);
    expect(segFile.segments[1].suspect, 'the cap hit did not keep suspect:true').toBe(true);
    expect(segFile.segments[1].qa?.reasons.some((r) => /Decode cap hit/.test(r))).toBe(true);
  });

  /* #5578 — the scan judged the on-disk PCM alone, so a take generation flagged
     ONLY for the decode cap (healthy audio, right-looking ratio) was never offered
     for repair. Mutation: removing the persisted-reason carry-over in the scan. */
  it('#5578 — the scan flags a segment generation saved as decode-cap suspect', async () => {
    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Saved Cap Story');
    const bookDir = join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    // Healthy audio for BOTH segments, so the PCM scan alone finds nothing.
    writeFileSync(
      join(thisAudioRoot, `${chapterSlug}.mp3`),
      await encodePcmToAudio(Buffer.concat([tone(1.0, 12000), tone(1.0, 12000)]), SR, { format: 'mp3', quality: 2 }),
    );
    const segPath = join(thisAudioRoot, `${chapterSlug}.segments.json`);
    const segFile = JSON.parse(readFileSync(segPath, 'utf8'));
    segFile.segments[1].suspect = true;
    segFile.segments[1].qa = {
      status: 'suspect',
      reasons: ['Decode cap hit — the voice engine ran to its token limit without finishing the line (possible runaway synthesis).'],
    };
    writeFileSync(segPath, JSON.stringify(segFile));

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: true });

    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    const flagged = done!.flagged as Array<{ segmentIndex: number; reasons: string[] }>;
    expect(flagged.map((f) => f.segmentIndex), 'the saved decode-cap flag was ignored by the scan').toEqual([1]);
    expect(flagged[0].reasons.some((r) => /Decode cap hit/.test(r))).toBe(true);
  });

  /* #1888 — the repair's own synth call (synthesiseChapter) DOES compute
     voiceSubstitutedFrom correctly per segment; this test pins that the
     accepted take's value actually survives onto the persisted segment,
     instead of being dropped along the way (the route's local `best`
     tracker, the returned SynthOutput, and buildSynthReplacements's
     freshVerdict all had to drop it — this is the repro for all three). */
  it('threads voiceSubstitutedFrom from the accepted re-record take onto the repaired segment (#1888)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted on attempt 1
      sampleRate: SR,
      segments: [
        { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 0, endSec: 0.5, voiceSubstitutedFrom: 'Requested Voice' },
      ],
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Substituted Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    const segFile = readSegmentsJson(bookTitle, chapterSlug);
    expect(segFile.segments[1].voiceSubstitutedFrom).toBe('Requested Voice');
  });

  /* #1888 guard rail — the field must reflect the REPAIRED render's truth,
     not whatever the segment carried before the repair. A clean accepted
     take must CLEAR a stale prior substitution flag, not preserve it. */
  it('clears a stale voiceSubstitutedFrom when the accepted re-record take reports no substitution (#1888)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted on attempt 1
      sampleRate: SR,
      segments: [{ groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 0, endSec: 0.5 }], // clean — no substitution this time
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Cleared Substitution Story');
    // Inject a stale voiceSubstitutedFrom onto the pre-repair segment,
    // simulating a prior render that DID substitute.
    const segPath = join(
      audioDirFn(join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle)),
      `${chapterSlug}.segments.json`,
    );
    const segFileBefore = JSON.parse(readFileSync(segPath, 'utf8'));
    segFileBefore.segments[1].voiceSubstitutedFrom = 'Old Requested Voice';
    writeFileSync(segPath, JSON.stringify(segFileBefore));

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    const segFile = readSegmentsJson(bookTitle, chapterSlug);
    expect(segFile.segments[1].voiceSubstitutedFrom).toBeUndefined();
  });

  /* #3362 pass 11 🟠A — same unconditional-overwrite rule as
     voiceSubstitutedFrom, for the per-segment fallback stamps. */
  it('a clean accepted take clears a stale renderedFallbackEngine/CharacterId (#3362)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
      segments: [{ groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 0, endSec: 0.5 }],
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Cleared Fallback Story');
    const segPath = join(
      audioDirFn(join(workspaceRoot, 'books', 'Verdict Author', 'Standalones', bookTitle)),
      `${chapterSlug}.segments.json`,
    );
    const segFileBefore = JSON.parse(readFileSync(segPath, 'utf8'));
    segFileBefore.segments[1].renderedFallbackEngine = 'kokoro';
    segFileBefore.segments[1].renderedFallbackCharacterId = 'narrator';
    writeFileSync(segPath, JSON.stringify(segFileBefore));

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });
    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    const seg = readSegmentsJson(bookTitle, chapterSlug).segments[1] as Record<string, unknown>;
    expect('renderedFallbackEngine' in seg).toBe(false);
    expect('renderedFallbackCharacterId' in seg).toBe(false);
  });

  it('a fallback accepted take stamps its renderedFallbackEngine/CharacterId onto a clean segment (#3362)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
      segments: [
        {
          groupIndex: 1,
          characterId: 'castor',
          sentenceIds: [2],
          startSec: 0,
          endSec: 0.5,
          renderedFallbackEngine: 'kokoro',
          renderedFallbackCharacterId: 'narrator',
        },
      ],
    }));

    const { bookId: id, chapterSlug, bookTitle } = await scaffoldVerdictBook('Stamped Fallback Story');
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });
    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    const seg = readSegmentsJson(bookTitle, chapterSlug).segments[1] as Record<string, unknown>;
    expect(seg.renderedFallbackEngine).toBe('kokoro');
    expect(seg.renderedFallbackCharacterId).toBe('narrator');
  });

  it('#1839 finding 3 — resolveForEngine("qwen") delegates to the shared canonicalModelKeyForEngine mapper, not a local hardcoded copy', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const modelKeys = await import('../tts/model-keys.js');
    const spy = vi.mocked(modelKeys.canonicalModelKeyForEngine);
    spy.mockClear();

    const { bookId: id } = await scaffoldVerdictBook('Mapper Delegation Story');

    // Primary run engine is Kokoro (non-Qwen) so a per-character Qwen route is
    // a providerCache MISS and must fall through to the mapper — the only
    // reachable path that actually calls resolveForEngine('qwen').
    await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    expect(synthesiseChapterMock).toHaveBeenCalled();
    const opts = synthesiseChapterMock.mock.calls[0][0];
    spy.mockClear();
    const resolved = opts.resolveForEngine('qwen');

    // The old local lambda never touched the shared export at all — this call
    // count is exactly what distinguishes "we deleted the duplicate table" from
    // "we still have a local copy that happens to agree on this input".
    expect(spy).toHaveBeenCalledWith('qwen', 'kokoro-v1');
    expect(resolved.modelKey).toBe('qwen3-tts-0.6b');
  });
});

describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (#2128 castHistorySeq carry-forward)', () => {
  /* Same dynamic-import rationale as the "fs-51 verdict persistence" describe
     above (WORKSPACE_ROOT is resolved at module-load time). */
  let makeBookId: (author: string, series: string, title: string) => string;
  let audioDirFn: (bookDir: string) => string;
  let encodePcmToAudio: (pcm: Buffer, sr: number, opts: { format: 'mp3'; quality: number }) => Promise<Buffer>;
  let synthesiseChapterMock: any;

  beforeAll(async () => {
    const paths = await import('../workspace/paths.js');
    const mp3 = await import('../tts/mp3.js');
    const synth = await import('../tts/synthesise-chapter.js');
    makeBookId = paths.makeBookId;
    audioDirFn = paths.audioDir;
    encodePcmToAudio = mp3.encodePcmToAudio;
    synthesiseChapterMock = vi.mocked(synth.synthesiseChapter);
  });

  /** Scaffolds a fresh book (own directory) with segment 0 healthy ('amy') and
      segment 1 dead-silent ('castor') — the silent one is what the signal
      scan flags and the repair loop re-records, exactly like
      `scaffoldVerdictBook` above, plus a controllable prior `castHistorySeq`
      on the segments file. */
  async function scaffoldSeqBook(
    bookTitle: string,
    castHistorySeq: number | undefined,
  ): Promise<{ bookId: string; chapterSlug: string; audioRoot: string; priorSynthesizedAt: string }> {
    const author = 'Seq QA Author';
    const series = 'Standalones';
    const slug = 'chapter-one';
    const id = makeBookId(author, series, bookTitle);

    const bookDir = join(workspaceRoot, 'books', author, series, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author,
        series,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug, duration: '0:02' }],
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

    const amy = tone(1.0, 12000);
    const castorSilent = Buffer.alloc(SR * 2); // 1s of dead silence — flagged by the signal scan
    const chapterPcm = Buffer.concat([amy, castorSilent]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${slug}.mp3`), mp3Bytes);
    const priorSynthesizedAt = new Date(0).toISOString();
    writeFileSync(
      join(thisAudioRoot, `${slug}.segments.json`),
      JSON.stringify({
        bookId: id,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 2.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: priorSynthesizedAt,
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
          { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1.0, endSec: 2.0 },
        ],
        ...(castHistorySeq === undefined ? {} : { castHistorySeq }),
      }),
    );

    return { bookId: id, chapterSlug: slug, audioRoot: thisAudioRoot, priorSynthesizedAt };
  }

  it('carries the prior castHistorySeq forward and never refreshes it (#2128)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted on attempt 1
      sampleRate: SR,
    }));

    const {
      bookId: id,
      chapterSlug,
      audioRoot: thisAudioRoot,
      priorSynthesizedAt,
    } = await scaffoldSeqBook('Seq Carry Story', 3);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect((done!.repaired as number[]).includes(1)).toBe(true);

    const after = JSON.parse(readFileSync(join(thisAudioRoot, `${chapterSlug}.segments.json`), 'utf8'));
    // A partial rewrite must NOT launder a stale row into looking current.
    expect(after.castHistorySeq).toBe(3);
    // `synthesizedAt` still refreshes — that is its existing, unchanged meaning.
    expect(after.synthesizedAt).not.toBe(priorSynthesizedAt);
  });

  /* Round-1 review M2 — the `3` above is truthy, so a `segFile.castHistorySeq
     || undefined` coercion at the call site would pass that test too. A
     SEPARATE prior value of `0` is the only fixture that can catch it
     (Constraint 5: `0` is a valid castHistorySeq, not an absent one) —
     folding this into the `3` test above would also blunt Step 7's mutation
     pass, which relies on `3` staying distinguishable from the `castIdHistory
     .seq ?? 0` mutant's own `0` output. */
  it('carries forward a prior castHistorySeq of 0 without truthiness-collapsing it (#2128)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const { bookId: id, chapterSlug, audioRoot: thisAudioRoot } = await scaffoldSeqBook('Seq Zero Story', 0);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();

    const after = JSON.parse(readFileSync(join(thisAudioRoot, `${chapterSlug}.segments.json`), 'utf8'));
    expect(after).toHaveProperty('castHistorySeq', 0);
  });

  it('omits castHistorySeq when the prior file had none (#2128)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const {
      bookId: id,
      chapterSlug,
      audioRoot: thisAudioRoot,
      priorSynthesizedAt,
    } = await scaffoldSeqBook('Seq Omit Story', undefined);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();

    const after = JSON.parse(readFileSync(join(thisAudioRoot, `${chapterSlug}.segments.json`), 'utf8'));
    expect(after).not.toHaveProperty('castHistorySeq');
    // Round-1 review M3 — without this, a route that never rewrote the file
    // at all would satisfy the assertion above just as well. Proves a real
    // re-render happened, exactly like the carry-forward test's sibling check.
    expect(after.synthesizedAt).not.toBe(priorSynthesizedAt);
  });
});

describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (acoustic-only rejection does not mislabel suspect)', () => {
  /* Same dynamic-import rationale as the "fs-51 verdict persistence" describe
     above (WORKSPACE_ROOT is resolved at module-load time). */
  let makeBookId: (author: string, series: string, title: string) => string;
  let audioDirFn: (bookDir: string) => string;
  let encodePcmToAudio: (pcm: Buffer, sr: number, opts: { format: 'mp3'; quality: number }) => Promise<Buffer>;
  let synthesiseChapterMock: any;

  const AUTHOR2 = 'Acoustic Author';
  const SERIES2 = 'Standalones';

  beforeAll(async () => {
    // qa.speaker.autoRepair defaults OFF; scope it on only for this describe
    // block's tests so the merge-in-acoustic-candidates branch runs.
    process.env.SEG_SPK_AUTO_REPAIR = '1';
    const paths = await import('../workspace/paths.js');
    const mp3 = await import('../tts/mp3.js');
    const synth = await import('../tts/synthesise-chapter.js');
    makeBookId = paths.makeBookId;
    audioDirFn = paths.audioDir;
    encodePcmToAudio = mp3.encodePcmToAudio;
    synthesiseChapterMock = vi.mocked(synth.synthesiseChapter);
  });

  afterAll(() => {
    delete process.env.SEG_SPK_AUTO_REPAIR;
  });

  function unitVec(axis: number): number[] {
    const v = new Array<number>(192).fill(0);
    v[axis] = 1.0;
    return v;
  }

  /** Both segments are HEALTHY/loud — the initial per-segment signal/ASR scan
      flags neither. Only the sibling render-integrity.json marks castor's
      segment as a fixable voice-mismatch, so it enters the repair loop as a
      pure acoustic-only candidate (acousticOnly: true, no signal/ASR backing).
      The mocked embedSegment (axis 1) is orthogonal to the centroid fixture
      (axis 0), so its cosine is ~0 — always below cleanMean — meaning the
      re-record is rejected on the acoustic gate on every attempt even though
      its own signal-QA is clean. */
  async function scaffoldAcousticOnlyBook(
    bookTitle: string,
  ): Promise<{ bookId: string; chapterSlug: string }> {
    const id = makeBookId(AUTHOR2, SERIES2, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR2, SERIES2, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR2,
        series: SERIES2,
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

    const amy = tone(1.0, 12000);
    const castorHealthy = tone(1.0, 12000); // healthy, NOT silent — signal scan won't flag it
    const chapterPcm = Buffer.concat([amy, castorHealthy]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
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
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.render-integrity.json`),
      JSON.stringify([
        {
          characterId: 'castor',
          sentenceIds: [2],
          verdict: 'voice-mismatch',
          cosine: 0.3,
          severity: 'severe',
          fixable: true,
          expectedEngine: 'kokoro',
          renderedEngine: 'kokoro',
          referenceKind: 'in-book',
          windowed: false,
          segmentIndex: 1,
        },
      ]),
    );
    writeFileSync(
      join(thisAudioRoot, 'render-integrity.centroids.json'),
      JSON.stringify({
        castor: {
          characterId: 'castor',
          centroid: unitVec(0),
          cleanMean: 0.9,
          pSevere: 0.45,
          pBand: 0.6,
          referenceKind: 'in-book',
          inBookModelKey: 'kokoro-v1',
        },
      }),
    );

    return { bookId: id, chapterSlug: SLUG };
  }

  function readSegmentsJson(bookTitle: string, chapterSlug: string): {
    segments: Array<{
      qa?: { status: string; reasons: string[] };
      suspect?: boolean;
      asr?: { verdict: string };
      asrSuspect?: boolean;
    }>;
  } {
    const bookDir = join(workspaceRoot, 'books', AUTHOR2, SERIES2, bookTitle);
    const segPath = join(audioDirFn(bookDir), `${chapterSlug}.segments.json`);
    return JSON.parse(readFileSync(segPath, 'utf8'));
  }

  it('does NOT mark the segment suspect:true when signal-QA/ASR are clean and only the acoustic gate rejects it', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — signal-QA clean on every attempt
      sampleRate: SR,
    }));

    const { bookId: id, chapterSlug } = await scaffoldAcousticOnlyBook('Acoustic Only Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    // The acoustic gate never accepts it (cosine ~0 < cleanMean 0.9 on every
    // attempt) — the repair genuinely doesn't land — but that's a voice-drift
    // rejection, not a signal-QA/ASR one.
    expect((done!.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done!.repaired as number[]).includes(1)).toBe(false);

    const segFile = readSegmentsJson('Acoustic Only Story', chapterSlug);
    // The take's own signal-QA is genuinely clean — must NOT be mislabeled as
    // a generic audio-QA suspect. Mislabeling here would inflate qa-report.ts's
    // acoustic.chaptersFlagged and feed finalize-chapter-write.ts's suspect
    // reason-string fallback with a misleading "audio QA" label for what is
    // actually a voice-drift mismatch (the dedicated "Voice match" row, driven
    // by render-integrity.json, already represents that signal).
    expect(segFile.segments[1].suspect).toBeUndefined();
    expect(segFile.segments[1].qa?.status).toBe('ok');
  });
  /* F4 regression (#1969 sibling): a persisted 'audition' centroid built from a
     voice a character no longer IS (voice reassignment happened after the
     centroid was recorded) must not gate/score a repair re-render. Mirror
     scaffoldAcousticOnlyBook (healthy take, pure acoustic-only candidate from
     the verdict file) but: the snapshot shows castor's CURRENT voice as
     'castor-alden-B' while the audition centroid recorded 'castor-alden-A'
     (reassigned) — so the reference is stale and must behave as "no centroid". */
  async function scaffoldStaleAuditionBook(
    bookTitle: string,
  ): Promise<{ bookId: string; chapterSlug: string }> {
    const id = makeBookId(AUTHOR2, SERIES2, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR2, SERIES2, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR2,
        series: SERIES2,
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

    const amy = tone(1.0, 12000);
    const castorHealthy = tone(1.0, 12000); // healthy — signal scan won't flag it
    const chapterPcm = Buffer.concat([amy, castorHealthy]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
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
        /* The snapshot shows 'castor-alden-B', what was actually rendered on the
           previous generation. Per #3449, the CURRENT voice (for repair re-render)
           is derived from the cast, not from this snapshot. The bare cast (no
           override) resolves to a catalog voice that differs from the centroid's
           stamped 'castor-alden-A', which is what makes the row unusable here. */
        characterSnapshots: {
          castor: { voiceEngine: 'kokoro', resolvedVoiceName: 'castor-alden-B', modelKey: 'kokoro-v1' },
        },
      }),
    );
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.render-integrity.json`),
      JSON.stringify([
        {
          characterId: 'castor',
          sentenceIds: [2],
          verdict: 'voice-mismatch',
          cosine: 0.3,
          severity: 'severe',
          fixable: true,
          expectedEngine: 'kokoro',
          renderedEngine: 'kokoro',
          referenceKind: 'in-book',
          windowed: false,
          segmentIndex: 1,
        },
      ]),
    );
    writeFileSync(
      join(thisAudioRoot, 'render-integrity.centroids.json'),
      JSON.stringify({
        castor: {
          characterId: 'castor',
          centroid: unitVec(0),
          cleanMean: 0.9,
          pSevere: 0.45,
          pBand: 0.6,
          referenceKind: 'audition',
          /* The OLD voice the audition centroid was built from — the character
             has since been reassigned to 'castor-alden-B'. */
          auditionVoice: { voiceName: 'castor-alden-A', modelKey: 'kokoro-v1' },
          auditionAnchorModelKey: 'none', // #3518 — fresh renders only; a legacy row with no record is dropped
        },
      }),
    );

    return { bookId: id, chapterSlug: SLUG };
  }

  it('F4 — does not accept/re-score a repair against a stale audition reference after a voice reassignment (#1969)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted if it were reached
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldStaleAuditionBook('Stale Audition Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    // The stale audition centroid behaves exactly like "no usable centroid": the
    // acoustic-only candidate is skipped up front and never re-rendered.
    expect((done!.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done!.repaired as number[]).includes(1)).toBe(false);
    // PRE-FIX this segment WAS re-rendered and scored against the stale audition
    // reference (synthesiseChapterMock called). Post-fix it is dropped before the
    // synth callback, so the re-record path is never entered with a centroid.
    expect(synthesiseChapterMock).not.toHaveBeenCalled();
  });

  /* #3449 regression: the F4 fixture above uses a BARE cast (no voice fields) and a
     FRESH snapshot (resolvedVoiceName='castor-alden-B'), so the pre-#3449 code already
     drops the stale 'castor-alden-A' audition row (snapshot B ≠ audition A). But the
     actual #3449 bug is the OPPOSITE shape: the cast WAS reassigned to 'castor-alden-B'
     (overrideTtsVoices) yet the snapshot is STALE — it still names the PREVIOUS voice
     'castor-alden-A' because no re-render happened after the reassignment. The audition
     centroid was recorded under that same old voice 'castor-alden-A'. The pre-#3449
     filter compared audition vs snap.resolvedVoiceName → A == A → KEPT → the re-render
     is scored against a centroid for a voice the character no longer uses. The #3449
     fix derives the current voice from the CAST via pickVoiceForEngine → 'castor-alden-B'
     ≠ audition 'castor-alden-A' → DROPPED → behaves as "no centroid" → the
     acoustic-only candidate is skipped. */
  async function scaffoldReassignedCastStaleSnapshotBook(
    bookTitle: string,
  ): Promise<{ bookId: string; chapterSlug: string }> {
    const id = makeBookId(AUTHOR2, SERIES2, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR2, SERIES2, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR2,
        series: SERIES2,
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
    // The cast HAS been reassigned: castor now resolves to 'castor-alden-B' via its
    // kokoro override (pickVoiceForEngine reads overrideTtsVoices[engine].name).
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
          {
            id: 'castor',
            name: 'Castor',
            gender: 'female',
            attributes: [],
            overrideTtsVoices: { kokoro: { name: 'castor-alden-B' } },
          },
        ],
      }),
    );

    const amy = tone(1.0, 12000);
    const castorHealthy = tone(1.0, 12000); // healthy — signal scan won't flag it
    const chapterPcm = Buffer.concat([amy, castorHealthy]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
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
        /* STALE snapshot — from the PREVIOUS render, before the reassignment. It still
           names the old voice 'castor-alden-A' (no re-render happened after the cast's
           overrideTtsVoices was changed to 'castor-alden-B'). This is the pre-#3449 bug
           trigger: snap.resolvedVoiceName ('castor-alden-A') MATCHES the audition
           centroid's voice, so the old filter wrongly kept it. */
        characterSnapshots: {
          castor: { voiceEngine: 'kokoro', resolvedVoiceName: 'castor-alden-A', modelKey: 'kokoro-v1' },
        },
      }),
    );
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.render-integrity.json`),
      JSON.stringify([
        {
          characterId: 'castor',
          sentenceIds: [2],
          verdict: 'voice-mismatch',
          cosine: 0.3,
          severity: 'severe',
          fixable: true,
          expectedEngine: 'kokoro',
          renderedEngine: 'kokoro',
          referenceKind: 'in-book',
          windowed: false,
          segmentIndex: 1,
        },
      ]),
    );
    writeFileSync(
      join(thisAudioRoot, 'render-integrity.centroids.json'),
      JSON.stringify({
        castor: {
          characterId: 'castor',
          centroid: unitVec(0),
          cleanMean: 0.9,
          pSevere: 0.45,
          pBand: 0.6,
          referenceKind: 'audition',
          // The audition centroid was recorded under the OLD voice 'castor-alden-A'.
          auditionVoice: { voiceName: 'castor-alden-A', modelKey: 'kokoro-v1' },
          auditionAnchorModelKey: 'none', // #3518 — fresh renders only; a legacy row with no record is dropped
        },
      }),
    );

    return { bookId: id, chapterSlug: SLUG };
  }

  it('#3449 — drops a stale audition centroid when the cast was reassigned but the snapshot is stale (no re-render)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — would be accepted if reached
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldReassignedCastStaleSnapshotBook('Reassigned Cast Story');

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    // The cast resolves castor to 'castor-alden-B' (current), but the audition
    // centroid recorded 'castor-alden-A' (old). The stale snapshot also says
    // 'castor-alden-A', so the PRE-#3449 filter (snap.resolvedVoiceName) would
    // MATCH and KEEP the centroid → re-render scored against it. The #3449 fix
    // derives the current voice from the cast → mismatch → dropped → "no centroid"
    // → the acoustic-only candidate is skipped before the synth callback.
    expect((done!.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done!.repaired as number[]).includes(1)).toBe(false);
    expect(synthesiseChapterMock).not.toHaveBeenCalled();
  });

  /* #3460 regression: the #3449 test above covers only the DROP path (cast
     reassigned, audition centroid's voice ≠ current voice → centroid treated as
     unusable → candidate skipped before synth, synthesiseChapterMock never
     called). The complementary KEPT/USABLE path — where the cast's CURRENT
     resolved voice MATCHES the persisted audition centroid's recorded voice —
     has no test anywhere in the repo. Without it, a regression that silently
     broke the match path (e.g. a formatting/case/whitespace mismatch between
     pickVoiceForEngine's output and the audition centroid's stored voiceName)
     would make every acoustic-only candidate permanently fall back to "no
     centroid" — conservative, so it fails safe, but it would silently defeat
     the entire acoustic-centroid accept-check across the whole system.

     This fixture mirrors scaffoldReassignedCastStaleSnapshotBook but with the
     voice MATCHING (no reassignment): castor's overrideTtsVoices names
     'castor-alden-A', the snapshot agrees, and the audition centroid was
     recorded under that same voice → auditionCentroidUsableForCurrent MATCHES
     → the centroid survives the filter and ACTUALLY participates in the
     acoustic accept/reject gate during re-render.

     The mocked embedSegment always returns a 192-dim unit vector along axis 1.
     The centroid fixture is parameterised by axis: unitVec(0) is orthogonal to
     the mock (cosine ~0, below cleanMean 0.9 → rejected) and unitVec(1) is
     aligned with it (cosine ~1.0, at/above cleanMean 0.9 → accepted). This
     proves the kept centroid genuinely GATES the re-render's outcome — not
     merely that it avoided the drop branch (which is all #3449 tested). */
  async function scaffoldMatchingVoiceCentroidBook(
    bookTitle: string,
    centroidAxis: number,
    /* #5766 — what the persisted audition row recorded, and the cast slot's provenance. */
    opts: { recorded?: { cloned?: boolean; language?: string }; slotProvenance?: string; bookLanguage?: string } = {},
  ): Promise<{ bookId: string; chapterSlug: string }> {
    const id = makeBookId(AUTHOR2, SERIES2, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR2, SERIES2, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR2,
        series: SERIES2,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: opts.bookLanguage ?? 'en',
        chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:02' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    /* The cast has NOT been reassigned: castor resolves to 'castor-alden-A' via
       its kokoro override (pickVoiceForEngine reads overrideTtsVoices[engine].name),
       and the audition centroid was recorded under that SAME voice — so
       auditionCentroidUsableForCurrent MATCHES and the centroid is KEPT (unlike
       #3449 where the cast was reassigned to 'castor-alden-B' while the audition
       recorded 'castor-alden-A'). */
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
          {
            id: 'castor',
            name: 'Castor',
            gender: 'female',
            attributes: [],
            overrideTtsVoices: {
              kokoro: { name: 'castor-alden-A', ...(opts.slotProvenance ? { provenance: opts.slotProvenance } : {}) },
            },
          },
        ],
      }),
    );

    const amy = tone(1.0, 12000);
    const castorHealthy = tone(1.0, 12000); // healthy — signal scan won't flag it
    const chapterPcm = Buffer.concat([amy, castorHealthy]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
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
        /* The snapshot AGREES with the cast — both name 'castor-alden-A'. No
           reassignment happened (or the snapshot and cast agree), so the
           centroid is NOT stale. This is the complementary case to #3449's
           stale snapshot that names the PREVIOUS voice. */
        characterSnapshots: {
          castor: { voiceEngine: 'kokoro', resolvedVoiceName: 'castor-alden-A', modelKey: 'kokoro-v1' },
        },
      }),
    );
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.render-integrity.json`),
      JSON.stringify([
        {
          characterId: 'castor',
          sentenceIds: [2],
          verdict: 'voice-mismatch',
          cosine: 0.3,
          severity: 'severe',
          fixable: true,
          expectedEngine: 'kokoro',
          renderedEngine: 'kokoro',
          referenceKind: 'in-book',
          windowed: false,
          segmentIndex: 1,
        },
      ]),
    );
    writeFileSync(
      join(thisAudioRoot, 'render-integrity.centroids.json'),
      JSON.stringify({
        castor: {
          characterId: 'castor',
          /* Parameterised: unitVec(0) is orthogonal to the mocked embedSegment
             (axis 1) → cosine ~0 < cleanMean 0.9 → rejected. unitVec(1) is
             aligned with the mock → cosine ~1.0 >= cleanMean 0.9 → accepted. */
          centroid: unitVec(centroidAxis),
          cleanMean: 0.9,
          pSevere: 0.45,
          pBand: 0.6,
          referenceKind: 'audition',
          /* The audition centroid was recorded under the SAME voice the cast
             currently resolves to — this is what makes it USABLE (the #3449
             fix's KEPT path, not the DROP path). */
          auditionVoice: {
            voiceName: 'castor-alden-A',
            modelKey: 'kokoro-v1',
            language: 'en', // scoreBook records the book language + cloned flag (#5766)
            cloned: false,
            ...opts.recorded,
          },
          auditionAnchorModelKey: 'none', // #3518 — fresh renders only; a legacy row with no record is dropped
        },
      }),
    );

    return { bookId: id, chapterSlug: SLUG };
  }

  it('#3460 — a kept/usable audition centroid gates the re-render: cosine below cleanMean → stillSuspect (not just silently dropped)', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — signal-QA clean
      sampleRate: SR,
    }));

    // Centroid along axis 0, orthogonal to the mocked embedSegment (axis 1) →
    // cosine ~0, below cleanMean 0.9 → the acoustic gate rejects every take.
    const { bookId: id } = await scaffoldMatchingVoiceCentroidBook('Kept Centroid Below Story', 0);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    // The centroid was KEPT (audition voice matches current voice), so the
    // candidate reaches the re-render path — unlike #3449's drop case where
    // synthesiseChapterMock is never called. This is the key distinction: the
    // kept centroid is LIVE in the comparison, not merely absent.
    expect(synthesiseChapterMock).toHaveBeenCalled();
    // But the cosine (~0) is below cleanMean (0.9) → the acoustic gate rejects
    // the re-render on every attempt → stillSuspect, NOT repaired.
    expect((done!.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done!.repaired as number[]).includes(1)).toBe(false);
  });

  it('#3460 — a kept/usable audition centroid gates the re-render: cosine at/above cleanMean → repaired', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — signal-QA clean
      sampleRate: SR,
    }));

    // Centroid along axis 1, aligned with the mocked embedSegment (axis 1) →
    // cosine ~1.0, at/above cleanMean 0.9 → the acoustic gate accepts the take.
    const { bookId: id } = await scaffoldMatchingVoiceCentroidBook('Kept Centroid Above Story', 1);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    // The centroid was KEPT and the cosine (~1.0) is at/above cleanMean (0.9) →
    // the acoustic gate accepts the re-render → repaired, NOT stillSuspect.
    // Contrast with the test above (cosine ~0 → rejected): the ONLY difference
    // is the centroid's axis — proving the kept centroid genuinely gates the
    // outcome, not just that it avoided the drop branch.
    expect(synthesiseChapterMock).toHaveBeenCalled();
    expect((done!.repaired as number[]).includes(1)).toBe(true);
    expect((done!.stillSuspect as number[]).includes(1)).toBe(false);
  });

  /* #5766 — the repair route derives the audition filter's current voice and model key with
     the book language, exactly as scoreBook does (aggregate.ts), so a non-English book's
     engine reroute (`currentCharacterEngine`) lands on the same key the row was stamped with.
     The route's own retarget already sets `ttsEngine` on a non-English cast, so the outputs
     coincide today; the spy is the only way to observe that the language is passed. */
  it('#5766 — passes the book language to currentCastModelKey / currentCastVoiceName on a non-English book', async () => {
    const cv = await import('../audio/render-integrity/current-voice.js');
    const modelKeySpy = vi.mocked(cv.currentCastModelKey);
    const voiceSpy = vi.mocked(cv.currentCastVoiceName);
    modelKeySpy.mockClear();
    voiceSpy.mockClear();
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({ pcm: tone(0.5, 12000), sampleRate: SR }));
    const { bookId: id } = await scaffoldMatchingVoiceCentroidBook('Russian Language Wiring Story', 1, {
      bookLanguage: 'ru',
    });

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    expect(parseSse(res.text).find((e) => e.type === 'qa_repair_complete'), res.text).toBeTruthy();
    expect(modelKeySpy).toHaveBeenCalled();
    expect(voiceSpy).toHaveBeenCalled();
    for (const call of modelKeySpy.mock.calls) expect(call[3]).toBe('ru');
    for (const call of voiceSpy.mock.calls) expect(call[2]).toBe('ru');
  });

  /* #5766 — an audition row recorded with another `cloned` flag or language than the
     character's CURRENT wire identity is stale: dropped (no centroid → the acoustic-only
     candidate is skipped before synth), exactly like `matchesCurrentVoice` on re-score. */
  it.each([
    ['cloned flag differs (row cloned:false, slot now cloned)', { slotProvenance: 'cloned' }],
    ['language differs (row ru, book en)', { recorded: { language: 'ru' } }],
  ] as const)('#5766 — drops a stale audition centroid when the %s', async (label, opts) => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({ pcm: tone(0.5, 12000), sampleRate: SR }));
    const { bookId: id } = await scaffoldMatchingVoiceCentroidBook(`Stale Wire ${label.slice(0, 8)} Story`, 1, opts);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    expect(synthesiseChapterMock).not.toHaveBeenCalled();
    expect((done!.repaired as number[]).includes(1)).toBe(false);
  });

  /* #3524 — the in-book reference is only kept when it was built from the
     character's CURRENT cast voice. The cast resolves castor to 'castor-alden-B'
     (current); the row's `inBookVoiceName` is what the in-book anchors were
     filtered to at scoring time. The centroid is aligned with the mocked
     embedSegment (axis 1, cosine ~1.0 ≥ cleanMean), so a KEPT row accepts the
     take (repaired) while a DROPPED row means "no centroid" → the acoustic-only
     candidate is skipped before synth → stillSuspect. */
  async function scaffoldInBookCentroidBook(
    bookTitle: string,
    inBookVoiceName: string | undefined,
    engine: 'kokoro' | 'qwen' = 'kokoro',
  ): Promise<{ bookId: string; chapterSlug: string }> {
    const engineModelKey = engine === 'qwen' ? 'qwen3-tts-0.6b' : 'kokoro-v1';
    const id = makeBookId(AUTHOR2, SERIES2, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR2, SERIES2, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR2,
        series: SERIES2,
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
    // The cast was reassigned to 'castor-alden-B'; the snapshot is stale (still A).
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
          {
            id: 'castor',
            name: 'Castor',
            gender: 'female',
            attributes: [],
            overrideTtsVoices:
              engine === 'qwen'
                ? { qwen: { name: 'castor-alden-B', libraryUuid: 'b' }, coqui: { name: 'Ana Florence' } }
                : { kokoro: { name: 'castor-alden-B' } },
          },
        ],
      }),
    );
    const chapterPcm = Buffer.concat([tone(1.0, 12000), tone(1.0, 12000)]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 2.0,
        sampleRate: SR,
        modelKey: engineModelKey,
        synthesizedAt: new Date().toISOString(),
        segments: [
          { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
          { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1.0, endSec: 2.0 },
        ],
        characterSnapshots: {
          castor: { voiceEngine: engine, resolvedVoiceName: 'castor-alden-A', modelKey: engineModelKey },
        },
      }),
    );
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.render-integrity.json`),
      JSON.stringify([
        {
          characterId: 'castor',
          sentenceIds: [2],
          verdict: 'voice-mismatch',
          cosine: 0.3,
          severity: 'severe',
          fixable: true,
          expectedEngine: 'kokoro',
          renderedEngine: 'kokoro',
          referenceKind: 'in-book',
          windowed: false,
          segmentIndex: 1,
        },
      ]),
    );
    writeFileSync(
      join(thisAudioRoot, 'render-integrity.centroids.json'),
      JSON.stringify({
        castor: {
          characterId: 'castor',
          centroid: unitVec(1),
          cleanMean: 0.9,
          pSevere: 0.45,
          pBand: 0.6,
          referenceKind: 'in-book',
          ...(inBookVoiceName === undefined ? {} : { inBookVoiceName }),
          inBookModelKey: engineModelKey,
        },
      }),
    );
    return { bookId: id, chapterSlug: SLUG };
  }

  async function runInBookRepair(title: string, inBookVoiceName: string | undefined, engine: 'kokoro' | 'qwen' = 'kokoro') {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — signal-QA clean
      sampleRate: SR,
    }));
    const { bookId: id } = await scaffoldInBookCentroidBook(title, inBookVoiceName, engine);
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: engine === 'qwen' ? 'qwen3-tts-0.6b' : 'kokoro-v1' });
    const done = parseSse(res.text).find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();
    return done!;
  }

  it('#3524 — drops a stale in-book centroid built from the OLD voice after a cast reassignment (no re-render)', async () => {
    const done = await runInBookRepair('Stale InBook Story', 'castor-alden-A');
    // Row built from OLD voice A, cast now B → dropped → "no centroid" → skipped before synth.
    expect((done.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done.repaired as number[]).includes(1)).toBe(false);
    expect(synthesiseChapterMock).not.toHaveBeenCalled();
  });

  it('#3524 — keeps an in-book centroid whose inBookVoiceName matches the current cast voice', async () => {
    const done = await runInBookRepair('Matching InBook Story', 'castor-alden-B');
    expect(synthesiseChapterMock).toHaveBeenCalled();
    expect((done.repaired as number[]).includes(1)).toBe(true);
    expect((done.stillSuspect as number[]).includes(1)).toBe(false);
  });

  it('#3524 — Qwen: keeps an in-book centroid built from the current Qwen voice, drops one from the old voice', async () => {
    const kept = await runInBookRepair('Qwen Matching InBook Story', 'qwen-b', 'qwen');
    expect(synthesiseChapterMock).toHaveBeenCalled();
    expect((kept.repaired as number[]).includes(1)).toBe(true);
    const dropped = await runInBookRepair('Qwen Stale InBook Story', 'qwen-a', 'qwen');
    expect((dropped.stillSuspect as number[]).includes(1)).toBe(true);
    expect((dropped.repaired as number[]).includes(1)).toBe(false);
  });

  it('#3524 — keeps a legacy in-book centroid with no inBookVoiceName (pre-#3524 row)', async () => {
    const done = await runInBookRepair('Legacy InBook Story', undefined);
    expect(synthesiseChapterMock).toHaveBeenCalled();
    expect((done.repaired as number[]).includes(1)).toBe(true);
    expect((done.stillSuspect as number[]).includes(1)).toBe(false);
  });

});

/* fs-38 Wave 3c (fix wave, Task 6) — mirrors generation.ts/chapter-splice.ts's
   fs-2 force-to-Qwen loop test: a cloned character riding the book default on
   a non-English book must RETARGET to the eligible clone-capable engine
   carrying the clone, not get blindly forced onto 'qwen'. Uses
   VERDICT_MANUSCRIPT_ID so the module-level loadAnalysisCache mock returns
   real sentence data (id 2, "Yes.") for castor's dead-silent segment, which
   the signal scan flags and the repair loop then re-records. */
describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (fs-38 Wave 3c cloned-character retarget)', () => {
  let makeBookId: (author: string, series: string, title: string) => string;
  let audioDirFn: (bookDir: string) => string;
  let encodePcmToAudio: (pcm: Buffer, sr: number, opts: { format: 'mp3'; quality: number }) => Promise<Buffer>;
  let synthesiseChapterMock: any;

  const AUTHOR3 = 'Clone Retarget Author';
  const SERIES3 = 'Standalones';

  beforeAll(async () => {
    const paths = await import('../workspace/paths.js');
    const mp3 = await import('../tts/mp3.js');
    const synth = await import('../tts/synthesise-chapter.js');
    makeBookId = paths.makeBookId;
    audioDirFn = paths.audioDir;
    encodePcmToAudio = mp3.encodePcmToAudio;
    synthesiseChapterMock = vi.mocked(synth.synthesiseChapter);
  });

  /** A single character ('castor') with a dead-silent segment (flagged by the
      signal scan and re-recorded by the repair loop) on an 'es' book,
      carrying `overrideTtsVoicesInit` for the caller to vary per test. */
  async function scaffoldCloneRetargetBook(
    bookTitle: string,
    overrideTtsVoices: Record<string, { name: string; libraryUuid: string; provenance: 'cloned' }>,
  ): Promise<{ bookId: string; chapterSlug: string }> {
    const id = makeBookId(AUTHOR3, SERIES3, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR3, SERIES3, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: VERDICT_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR3,
        series: SERIES3,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        language: 'es',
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
          { id: 'castor', name: 'Castor', gender: 'female', attributes: [], overrideTtsVoices },
        ],
      }),
    );

    const castorSilent = Buffer.alloc(SR * 2); // 1s of dead silence — flagged by the signal scan
    const mp3Bytes = await encodePcmToAudio(castorSilent, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
        chapterId: 1,
        chapterTitle: 'Chapter 1',
        durationSec: 1.0,
        sampleRate: SR,
        modelKey: 'kokoro-v1',
        synthesizedAt: new Date().toISOString(),
        segments: [{ groupIndex: 0, characterId: 'castor', sentenceIds: [2], startSec: 0, endSec: 1.0 }],
      }),
    );

    return { bookId: id, chapterSlug: SLUG };
  }

  it('retargets a coqui-cloned character to coqui on an es book, instead of forcing qwen', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000), // loud, healthy re-record — accepted on attempt 1
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldCloneRetargetBook('Coqui Clone Story', {
      coqui: { name: 'Cloned Voice', libraryUuid: 'uuid-coqui', provenance: 'cloned' },
    });

    // modelKey 'kokoro-v1' → request default engine 'kokoro' (not clone-capable,
    // not eligible for 'es' either) — proves the retarget comes from the
    // character's own cloned slot, not the request default.
    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();

    expect(synthesiseChapterMock).toHaveBeenCalled();
    const lastArgs = synthesiseChapterMock.mock.calls[synthesiseChapterMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; ttsEngine?: string }>;
    };
    const castor = lastArgs.cast.find((c) => c.id === 'castor');
    /* The regression this fix closes: pre-fix this was 'qwen' (forced), or
       (with the naive "just skip it" fix) left unset entirely — both wrong. */
    expect(castor?.ttsEngine).toBeDefined();
    expect(castor?.ttsEngine).not.toBe('qwen');
    expect(castor?.ttsEngine).toBe('coqui');
  });

  it('keeps a doubly-cloned character on the request default (qwen) when both engines qualify', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldCloneRetargetBook('Dual Clone Story', {
      qwen: { name: 'Qwen Clone', libraryUuid: 'uuid-qwen', provenance: 'cloned' },
      coqui: { name: 'Coqui Clone', libraryUuid: 'uuid-coqui', provenance: 'cloned' },
    });

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();

    expect(synthesiseChapterMock).toHaveBeenCalled();
    const lastArgs = synthesiseChapterMock.mock.calls[synthesiseChapterMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; ttsEngine?: string }>;
    };
    const castor = lastArgs.cast.find((c) => c.id === 'castor');
    expect(castor?.ttsEngine).toBe('qwen');
  });

  /* [#1889] — generation.ts and chapter-splice.ts both re-check a reused
     DESIGNED qwen voice's baked manifest language against the book's before
     rendering; this route did not, so a line whose voice was mis-detected
     once was faithfully re-synthesised in the wrong language on every repair
     pass. The 'es' book above + a designed qwen slot whose sidecar manifest
     is absent is exactly the mismatch shape `clearMismatchedDesignedVoices`
     exists for.

     The assertion is on the CAST HANDED TO `synthesiseChapter`, not on "the
     request succeeded": the repair completes either way (the mock renders
     anything), so only the cleared slot distinguishes fixed from reverted. */
  it('[#1889] clears a designed qwen voice whose baked manifest language does not match the book before re-recording', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldCloneRetargetBook(
      'Mismatched Designed Story',
      // Designed, NOT cloned — a cloned slot is deliberately exempt from
      // this sweep (see verify-designed-voice-language.ts's fail-safe guard).
      { qwen: { name: 'Spanish Voice', provenance: 'designed' } } as unknown as Record<
        string,
        { name: string; libraryUuid: string; provenance: 'cloned' }
      >,
    );

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    expect(
      events.find((e) => e.type === 'qa_repair_complete'),
      `expected qa_repair_complete, got:\n${res.text}`,
    ).toBeTruthy();

    expect(synthesiseChapterMock).toHaveBeenCalled();
    const lastArgs = synthesiseChapterMock.mock.calls[synthesiseChapterMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; overrideTtsVoices?: Record<string, unknown> }>;
    };
    const castor = lastArgs.cast.find((c) => c.id === 'castor');
    // The slot with the wrong baked language is gone — the repair can no
    // longer re-record this line through it.
    expect(castor?.overrideTtsVoices?.qwen).toBeUndefined();
  });

  /* The other half: a CLONED slot must survive the same sweep. A cloned
     voice's language is the speaker's own, not a baked design language, and
     its manifest lives under `qwen-<libraryUuid>` — which `qwenStorageKey`
     never produces — so a language-blind clear would delete the clone marker
     on every non-English book and hand a real person's line to a catalogue
     voice (Property 1). Without this case, widening the new call to cover
     cloned slots would go unnoticed. */
  it('[#1889] leaves a CLONED qwen slot untouched on the same non-English book', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldCloneRetargetBook('Cloned Survives Story', {
      qwen: { name: 'Qwen Clone', libraryUuid: 'uuid-qwen', provenance: 'cloned' },
    });

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    expect(
      events.find((e) => e.type === 'qa_repair_complete'),
      `expected qa_repair_complete, got:\n${res.text}`,
    ).toBeTruthy();

    const lastArgs = synthesiseChapterMock.mock.calls[synthesiseChapterMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; overrideTtsVoices?: Record<string, { libraryUuid?: string }> }>;
    };
    const castor = lastArgs.cast.find((c) => c.id === 'castor');
    expect(castor?.overrideTtsVoices?.qwen?.libraryUuid).toBe('uuid-qwen');
  });

  /* #5766 — a `designed` slot over a `cloned` + revoked library entry (the
     #4952 auto-link relabels the ENTRY, never the slot). The route must relabel
     the slot BEFORE the language pass, so the revoked refusal (a clone rule,
     enforced by the real `synthesiseChapter`, which is mocked here) is what the
     render meets, not a `voice_language_mismatch` clear + a swap to another
     voice. Asserted on the cast handed to `synthesiseChapter` and the frames
     the route emitted. */
  it('#5766 relabels a revoked linked copy as cloned instead of clearing it with a language warning', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({ pcm: tone(0.5, 12000), sampleRate: SR }));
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

    const { bookId: id } = await scaffoldCloneRetargetBook(
      'Linked Revoked Story',
      { qwen: { name: 'qwen-lib-linked-revoked', libraryUuid: 'lib-linked-revoked', provenance: 'designed' } } as unknown as Record<
        string,
        { name: string; libraryUuid: string; provenance: 'cloned' }
      >,
    );

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    expect(events.find((e) => e.code === 'voice_language_mismatch')).toBeUndefined();
    expect(synthesiseChapterMock).toHaveBeenCalled();
    const lastArgs = synthesiseChapterMock.mock.calls[synthesiseChapterMock.mock.calls.length - 1][0] as {
      cast: Array<{ id: string; overrideTtsVoices?: Record<string, { libraryUuid?: string; provenance?: string }> }>;
    };
    const slot = lastArgs.cast.find((c) => c.id === 'castor')?.overrideTtsVoices?.qwen;
    expect(slot?.libraryUuid).toBe('lib-linked-revoked');
    expect(slot?.provenance).toBe('cloned');
  });

  /* [#1889] — the clear itself is a SILENT cast mutation; generation.ts and
     chapter-splice.ts both send a `warning` frame so the user learns their
     designed voice was re-detected and dropped, and this route did not. The
     assertion is on the FRAME THE ROUTE EMITTED — a test that only checked
     'warning' is a member of the openapi enum would still pass with the emit
     deleted, which is exactly the placebo shape this branch keeps producing. */
  it('[#1889] emits a voice_language_mismatch warning frame naming the cleared voice', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldCloneRetargetBook(
      'Mismatched Designed Warning Story',
      { qwen: { name: 'Spanish Voice', provenance: 'designed' } } as unknown as Record<
        string,
        { name: string; libraryUuid: string; provenance: 'cloned' }
      >,
    );

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    const warning = events.find((e) => e.type === 'warning');
    expect(warning, `expected a warning frame, got:\n${res.text}`).toBeTruthy();
    expect(warning?.code).toBe('voice_language_mismatch');
    // Names the character whose voice was dropped — the actionable half.
    expect(String(warning?.message)).toContain('Castor');
  });

  /* The negative half, and the real anti-placebo guard: an UNCONDITIONAL
     `send({type:'warning'…})` would pass the case above. Here nothing is
     cleared (the cloned slot is exempt), so the stream must carry no
     `warning` frame at all. */
  it('[#1889] emits NO warning frame when the sweep cleared nothing', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
    }));

    const { bookId: id } = await scaffoldCloneRetargetBook('Cloned No Warning Story', {
      qwen: { name: 'Qwen Clone', libraryUuid: 'uuid-qwen', provenance: 'cloned' },
    });

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'qwen3-tts-0.6b' });

    const events = parseSse(res.text);
    expect(
      events.find((e) => e.type === 'qa_repair_complete'),
      `expected qa_repair_complete, got:\n${res.text}`,
    ).toBeTruthy();
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
  });
});

/* C2 (#1972 follow-up) — chapter-qa-repair.ts had the SAME attribution-source
   mix chapter-splice.ts did: it selects a flagged segment to re-record by
   segFile.segments[i].characterId (the chapter's last render) but resolves
   its sentences — and therefore its VOICE — from the CURRENT analysis cache.
   Unlike the splice route (refuses the whole operation), this route repairs
   many segments in one automated pass, so it drops just the diverged index
   into `stillSuspect` and repairs everything else. */
describe('POST /:bookId/chapters/:chapterId/audio-qa-repair (C2, #1972 attribution-source divergence)', () => {
  let makeBookId: (author: string, series: string, title: string) => string;
  let audioDirFn: (bookDir: string) => string;
  let encodePcmToAudio: (pcm: Buffer, sr: number, opts: { format: 'mp3'; quality: number }) => Promise<Buffer>;
  let synthesiseChapterMock: any;

  const AUTHOR4 = 'Divergent QA Author';
  const SERIES4 = 'Standalones';

  beforeAll(async () => {
    const paths = await import('../workspace/paths.js');
    const mp3 = await import('../tts/mp3.js');
    const synth = await import('../tts/synthesise-chapter.js');
    makeBookId = paths.makeBookId;
    audioDirFn = paths.audioDir;
    encodePcmToAudio = mp3.encodePcmToAudio;
    synthesiseChapterMock = vi.mocked(synth.synthesiseChapter);
    vi.mocked((await import('../audio/finalize-chapter-write.js')).prepareChapterAudio).mockClear();
  });

  /** amy (healthy) + castor (dead-silent — flagged by the signal scan).
      segFile says sentence 2 belongs to castor; the mocked
      DIVERGENT_QA_MANUSCRIPT_ID analysis (above) says it's amy's now. */
  async function scaffoldDivergentQaBook(bookTitle: string): Promise<{ bookId: string; chapterSlug: string }> {
    const id = makeBookId(AUTHOR4, SERIES4, bookTitle);
    const bookDir = join(workspaceRoot, 'books', AUTHOR4, SERIES4, bookTitle);
    const thisAudioRoot = audioDirFn(bookDir);
    mkdirSync(thisAudioRoot, { recursive: true });
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: DIVERGENT_QA_MANUSCRIPT_ID,
        title: bookTitle,
        author: AUTHOR4,
        series: SERIES4,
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

    const amy = tone(1.0, 12000);
    const castorSilent = Buffer.alloc(SR * 2); // 1s of dead silence — flagged by the signal scan
    const chapterPcm = Buffer.concat([amy, castorSilent]);
    const mp3Bytes = await encodePcmToAudio(chapterPcm, SR, { format: 'mp3', quality: 2 });
    writeFileSync(join(thisAudioRoot, `${SLUG}.mp3`), mp3Bytes);
    writeFileSync(
      join(thisAudioRoot, `${SLUG}.segments.json`),
      JSON.stringify({
        bookId: id,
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

    return { bookId: id, chapterSlug: SLUG };
  }

  function divergentBookAudioRoot(bookTitle: string): string {
    return audioDirFn(join(workspaceRoot, 'books', AUTHOR4, SERIES4, bookTitle));
  }

  it('drops the diverged segment into stillSuspect WITHOUT re-recording it under the wrong voice — never calls synthesiseChapter', async () => {
    synthesiseChapterMock.mockReset();
    synthesiseChapterMock.mockImplementation(async () => ({
      pcm: tone(0.5, 12000),
      sampleRate: SR,
      segments: [{ groupIndex: 0, characterId: 'castor', sentenceIds: [2], startSec: 0, endSec: 0.5, voiceName: 'kokoro-amy' }],
    }));

    const bookTitle = 'Divergent QA Story';
    const { bookId: id, chapterSlug } = await scaffoldDivergentQaBook(bookTitle);

    const res = await request(app)
      .post(`/api/books/${encodeURIComponent(id)}/chapters/1/audio-qa-repair`)
      .send({ dryRun: false, modelKey: 'kokoro-v1' });

    const events = parseSse(res.text);
    const done = events.find((e) => e.type === 'qa_repair_complete');
    expect(done, `expected qa_repair_complete, got:\n${res.text}`).toBeTruthy();

    /* #3362 pass-7 🟡1 (M4) — the diverged segment (index 1) is a flagged
       candidate but is deliberately NOT re-synthesised, so finalize must be
       told nothing was: `safeTargetIndices` ([]), never `targetIndices` ([1]).
       Passing the latter would re-stamp the untouched diverged line fresh and
       drop its embedding row. The scaffold above has no divergent-free
       candidate, so this is the one fixture where the two arrays differ. */
    const finalizeSpy = vi.mocked((await import('../audio/finalize-chapter-write.js')).prepareChapterAudio);
    expect(finalizeSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(finalizeSpy.mock.calls[0][0].resynthesizedIndices as Iterable<number>)).toEqual([]);

    // The regression this closes: pre-fix, the diverged segment would have
    // been re-recorded — rendering 'amy's line — into castor's voice slot.
    expect(synthesiseChapterMock).not.toHaveBeenCalled();
    expect((done!.stillSuspect as number[]).includes(1)).toBe(true);
    expect((done!.repaired as number[]).includes(1)).toBe(false);

    // Castor's segment on disk is byte-identical to before the repair:
    // still hers, still carrying no voiceName — nothing was ever
    // synthesised for it.
    const segFile = JSON.parse(
      readFileSync(join(divergentBookAudioRoot(bookTitle), `${chapterSlug}.segments.json`), 'utf8'),
    ) as { segments: Array<{ characterId: string; voiceName?: string }> };
    expect(segFile.segments[1].characterId).toBe('castor');
    expect(segFile.segments[1].voiceName).toBeUndefined();
  });
});
