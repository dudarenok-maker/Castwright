/* #4320 step 11 (spec 2026-11-13-chapter-take-lifecycle-design.md §4.1 "Where a
 * full render reads startTakeId", §5.A OD2, R3-1, R5-4, R8-2, E10, E12, E14) —
 * what a render does at the start of each chapter, before any synthesis:
 *   1. it aborts an in-flight splice or QA repair of THAT chapter;
 *   2. in one short book-op span it replays the chapter's journals, mints the
 *      live take's id and reads it as the commit's `startTakeId`;
 *   3. a journal stuck on a move step fails the chapter `take_repair_pending`;
 *      a supersedable one is logged and the chapter proceeds; any other record
 *      step gets three attempts;
 *   4. a failed id mint never stops the render.
 *
 * Same fetch+SSE socket harness as generation.commit-retry.test.ts. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import type * as ChapterTake from '../workspace/chapter-take.js';
import type * as BookOpLock from '../workspace/book-op-lock.js';

type CommitTake = typeof ChapterTake.commitTake;

const SR = 24_000;

/* Fault injection, pass-through unless a test arms it.
   - `rename`: called before every `renameWithRetry`; a returned error is thrown
     in its place.
   - `stamp`: thrown by `updateStateAtDir` while a take journal sits at
     `installed` (step 7's stamp and its replay).
   - `writeJson`: as `rename`, for `writeJsonAtomic`.
   - `listing`: thrown by the next `listings` calls of `listTakeJournals` made
     from outside the take module. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
  stamp: null as null | Error,
  writeJson: null as null | ((path: string) => Error | undefined),
  listing: null as null | Error,
  listings: 0,
}));

let commitCalls: Array<Parameters<CommitTake>> = [];
/* What the next `backfill: false` span answers in place of running. */
let nextSpan: null | 'timeout' | 'book-gone' = null;
/* How many `backfill: false` spans a 'timeout' answer covers (each acquisition). */
let timeoutsLeft = 1;
/* The chapter ids synthesis was asked for, in order. */
let synthCalls: number[] = [];
let synthImpl: (chapterId: number) => Promise<unknown>;
/* Calls made from outside the take module: the slugs `ensureTakeIdentity` was
   asked for, the `commitScoring` calls, and the scoring passes. */
let identityCalls: string[] = [];
let markerCalls: unknown[] = [];
let scoreCalls = 0;

vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ChapterTake>();
  return {
    ...actual,
    commitTake: (...args: Parameters<CommitTake>) => {
      commitCalls.push(args);
      return actual.commitTake(...args);
    },
    ensureTakeIdentity: (...args: Parameters<typeof actual.ensureTakeIdentity>) => {
      identityCalls.push(args[1]);
      return actual.ensureTakeIdentity(...args);
    },
    commitScoring: (...args: Parameters<typeof actual.commitScoring>) => {
      markerCalls.push(args[1]);
      return actual.commitScoring(...args);
    },
    listTakeJournals: (...args: Parameters<typeof actual.listTakeJournals>) => {
      if (faults.listing && faults.listings > 0) {
        faults.listings -= 1;
        return Promise.reject(faults.listing);
      }
      return actual.listTakeJournals(...args);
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
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...actual,
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      const error = faults.writeJson?.(String(args[0]));
      if (error) throw error;
      return actual.writeJsonAtomic(...args);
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
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BookOpLock>();
  return {
    ...actual,
    withBookOp: (...args: Parameters<typeof actual.withBookOp>) => {
      if (nextSpan && args[2]?.backfill === false) {
        const answer = nextSpan;
        if (answer !== 'timeout' || --timeoutsLeft <= 0) nextSpan = null;
        if (answer === 'book-gone') return Promise.resolve(actual.BOOK_GONE);
        return Promise.reject(
          Object.assign(new Error('This book is busy with another change. Try again.'), {
            code: 'ELOCKACQUIRETIMEOUT',
          }),
        );
      }
      return actual.withBookOp(...args);
    },
    /* `withBookOpRetry` calls the real `withBookOp` inside the module, so it
       needs its own door. An armed answer is a PRE-ENTRY one: `fn` never runs,
       and a timeout is retried up to the real attempt count (3), as the real
       one does (its loop is pinned in book-op-retry.test.ts). */
    withBookOpRetry: async (...args: Parameters<typeof actual.withBookOpRetry>) => {
      if (args[2]?.backfill !== false) return actual.withBookOpRetry(...args);
      for (let attempt = 1; nextSpan; attempt++) {
        const answer = nextSpan;
        if (answer !== 'timeout' || --timeoutsLeft <= 0) nextSpan = null;
        if (answer === 'book-gone') return actual.BOOK_GONE;
        if (attempt >= 3) {
          throw Object.assign(new Error('This book is busy with another change. Try again.'), {
            code: 'ELOCKACQUIRETIMEOUT',
          });
        }
      }
      return actual.withBookOpRetry(...args);
    },
  };
});
vi.mock('../audio/render-integrity/aggregate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../audio/render-integrity/aggregate.js')>()),
  scoreBook: async () => {
    scoreCalls += 1;
    return { usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 };
  },
}));
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return {
    ...actual,
    synthesiseChapter: (input: { sentences: Array<{ chapterId: number }> }) => {
      const chapterId = input.sentences[0].chapterId;
      synthCalls.push(chapterId);
      return synthImpl(chapterId);
    },
  };
});
vi.mock('../tts/ensure-sidecar-loaded.js', () => ({
  ensureSidecarEngineReady: async () => {},
  reconcileResidentQwenTiers: async () => undefined,
  SIDECAR_ENGINES: new Set(),
}));
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: () => ({ synthesize: vi.fn() }) };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Chapter Start Test';
const MANUSCRIPT_ID = 'm_chapter_start_test';
const CHAPTERS = [1, 2, 3];
const slugOf = (id: number) => `chapter-${id}`;

let bookDir: string;
let audioRoot: string;
let app: Express;
let server: import('node:http').Server;
let baseUrl: string;
let bookId: string;
let statePath: string;

function tone(sec: number): Buffer {
  const n = Math.round(sec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

function okResult() {
  return {
    pcm: tone(1),
    sampleRate: SR,
    durationSec: 1,
    segments: [
      { groupIndex: 0, characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 },
    ],
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* #5989 — env + module graph load at file level: importing the real generation router is seconds of
   transforms (~5x under CPU load) that blew beforeAll's hook budget; collection has no hook timeout. */
const workspaceRoot = await mkdtemp(join(tmpdir(), 'chapter-start-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';

/* #2083 — sequential awaits, never Promise.all, beside async vi.mock factories. */
const generation = await import('./generation.js');
const splices = await import('./chapter-job-coordination.js');
const paths = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const take: typeof ChapterTake = await import('../workspace/chapter-take.js');

beforeAll(async () => {
  bookId = paths.makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  statePath = join(bookDir, '.audiobook', 'state.json');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audioRoot, { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({ characters: [{ id: 'narrator', name: 'Narrator', voiceId: 'af_alloy' }] }),
  );
  await cacheModule.saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: Object.fromEntries(
      CHAPTERS.map((id) => [
        id,
        [{ id: 1, chapterId: id, characterId: 'narrator', text: `Hello ${id}.` }],
      ]),
    ),
  });

  app = express();
  app.use(express.json());
  app.use('/api/books', generation.generationRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}, 120_000); // a cold import of the route graph on a loaded box

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3 });
});

function clearFaults(): void {
  faults.rename = null;
  faults.stamp = null;
  faults.writeJson = null;
  faults.listing = null;
  faults.listings = 0;
}

beforeEach(() => {
  clearFaults();
  commitCalls = [];
  nextSpan = null;
  timeoutsLeft = 1;
  synthCalls = [];
  identityCalls = [];
  markerCalls = [];
  scoreCalls = 0;
  synthImpl = async () => okResult();
  vi.restoreAllMocks();
  delete process.env.CHAPTER_NO_PROGRESS_MS;
  for (const f of readdirSync(audioRoot)) rmSync(join(audioRoot, f), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(bookDir, '.audiobook', 'revisions.json'), { force: true });
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      author: AUTHOR,
      title: TITLE,
      series: SERIES,
      updatedAt: '2026-06-02T00:00:00.000Z',
      schema: 1,
      language: 'en',
      chapters: CHAPTERS.map((id) => ({ id, title: `Chapter ${id}`, slug: slugOf(id) })),
    }),
  );
});

