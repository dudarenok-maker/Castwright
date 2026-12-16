/* #4320 step 13 (spec 2026-11-13-chapter-take-lifecycle-design.md §4.1 "Where a
 * partial job reads its base", D1, OD4, §5.A "Prepare", Commit step 4,
 * "Failure handling"; R7-5, R8-2, N6) — a QA repair reads its base take in one
 * book-op span and commits against that take's id:
 *   1. Edit 6b's embeddings are staged and its verdict patches travel with the
 *      staged set, so the commit applies them and nothing writes the live
 *      embeddings or verdicts afterwards;
 *   2. the commit is a compare-and-swap, so a take that changed meanwhile is
 *      never overwritten;
 *   3. a failed base read or commit ends in a curated, path-free frame.
 *
 * Real ffmpeg, real splice, real commit protocol; the faults below are
 * pass-through unless a test arms them. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type * as ChapterTake from '../workspace/chapter-take.js';
import type * as BookOpLock from '../workspace/book-op-lock.js';
import type * as EmbeddingsIo from '../audio/render-integrity/embeddings-io.js';
import type * as VerdictsIo from '../audio/render-integrity/verdicts-io.js';
import type { EmbeddingRow } from '../audio/render-integrity/embeddings-io.js';
import type { VerdictRow } from '../audio/render-integrity/verdicts-io.js';

type CommitTake = typeof ChapterTake.commitTake;

const SR = 24_000;
const SLUG = 'chapter-one';
const AUTHOR = 'Take Author';
const SERIES = 'Standalones';
const TITLE = 'Repair Commit Story';
const MANUSCRIPT_ID = 'm_qa_repair_take_commit';

const CHANGED = 'the chapter changed while this ran; retry';
const DISPLACED = 'Repair was displaced by another job for this chapter.';
const NO_AUDIO = 'Chapter has no rendered audio to repair — generate it first.';
const RE_RENDER = 'Chapter segments metadata is missing or unreadable — re-render the chapter.';
const IN_USE =
  "the chapter's audio file is in use (an export or clip may be running); the render was not saved";
const DETAILS_PENDING =
  'the new take was saved, but its details could not be recorded; they will be repaired';

/* Fault injection, pass-through unless a test arms it. */
const faults = vi.hoisted(() => ({
  /* Called before every `renameWithRetry`; a returned error is thrown instead. */
  rename: null as null | ((from: string, to: string) => Error | undefined),
  /* Thrown by `updateStateAtDir` while a take journal sits at `installed`. */
  stamp: null as null | Error,
}));
/* Every call of the two live sidecar writers, tagged with whether the commit had
   already returned. */
const sidecar = vi.hoisted(() => ({
  committed: false,
  writes: [] as Array<{ writer: 'embeddings' | 'verdicts'; afterCommit: boolean }>,
}));
/* Which way the mocked ECAPA vector points: along the centroid, or across it. */
const embed = vi.hoisted(() => ({ matches: true }));
/* Run inside the next calls of the base-read span's `ensureTakeIdentity`. */
let identityImpl: null | (() => void) = null;
/* null -> the real commit. */
let commitImpl: ((real: CommitTake, ...args: Parameters<CommitTake>) => ReturnType<CommitTake>) | null =
  null;
let commitCalls: Array<Parameters<CommitTake>> = [];
/* The live sidecars' bytes as the commit left them. */
let sidecarsAtCommit: { embeddings: string | null; verdicts: string | null } | null = null;
/* Runs once the repair has staged its take and before it commits. */
let betweenReadAndCommit: null | (() => Promise<void> | void) = null;

/* Every score pass the route asks for, and what held at that moment. The route's own
   import of `triggerScoring` is replaced; the rest of generation.js is the real module. */
