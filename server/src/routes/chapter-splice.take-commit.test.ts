/* #4320 step 12 (spec 2026-11-13-chapter-take-lifecycle-design.md §4.1 "Where a
 * partial job reads its base", D1, §5.A "Retries", "Failure handling"; R7-5,
 * R8-2, N6) — a splice reads its base take in one book-op span and commits
 * against that take's id:
 *   1. the base-read span replays, mints and reads; a failure there ends the
 *      splice with a curated frame;
 *   2. the commit is a compare-and-swap, so a take that changed meanwhile is
 *      never overwritten;
 *   3. a commit that cannot run yet is retried between spans, and every exit
 *      that does not commit removes the staged set.
 *
 * Real ffmpeg, real commit protocol; the faults below are pass-through unless a
 * test arms them. */

import { describe, it as vitestIt, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

/* #5988: real-ffmpeg cases; under 20 busy-loop processes on a 16-CPU box (2026-12-16) this file and its sibling
   had 8 of 79 cases time out at the 15 s default (an idle box runs each in about 1 s). Same raise as
   chapter-splice.test.ts. */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/* #5988: vitest keeps running a timed-out case's body into its retry, and every case here shares ONE book, so a
   late seed / render / splice from the timed-out attempt would land on the retry's freshly reset chapter. The
   afterEach waits for the case bodies themselves (bounded), so the retry's beforeEach reset runs on a quiet book. */
const caseBodies = new Set<Promise<unknown>>();
function trackBody<A extends unknown[]>(fn: (...args: A) => unknown) {
  return (...args: A): Promise<void> => {
    const p = Promise.resolve(fn(...args)).then(() => undefined);
    caseBodies.add(p);
    const done = () => void caseBodies.delete(p);
    p.then(done, done);
    return p;
  };
}
const it = Object.assign((name: string, fn: () => unknown) => vitestIt(name, trackBody(fn)), {
  each: (cases: readonly string[]) => (name: string, fn: (c: string) => unknown) =>
    vitestIt.each(cases)(name, trackBody(fn)),
});
async function settleBodies(maxMs = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), maxMs);
  });
  try {
    const r = await Promise.race([Promise.allSettled([...caseBodies]).then(() => 'drained' as const), expired]);
    if (r === 'expired') {
      const stuck = caseBodies.size;
      caseBodies.clear();
      throw new Error(`settleBodies(): ${stuck} case body(ies) still running after ${maxMs} ms; dropped so later cases are not blocked`);
    }
  } finally {
    clearTimeout(timer);
  }
}
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import { settleTogether, trackInflight } from '../test-utils/inflight-requests.js';
import type * as ChapterTake from '../workspace/chapter-take.js';
import type * as BookOpLock from '../workspace/book-op-lock.js';

type CommitTake = typeof ChapterTake.commitTake;

const SR = 24_000;
const SLUG = 'chapter-one';
const AUTHOR = 'Take Author';
const SERIES = 'Standalones';
const TITLE = 'Take Commit Story';
const MANUSCRIPT_ID = 'm_splice_take_commit';

const CHANGED = 'the chapter changed while this ran; retry';
const DISPLACED = 'Splice was displaced by another job for this chapter.';
const NO_AUDIO = 'Chapter has no rendered audio to splice — generate it first.';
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
  /* Thrown by `writeJsonAtomic` on the live segments (the lazy mint's write). */
  mint: null as null | (() => Error | undefined),
}));
/* Run inside the next calls of the base-read span's `ensureTakeIdentity`. */
let identityImpl: null | (() => void) = null;
/* Thrown by the next `withBookOp` call, before its callback runs. */
let acquireError: Error | null = null;
/* null -> the real commit. */
let commitImpl: ((real: CommitTake, ...args: Parameters<CommitTake>) => ReturnType<CommitTake>) | null =
  null;
