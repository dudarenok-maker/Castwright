/* #4320 step 10 (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A
 * "Retries and the watchdog", "Failure handling" at/after `installed`; D2, D4,
 * R3-7, R4-7, R8-2) — a render's commit retries between book-op spans, and a
 * take that committed is never reported as a failed render:
 *   1. a held file, a book-op acquisition timeout and a record-step failure each
 *      keep the staged set and are retried between spans;
 *   2. the no-progress watchdog bounds the first two, the record-step budget the
 *      third; a timeout from inside a span and `repair-pending` are not retried;
 *   3. when the take committed but the commit still threw, no `failed` stamp is
 *      written, the follow-ups run, and the frame is `take_details_pending`.
 *
 * Same fetch+SSE socket harness as generation.commit-span.test.ts. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import type * as ChapterTake from '../workspace/chapter-take.js';
import type * as BookOpLock from '../workspace/book-op-lock.js';

type CommitTake = typeof ChapterTake.commitTake;

const SR = 24_000;
const IN_USE =
  "the chapter's audio file is in use (an export or clip may be running); the render was not saved";
const DETAILS_PENDING =
  'the new take was saved, but its details could not be recorded; they will be repaired';
const DETAILS_PENDING_PERMANENT =
  'The new take was saved, but its details could not be recorded. Check free disk space and folder permissions.';

/* Fault injection, pass-through unless a test arms it.
   - `rename`: called before every `renameWithRetry`; a returned error is thrown
     in its place.
   - `stamp`: thrown by `updateStateAtDir` while a take journal sits at
     `installed` (step 7's stamp and its replay), `stampTimes` times. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
  stamp: null as null | Error,
  stampTimes: Number.POSITIVE_INFINITY,
}));

/* null -> the real commit. */
let commitImpl: ((real: CommitTake, ...args: Parameters<CommitTake>) => ReturnType<CommitTake>) | null =
  null;
let commitCalls: Array<Parameters<CommitTake>> = [];
/* The slugs reconciled once a commit had started (the chapter-start span's own
   replay comes before it). */
let reconcileCalls: string[] = [];
/* How many more `backfill: false` spans after synthesis fail to acquire. */
let failAcquisitions = 0;
let synthesised = false;
let attempted: string[] = [];
let sidecarRecycles = 0;
/* True -> the throughput rollup, which runs after the commit, throws. */
let failRollup = false;

vi.mock('../tts/generation-stats.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/generation-stats.js')>();
  return {
    ...actual,
    recordChapterThroughput: (...args: Parameters<typeof actual.recordChapterThroughput>) => {
      if (failRollup) throw new Error('rollup exploded');
      return actual.recordChapterThroughput(...args);
    },
  };
});
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ChapterTake>();
  return {
    ...actual,
    commitTake: (...args: Parameters<CommitTake>) => {
      commitCalls.push(args);
      return commitImpl ? commitImpl(actual.commitTake, ...args) : actual.commitTake(...args);
    },
    reconcileSlug: (...args: Parameters<typeof actual.reconcileSlug>) => {
      if (commitCalls.length > 0) reconcileCalls.push(args[1]);
      return actual.reconcileSlug(...args);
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
      if (faults.stamp && faults.stampTimes > 0 && installed(args[0])) {
        faults.stampTimes -= 1;
        throw faults.stamp;
      }
      return actual.updateStateAtDir(...args);
    },
  };
});
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BookOpLock>();
  return {
    ...actual,
    withBookOp: (...args: Parameters<typeof actual.withBookOp>) => {
      if (failAcquisitions > 0 && synthesised && args[2]?.backfill === false) {
        failAcquisitions -= 1;
        return Promise.reject(
          Object.assign(new Error('This book is busy with another change. Try again.'), {
            code: 'ELOCKACQUIRETIMEOUT',
          }),
        );
      }
      return actual.withBookOp(...args);
    },
  };
});
vi.mock('../audio/render-integrity/verdicts-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../audio/render-integrity/verdicts-io.js')>();
  return {
    ...actual,
    writeAttempted: (...args: Parameters<typeof actual.writeAttempted>) => {
      attempted.push(String(args[0]));
      return actual.writeAttempted(...args);
    },
  };
});
vi.mock('../audio/render-integrity/aggregate.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../audio/render-integrity/aggregate.js')>()),
  scoreBook: async () => ({ usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 }),
}));
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/synthesise-chapter.js')>();
  return {
    ...actual,
    synthesiseChapter: async () => {
      synthesised = true;
      return okResult();
    },
  };
});
vi.mock('../tts/sidecar-supervisor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/sidecar-supervisor.js')>()),
  forceSidecarRecycle: async () => {
    sidecarRecycles += 1;
  },
}));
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
const TITLE = 'Commit Retry Test';
const MANUSCRIPT_ID = 'm_commit_retry_test';
const SLUG = 'chapter-1';
const ENTRY_ID = 'q-commit-retry';