afterEach(() => {
  generation.__setCommitRetrySleepForTests(null);
});

/* Replace the between-span wait: record each delay asked for. */
function recordSleeps(during?: (ms: number) => unknown): number[] {
  const asked: number[] = [];
  generation.__setCommitRetrySleepForTests(async (ms) => {
    asked.push(ms);
    await during?.(ms);
    await sleep(5);
  });
  return asked;
}

async function render(...chapterIds: number[]): Promise<string> {
  const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey: 'gemini-2.5-flash', chapterIds, force: true }),
  });
  return res.text();
}

type Tick = Record<string, unknown>;
const ticks = (body: string): Tick[] =>
  body
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Tick);
const chaptersWith = (body: string, type: string): unknown[] =>
  ticks(body)
    .filter((t) => t.type === type)
    .map((t) => t.chapterId);
const failedTick = (body: string): Tick | undefined =>
  ticks(body).find((t) => t.type === 'chapter_failed');

type Segments = { takeId?: string; synthesizedAt: string };
const segmentsPath = (id: number) => join(audioRoot, `${slugOf(id)}.segments.json`);
const readSegments = (path: string): Segments => JSON.parse(readFileSync(path, 'utf8')) as Segments;
const liveSegments = (id: number) => readSegments(segmentsPath(id));
const previousSegments = (id: number) =>
  readSegments(join(audioRoot, `${slugOf(id)}.previous.segments.json`));
const persistedChapter = (id: number): Record<string, unknown> =>
  JSON.parse(readFileSync(statePath, 'utf8')).chapters.find((c: { id: number }) => c.id === id);
const journals = () =>
  readdirSync(audioRoot).filter((n) => n.includes('.take-journal.') && !n.includes('.tmp-'));

const fsError = (code: string, path: string) =>
  Object.assign(new Error(`${code}: injected, rename '${path}'`), { code, syscall: 'rename', path });

async function seedLiveTake(id: number): Promise<string> {
  expect(await render(id)).toContain('"type":"chapter_complete"');
  commitCalls = [];
  synthCalls = [];
  return liveSegments(id).takeId!;
}

/* A commit journal of chapter `id` left before `installed`: the install fails,
   and the rollback's move of the old audio back is held. The hold stays armed,
   so every replay of the journal fails on a move step. */
async function leaveMoveStuckJournal(id: number): Promise<void> {
  await seedLiveTake(id);
  faults.rename = (from, to) => {
    if (!to.endsWith(`${slugOf(id)}.mp3`)) return undefined;
    return from.includes('.next-') ? fsError('EIO', from) : fsError('EBUSY', from);
  };
  expect(await render(id)).toContain('"type":"chapter_failed"');
  expect(journals()).toHaveLength(1);
  commitCalls = [];
  synthCalls = [];
}

/* A commit journal of chapter `id` left at `installed`: its stamp fails. The
   fault stays armed. */
async function leaveInstalledJournal(id: number): Promise<void> {
  await seedLiveTake(id);
  faults.stamp = new Error('stamp exploded');
  expect(await render(id)).toContain('take_details_pending');
  expect(journals()).toHaveLength(1);
  commitCalls = [];
  synthCalls = [];
}

/* Synthesis that waits to be released, call by call. */
function gateSynthesis(): Array<{ chapterId: number; release: () => void }> {
  const held: Array<{ chapterId: number; release: () => void }> = [];
  synthImpl = (chapterId) =>
    new Promise((resolve) => held.push({ chapterId, release: () => resolve(okResult()) }));
  return held;
}