type ScoringRequest = {
  trigger: Parameters<typeof import('./generation.js').triggerScoring>[0];
  spliceRegistered: boolean;
  /* False when book-op could not be taken: the request was made inside a span. */
  bookOpFree: Promise<boolean>;
};
const scoring = vi.hoisted(() => ({
  requests: [] as unknown[],
  record: (_trigger: unknown): void => {},
}));
vi.mock('./generation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./generation.js')>()),
  triggerScoring: async (trigger: unknown) => scoring.record(trigger),
}));
const scoringRequests = () => scoring.requests as ScoringRequest[];

vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ChapterTake>();
  return {
    ...actual,
    commitTake: async (...args: Parameters<CommitTake>) => {
      commitCalls.push(args);
      const result = await (commitImpl
        ? commitImpl(actual.commitTake, ...args)
        : actual.commitTake(...args));
      if (result.outcome === 'committed') {
        sidecar.committed = true;
        sidecarsAtCommit = readLiveSidecars();
      }
      return result;
    },
    ensureTakeIdentity: async (...args: Parameters<typeof actual.ensureTakeIdentity>) => {
      identityImpl?.();
      return actual.ensureTakeIdentity(...args);
    },
  };
});
vi.mock('../audio/render-integrity/embeddings-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EmbeddingsIo>();
  return {
    ...actual,
    writeEmbeddings: async (...args: Parameters<typeof actual.writeEmbeddings>) => {
      sidecar.writes.push({ writer: 'embeddings', afterCommit: sidecar.committed });
      return actual.writeEmbeddings(...args);
    },
  };
});
vi.mock('../audio/render-integrity/verdicts-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof VerdictsIo>();
  return {
    ...actual,
    writeVerdicts: async (...args: Parameters<typeof actual.writeVerdicts>) => {
      sidecar.writes.push({ writer: 'verdicts', afterCommit: sidecar.committed });
      return actual.writeVerdicts(...args);
    },
  };
});
vi.mock('../audio/finalize-chapter-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../audio/finalize-chapter-write.js')>();
  return {
    ...actual,
    prepareChapterAudio: async (...args: Parameters<typeof actual.prepareChapterAudio>) => {
      const prepared = await actual.prepareChapterAudio(...args);
      const hook = betweenReadAndCommit;
      betweenReadAndCommit = null;
      await hook?.();
      return prepared;
    },
  };
});
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      const error = faults.rename?.(from, to);
      if (error) throw error;
      return actual.renameWithRetry(from, to);
    },
  };
});
vi.mock('../workspace/book-state-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-state-update.js')>();
  const fs = await import('node:fs');
  const path = await import('node:path');
  const installed = (bookDir: string): boolean => {
    const audio = path.join(bookDir, 'audio');
    return fs
      .readdirSync(audio)
      .filter((n) => n.includes('.take-journal.') && !n.includes('.tmp-'))
      .some(
        (n) =>
          (JSON.parse(fs.readFileSync(path.join(audio, n), 'utf8')) as { phase: string }).phase ===
          'installed',
      );
  };
  return {
    ...actual,
    updateStateAtDir: async (...args: Parameters<typeof actual.updateStateAtDir>) => {
      if (faults.stamp && installed(args[0])) throw faults.stamp;
      return actual.updateStateAtDir(...args);
    },
  };
});
vi.mock('../tts/embed-client.js', () => ({
  /* Axis 0 is the centroid's own direction; axis 1 is orthogonal to it. */
  embedSegment: async () => axis(embed.matches ? 0 : 1),
}));
vi.mock('../store/analysis-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/analysis-cache.js')>()),
  loadAnalysisCache: async () => ({
    chapters: {
      1: [
        { id: 1, chapterId: 1, characterId: 'amy', text: 'Amy says a line.' },
        { id: 2, chapterId: 1, characterId: 'castor', text: 'Yes.' },
        { id: 3, chapterId: 1, characterId: 'castor', text: 'No.' },
      ],
    },
  }),
}));
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/synthesise-chapter.js')>()),
  /* A healthy half-second take with the embed pass's own row on axis 2. */
  synthesiseChapter: async ({ sentences }: { sentences: Array<{ id: number; characterId: string }> }) => ({
    pcm: tone(0.5, 12000),
    sampleRate: SR,
    segments: [],
    durationSec: 0.5,
    embeddings: sentences.map((s) => ({
      characterId: s.characterId,
      sentenceIds: [s.id],
      vec: axis(2),
    })),
  }),
}));

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let statePath: string;
let app: Express;
let bookId: string;
let mp3Bytes: Buffer;
let take: typeof ChapterTake;
let lock: typeof BookOpLock;
let takeCommit: typeof import('./take-commit.js');
let coordination: typeof import('./chapter-job-coordination.js');
let fileLock: typeof import('../workspace/file-lock.js');
let embeddingsIo: typeof EmbeddingsIo;
let verdictsIo: typeof VerdictsIo;

