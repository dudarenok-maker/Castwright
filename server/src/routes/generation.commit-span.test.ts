/* #4320 step 9 (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A "Fence and
 * lock placement", "Retries and the watchdog", "Span length" R7-8) — a chapter
 * render stages its take with no lock and commits it inside a book-op span:
 *   1. the live files and `state.json` fields end as before, plus `audioTakeId`;
 *   2. `commitTake` runs inside that span, with the render's signal and review;
 *   3. the span skips the resolve's model-key backfill (the registration keeps it);
 *   4. `afterChapterFinalized` runs after the span has been released;
 *   5. the no-progress watchdog defers its abort while the span is open;
 *   6. every exit that does not commit leaves no staged `.next-*` part.
 *
 * Same fetch+SSE socket harness as generation-stall-watchdog.test.ts. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import type * as ChapterTake from '../workspace/chapter-take.js';
import type * as BookOpLock from '../workspace/book-op-lock.js';

type CommitTake = typeof ChapterTake.commitTake;

const SR = 24_000;

/* What happened, in order, across the mocks. */
const events: string[] = [];
let synthesiseImpl: () => Promise<unknown>;
/* null -> the real commit. */
let commitImpl: ((real: CommitTake, ...args: Parameters<CommitTake>) => ReturnType<CommitTake>) | null = null;
let commitCalls: Array<Parameters<CommitTake>> = [];
/* True -> the commit span's `withBookOp` (the first `backfill: false` caller after synthesis; the
   chapter-start span comes before it) fails for a reason that is not lock contention, which would
   be retried. */
let failCommitSpan = false;
let onAttempted: (() => void) | null = null;

vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ChapterTake>();
  return {
    ...actual,
    commitTake: (...args: Parameters<CommitTake>) => {
      commitCalls.push(args);
      return commitImpl ? commitImpl(actual.commitTake, ...args) : actual.commitTake(...args);
    },
  };
});
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BookOpLock>();
  return {
    ...actual,
    withBookOp: (...args: Parameters<typeof actual.withBookOp>) => {
      const afterSynthesis = events.includes('synth');
      if (failCommitSpan && args[2]?.backfill === false && afterSynthesis) {
        failCommitSpan = false; // only the commit span; the sweep's own span goes through
        return Promise.reject(new Error('The book could not be opened.'));
      }
      const span = actual.withBookOp(...args);
      if (args[2]?.backfill !== false || !afterSynthesis) return span;
      /* Attached before the caller's continuation, so it records the release first. */
      return span.finally(() => events.push('span:released'));
    },
  };
});
vi.mock('../workspace/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/scan.js')>();
  return {
    ...actual,
    backfillAudioModelKeysFromSegments: (
      ...args: Parameters<typeof actual.backfillAudioModelKeysFromSegments>
    ) => {
      events.push('backfill');
      return actual.backfillAudioModelKeysFromSegments(...args);
    },
  };
});
vi.mock('../audio/render-integrity/verdicts-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../audio/render-integrity/verdicts-io.js')>();
  return {
    ...actual,
    writeAttempted: (...args: Parameters<typeof actual.writeAttempted>) => {
      onAttempted?.();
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
  return { ...actual, synthesiseChapter: () => synthesiseImpl() };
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
const TITLE = 'Commit Span Test';
const MANUSCRIPT_ID = 'm_commit_span_test';
const SLUG = 'chapter-1';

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
const workspaceRoot = await mkdtemp(join(tmpdir(), 'commit-span-test-'));
process.env.WORKSPACE_DIR = workspaceRoot;
process.env.GEN_WORKERS = '1';

/* #2083 — sequential awaits, never Promise.all, beside async vi.mock factories. */
const { generationRouter } = await import('./generation.js');
const { makeBookId } = await import('../workspace/paths.js');
const cacheModule = await import('../store/analysis-cache.js');
const lock: typeof BookOpLock = await import('../workspace/book-op-lock.js');

beforeAll(async () => {
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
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
  app.use('/api/books', generationRouter);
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
  events.length = 0;
  commitImpl = null;
  commitCalls = [];
  failCommitSpan = false;
  onAttempted = null;
  vi.restoreAllMocks();
  delete process.env.CHAPTER_NO_PROGRESS_MS;
  synthesiseImpl = async () => {
    events.push('synth');
    return okResult();
  };
  for (const f of readdirSync(audioRoot)) rmSync(join(audioRoot, f), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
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
        {
          id: 1,
          title: 'Chapter 1',
          slug: SLUG,
          generationState: 'failed',
          generationError: 'an earlier failure',
        },
      ],
    }),
  );
});