let bookDir: string;
let audioRoot: string;
let app: Express;
let server: import('node:http').Server;
let baseUrl: string;
let bookId: string;
let statePath: string;
let queuePath: string;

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
const workspaceRoot = await mkdtemp(join(tmpdir(), 'commit-retry-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';

/* #2083 — sequential awaits, never Promise.all, beside async vi.mock factories. */
const generation = await import('./generation.js');
const paths = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const lock: typeof BookOpLock = await import('../workspace/book-op-lock.js');
const take: typeof ChapterTake = await import('../workspace/chapter-take.js');
const queue = await import('../workspace/queue-migrate.js');

beforeAll(async () => {
  bookId = paths.makeBookId(AUTHOR, SERIES, TITLE);
  queuePath = paths.queueJsonPath();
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
    chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }] },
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

beforeEach(() => {
  faults.rename = null;
  faults.stamp = null;
  faults.stampTimes = Number.POSITIVE_INFINITY;
  commitImpl = null;
  commitCalls = [];
  reconcileCalls = [];
  failAcquisitions = 0;
  synthesised = false;
  attempted = [];
  sidecarRecycles = 0;
  failRollup = false;
  vi.restoreAllMocks();
  delete process.env.CHAPTER_NO_PROGRESS_MS;
  for (const f of readdirSync(audioRoot)) rmSync(join(audioRoot, f), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(bookDir, '.audiobook', 'revisions.json'), { force: true });
  rmSync(queuePath, { force: true });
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
      chapters: [
        { id: 1, title: 'Chapter 1', slug: SLUG },
        { id: 2, title: 'Chapter 2', slug: 'chapter-2' },
      ],
    }),
  );
});

afterEach(() => {
  generation.__setCommitRetrySleepForTests(null);
});

/* Replace the between-span wait: record each delay asked for, wait `realMs`. */
function recordSleeps(realMs = 5, during?: (ms: number) => unknown): number[] {
  const asked: number[] = [];
  generation.__setCommitRetrySleepForTests(async (ms) => {
    asked.push(ms);
    await during?.(ms);
    await sleep(realMs);
  });
  return asked;
}

async function runChapter(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true, ...extra }),
  });
  return res.text();
}

/* A first render, so the next one has a live take to move aside. */
async function seedLiveTake(): Promise<string> {
  expect(await runChapter()).toContain('"type":"chapter_complete"');
  commitCalls = [];
  reconcileCalls = [];
  attempted = [];
  synthesised = false;
  return liveTakeId();
}

type Tick = Record<string, unknown>;
const ticks = (body: string): Tick[] =>
  body
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice(6)) as Tick);
const failedTick = (body: string): Tick | undefined =>
  ticks(body).find((t) => t.type === 'chapter_failed');

const persistedChapter = (): Record<string, unknown> =>
  JSON.parse(readFileSync(statePath, 'utf8')).chapters[0];
const liveSegments = (): { takeId: string; synthesizedAt: string } =>
  JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