function tone(durationSec: number, amp: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

function axis(i: number): Float32Array {
  const v = new Float32Array(192);
  v[i] = 1;
  return v;
}

/** The axis an embedding row points along. */
const axisOf = (row: EmbeddingRow): number => row.vec.findIndex((x) => x > 0.5);

const segmentsFile = (extra: Record<string, unknown> = {}) => ({
  bookId,
  chapterId: 1,
  chapterTitle: 'Chapter 1',
  durationSec: 3.0,
  sampleRate: SR,
  modelKey: 'kokoro-v1',
  synthesizedAt: '2026-06-01T00:00:00.000Z',
  segments: [
    { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
    { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1.0, endSec: 2.0 },
    { groupIndex: 2, characterId: 'castor', sentenceIds: [3], startSec: 2.0, endSec: 3.0 },
  ],
  ...extra,
});

const verdictRow = (
  characterId: string,
  sentenceId: number,
  extra: Partial<VerdictRow> = {},
): VerdictRow => ({
  characterId,
  sentenceIds: [sentenceId],
  verdict: 'voice-match',
  cosine: 0.9,
  severity: null,
  fixable: false,
  expectedEngine: 'kokoro',
  renderedEngine: 'kokoro',
  referenceKind: 'in-book',
  windowed: false,
  ...extra,
});

/* The live take's sidecars: sentence 1 is never re-recorded, sentence 2 is an
   acoustic (voice-mismatch) candidate, sentence 3 is silent (a signal one). */
const liveVerdicts = (): VerdictRow[] => [
  verdictRow('amy', 1),
  verdictRow('castor', 2, {
    verdict: 'voice-mismatch',
    cosine: 0.3,
    severity: 'severe',
    fixable: true,
  }),
  verdictRow('castor', 3, { cosine: 0.8 }),
];
const liveEmbeddings = (): EmbeddingRow[] => [
  { characterId: 'amy', sentenceIds: [1], vec: axis(10) },
  { characterId: 'castor', sentenceIds: [2], vec: axis(11) },
  { characterId: 'castor', sentenceIds: [3], vec: axis(12) },
];

function readLiveSidecars(): { embeddings: string | null; verdicts: string | null } {
  const read = (name: string) => {
    const path = join(audioRoot, name);
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  };
  return {
    embeddings: read(`${SLUG}.embeddings.json`),
    verdicts: read(`${SLUG}.render-integrity.json`),
  };
}

beforeAll(async () => {
  process.env.SEG_SPK_AUTO_REPAIR = '1';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'qa-repair-take-commit-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  /* #2083 — sequential awaits, never Promise.all, beside async vi.mock factories. */
  const { chapterQaRepairRouter } = await import('./chapter-qa-repair.js');
  takeCommit = await import('./take-commit.js');
  coordination = await import('./chapter-job-coordination.js');
  const paths = await import('../workspace/paths.js');
  const mp3 = await import('../tts/mp3.js');
  take = await import('../workspace/chapter-take.js');
  lock = await import('../workspace/book-op-lock.js');
  fileLock = await import('../workspace/file-lock.js');
  embeddingsIo = await import('../audio/render-integrity/embeddings-io.js');
  verdictsIo = await import('../audio/render-integrity/verdicts-io.js');

  bookId = paths.makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  statePath = join(bookDir, '.audiobook', 'state.json');
  mkdirSync(audioRoot, { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [
        { id: 'amy', name: 'Amy', gender: 'female', attributes: [] },
        { id: 'castor', name: 'Castor', gender: 'female', attributes: [] },
      ],
    }),
  );
  mp3Bytes = await mp3.encodePcmToAudio(
    Buffer.concat([tone(1, 12000), tone(1, 12000), Buffer.alloc(SR * 2)]),
    SR,
    { format: 'mp3', quality: 2 },
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', chapterQaRepairRouter);
}, 120_000); // a cold import of the route graph on a loaded box

afterAll(() => {
  delete process.env.SEG_SPK_AUTO_REPAIR;
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 3 });
});

