/* #4319 review pass 3 — `unlinkWithRetry`, reached through its live caller
   `unlinkTakeJournal`. `unlink` is mocked so a failure can be scripted: a
   transient one that clears on retry, a permanent one, and ENOENT (the goal
   state of an unlink, so it counts as success at once). Each test names the
   mutation that turns it red. */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const plan = { failTimes: 0, always: false, code: 'EBUSY', calls: 0, armed: false };

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    unlink: vi.fn(async (...args: Parameters<typeof real.unlink>) => {
      if (plan.armed) plan.calls += 1;
      if (plan.armed && (plan.always || plan.failTimes > 0)) {
        plan.failTimes -= 1;
        throw Object.assign(new Error(`${plan.code}: injected unlink failure`), { code: plan.code });
      }
      return real.unlink(...args);
    }),
  };
});

let workspaceRoot: string;
let bookDir: string;
let journal: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-unlink-retry-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
}, 60_000);

beforeEach(() => {
  plan.failTimes = 0;
  plan.always = false;
  plan.code = 'EBUSY';
  plan.calls = 0;
  plan.armed = false;
  bookDir = mkdtempSync(join(workspaceRoot, 'book-'));
  journal = join(bookDir, 'ch-01.take-journal.json');
  writeFileSync(journal, 'x');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

/* A book folder with no `bookId` runs `fn` on a held unaddressed handle, which is
   all `unlinkTakeJournal` asks of its caller. The mock counts from here on. */
async function unlinkJournal(): Promise<void> {
  const out = await lock.withBookOpAtDir(bookDir, (handle) => {
    plan.armed = true;
    return take.unlinkTakeJournal(handle, journal);
  });
  plan.armed = false;
  if (out === lock.BOOK_GONE) throw new Error('book gone');
}

describe('unlinkWithRetry (reached through unlinkTakeJournal)', () => {
  it('a transient failure that clears on retry still removes the file (M3: a bare unlink turns this red)', async () => {
    plan.failTimes = 1;

    await unlinkJournal();

    expect(plan.calls).toBe(2);
    expect(existsSync(journal)).toBe(false);
  });

  it('ENOENT is the goal state: a file that vanished counts as removed at once, with no retry wait (unlinkWithRetry retrying ENOENT turns this red)', async () => {
    plan.always = true;
    plan.code = 'ENOENT';
    const t0 = Date.now();

    await unlinkJournal();

    expect(plan.calls).toBe(1);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('a non-retryable code throws at once, with no retry (unlinkWithRetry retrying every code turns this red)', async () => {
    plan.always = true;
    plan.code = 'EISDIR';

    await expect(unlinkJournal()).rejects.toThrow(/EISDIR/);

    expect(plan.calls).toBe(1);
    expect(existsSync(journal)).toBe(true);
  });
});