const waitForCalls = (held: unknown[], n: number) =>
  vi.waitFor(() => expect(held).toHaveLength(n), { timeout: 20_000, interval: 20 });

/* A `*` render (chapters 1 and 2) and a `::1` render of chapter 1, both started
   before either commits; the `*` one commits first. `atStart` runs while both
   are synthesising chapter 1. */
async function interleaveTwoRenders(atStart: () => void = () => {}): Promise<void> {
  const held = gateSynthesis();
  const all = render(1, 2);
  await waitForCalls(held, 1);
  const one = render(1);
  await waitForCalls(held, 2);
  atStart();
  held[0].release(); // `*` commits chapter 1 and starts chapter 2
  await waitForCalls(held, 3);
  held[1].release(); // `::1` commits chapter 1 over it
  expect(await one).toContain('"type":"chapter_complete"');
  held[2].release();
  expect(chaptersWith(await all, 'chapter_complete')).toEqual([1, 2]);
}

describe("a render's chapter-start span reads startTakeId (#4320, R3-1)", () => {
  it('keeps the pre-render take as previous when two renders of one chapter interleave', async () => {
    const original = await seedLiveTake(1);

    await interleaveTwoRenders();

    const chapterOne = commitCalls.filter((c) => c[1].slug === slugOf(1));
    expect(chapterOne.map((c) => c[2].startTakeId)).toEqual([original, original]);
    expect(previousSegments(1).takeId).toBe(original);
    expect(liveSegments(1).takeId).toBe(chapterOne[1][1].takeId);
    expect(journals()).toEqual([]);
  }, 60_000);

  it('mints the id of a legacy live take at chapter start, and the interleave keeps that take', async () => {
    await seedLiveTake(1);
    const { takeId: _gone, ...legacy } = liveSegments(1);
    writeFileSync(segmentsPath(1), JSON.stringify(legacy));
    let minted: string | undefined;

    await interleaveTwoRenders(() => {
      minted = liveSegments(1).takeId;
    });

    expect(take.isTakeId(minted)).toBe(true);
    const chapterOne = commitCalls.filter((c) => c[1].slug === slugOf(1));
    expect(chapterOne.map((c) => c[2].startTakeId)).toEqual([minted, minted]);
    expect(previousSegments(1)).toMatchObject({
      takeId: minted,
      synthesizedAt: legacy.synthesizedAt,
    });
  }, 60_000);

  it('commits with startTakeId null when there is no live take', async () => {
    expect(await render(1)).toContain('"type":"chapter_complete"');

    expect(commitCalls[0][2].startTakeId).toBeNull();
  }, 30_000);

  it('commits with startTakeId null, and never stops, when the take id cannot be minted', async () => {
    await seedLiveTake(1);
    const { takeId: _gone, ...legacy } = liveSegments(1);
    writeFileSync(segmentsPath(1), JSON.stringify(legacy));
    let refused = 0;
    faults.writeJson = (path) => {
      if (path !== segmentsPath(1)) return undefined;
      refused += 1;
      return fsError('EACCES', path);
    };
    /* Only the chapter-start span meets the fault. */
    synthImpl = async () => {
      faults.writeJson = null;
      return okResult();
    };
    const asked = recordSleeps();

    const body = await render(1);

    expect(refused).toBeGreaterThan(0);
    expect(body).toContain('"type":"chapter_complete"');
    expect(commitCalls[0][2].startTakeId).toBeNull();
    expect(asked).toEqual([]);
  }, 30_000);
});