/* A fresh chapter for every test: one live take with NO take id, as a book
   imported after boot has, scored and embedded. */
beforeEach(async () => {
  faults.rename = null;
  faults.stamp = null;
  identityImpl = null;
  commitImpl = null;
  commitCalls = [];
  sidecarsAtCommit = null;
  betweenReadAndCommit = null;
  embed.matches = true;
  delete process.env.CHAPTER_NO_PROGRESS_MS;
  scoring.requests.length = 0;
  scoring.record = (trigger) => {
    const request = trigger as ScoringRequest['trigger'];
    scoring.requests.push({
      trigger: request,
      spliceRegistered: coordination._hasInFlightSplice(bookId, 1),
      bookOpFree: lock
        .withBookOp(bookId, async () => true, { timeoutMs: 500 })
        .then((r) => r === true)
        .catch(() => false),
    } satisfies ScoringRequest);
  };
  for (const f of readdirSync(audioRoot)) rmSync(join(audioRoot, f), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(bookDir, '.audiobook', 'revisions.json'), { force: true });
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:03' }],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }),
  );
  writeFileSync(join(audioRoot, `${SLUG}.mp3`), mp3Bytes);
  writeFileSync(join(audioRoot, `${SLUG}.segments.json`), JSON.stringify(segmentsFile()));
  writeFileSync(
    join(audioRoot, 'render-integrity.centroids.json'),
    JSON.stringify({
      castor: {
        characterId: 'castor',
        centroid: Array.from(axis(0)),
        cleanMean: 0.7,
        pSevere: 0.45,
        pBand: 0.6,
        referenceKind: 'in-book',
        inBookModelKey: 'kokoro-v1',
      },
    }),
  );
  await verdictsIo.writeVerdicts(join(audioRoot, `${SLUG}.render-integrity.json`), liveVerdicts());
  await embeddingsIo.writeEmbeddings(
    join(audioRoot, `${SLUG}.embeddings.json`),
    liveEmbeddings(),
    embeddingsIo.EMBEDDINGS_VERSION,
  );
  sidecar.committed = false;
  sidecar.writes = [];
  takeCommit.__setCommitRetrySleepForTests(async () => {});
});

afterEach(() => {
  takeCommit.__setCommitRetrySleepForTests(null);
});

type Frame = Record<string, unknown>;

const parseSse = (body: string): Frame[] =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice('data: '.length)) as Frame);