let commitCalls: Array<Parameters<CommitTake>> = [];
/* Runs once the splice has staged its take and before it commits. */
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
    commitTake: (...args: Parameters<CommitTake>) => {
      commitCalls.push(args);
      return commitImpl ? commitImpl(actual.commitTake, ...args) : actual.commitTake(...args);
    },
    ensureTakeIdentity: async (...args: Parameters<typeof actual.ensureTakeIdentity>) => {
      identityImpl?.();
      return actual.ensureTakeIdentity(...args);
    },
  };
});
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BookOpLock>();
  return {
    ...actual,
    withBookOp: (...args: Parameters<typeof actual.withBookOp>) => {
      const error = args[2]?.backfill === false ? acquireError : null;
      if (error) {
        acquireError = null;
        return Promise.reject(error);
      }
      return actual.withBookOp(...args);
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
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...actual,
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      if (String(args[0]).endsWith(`${SLUG}.segments.json`)) {
        const error = faults.mint?.();
        if (error) throw error;
      }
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
vi.mock('../store/analysis-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/analysis-cache.js')>()),
  loadAnalysisCache: async () => ({
    chapters: { 1: [{ id: 2, chapterId: 1, characterId: 'castor', text: 'Castor line.' }] },
  }),
}));
vi.mock('../tts/synthesise-chapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/synthesise-chapter.js')>()),
  synthesiseChapter: async () => ({
    pcm: tone(0.3, 9000),
    sampleRate: SR,
    segments: [],
    durationSec: 0.3,
  }),
}));

let bookDir: string;
let audioRoot: string;
let statePath: string;
let app: Express;
let inflight: ReturnType<typeof trackInflight>;
/** supertest's request(), tracked from the moment it is sent (see inflight-requests.ts). */
const request = (target: Express) => inflight.request(target);
let bookId: string;
let mp3Bytes: Buffer;

function tone(durationSec: number, amp: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}

const segmentsFile = (extra: Record<string, unknown> = {}) => ({
  bookId,
  chapterId: 1,
  chapterTitle: 'Chapter 1',
  durationSec: 2.0,
  sampleRate: SR,
  modelKey: 'kokoro-v1',
  synthesizedAt: '2026-06-01T00:00:00.000Z',
  segments: [
    { groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: 1.0 },
    { groupIndex: 1, characterId: 'castor', sentenceIds: [2], startSec: 1.0, endSec: 2.0 },
  ],
  ...extra,
});

/* #5989 — env + module graph load at file level: importing the real generation router is seconds of
   transforms (~5x under CPU load) that blew beforeAll's hook budget; collection has no hook timeout. */
const workspaceRoot = mkdtempSync(join(tmpdir(), 'splice-take-commit-'));
process.env.WORKSPACE_DIR = workspaceRoot;

/* #2083 — sequential awaits, never Promise.all, beside async vi.mock factories. */
const { chapterSpliceRouter } = await import('./chapter-splice.js');
const generation = await import('./generation.js');
const coordination = await import('./chapter-job-coordination.js');
const paths = await import('../workspace/paths.js');
const mp3 = await import('../tts/mp3.js');
const take: typeof ChapterTake = await import('../workspace/chapter-take.js');
const lock: typeof BookOpLock = await import('../workspace/book-op-lock.js');
const fileLock = await import('../workspace/file-lock.js');
const verdictsIo = await import('../audio/render-integrity/verdicts-io.js');

beforeAll(async () => {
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
  mp3Bytes = await mp3.encodePcmToAudio(Buffer.concat([tone(1, 12000), tone(1, 3000)]), SR, {
    format: 'mp3',
    quality: 2,
  });

  app = express();
  inflight = trackInflight(app);
  app.use(express.json());
  app.use('/api/books', chapterSpliceRouter);
}, 120_000); // a cold import of the route graph on a loaded box

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 3 });
});

/* A fresh chapter for every test: one live take with NO take id, as a book
   imported after boot has. */
beforeEach(() => {
  faults.rename = null;
  faults.stamp = null;
  faults.mint = null;
  identityImpl = null;
  acquireError = null;
  commitImpl = null;
  commitCalls = [];
  betweenReadAndCommit = null;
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
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:02' }],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }),
  );
  writeFileSync(join(audioRoot, `${SLUG}.mp3`), mp3Bytes);
  writeFileSync(join(audioRoot, `${SLUG}.segments.json`), JSON.stringify(segmentsFile()));
  generation.__setCommitRetrySleepForTests(async () => {});
});

/* #5988: wait for a timed-out case's splice before the next beforeEach deletes the files it writes. */
afterEach(async () => {
  try {
    await settleTogether(inflight.settle(), settleBodies());
  } finally {
    generation.__setCommitRetrySleepForTests(null);
  }
});

type Frame = Record<string, unknown>;

const parseSse = (body: string): Frame[] =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice('data: '.length)) as Frame);