describe("a render's chapter-start span checks the chapter's journals (#4320, R5-4, R8-2)", () => {
  it('fails only the chapter whose journal is stuck on a move step, before synthesising it', async () => {
    await leaveMoveStuckJournal(2);
    const asked = recordSleeps();

    const body = await render(1, 2);

    expect(synthCalls).toEqual([1]);
    expect(chaptersWith(body, 'chapter_complete')).toEqual([1]);
    expect(failedTick(body)).toMatchObject({
      chapterId: 2,
      code: 'take_repair_pending',
      errorReason: take.TAKE_REPAIR_PENDING_ERROR,
    });
    expect(persistedChapter(2)).toMatchObject({
      generationState: 'failed',
      generationError: take.TAKE_REPAIR_PENDING_ERROR,
    });
    expect(commitCalls).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(journals()).toHaveLength(1);
  }, 60_000);

  it('logs a journal stuck at installed on its stamp, proceeds, and the commit supersedes it', async () => {
    await leaveInstalledJournal(1);
    const stuck = liveSegments(1).takeId;
    synthImpl = async () => {
      faults.stamp = null; // the commit's own stamp lands
      return okResult();
    };
    const asked = recordSleeps();
    const warnings = vi.spyOn(console, 'warn');

    const body = await render(1);

    expect(synthCalls).toEqual([1]);
    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(commitCalls[0][2].startTakeId).toBe(stuck);
    expect(previousSegments(1).takeId).toBe(stuck);
    expect(
      warnings.mock.calls.some((c) => String(c[0]).includes('the commit will supersede')),
    ).toBe(true);
    expect(asked).toEqual([]);
    expect(journals()).toEqual([]);
  }, 60_000);

  it('gives any other record step three attempts, then fails the chapter before synthesis', async () => {
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    /* A journal that cannot be read: a directory under a journal's name. */
    const unreadable = take.takeJournalPath(audioRoot, slugOf(1), take.mintJournalId());
    mkdirSync(unreadable);
    const asked = recordSleeps();

    const body = await render(1);

    expect(asked).toEqual([1000, 2000]);
    expect(synthCalls).toEqual([]);
    expect(commitCalls).toEqual([]);
    expect(failedTick(body)).toMatchObject({ chapterId: 1, errorReason: FS_FAILURE_REQUEST_ERROR });
    expect(failedTick(body)).not.toHaveProperty('code');
    expect(body).not.toContain('EISDIR');
    expect(persistedChapter(1).generationError).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(existsSync(unreadable)).toBe(true);
  }, 30_000);

  it('proceeds when a record step clears on a later attempt', async () => {
    faults.listing = fsError('EBUSY', audioRoot);
    faults.listings = 1;
    const asked = recordSleeps();

    const body = await render(1);

    expect(asked).toEqual([1000]);
    expect(synthCalls).toEqual([1]);
    expect(body).toContain('"type":"chapter_complete"');
  }, 30_000);

  it('fails the chapter on two journals that claim it, with the fixed sentence', async () => {
    await leaveInstalledJournal(1);
    const [name] = journals();
    const first = JSON.parse(readFileSync(join(audioRoot, name), 'utf8')) as { jid: string };
    const jid = take.mintJournalId();
    writeFileSync(
      take.takeJournalPath(audioRoot, slugOf(1), jid),
      JSON.stringify({ ...first, jid }),
    );
    const asked = recordSleeps();

    const body = await render(1);

    expect(synthCalls).toEqual([]);
    expect(failedTick(body)).toMatchObject({ errorReason: take.TAKE_JOURNAL_CONFLICT_ERROR });
    expect(asked).toEqual([]);
  }, 60_000);

  it('fails the chapter before synthesis when the span answers book-gone', async () => {
    nextSpan = 'book-gone';

    const body = await render(1);

    expect(nextSpan).toBeNull();
    expect(synthCalls).toEqual([]);
    expect(failedTick(body)).toMatchObject({ errorReason: 'Book not found.' });
  }, 30_000);

  it('retries a pre-entry acquisition timeout of the span and renders the chapter', async () => {
    nextSpan = 'timeout';
    timeoutsLeft = 1;

    const body = await render(1);

    expect(nextSpan).toBeNull();
    expect(synthCalls).toEqual([1]);
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(body).toContain('"type":"chapter_complete"');
  }, 30_000);

  it('fails the chapter before synthesis when every acquisition of the span times out', async () => {
    const { LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    nextSpan = 'timeout';
    timeoutsLeft = 3;

    const body = await render(1);

    expect(nextSpan).toBeNull();
    expect(synthCalls).toEqual([]);
    expect(failedTick(body)).toMatchObject({ errorReason: LOCK_CONTENTION_REQUEST_ERROR });
  }, 30_000);

  it('fails nothing when a pause lands during a wait between attempts', async () => {
    faults.listing = fsError('EBUSY', audioRoot);
    faults.listings = Number.POSITIVE_INFINITY;
    const asked = recordSleeps(() =>
      fetch(`${baseUrl}/api/books/${bookId}/generation/pause`, { method: 'POST' }),
    );

    const body = await render(1);

    expect(asked).toEqual([1000]);
    expect(synthCalls).toEqual([]);
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(persistedChapter(1)).not.toHaveProperty('generationState');
  }, 30_000);
});

describe('a render aborts a splice or repair of a chapter when it starts that chapter (OD2)', () => {
  it('aborts the splice of chapter 3 when a multi-chapter render reaches it, not before', async () => {
    const splice = new AbortController();
    const release = splices.registerSplice(bookId, 3, splice);
    const abortedAt: Record<number, boolean> = {};
    synthImpl = async (chapterId) => {
      abortedAt[chapterId] = splice.signal.aborted;
      return okResult();
    };

    try {
      const body = await render(1, 2, 3);

      expect(chaptersWith(body, 'chapter_complete')).toEqual([1, 2, 3]);
      expect(abortedAt).toEqual({ 1: false, 2: false, 3: true });
    } finally {
      release();
    }
  }, 60_000);

  it("aborts the splice of a single-chapter render's chapter before synthesising it", async () => {
    const splice = new AbortController();
    const sibling = new AbortController();
    const releases = [
      splices.registerSplice(bookId, 1, splice),
      splices.registerSplice(bookId, 2, sibling),
    ];
    let abortedAtSynth: boolean | null = null;
    synthImpl = async () => {
      abortedAtSynth = splice.signal.aborted;
      return okResult();
    };

    try {
      await render(1);

      expect(abortedAtSynth).toBe(true);
      expect(sibling.signal.aborted).toBe(false);
    } finally {
      releases.forEach((release) => release());
    }
  }, 30_000);
});

describe('a render skips a chapter its chapter-start replay excluded (#4324, E17, R11-4)', () => {
  const ENTRY_ID = 'q-skip';

  /* Render-integrity QA on, so a rendered chapter writes its attempted marker
     and triggers scoring, and the skip's silence on both means something. */
  const enableIntegrityQa = (): void => {
    process.env.SEG_SPK_ENABLED = '1';
  };
  afterEach(() => {
    delete process.env.SEG_SPK_ENABLED;
  });

  /* A drop journal of chapter `id` left at `installed`, so the chapter is not
     yet excluded. The `state.json` write stays failing until the caller clears
     `faults.stamp`. */
  async function leaveInstalledDrop(id: number): Promise<void> {
    await seedLiveTake(id);
    /* After the seed render, whose own follow-up would otherwise land late. */
    enableIntegrityQa();
    const lock = await import('../workspace/book-op-lock.js');
    faults.stamp = new Error('stamp exploded');
    await expect(
      lock.withBookOp(bookId, (book) => take.dropAllTakes(book, slugOf(id), id)),
    ).rejects.toThrow('stamp exploded');
    expect(journals()).toHaveLength(1);
    expect(persistedChapter(id)).not.toHaveProperty('excluded');
    identityCalls = [];
    markerCalls = [];
    scoreCalls = 0;
  }

  /* The first attempt's write fails; the wait before the second clears it. */
  const failFirstAttemptOnly = (): number[] =>
    recordSleeps(() => {
      faults.stamp = null;
    });

  async function queuePost(chapterId: number): Promise<string> {
    const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelKey: 'gemini-2.5-flash',
        chapterIds: [chapterId],
        force: true,
        queueEntryId: ENTRY_ID,
      }),
    });
    return res.text();
  }

  it('sends a single-chapter queue POST exactly the frames of an already-excluded chapter', async () => {
    const paths = await import('../workspace/paths.js');
    const queue = await import('../workspace/queue-migrate.js');
    await leaveInstalledDrop(1);
    await queue.writeQueueFile(paths.queueJsonPath(), {
      ...(await queue.readQueueFile(paths.queueJsonPath())),
      entries: [
        {
          id: ENTRY_ID,
          bookId,
          chapterId: 1,
          scope: 'this',
          addedAt: '2026-06-02T00:00:00.000Z',
          status: 'in_progress',
          order: 0,
        },
      ],
    });
    const queueBefore = readFileSync(paths.queueJsonPath(), 'utf8');
    const asked = failFirstAttemptOnly();
    let stateWrites = 0;
    faults.rename = (_from, to) => {
      if (to === statePath) stateWrites += 1;
      return undefined;
    };

    const skipped = ticks(await queuePost(1));

    expect(asked).toEqual([1000]);
    expect(persistedChapter(1).excluded).toBe(true);
    expect(journals()).toEqual([]);
    expect(synthCalls).toEqual([]);
    expect(commitCalls).toEqual([]);
    expect(readdirSync(audioRoot).filter((n) => n.includes('.next-'))).toEqual([]);
    expect(identityCalls).toEqual([]);
    expect(stateWrites).toBe(1); // the drop's own write
    expect(persistedChapter(1)).not.toHaveProperty('generationState');
    await sleep(200);
    expect(markerCalls).toEqual([]);
    expect(scoreCalls).toBe(0);

    const alreadyExcluded = ticks(await queuePost(1));

    const idleAlone = [
      { type: 'resume_from', queueEntryId: ENTRY_ID, resumeFromCompletedChapterIds: [] },
      { type: 'idle' },
    ];
    expect(alreadyExcluded).toEqual(idleAlone);
    expect(skipped).toEqual(alreadyExcluded);
    /* Neither POST marks the entry: the dispatcher completes it on stream close. */
    expect(readFileSync(paths.queueJsonPath(), 'utf8')).toBe(queueBefore);
    rmSync(paths.queueJsonPath(), { force: true });
  }, 60_000);

  it('skips the first chapter of a `*` render and renders the second', async () => {
    await leaveInstalledDrop(1);
    const asked = failFirstAttemptOnly();

    const frames = ticks(await render(1, 2));

    expect(asked).toEqual([1000]);
    expect(synthCalls).toEqual([2]);
    expect(commitCalls.map((c) => c[1].slug)).toEqual([slugOf(2)]);
    expect(persistedChapter(1).excluded).toBe(true);
    expect(existsSync(segmentsPath(1))).toBe(false);
    expect(frames.filter((t) => t.chapterId === 1)).toEqual([]);
    expect(frames.filter((t) => t.type === 'chapter_failed')).toEqual([]);
    expect(frames[1]).toMatchObject({ type: 'progress', chapterId: 2, progress: 0.01 });
    expect(frames.filter((t) => t.type === 'chapter_complete').map((t) => t.chapterId)).toEqual([2]);
    expect(frames.at(-1)).toEqual({ type: 'idle' });
  }, 60_000);

  it('still sends an ordinary chapter its initial progress tick, and renders it', async () => {
    enableIntegrityQa();
    const frames = ticks(await render(1));

    expect(frames[1]).toEqual({
      type: 'progress',
      chapterId: 1,
      characterId: null,
      progress: 0.01,
      currentLine: 0,
      totalLines: 1,
      runDone: 0,
      runTotal: 3,
      runInProgress: 1,
    });
    expect(synthCalls).toEqual([1]);
    expect(frames.filter((t) => t.type === 'chapter_complete').map((t) => t.chapterId)).toEqual([1]);
    expect(identityCalls).toContain(slugOf(1));
    /* The spies the skip case reads as silent do fire for a rendered chapter. */
    await vi.waitFor(
      () => {
        expect(markerCalls.length).toBeGreaterThan(0);
        expect(scoreCalls).toBeGreaterThan(0);
      },
      { timeout: 10_000 },
    );
  }, 30_000);
});
