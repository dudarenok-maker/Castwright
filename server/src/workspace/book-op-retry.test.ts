/* #4320 (R4-10) — `withBookOpRetry`: a PRE-ENTRY book-op acquisition timeout is
   retried up to twice more; a timeout from inside the span never is. Also pins
   that `runBookJob`'s registration goes through it. */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Every `withKeyLock` call, by key: one entry per acquisition attempt.
   `file-lock.ts` imports nothing, so wrapping it is safe. */
const acquired = vi.hoisted(() => ({ keys: [] as string[] }));

vi.mock('./file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-lock.js')>();
  return {
    ...actual,
    withKeyLock: <T>(key: string, fn: () => Promise<T>, timeoutMs?: number): Promise<T> => {
      acquired.keys.push(key);
      return actual.withKeyLock(key, fn, timeoutMs);
    },
  };
});

/* Short enough to expire in a test, long enough that a release made as soon as
   the second attempt is queued lands well inside it. */
const BUDGET_MS = 250;

let workspaceRoot: string;
let jobs: typeof import('./book-jobs.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');
let fileLock: typeof import('./file-lock.js');

function seedBook(title: string): string {
  const bookId = paths.makeBookId('A', 'S', title);
  const bookDir = join(paths.BOOKS_ROOT, 'A', 'S', title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `ms-${bookId}`,
      title,
      author: 'A',
      series: 'S',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  return bookId;
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

/** Hold `key` until `release()`; resolves once the lock is held. */
async function hold(key: string): Promise<{ release: () => Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let held = false;
  const holder = fileLock.withKeyLock(key, async () => {
    held = true;
    await gate;
  });
  await until(() => held);
  acquired.keys.length = 0;
  return {
    release: async () => {
      open();
      await holder;
    },
  };
}

const attemptsOn = (key: string): number => acquired.keys.filter((k) => k === key).length;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-book-op-retry-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential on purpose: #2083, a `Promise.all` of dynamic imports can race
     the async `vi.mock` factory. */
  fileLock = await import('./file-lock.js');
  paths = await import('./paths.js');
  lock = await import('./book-op-lock.js');
  jobs = await import('./book-jobs.js');
});

beforeEach(() => {
  acquired.keys.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('withBookOpRetry', () => {
  it('retries a pre-entry timeout and runs fn once, told which attempt it is', async () => {
    const bookId = seedBook('Lands');
    const key = `book-op:${bookId}`;
    const holder = await hold(key);
    const fn = vi.fn(async (book: import('./book-op-lock.js').BookHandle, attempt: number) => {
      expect(book.held).toBe(true);
      return attempt;
    });
    const pending = lock.withBookOpRetry(bookId, fn, { timeoutMs: BUDGET_MS });
    await until(() => attemptsOn(key) === 2);
    await holder.release();
    expect(await pending).toBe(2);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives up with the curated contention error only after the third acquisition', async () => {
    const bookId = seedBook('Exhausts');
    const key = `book-op:${bookId}`;
    const holder = await hold(key);
    const fn = vi.fn(async () => 'ran');
    const err = await lock
      .withBookOpRetry(bookId, fn, { timeoutMs: 30 })
      .catch((e: unknown) => e);
    expect(attemptsOn(key)).toBe(3);
    expect((err as Error).message).toBe(fileLock.LOCK_CONTENTION_REQUEST_ERROR);
    expect(fileLock.isLockAcquisitionTimeout(err)).toBe(true);
    expect(fn).not.toHaveBeenCalled();
    await holder.release();
  });

  it('never retries a timeout thrown from inside the span', async () => {
    const bookId = seedBook('Entered');
    const key = `book-op:${bookId}`;
    const inner = await hold('retry-test-inner');
    const fn = vi.fn(async () => fileLock.withKeyLock('retry-test-inner', async () => 'inner', 30));
    const err = await lock
      .withBookOpRetry(bookId, fn, { timeoutMs: BUDGET_MS })
      .catch((e: unknown) => e);
    expect(fileLock.isLockAcquisitionTimeout(err)).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(attemptsOn(key)).toBe(1);
    await inner.release();
  });

  it('does not retry an error that is not a lock timeout', async () => {
    const bookId = seedBook('OtherError');
    const fn = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(lock.withBookOpRetry(bookId, fn)).rejects.toThrow('boom');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(attemptsOn(`book-op:${bookId}`)).toBe(1);
  });

  it('passes BOOK_GONE through after one acquisition', async () => {
    const fn = vi.fn(async () => 'ran');
    expect(await lock.withBookOpRetry('ghost__standalones__ghost', fn)).toBe(lock.BOOK_GONE);
    expect(fn).not.toHaveBeenCalled();
    expect(attemptsOn('book-op:ghost__standalones__ghost')).toBe(1);
  });
});

describe('runBookJob registration', () => {
  it('retries a pre-entry timeout, then registers and runs the job once', async () => {
    const bookId = seedBook('JobLands');
    const key = `book-op:${bookId}`;
    const holder = await hold(key);
    const fn = vi.fn(async () => 'ran');
    const pending = jobs.runBookJob(bookId, 'render', fn, { timeoutMs: BUDGET_MS });
    /* Attach before awaiting anything else, so a first-attempt rejection is
       never "unhandled". */
    const outcome = pending.catch((e: unknown) => e);
    await until(() => attemptsOn(key) === 2);
    await holder.release();
    const registered = (await outcome) as { done: Promise<string> };
    expect(await registered.done).toBe('ran');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(jobs.bookJobKinds(bookId)).toEqual([]);
  });

  it('rejects only after the third acquisition, registering nothing', async () => {
    const bookId = seedBook('JobExhausts');
    const key = `book-op:${bookId}`;
    const holder = await hold(key);
    const fn = vi.fn(async () => 'ran');
    const err = await jobs
      .runBookJob(bookId, 'render', fn, { timeoutMs: 30 })
      .catch((e: unknown) => e);
    expect(attemptsOn(key)).toBe(3);
    expect((err as Error).message).toBe(fileLock.LOCK_CONTENTION_REQUEST_ERROR);
    expect(fn).not.toHaveBeenCalled();
    expect(jobs.bookJobKinds(bookId)).toEqual([]);
    await holder.release();
  });
});