async function splice(body: Record<string, unknown> = {}): Promise<Frame[]> {
  const res = await request(app)
    .post(`/api/books/${encodeURIComponent(bookId)}/chapters/1/splice`)
    .send({ mode: 'remix', characterId: 'castor', gainDb: 6, ...body });
  return parseSse(res.text);
}

const failed = (frames: Frame[]): Frame | undefined => frames.find((f) => f.type === 'chapter_failed');
const completed = (frames: Frame[]): Frame | undefined =>
  frames.find((f) => f.type === 'splice_complete');
const files = () => readdirSync(audioRoot).sort();
const stagedParts = () => files().filter((f) => f.includes('.next-'));
const protocolLeftovers = () => files().filter((f) => /\.(next|discard)-|take-journal|\.tmp-/.test(f));
const readSegments = (name: string): { takeId?: string; synthesizedAt: string } =>
  JSON.parse(readFileSync(join(audioRoot, name), 'utf8'));
const liveTakeId = () => readSegments(`${SLUG}.segments.json`).takeId;
const previousTakeId = () => readSegments(`${SLUG}.previous.segments.json`).takeId;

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

describe('a splice commits against the take it read (#4320, D1)', () => {
  it('passes the live take id as the base of its commit', async () => {
    const a = await seedTakeA();

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0][2].base).toBe(a);
    expect(previousTakeId()).toBe(a);
    expect(liveTakeId()).toBe(commitCalls[0][1].takeId);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('positive control: a splice prepared after an Accept commits', async () => {
    await seedTakeA();
    const b = await renderTake();
    await accept();
    commitCalls = [];

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls[0][2].base).toBe(b);
    expect(previousTakeId()).toBe(b);
  });

  it('an Accept between the base read and the commit leaves the base live, so the splice commits', async () => {
    await seedTakeA();
    const b = await renderTake();
    betweenReadAndCommit = async () => {
      await accept();
    };

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(previousTakeId()).toBe(b);
  });

  it('ABA: render B then reject, and a splice prepared against A commits onto A', async () => {
    const a = await seedTakeA();
    await renderTake();
    await reject();
    expect(liveTakeId()).toBe(a);
    commitCalls = [];

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(commitCalls[0][2].base).toBe(a);
    expect(previousTakeId()).toBe(a);
  });

  it('ABA: a splice prepared against B is refused once a reject restores A, and leaves nothing staged', async () => {
    const a = await seedTakeA();
    const b = await renderTake();
    betweenReadAndCommit = async () => {
      await reject();
    };
    commitCalls = [];

    const frames = await splice();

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

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(CHANGED);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(b);
    expect(previousTakeId()).toBe(a);
    expect(stagedParts()).toEqual([]);
  });

  it('refuses a commit after an abort, leaving the live take and nothing staged', async () => {
    const a = await seedTakeA();
    betweenReadAndCommit = () => {
      coordination.abortInFlightSplice(bookId, 1);
    };

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(DISPLACED);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(a);
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('carries the untouched segments verdict rows and drops the re-recorded segment row (OD4)', async () => {
    await seedTakeA();
    const row = (characterId: string, sentenceIds: number[]) => ({
      characterId,
      sentenceIds,
      verdict: 'voice-match' as const,
      cosine: 0.9,
      severity: null,
      fixable: false,
      expectedEngine: 'kokoro',
      renderedEngine: 'kokoro',
      referenceKind: 'in-book' as const,
      windowed: false,
    });
    const verdictsPath = take.livePartPath(audioRoot, SLUG, 'verdicts');
    await verdictsIo.writeVerdicts(verdictsPath, [row('amy', [1]), row('castor', [2])]);

    const frames = await splice({ mode: 'rerecord', modelKey: 'kokoro-v1' });

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    const after = await verdictsIo.readVerdicts(verdictsPath);
    expect(after?.map((r) => r.characterId)).toEqual(['amy']);
  });
});

describe('hasPreviousAudio comes from the commit (#4320, N6)', () => {
  it('is true when the replaced take became the previous one', async () => {
    const frames = await splice();

    expect(completed(frames)?.hasPreviousAudio).toBe(true);
  });

  /* Step 0 quarantines the orphan sidecars of a chapter whose live audio is gone (spec
     §6.1 step 6), so a partial writer's base take is no longer live: it fails as
     changed, and no take or previous file results. */
  it('fails as changed, with no previous take, when the live audio vanished before the commit', async () => {
    betweenReadAndCommit = () => rmSync(join(audioRoot, `${SLUG}.mp3`));

    const frames = await splice();

    expect(completed(frames)).toBeUndefined();
    expect(frames.at(-1)).toMatchObject({
      type: 'chapter_failed',
      errorReason: 'the chapter changed while this ran; retry',
    });
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(false);
  });
});

describe('the base-read span (#4320, R7-5, R8-2)', () => {
  it('mints ids for an id-less book at its first splice', async () => {
    expect(liveTakeId()).toBeUndefined();
    let atPrepare: string | undefined;
    betweenReadAndCommit = () => {
      atPrepare = liveTakeId();
    };

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(atPrepare).toMatch(/^[a-z2-7]{16}$/);
    expect(commitCalls[0][2].base).toBe(atPrepare);
    expect(previousTakeId()).toBe(atPrepare);
  });

  it('ends the splice with the curated sentence when the mint fails, after three attempts', async () => {
    let attempts = 0;
    faults.mint = () => {
      attempts += 1;
      return fsError('EBUSY');
    };

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(fileLock.FS_FAILURE_REQUEST_ERROR);
    expectPathFree(failed(frames)?.errorReason);
    expect(failed(frames)).not.toHaveProperty('code');
    expect(frames.some((f) => f.type === 'splice_start')).toBe(false);
    expect(attempts).toBe(3);
    expect(commitCalls).toEqual([]);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('retries a failed record step and goes on when it clears', async () => {
    let left = 1;
    identityImpl = () => {
      if (left-- > 0) throw fsError('EBUSY');
    };

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
  });

  it.each(['EACCES', 'ENOSPC'])(
    'carries neither the workspace path nor the raw message when it throws %s',
    async (code) => {
      identityImpl = () => {
        throw fsError(code, join(audioRoot, `${SLUG}.segments.json`));
      };

      const frames = await splice();

      expect(failed(frames)?.errorReason).toBe(fileLock.FS_PERMANENT_FAILURE_REQUEST_ERROR);
      expectPathFree(failed(frames)?.errorReason);
    },
  );

  it('never sends the message of an error that is not an fs error', async () => {
    identityImpl = () => {
      throw new Error(`injected: could not read ${ABS}`);
    };

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(fileLock.FS_FAILURE_REQUEST_ERROR);
    expectPathFree(failed(frames)?.errorReason);
  });

  it('answers take_repair_pending, with its fixed sentence, for a journal stuck on a move step', async () => {
    identityImpl = () => {
      throw new take.TakeMoveStepError(SLUG, fsError('EPERM'));
    };

    const frames = await splice();

    expect(failed(frames)).toMatchObject({
      errorReason: take.TAKE_REPAIR_PENDING_ERROR,
      code: 'take_repair_pending',
    });
    expectPathFree(failed(frames)?.errorReason);
    expect(commitCalls).toEqual([]);
  });

  it('answers the curated contention sentence when book-op is not acquired', async () => {
    acquireError = new fileLock.LockAcquisitionTimeoutError(`book-op:${ABS}`, 10_000);

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(fileLock.LOCK_CONTENTION_REQUEST_ERROR);
    expectPathFree(failed(frames)?.errorReason);
    expect(commitCalls).toEqual([]);
  });

  it('answers the fixed sentence for conflicting recovery records', async () => {
    identityImpl = () => {
      throw new take.TakeJournalConflictError(SLUG, 2);
    };

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(take.TAKE_JOURNAL_CONFLICT_ERROR);
    expect(failed(frames)).not.toHaveProperty('code');
  });

  it('refuses a live take with no segments as needing a re-render', async () => {
    rmSync(join(audioRoot, `${SLUG}.segments.json`));

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(RE_RENDER);
  });

  it('refuses a chapter with no audio', async () => {
    rmSync(join(audioRoot, `${SLUG}.mp3`));

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(NO_AUDIO);
  });
});

describe('a splice commit that cannot run yet, or fails (#4320, D2, D4)', () => {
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

  it('retries a held file between spans over the same staged set', async () => {
    holdLiveAudio(2);
    const asked: number[] = [];
    generation.__setCommitRetrySleepForTests(async (ms) => {
      asked.push(ms);
    });

    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    expect(asked).toEqual([1000, 2000]);
    expect(commitCalls).toHaveLength(3);
    expect(new Set(commitCalls.map((c) => c[1].takeId)).size).toBe(1);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('gives up on a file that stays held, with the in-use sentence, and removes the staged set', async () => {
    const a = await seedTakeA();
    process.env.CHAPTER_NO_PROGRESS_MS = '40';
    holdLiveAudio();
    generation.__setCommitRetrySleepForTests(
      () => new Promise<void>((resolve) => setTimeout(resolve, 15)),
    );

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(IN_USE);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(a);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('stops retrying when the splice is displaced during a wait', async () => {
    const a = await seedTakeA();
    holdLiveAudio();
    generation.__setCommitRetrySleepForTests(async () => {
      coordination.abortInFlightSplice(bookId, 1);
    });

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(DISPLACED);
    expect(liveTakeId()).toBe(a);
    expect(commitCalls).toHaveLength(1);
    expect(protocolLeftovers()).toEqual([]);
  });

  it('answers take_repair_pending when the commit is blocked on a move step', async () => {
    commitImpl = async () => ({ outcome: 'repair-pending' });

    const frames = await splice();

    expect(failed(frames)).toMatchObject({
      errorReason: take.TAKE_REPAIR_PENDING_ERROR,
      code: 'take_repair_pending',
    });
    /* #5034 — only `take_details_pending` owes an entry. */
    expect(failed(frames)).not.toHaveProperty('revisionId');
  });

  it('answers the fixed sentence when the commit meets conflicting recovery records', async () => {
    /* `commitTake` removes the staged set itself before it throws this, so the
       stand-in leaves nothing to assert about it. */
    commitImpl = async () => {
      throw new take.TakeJournalConflictError(SLUG, 2);
    };

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(take.TAKE_JOURNAL_CONFLICT_ERROR);
  });

  it('says the take was saved when a step after the install fails', async () => {
    const a = await seedTakeA();
    faults.stamp = fsError('EBUSY', join(bookDir, '.audiobook', 'state.json'));

    const frames = await splice();

    expect(failed(frames)).toMatchObject({
      errorReason: DETAILS_PENDING,
      code: 'take_details_pending',
      /* #5034 — the entry this take owes, so a client waits for exactly that one. */
      revisionId: `revision:1:${commitCalls[0][1].takeId}`,
    });
    expectPathFree(failed(frames)?.errorReason);
    expect(completed(frames)).toBeUndefined();
    expect(liveTakeId()).toBe(commitCalls[0][1].takeId);
    expect(previousTakeId()).toBe(a);
  });
});

describe('a splice asks for a partial score pass from its exit path (#4320, E5, E7)', () => {
  it('asks once for a committed remix, with the take\'s key, deregistered and outside any span', async () => {
    const frames = await splice();

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    await vi.waitFor(() => expect(scoringRequests()).toHaveLength(1));
    const [asked] = scoringRequests();
    expect(asked.trigger).toMatchObject({
      source: 'partial',
      bookId,
      bookDir,
      runModelKey: 'kokoro-v1',
      justFinalizedSlugs: [SLUG],
      chapters: [expect.objectContaining({ id: 1, slug: SLUG })],
    });
    expect(asked.trigger).not.toHaveProperty('keep');
    expect(asked.spliceRegistered).toBe(false);
    await expect(asked.bookOpFree).resolves.toBe(true);
  });

  it("asks with the request's model key for a re-record", async () => {
    const frames = await splice({ mode: 'rerecord', modelKey: 'qwen3-tts-0.6b' });

    expect(completed(frames), JSON.stringify(frames)).toBeTruthy();
    await vi.waitFor(() => expect(scoringRequests()).toHaveLength(1));
    expect(scoringRequests()[0].trigger.runModelKey).toBe('qwen3-tts-0.6b');
  });

  it('asks for a take that committed although a later step failed', async () => {
    faults.stamp = fsError('EBUSY', join(bookDir, '.audiobook', 'state.json'));

    const frames = await splice();

    expect(failed(frames)?.code).toBe('take_details_pending');
    await vi.waitFor(() => expect(scoringRequests()).toHaveLength(1));
    expect(scoringRequests()[0]).toMatchObject({
      trigger: { source: 'partial', justFinalizedSlugs: [SLUG] },
      spliceRegistered: false,
    });
  });

  it('asks for nothing when no take was committed', async () => {
    await seedTakeA();
    betweenReadAndCommit = async () => {
      await renderTake();
    };

    const frames = await splice();

    expect(failed(frames)?.errorReason).toBe(CHANGED);
    expect(scoringRequests()).toEqual([]);
  });
});