async function repair(body: Record<string, unknown> = {}): Promise<Frame[]> {
  const res = await request(app)
    .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/audio-qa-repair`)
    .send({ dryRun: false, modelKey: 'kokoro-v1', ...body });
  return parseSse(res.text);
}

const failed = (frames: Frame[]): Frame | undefined => frames.find((f) => f.type === 'chapter_failed');
const completed = (frames: Frame[]): Frame | undefined =>
  frames.find((f) => f.type === 'qa_repair_complete');
const files = () => readdirSync(audioRoot).sort();
const stagedParts = () => files().filter((f) => f.includes('.next-'));
const protocolLeftovers = () => files().filter((f) => /\.(next|discard)-|take-journal|\.tmp-/.test(f));
const readSegments = (name: string): { takeId?: string } =>
  JSON.parse(readFileSync(join(audioRoot, name), 'utf8'));
const liveTakeId = () => readSegments(`${SLUG}.segments.json`).takeId;
const previousTakeId = () => readSegments(`${SLUG}.previous.segments.json`).takeId;
const verdictsNow = () => verdictsIo.readVerdicts(join(audioRoot, `${SLUG}.render-integrity.json`));
const embeddingsNow = () => embeddingsIo.readEmbeddings(join(audioRoot, `${SLUG}.embeddings.json`));

const inSpan = <T>(fn: (book: BookOpLock.BookHandle) => Promise<T>) =>
  lock.withBookOp(bookId, fn, { backfill: false, hintDir: bookDir });

/* Another writer's full render of the chapter, committed through the module. */
async function renderTake(): Promise<string> {
  const { signal } = new AbortController();
  const staged = await take.prepareTake(
    { bookDir },
    {
      slug: SLUG,
      ext: 'mp3',
      audio: mp3Bytes,
      segments: segmentsFile({ synthesizedAt: new Date().toISOString() }),
    },
    signal,
  );
  const result = await inSpan((book) =>
    take.commitTake(book, staged, { base: undefined, startTakeId: null, signal }),
  );
  if (result === lock.BOOK_GONE || result.outcome !== 'committed') throw new Error('render failed');
  commitCalls = [];
  return result.newTakeId;
}

/* An entry with no stamps is `acceptTake`'s B row: the previous take is discarded. */
const accept = () =>
  inSpan((book) =>
    take.acceptTake(
      book,
      SLUG,
      { id: 'r-accept', chapterId: 1, characterId: 'narrator', playable: true, hasPreviousAudio: true, segments: [] },
      { revisionId: 'r-accept', selection: {} },
    ),
  );
const reject = () => inSpan((book) => take.restoreTake(book, SLUG, { promotion: false }));

/* Take A is live with an id, as after any earlier module entry point. */
async function seedTakeA(): Promise<string> {
  await inSpan((book) => take.ensureTakeIdentity(book, SLUG));
  return liveTakeId()!;
}

const ABS = 'C:/Users/secret/books/x/chapter-one.mp3';
const fsError = (code: string, path = ABS) =>
  Object.assign(new Error(`${code}: injected, open '${path}'`), { code, syscall: 'open', path });

/* No frame may carry the workspace path or an injected error's own words. */
function expectPathFree(reason: unknown) {
  const text = String(reason);
  expect(text).not.toContain(workspaceRoot);
  expect(text).not.toContain(ABS);
  expect(text).not.toMatch(/secret|injected|[A-Za-z]:[\\/]/);
}

describe("a QA repair's embeddings and verdict patches are staged inputs (#4320, OD4)", () => {
  it('patches the live row it names, carries the untouched rows and drops an unpatched re-recorded row', async () => {
    const frames = await repair();

    expect(completed(frames)?.repaired, JSON.stringify(frames)).toEqual([1, 2]);
    const rows = await verdictsNow();
    expect(rows?.map((r) => r.sentenceIds[0]).sort()).toEqual([1, 2]);
    expect(rows?.find((r) => r.sentenceIds[0] === 1)).toEqual(liveVerdicts()[0]);
    /* The live row, kept and patched from the accepted take's own vector. A
       half-second line is under the scorer's duration floor, so the new verdict
       is inconclusive. */
    expect(rows?.find((r) => r.sentenceIds[0] === 2)).toEqual({
      ...liveVerdicts()[1],
      cosine: 1,
      verdict: 'inconclusive',
      severity: 'inconclusive',
      fixable: false,
    });
  });

  it("commits the fresh embedding rows: Edit 6b's for the acoustic take, the embed pass's for the other", async () => {
    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    const rows = (await embeddingsNow())?.rows ?? [];
    expect(
      rows.map((r) => [r.characterId, r.sentenceIds[0], axisOf(r)]).sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      ['amy', 1, 10],
      ['castor', 2, 0],
      ['castor', 3, 2],
    ]);
  });

  it('hands the commit the patches with the staged set', async () => {
    await repair();

    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0][1].verdictPatches).toEqual([
      {
        sentenceIds: [2],
        cosine: 1,
        verdict: 'inconclusive',
        severity: 'inconclusive',
        fixable: false,
      },
    ]);
  });

  it('writes neither the live embeddings nor the live verdicts after the commit', async () => {
    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(sidecar.committed).toBe(true);
    expect(sidecar.writes.filter((w) => w.afterCommit)).toEqual([]);
    expect(sidecarsAtCommit).not.toBeNull();
    expect(readLiveSidecars()).toEqual(sidecarsAtCommit);
  });

  it('drops the row of an acoustic take that was not accepted', async () => {
    embed.matches = false;

    const frames = await repair();

    expect(completed(frames)?.stillSuspect, JSON.stringify(frames)).toEqual([1]);
    expect(commitCalls[0][1].verdictPatches ?? []).toEqual([]);
    expect((await verdictsNow())?.map((r) => r.sentenceIds[0])).toEqual([1]);
  });

  it('a dry run commits nothing and leaves the sidecars alone', async () => {
    const before = readLiveSidecars();

    const frames = await repair({ dryRun: true });

    expect(completed(frames)?.dryRun, JSON.stringify(frames)).toBe(true);
    expect(commitCalls).toEqual([]);
    expect(sidecar.writes).toEqual([]);
    expect(readLiveSidecars().verdicts).toBe(before.verdicts);
    expect(protocolLeftovers()).toEqual([]);
  });
});

describe('a QA repair commits against the take it read (#4320, D1)', () => {
  it('passes the live take id as the base of its commit', async () => {
    const a = await seedTakeA();

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0][2].base).toBe(a);
    expect(commitCalls[0][2].review).toBeNull();
    expect(previousTakeId()).toBe(a);
    expect(liveTakeId()).toBe(commitCalls[0][1].takeId);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('positive control: a repair prepared after an Accept commits', async () => {
    await seedTakeA();
    const b = await renderTake();
    await accept();

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls[0][2].base).toBe(b);
    expect(previousTakeId()).toBe(b);
  });

  it('an Accept between the base read and the commit leaves the base live, so the repair commits', async () => {
    await seedTakeA();
    const b = await renderTake();
    betweenReadAndCommit = async () => {
      await accept();
    };

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(previousTakeId()).toBe(b);
  });

  it('ABA: render B then reject, and a repair prepared against A commits onto A', async () => {
    const a = await seedTakeA();
    await renderTake();
    await reject();
    expect(liveTakeId()).toBe(a);

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls[0][2].base).toBe(a);
    expect(previousTakeId()).toBe(a);
  });

  it('ABA: a repair prepared against B is refused once a reject restores A, and leaves nothing staged', async () => {
    const a = await seedTakeA();
    const b = await renderTake();
    betweenReadAndCommit = async () => {
      await reject();
    };

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeUndefined();
    expect(failed(frames)?.errorReason).toBe(CHANGED);
    expect(commitCalls[0][2].base).toBe(b);
    expect(liveTakeId()).toBe(a);
    expect(stagedParts()).toEqual([]);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('refuses with the CAS sentence when a render committed meanwhile, keeping that render live', async () => {
    const a = await seedTakeA();
    let b = '';
    betweenReadAndCommit = async () => {
      b = await renderTake();
    };

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(CHANGED);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(b);
    expect(previousTakeId()).toBe(a);
    expect(sidecar.writes).toEqual([]);
    expect(stagedParts()).toEqual([]);
  });

  it('refuses a commit after an abort, leaving the live take and nothing staged', async () => {
    const a = await seedTakeA();
    betweenReadAndCommit = () => {
      coordination.abortInFlightSplice(bookId, 1);
    };

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(DISPLACED);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(a);
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
    expect(protocolLeftovers()).toEqual([]);
  });
});

describe('hasPreviousAudio comes from the commit (#4320, N6)', () => {
  it('is true when the replaced take became the previous one', async () => {
    const frames = await repair();

    expect(completed(frames)?.hasPreviousAudio).toBe(true);
  });

  /* Step 0 quarantines the orphan sidecars of a chapter whose live audio is gone (spec
     §6.1 step 6), so a partial writer's base take is no longer live: it fails as
     changed, and no take or previous file results. */
  it('fails as changed, with no previous take, when the live audio vanished before the commit', async () => {
    betweenReadAndCommit = () => rmSync(join(audioRoot, `${SLUG}.mp3`));

    const frames = await repair();

    expect(completed(frames)).toBeUndefined();
    expect(frames.at(-1)).toMatchObject({
      type: 'chapter_failed',
      errorReason: 'the chapter changed while this ran; retry',
    });
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
  });
});

describe("a QA repair's base-read span (#4320, R7-5, R8-2)", () => {
  it('mints ids for an id-less book and commits against the minted one', async () => {
    expect(liveTakeId()).toBeUndefined();
    let atPrepare: string | undefined;
    betweenReadAndCommit = () => {
      atPrepare = liveTakeId();
    };

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(atPrepare).toMatch(/^[a-z2-7]{16}$/);
    expect(commitCalls[0][2].base).toBe(atPrepare);
  });

  it.each([
    ['EBUSY', 'FS_FAILURE_REQUEST_ERROR'],
    ['EACCES', 'FS_PERMANENT_FAILURE_REQUEST_ERROR'],
    ['ENOSPC', 'FS_PERMANENT_FAILURE_REQUEST_ERROR'],
  ] as const)('ends with a path-free frame when it throws %s', async (code, sentence) => {
    identityImpl = () => {
      throw fsError(code, join(audioRoot, `${SLUG}.segments.json`));
    };

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(fileLock[sentence]);
    expectPathFree(failed(frames)?.errorReason);
    expect(failed(frames)).not.toHaveProperty('code');
    expect(frames.some((f) => f.type === 'qa_scan')).toBe(false);
    expect(commitCalls).toEqual([]);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('answers take_repair_pending, with its fixed sentence, for a journal stuck on a move step', async () => {
    identityImpl = () => {
      throw new take.TakeMoveStepError(SLUG, fsError('EPERM'));
    };

    const frames = await repair();

    expect(failed(frames)).toMatchObject({
      errorReason: take.TAKE_REPAIR_PENDING_ERROR,
      code: 'take_repair_pending',
    });
    expectPathFree(failed(frames)?.errorReason);
    expect(commitCalls).toEqual([]);
  });

  it('refuses a live take with no segments as needing a re-render', async () => {
    rmSync(join(audioRoot, `${SLUG}.segments.json`));

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(RE_RENDER);
  });

  it('refuses a chapter with no audio', async () => {
    rmSync(join(audioRoot, `${SLUG}.mp3`));

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(NO_AUDIO);
  });
});

describe('a QA repair commit that cannot run yet, or fails (#4320, D2, D4)', () => {
  const holdLiveAudio = (times = Number.POSITIVE_INFINITY) => {
    let left = times;
    faults.rename = (from, to) => {
      if (left <= 0 || !from.endsWith(`${SLUG}.mp3`) || !to.endsWith(`${SLUG}.previous.mp3`)) {
        return undefined;
      }
      left -= 1;
      return fsError('EBUSY', from);
    };
  };

  it('retries a held file between spans over the same staged set, patches included', async () => {
    holdLiveAudio(2);

    const frames = await repair();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls).toHaveLength(3);
    expect(new Set(commitCalls.map((c) => c[1].takeId)).size).toBe(1);
    expect((await verdictsNow())?.find((r) => r.sentenceIds[0] === 2)?.cosine).toBe(1);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('gives up on a file that stays held, with the in-use sentence, and removes the staged set', async () => {
    const a = await seedTakeA();
    process.env.CHAPTER_NO_PROGRESS_MS = '40';
    holdLiveAudio();
    takeCommit.__setCommitRetrySleepForTests(
      () => new Promise<void>((resolve) => setTimeout(resolve, 15)),
    );

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(IN_USE);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(a);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('answers take_repair_pending when the commit is blocked on a move step', async () => {
    commitImpl = async () => ({ outcome: 'repair-pending' });

    const frames = await repair();

    expect(failed(frames)).toMatchObject({
      errorReason: take.TAKE_REPAIR_PENDING_ERROR,
      code: 'take_repair_pending',
    });
  });

  it('answers the fixed sentence when the commit meets conflicting recovery records', async () => {
    commitImpl = async () => {
      throw new take.TakeJournalConflictError(SLUG, 2);
    };

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(take.TAKE_JOURNAL_CONFLICT_ERROR);
  });

  it('says the take was saved when a step after the install fails', async () => {
    const a = await seedTakeA();
    faults.stamp = fsError('EBUSY', join(bookDir, '.audiobook', 'state.json'));

    const frames = await repair();

    expect(failed(frames)).toMatchObject({
      errorReason: DETAILS_PENDING,
      code: 'take_details_pending',
      /* #5034 — a QA repair never asks for a review, so it owes no A/B entry and names none. */
      reviewOutcome: 'none',
    });
    expect(failed(frames)).not.toHaveProperty('revisionId');
    expectPathFree(failed(frames)?.errorReason);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(commitCalls[0][1].takeId);
    expect(previousTakeId()).toBe(a);
  });
});

describe('a QA repair asks for a partial score pass from its exit path (#4320, E5, E7)', () => {
  it("asks once for a committed repair, with the request's key, deregistered and outside any span", async () => {
    const frames = await repair({ modelKey: 'qwen3-tts-0.6b' });

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    await vi.waitFor(() => expect(scoringRequests()).toHaveLength(1));
    const [asked] = scoringRequests();
    expect(asked.trigger).toMatchObject({
      source: 'partial',
      bookId,
      bookDir,
      runModelKey: 'qwen3-tts-0.6b',
      justFinalizedSlugs: [SLUG],
      chapters: [expect.objectContaining({ id: 1, slug: SLUG })],
    });
    expect(asked.trigger).not.toHaveProperty('keep');
    expect(asked.spliceRegistered).toBe(false);
    await expect(asked.bookOpFree).resolves.toBe(true);
  });

  it("asks with the chapter's own render key when the request names none", async () => {
    const frames = await repair({ modelKey: undefined });

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    await vi.waitFor(() => expect(scoringRequests()).toHaveLength(1));
    expect(scoringRequests()[0].trigger.runModelKey).toBe('kokoro-v1');
  });

  it('asks for a take that committed although a later step failed', async () => {
    faults.stamp = fsError('EBUSY', join(bookDir, '.audiobook', 'state.json'));

    const frames = await repair();

    expect(failed(frames)?.code).toBe('take_details_pending');
    await vi.waitFor(() => expect(scoringRequests()).toHaveLength(1));
    expect(scoringRequests()[0]).toMatchObject({
      trigger: { source: 'partial', justFinalizedSlugs: [SLUG] },
      spliceRegistered: false,
    });
  });

  it('asks for nothing after a dry run', async () => {
    const frames = await repair({ dryRun: true });

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(scoringRequests()).toEqual([]);
  });

  it('asks for nothing when no take was committed', async () => {
    await seedTakeA();
    betweenReadAndCommit = async () => {
      await renderTake();
    };

    const frames = await repair();

    expect(failed(frames)?.errorReason).toBe(CHANGED);
    expect(scoringRequests()).toEqual([]);
  });
});