async function runChapter(): Promise<string> {
  const res = await fetch(`${baseUrl}/api/books/${bookId}/generation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelKey: 'gemini-2.5-flash', chapterIds: [1], force: true }),
  });
  return res.text();
}

const persistedChapter = (): Record<string, unknown> =>
  JSON.parse(readFileSync(statePath, 'utf8')).chapters[0];
const liveFiles = () => readdirSync(audioRoot).sort();
const protocolLeftovers = () => liveFiles().filter((f) => /\.(next|discard)-|take-journal|\.tmp-/.test(f));

async function enableSpeakerQa(): Promise<void> {
  const configModule = await import('../config/resolver.js');
  const real = configModule.configValue;
  vi.spyOn(configModule, 'configValue').mockImplementation(((key: string) =>
    key === 'qa.speaker.enabled' ? true : real(key as never)) as typeof real);
}

describe('a render commits its take inside a book-op span (#4320)', () => {
  it('ends with the same live files and state.json fields as before, plus audioTakeId', async () => {
    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('"type":"chapter_failed"');
    expect(body).toContain('"reviewOutcome":"none"');
    expect(liveFiles()).toEqual([
      `${SLUG}.lufs.json`,
      `${SLUG}.mp3`,
      `${SLUG}.peaks.json`,
      `${SLUG}.segments.json`,
    ]);
    const segments = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8'));
    const peaks = JSON.parse(readFileSync(join(audioRoot, `${SLUG}.peaks.json`), 'utf8'));
    expect(peaks.peaks).toHaveLength(240);
    const chapter = persistedChapter();
    expect(chapter).toMatchObject({
      duration: '00:01',
      audioModelKey: expect.any(String),
      audioEngines: expect.any(Object),
      audioRenderedAt: segments.synthesizedAt,
      audioQa: segments.qa,
      audioTakeId: segments.takeId,
    });
    expect(segments.takeId).toEqual(expect.any(String));
    expect(chapter).not.toHaveProperty('generationState');
    expect(chapter).not.toHaveProperty('generationError');
  }, 30_000);

  it('runs commitTake inside the book-op span, with the render job registered', async () => {
    const seen: Record<string, unknown> = {};
    commitImpl = async (real, handle, staged, opts) => {
      lock.assertHeld(handle, 'commit-span test');
      seen.held = handle.held;
      seen.kinds = lock.bookJobKinds(bookId);
      /* The span holds the key: a second acquisition cannot get in. */
      seen.second = await lock
        .withBookOp(bookId, async () => 'entered', { timeoutMs: 50 })
        .catch(() => 'blocked');
      return real(handle, staged, opts);
    };

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    expect(commitCalls).toHaveLength(1);
    expect(seen).toEqual({ held: true, kinds: ['render'], second: 'blocked' });
    const opts = commitCalls[0][2];
    expect(opts.base).toBeUndefined();
    expect(opts.startTakeId).toBeNull();
    expect(opts.review).toBeNull();
    expect(opts.signal.aborted).toBe(false);
  }, 30_000);

  it("skips the model-key backfill in the commit span; the render's registration keeps it", async () => {
    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    const synthAt = events.indexOf('synth');
    expect(synthAt).toBeGreaterThan(-1);
    const byPhase = {
      registration: events.slice(0, synthAt).filter((e) => e === 'backfill').length,
      afterSynthesis: events.slice(synthAt).filter((e) => e === 'backfill').length,
    };
    expect(byPhase).toEqual({ registration: 1, afterSynthesis: 0 });
  }, 30_000);

  it('calls afterChapterFinalized after the span has been released', async () => {
    await enableSpeakerQa();
    let handle: Parameters<CommitTake>[0] | null = null;
    let heldAtAttempted: boolean | null = null;
    commitImpl = async (real, h, staged, opts) => {
      handle = h;
      events.push('commit:start');
      const result = await real(h, staged, opts);
      events.push('commit:end');
      return result;
    };
    onAttempted = () => {
      heldAtAttempted = handle?.held ?? null;
      events.push('afterChapterFinalized');
    };

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_complete"');
    /* The marker is written in a span of its own (#4321), which may still be queued
       when the response ends; that span's own release follows it. */
    await vi.waitFor(() => expect(events).toContain('afterChapterFinalized'), { timeout: 5_000 });
    expect(events.filter((e) => /^(commit:|span:|afterChapterFinalized)/.test(e)).slice(0, 4)).toEqual([
      'commit:start',
      'commit:end',
      'span:released',
      'afterChapterFinalized',
    ]);
    expect(heldAtAttempted).toBe(false);
  }, 30_000);

  it('defers a watchdog that comes due while the span is open: the slow commit lands', async () => {
    process.env.CHAPTER_NO_PROGRESS_MS = '5000'; // roomy enough for the real encode on a loaded box
    let abortedAfterWait: boolean | null = null;
    commitImpl = async (real, handle, staged, opts) => {
      await sleep(12_000); // past at least one watchdog tick with nothing bumping progress
      abortedAfterWait = opts.signal.aborted;
      return real(handle, staged, opts);
    };

    const body = await runChapter();

    expect(abortedAfterWait).toBe(false);
    expect(body).toContain('"type":"chapter_complete"');
    expect(body).not.toContain('no progress');
    expect(persistedChapter()).not.toHaveProperty('generationState');
    expect(protocolLeftovers()).toEqual([]);
  }, 60_000);
});

describe('a render that does not commit (#4320)', () => {
  it('a repair-pending outcome fails the chapter with the curated sentence and no staged set', async () => {
    const { TAKE_REPAIR_PENDING_ERROR, discardStaged } = await import('../workspace/chapter-take.js');
    let stagedAtCommit: string[] = [];
    /* As the real commit does for `repair-pending`: it removes the staged set itself. */
    commitImpl = async (_real, _handle, staged) => {
      stagedAtCommit = protocolLeftovers();
      await discardStaged(staged);
      return { outcome: 'repair-pending' };
    };

    const body = await runChapter();

    expect(stagedAtCommit.length).toBeGreaterThan(0);
    expect(body).toContain('"type":"chapter_failed"');
    expect(body).not.toContain('"type":"chapter_complete"');
    expect(persistedChapter().generationError).toBe(TAKE_REPAIR_PENDING_ERROR);
    expect(liveFiles()).toEqual([]);
  }, 30_000);

  it('a record-step failure fails the chapter with a path-free sentence and sweeps the staged set', async () => {
    const { FS_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    commitImpl = async () => ({
      outcome: 'record-step-failed',
      err: Object.assign(new Error(`EBUSY: resource busy, open '${statePath}'`), {
        code: 'EBUSY',
        syscall: 'open',
        path: statePath,
      }),
    });

    const body = await runChapter();

    expect(body).toContain('"type":"chapter_failed"');
    expect(body).not.toContain('EBUSY');
    expect(persistedChapter().generationError).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(liveFiles()).toEqual([]);
  }, 30_000);

  it('a commit span that fails to open, other than on contention, sweeps the staged set', async () => {
    failCommitSpan = true;

    const body = await runChapter();

    expect(failCommitSpan).toBe(false); // the injected failure was met
    expect(commitCalls).toHaveLength(0);
    expect(body).toContain('"type":"chapter_failed"');
    expect(liveFiles()).toEqual([]);
  }, 30_000);

  it('a watchdog that fires while waiting for the span commits nothing and sweeps the staged set', async () => {
    process.env.CHAPTER_NO_PROGRESS_MS = '5000'; // roomy enough for the real encode on a loaded box
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let holder: Promise<unknown> = Promise.resolve();
    synthesiseImpl = async () => {
      /* Someone else takes book-op while this chapter renders. */
      holder = lock.withBookOp(bookId, () => released);
      return okResult();
    };

    try {
      const body = await runChapter();

      expect(body).toContain('"type":"chapter_failed"');
      expect(body).toContain("the chapter's audio file is in use");
      /* Still staged: the body is waiting for the span. */
      expect(liveFiles().filter((f) => f.includes('.next-')).length).toBeGreaterThan(0);
    } finally {
      release();
      await holder;
    }
    await vi.waitFor(() => expect(liveFiles()).toEqual([]), { timeout: 5000, interval: 50 });
    expect(commitCalls).toHaveLength(0);
  }, 60_000);
});