const liveTakeId = (): string => liveSegments().takeId;
const files = () => readdirSync(audioRoot).sort();
const stagedParts = () => files().filter((f) => f.includes('.next-'));
const protocolLeftovers = () => files().filter((f) => /\.(next|discard)-|take-journal|\.tmp-/.test(f));
const pendingEntries = (): Array<{ id: string; chapterId: number }> => {
  try {
    return JSON.parse(readFileSync(join(bookDir, '.audiobook', 'revisions.json'), 'utf8')).pending;
  } catch {
    return [];
  }
};

const fsError = (code: string, path: string) =>
  Object.assign(new Error(`${code}: injected, rename '${path}'`), { code, syscall: 'rename', path });

/* A reader holding the live audio: step 5 cannot move it aside. */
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

describe('a commit that cannot run yet is retried between spans (#4320)', () => {
  it('keeps the staged set while the live file is held and commits once it is lifted', async () => {
    const first = await seedLiveTake();
    holdLiveAudio(2);
    const stagedDuringWait: number[] = [];
    const asked = recordSleeps(5, () => stagedDuringWait.push(stagedParts().length));

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(asked).toEqual([1000, 2000]);
    expect(commitCalls).toHaveLength(3);
    /* The same staged set each time. */
    expect(new Set(commitCalls.map((c) => c[1].takeId)).size).toBe(1);
    expect(stagedDuringWait.every((n) => n > 0)).toBe(true);
    expect(liveTakeId()).toBe(commitCalls[0][1].takeId);
    expect(liveTakeId()).not.toBe(first);
    expect(protocolLeftovers()).toEqual([]);
  }, 30_000);

  it('waits 1 s, 2 s, 4 s, then every 5 s', async () => {
    let held = 5;
    commitImpl = async (real, handle, staged, opts) =>
      held-- > 0 ? { outcome: 'retry', cause: 'held-file' } : real(handle, staged, opts);
    const asked = recordSleeps();

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    expect(asked).toEqual([1000, 2000, 4000, 5000, 5000]);
  }, 30_000);

  it('really waits between spans when no test sleep is installed', async () => {
    let held = 1;
    const at: number[] = [];
    commitImpl = async (real, handle, staged, opts) => {
      at.push(Date.now());
      return held-- > 0 ? { outcome: 'retry', cause: 'held-file' } : real(handle, staged, opts);
    };

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(900);
  }, 30_000);

  it('retries a book-op span that could not be acquired', async () => {
    failAcquisitions = 2;
    const asked = recordSleeps();

    const body = await runChapter();

    expect(failAcquisitions).toBe(0);
    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(asked).toEqual([1000, 2000]);
    expect(commitCalls).toHaveLength(1);
    expect(protocolLeftovers()).toEqual([]);
  }, 30_000);

  it('does not retry a lock timeout thrown from inside the span', async () => {
    const { LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    let first = true;
    commitImpl = async (real, handle, staged, opts) => {
      if (!first) return real(handle, staged, opts);
      first = false;
      throw Object.assign(new Error(LOCK_CONTENTION_REQUEST_ERROR), { code: 'ELOCKACQUIRETIMEOUT' });
    };
    const asked = recordSleeps();

    const body = await runChapter();

    expect(failedTick(body)).toMatchObject({ errorCode: 'lock-contention' });
    expect(body).not.toContain('"type":"chapter_complete"');
    expect(commitCalls).toHaveLength(1);
    expect(asked).toEqual([]);
  }, 30_000);

  it('commits on the first attempt over a live file this process holds open', async () => {
    await seedLiveTake();
    const asked = recordSleeps();
    const fd = openSync(join(audioRoot, `${SLUG}.mp3`), 'r');
    try {
      const body = await runChapter();

      expect(body).toContain('"type":"chapter_complete"');
      expect(commitCalls).toHaveLength(1);
      expect(asked).toEqual([]);
    } finally {
      closeSync(fd);
    }
  }, 30_000);

  it('commits when a record-step failure clears on the second attempt', async () => {
    let failures = 1;
    commitImpl = async (real, handle, staged, opts) =>
      failures-- > 0
        ? { outcome: 'record-step-failed', err: fsError('EBUSY', statePath) }
        : real(handle, staged, opts);
    const stagedDuringWait: number[] = [];
    const asked = recordSleeps(5, () => stagedDuringWait.push(stagedParts().length));

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    expect(asked).toEqual([1000]);
    expect(commitCalls).toHaveLength(2);
    expect(stagedDuringWait[0]).toBeGreaterThan(0);
    expect(protocolLeftovers()).toEqual([]);
  }, 30_000);

  it('gives a record-step failure three attempts, then ends the chapter and sweeps', async () => {
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    commitImpl = async () => ({ outcome: 'record-step-failed', err: fsError('EBUSY', statePath) });
    const asked = recordSleeps();

    const body = await runChapter();

    expect(commitCalls).toHaveLength(3);
    expect(asked).toEqual([1000, 2000]);
    expect(failedTick(body)).toMatchObject({ errorReason: FS_FAILURE_REQUEST_ERROR });
    expect(failedTick(body)).not.toHaveProperty('code');
    expect(persistedChapter().generationError).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(stagedParts()).toEqual([]);
  }, 30_000);

  it('ends a repair-pending outcome with its code and sentence, never as a file in use', async () => {
    process.env.CHAPTER_NO_PROGRESS_MS = '5000';
    commitImpl = async (_real, _handle, staged) => {
      await take.discardStaged(staged);
      take.releaseStaging(staged.takeId);
      return { outcome: 'repair-pending' };
    };
    const asked = recordSleeps();

    const body = await runChapter();

    expect(failedTick(body)).toMatchObject({
      code: 'take_repair_pending',
      errorReason: take.TAKE_REPAIR_PENDING_ERROR,
    });
    expect(body).not.toContain('in use');
    expect(commitCalls).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(persistedChapter().generationError).toBe(take.TAKE_REPAIR_PENDING_ERROR);
  }, 30_000);

  it('reports a wait the watchdog ends as a commit stall and leaves no staged part', async () => {
    const first = await seedLiveTake();
    process.env.CHAPTER_NO_PROGRESS_MS = '5000'; // roomy enough for the real encode on a loaded box
    holdLiveAudio();
    const asked = recordSleeps(200);
    const errors = vi.spyOn(console, 'error');

    const body = await runChapter();

    expect(failedTick(body)).toMatchObject({ errorReason: IN_USE });
    expect(body).not.toContain('"type":"chapter_complete"');
    expect(asked.length).toBeGreaterThan(1);
    expect(errors.mock.calls.some((c) => String(c[0]).includes('STALLED during commit'))).toBe(true);
    expect(sidecarRecycles).toBe(0);
    await vi.waitFor(() => expect(stagedParts()).toEqual([]), { timeout: 5000, interval: 50 });
    expect(persistedChapter()).toMatchObject({ generationState: 'failed', generationError: IN_USE });
    expect(liveTakeId()).toBe(first);
    /* The retries have stopped. */
    const calls = commitCalls.length;
    await sleep(600);
    expect(commitCalls).toHaveLength(calls);
  }, 60_000);

  it('a pause during a between-span wait sweeps the staged set and fails nothing', async () => {
    commitImpl = async () => ({ outcome: 'retry', cause: 'held-file' });
    recordSleeps(5, () =>
      fetch(`${baseUrl}/api/books/${bookId}/generation/pause`, { method: 'POST' }),
    );

    const body = await runChapter();

    expect(body).not.toContain('"type":"chapter_failed"');
    expect(body).not.toContain('"type":"chapter_complete"');
    expect(commitCalls).toHaveLength(1);
    await vi.waitFor(() => expect(files()).toEqual([]), { timeout: 5000, interval: 50 });
    expect(persistedChapter()).not.toHaveProperty('generationState');
  }, 30_000);
});

describe('a take that committed is not reported as a failed render (#4320, D2)', () => {
  const review = { characterId: 'narrator', triggeredBy: 'regenerate' };

  async function seedQueueEntry(): Promise<void> {
    await queue.writeQueueFile(queuePath, {
      entries: [
        {
          id: ENTRY_ID,
          bookId,
          chapterId: 1,
          scope: 'this',
          addedAt: '2026-05-23T00:00:00.000Z',
          status: 'in_progress',
          order: 0,
        },
      ],
      paused: false,
    });
  }

  async function enableSpeakerQa(): Promise<void> {
    const configModule = await import('../config/resolver.js');
    const real = configModule.configValue;
    vi.spyOn(configModule, 'configValue').mockImplementation(((key: string) =>
      key === 'qa.speaker.enabled' ? true : real(key as never)) as typeof real);
  }

  /* Marks the chapter as failed by an earlier run, which only a stamp that lands
     may clear. */
  function seedEarlierFailure(): void {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    Object.assign(state.chapters[0], {
      generationState: 'failed',
      generationError: 'an earlier failure',
    });
    writeFileSync(statePath, JSON.stringify(state));
  }

  const replay = () =>
    lock.withBookOp(bookId, (book) => take.reconcileSlug(book, SLUG), { backfill: false });

  it('skips the failed stamp, runs the follow-ups and answers take_details_pending; a replay then records it', async () => {
    const first = await seedLiveTake();
    seedEarlierFailure();
    await seedQueueEntry();
    await enableSpeakerQa();
    faults.stamp = new Error('stamp exploded');
    const warn = vi.spyOn(console, 'warn');

    const body = await runChapter({ review, queueEntryId: ENTRY_ID });

    const newTakeId = commitCalls[0][1].takeId;
    expect(liveTakeId()).toBe(newTakeId);
    expect(newTakeId).not.toBe(first);
    expect(failedTick(body)).toMatchObject({
      code: 'take_details_pending',
      errorReason: DETAILS_PENDING,
      /* #5034 — the frame names the A/B entry this take owes, exactly the id the replay records. */
      revisionId: `revision:1:${newTakeId}`,
    });
    expect(body).not.toContain('"type":"chapter_complete"');
    expect(body).not.toContain('exploded');
    /* No failed stamp: the chapter keeps what it had. */
    expect(persistedChapter()).toMatchObject({
      generationError: 'an earlier failure',
      audioTakeId: first,
    });
    expect(persistedChapter()).not.toHaveProperty('generationErrorCode');
    /* afterChapterFinalized and the queue-entry mark ran. The commit's journal is still
       stuck, so scoring leaves the slug unmarked (#4321, R5-3). */
    await vi.waitFor(
      () => expect(warn).toHaveBeenCalledWith(expect.stringContaining('a take journal names it')),
      { timeout: 5_000 },
    );
    expect(attempted).toEqual([]);
    expect((await queue.readQueueFile(queuePath)).entries).toEqual([]);
    /* One replay in the failing job's own path; the take was committed once. */
    expect(reconcileCalls).toEqual([SLUG]);
    expect(commitCalls).toHaveLength(1);
    expect(pendingEntries()).toEqual([]);

    faults.stamp = null;
    await replay();

    const chapter = persistedChapter();
    expect(chapter).not.toHaveProperty('generationState');
    expect(chapter).not.toHaveProperty('generationError');
    expect(chapter).toMatchObject({
      audioTakeId: newTakeId,
      audioRenderedAt: liveSegments().synthesizedAt,
    });
    const entryId = `revision:1:${newTakeId}`;
    expect(pendingEntries().map((e) => e.id)).toEqual([entryId]);
    expect(protocolLeftovers()).toEqual([]);

    /* A sibling's review write keeps it. */
    const { recordPending } = await import('../workspace/revisions-store.js');
    const { chapters } = JSON.parse(readFileSync(statePath, 'utf8'));
    await recordPending(bookDir, chapters, {
      id: 'revision:2:sibling',
      chapterId: 2,
      characterId: 'narrator',
      playable: true,
      hasPreviousAudio: false,
      segments: [],
    });
    expect(pendingEntries().map((e) => e.id)).toContain(entryId);
  }, 60_000);

  it('names no entry for a first render with a review: nothing became previous, so none is owed (#5034)', async () => {
    faults.stamp = new Error('stamp exploded');

    const body = await runChapter({ review });

    const frame = failedTick(body);
    expect(frame).toMatchObject({ code: 'take_details_pending', reviewOutcome: 'none' });
    expect(frame).not.toHaveProperty('revisionId');

    faults.stamp = null;
    await replay();
    expect(pendingEntries()).toEqual([]);
    expect(protocolLeftovers()).toEqual([]);
  }, 60_000);

  it('names no entry for a render without a review, even over a previous take (#5034)', async () => {
    await seedLiveTake();
    faults.stamp = new Error('stamp exploded');

    const body = await runChapter();

    const frame = failedTick(body);
    expect(frame).toMatchObject({ code: 'take_details_pending', reviewOutcome: 'none' });
    expect(frame).not.toHaveProperty('revisionId');

    faults.stamp = null;
    await replay();
    expect(pendingEntries()).toEqual([]);
  }, 60_000);

  it('chooses the permanent-cause sentence for a permission refusal, with no path in it', async () => {
    faults.stamp = fsError('EACCES', statePath);

    const body = await runChapter();

    expect(failedTick(body)).toMatchObject({
      code: 'take_details_pending',
      errorReason: DETAILS_PENDING_PERMANENT,
    });
    expect(body).not.toContain('EACCES');
    expect(body).not.toContain('commit-retry-test-');
    expect(persistedChapter()).not.toHaveProperty('generationState');
  }, 30_000);

  it("the failing job's own replay lands a stamp that failed only once", async () => {
    seedEarlierFailure();
    faults.stamp = new Error('stamp exploded once');
    faults.stampTimes = 1;

    const body = await runChapter();

    expect(failedTick(body)).toMatchObject({ code: 'take_details_pending' });
    expect(persistedChapter()).toMatchObject({ audioTakeId: liveTakeId() });
    expect(persistedChapter()).not.toHaveProperty('generationState');
    expect(protocolLeftovers()).toEqual([]);
  }, 30_000);

  it('treats a failure after the commit answered the same way, following the take up once', async () => {
    await enableSpeakerQa();
    failRollup = true;

    const body = await runChapter();

    expect(failedTick(body)).toMatchObject({
      code: 'take_details_pending',
      errorReason: DETAILS_PENDING,
    });
    expect(persistedChapter()).toMatchObject({ audioTakeId: liveTakeId() });
    expect(persistedChapter()).not.toHaveProperty('generationState');
    expect(attempted).toHaveLength(1);
  }, 30_000);

  it('claims no save when it cannot read whether the take committed', async () => {
    commitImpl = async (real, handle, staged, opts) => {
      try {
        return await real(handle, staged, opts);
      } catch (err) {
        failAcquisitions = 1; // the span that asks `takeCommitted`
        throw err;
      }
    };
    faults.stamp = new Error('stamp exploded');

    const body = await runChapter();

    expect(failAcquisitions).toBe(0);
    expect(failedTick(body)).not.toHaveProperty('code');
    expect(persistedChapter().generationState).toBe('failed');
    expect(reconcileCalls).toEqual([]);
  }, 30_000);

  it('still stamps the failure when the commit threw and rolled back', async () => {
    const first = await seedLiveTake();
    await seedQueueEntry();
    faults.rename = (from, to) =>
      from.includes('.next-') && to.endsWith(`${SLUG}.mp3`) ? fsError('EIO', from) : undefined;

    const body = await runChapter({ queueEntryId: ENTRY_ID });

    expect(failedTick(body)).not.toHaveProperty('code');
    expect(body).not.toContain('"type":"chapter_complete"');
    expect(persistedChapter().generationState).toBe('failed');
    expect(liveTakeId()).toBe(first);
    expect(reconcileCalls).toEqual([]);
    expect((await queue.readQueueFile(queuePath)).entries.map((e) => e.id)).toEqual([ENTRY_ID]);
    expect(protocolLeftovers()).toEqual([]);
  }, 30_000);
});
