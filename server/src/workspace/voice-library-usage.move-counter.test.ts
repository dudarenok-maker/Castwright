/* #5426 PR #5487 review passes 2-3 -- the move counter in voice-library-usage.ts's
   `walkConfirmedCasts`, driven through its two consumers:
     - `scanLibraryVoiceUsage` refuses when a move began during the walk (any
       epoch rise), so a book moved into a folder it already listed cannot read as
       "does not use the voice";
     - `clearLibraryVoiceReferences` takes each book's book-op INSIDE the walk, so
       a rename queued behind one book's clear step is expected (#3711): it refuses
       only when a book was left uncleared, never because a book it HAD
       cleared moved on afterwards.
   A REAL `moveBookFolder` is fired from a hook on the walk's own state.json read.
   Order independent: roles (first / second / third walked) are read back from the
   same `readdirSync` listing the walk uses, never assumed to sort. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATE_BACKUP_KEEP } from './state-migrate.js';

interface Hook {
  path: string;
  nth: number;
  seen: number;
  fn: () => Promise<void> | void;
}
const hooks = vi.hoisted(() => [] as Hook[]);

vi.mock('./state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-migrate.js')>();
  return {
    ...actual,
    readStateJsonWithRecovery: async (path: string) => {
      const out = await actual.readStateJsonWithRecovery(path);
      for (const h of hooks) {
        if (h.path !== path) continue;
        h.seen += 1;
        if (h.seen === h.nth) await h.fn();
      }
      return out;
    },
  };
});

/* Pass-through `readdir` that only times the duplicate-id count's listings (the walk lists with
   the sync `readdirSync`, so it never reaches this). */
interface ListHook {
  path: string;
  nth: number;
  seen: number;
  fn: () => Promise<void> | void;
}
const listHooks = vi.hoisted(() => [] as ListHook[]);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (path: unknown, ...rest: unknown[]) => {
      for (const h of listHooks) {
        if (h.path !== path) continue;
        h.seen += 1;
        if (h.seen === h.nth) await h.fn();
      }
      return (actual.readdir as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readdir,
  };
});

const UUID = 'lib-uuid-moved';

let workspaceRoot: string;
let paths: typeof import('./paths.js');
let bookOp: typeof import('./book-op-lock.js');
let usage: typeof import('./voice-library-usage.js');
let scanBlind: typeof import('./scan-blind.js');
let bookLock: typeof import('./book-lock.js');
let relist: typeof import('./move-relist.js');
let fileLock: typeof import('./file-lock.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-usage-move-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  paths = await import('./paths.js');
  bookOp = await import('./book-op-lock.js');
  usage = await import('./voice-library-usage.js');
  scanBlind = await import('./scan-blind.js');
  bookLock = await import('./book-lock.js');
  relist = await import('./move-relist.js');
  fileLock = await import('./file-lock.js');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

afterEach(() => {
  hooks.length = 0;
  listHooks.length = 0;
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  bookOp.__bookDirIndexForTest().clear();
  bookOp.__duplicateBookIdsForTest().clear();
});

function seed(author: string, series: string, title: string, bookId: string, castConfirmed: boolean, uses: boolean): string {
  const dir = join(paths.BOOKS_ROOT, author, series, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({ bookId, title, author, series, isStandalone: false, castConfirmed, chapters: [], language: 'en' }),
  );
  writeFileSync(
    paths.castJsonPath(dir),
    JSON.stringify({
      characters: [
        { id: 'hero', name: 'Hero', ...(uses ? { overrideTtsVoices: { qwen: { name: 'qwen-x', libraryUuid: UUID } } } : {}) },
      ],
    }),
  );
  return dir;
}

const listed = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
const at = (...p: string[]) => join(paths.BOOKS_ROOT, ...p);
const usesVoice = (dir: string): boolean => readFileSync(paths.castJsonPath(dir), 'utf8').includes(UUID);
const onRead = (dir: string, nth: number, fn: () => Promise<void> | void) =>
  hooks.push({ path: paths.stateJsonPath(dir), nth, seen: 0, fn });
const fired = () => hooks.every((h) => h.seen >= h.nth);
const moveBook = (bookId: string, from: string, to: [string, string, string]) => async () => {
  await bookOp.withBookOp(
    bookId,
    (b) =>
      bookOp.moveBookFolder(b, join(paths.BOOKS_ROOT, ...to), (f) => ({ ...f, author: to[0], series: to[1], title: to[2] })),
    { hintDir: from },
  );
};

/* Three authors (first / second / third WALKED), each with one book `B` in series `S`. */
function threeBooks(uses: boolean, confirmed: boolean) {
  for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'B', `${a}-b`.toLowerCase(), confirmed, uses);
  const [a0, a1, a2] = listed(paths.BOOKS_ROOT);
  const id = (a: string) => `${a}-b`.toLowerCase();
  return { a0, a1, a2, id, b: (a: string) => at(a, 'S', 'B') };
}

/* The hidden book: confirmed unless asked otherwise, using the voice, in the third author's series `S2`
   beside a sibling that keeps the folder from being pruned when it leaves. */
function hiddenBook(confirmed = true) {
  const t = threeBooks(false, false);
  const x = seed(t.a2, 'S2', 'X', 'x-book', confirmed, true);
  seed(t.a2, 'S2', 'Y', 'y-book', false, false);
  return { ...t, x };
}

describe('DELETE clearing: a rename queued behind a cleared book does not over-refuse', () => {
  it('1. a book cleared by its step then moved on (three more books walked after): clears every book', async () => {
    const t = threeBooks(true, true);
    /* The rename that was queued behind the first book's clear lands while the second is read. */
    onRead(t.b(t.a1), 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B-renamed']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
    expect(usesVoice(at(t.a0, 'S', 'B-renamed'))).toBe(false);
    expect(usesVoice(t.b(t.a1))).toBe(false);
    expect(usesVoice(t.b(t.a2))).toBe(false);
  });

  it('2. a confirmed book moved into a folder the walk had listed is refused, never left uncleared silently', async () => {
    const t = hiddenBook();
    onRead(t.b(t.a1), 1, moveBook('x-book', t.x, [t.a0, 'S', 'X']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(usesVoice(at(t.a0, 'S', 'X'))).toBe(true);
  });

  it('2b. an unconfirmed book that uses the voice, moved into a folder the walk had listed, is refused too', async () => {
    const t = hiddenBook(false);
    onRead(t.b(t.a1), 1, moveBook('x-book', t.x, [t.a0, 'S', 'X']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(usesVoice(at(t.a0, 'S', 'X'))).toBe(true);
  });

  it('2c. a book that waits for its analysis, moved into a folder the walk had listed, is refused too', async () => {
    const t = hiddenBook(false);
    writeFileSync(paths.castReuseCarryoverJsonPath(t.x), readFileSync(paths.castJsonPath(t.x), 'utf8'));
    rmSync(paths.castJsonPath(t.x));
    onRead(t.b(t.a1), 1, moveBook('x-book', t.x, [t.a0, 'S', 'X']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(readFileSync(paths.castReuseCarryoverJsonPath(at(t.a0, 'S', 'X')), 'utf8')).toContain(UUID);
  });

  it('3. a confirmed book with no bookId, then an unrelated move: not refused', async () => {
    const t = threeBooks(false, false);
    const legacy = seed(t.a1, 'S', 'L', 'placeholder', true, true);
    writeFileSync(
      paths.stateJsonPath(legacy),
      JSON.stringify({ title: 'L', author: t.a1, series: 'S', isStandalone: false, castConfirmed: true, chapters: [], language: 'en' }),
    );
    onRead(legacy, 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B2']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
    expect(usesVoice(legacy)).toBe(false);
  });
});

describe('DELETE clearing: duplicate-bookId twins (#3714)', () => {
  it('4. twins both cleared, then an unrelated move: refused (fail closed for a duplicated id, #5552)', async () => {
    const t = threeBooks(false, false);
    const t1 = seed(t.a1, 'S', 'T', 'dup-twin', true, true);
    const t2 = seed(t.a2, 'S', 'T', 'dup-twin', true, true);
    /* An unconfirmed book moves while the second twin is read: the epoch rises. The folder-keyed
       skips cannot tell twins apart, so a walk that touched the duplicated id refuses. */
    onRead(t2, 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B2']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(usesVoice(t1)).toBe(false);
    expect(usesVoice(t2)).toBe(false);
  });

  it('P4. twin T1 cleared then deleted, twin T2 renamed onto its folder: refused, never left behind', async () => {
    const t = threeBooks(false, false);
    const t1 = seed(t.a0, 'S', 'T', 'dup-twin', true, true);
    const t2 = seed(t.a2, 'S', 'T', 'dup-twin', true, true);
    onRead(t.b(t.a1), 1, async () => {
      rmSync(t1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await moveBook('dup-twin', t2, [t.a0, 'S', 'T'])();
    });

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    /* What a resolve would have hidden. */
    expect(usesVoice(at(t.a0, 'S', 'T'))).toBe(true);
  });

  /* P4 with T2's state.json recoverable from a backup slot (`.bak.1` to `.bak.STATE_BACKUP_KEEP`, every
     slot the recovering readers use): the walk, the resolver and the move all see T2 as a twin, so the
     holder count must read it the same way and not as "no book" (#5552 passes 1-2). */
  const SLOTS = Array.from({ length: STATE_BACKUP_KEEP }, (_, i) => i + 1);
  it.each(
    SLOTS.flatMap((slot) => [
      [slot, 'corrupt main', (sp: string) => writeFileSync(sp, '{ not json')] as const,
      [slot, 'missing main (stranded book)', (sp: string) => rmSync(sp)] as const,
    ]),
  )('P4c. twin T2 recoverable from .bak.%i (%s): counted as a holder, so any epoch rise refuses', async (slot, _n, break_) => {
    const t = threeBooks(false, false);
    const t1 = seed(t.a0, 'S', 'T', 'dup-twin', true, true);
    const t2 = seed(t.a2, 'S', 'T', 'dup-twin', true, true);
    const sp = paths.stateJsonPath(t2);
    writeFileSync(`${sp}.bak.${slot}`, readFileSync(sp, 'utf8'));
    break_(sp);
    onRead(t.b(t.a1), 1, async () => {
      rmSync(t1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await moveBook('dup-twin', t2, [t.a0, 'S', 'T'])();
    });

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(usesVoice(at(t.a0, 'S', 'T'))).toBe(true);
  });

  it('P4e. an unrelated book with a corrupt but recoverable main is counted, not uncertain: an unrelated move does not refuse', async () => {
    const t = threeBooks(true, true);
    const sp = paths.stateJsonPath(t.b(t.a2));
    writeFileSync(`${sp}.bak.1`, readFileSync(sp, 'utf8'));
    writeFileSync(sp, '{ not json');
    onRead(t.b(t.a1), 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B-renamed']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
  });

  it('P4d. a folder with no state.json and no backup is not an uncertain count: an unrelated move does not refuse', async () => {
    const t = threeBooks(true, true);
    mkdirSync(join(paths.BOOKS_ROOT, t.a0, 'S', 'Empty'), { recursive: true });
    onRead(t.b(t.a1), 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B-renamed']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
  });

  /* #5552 pass 1: a move that BEGAN during count attempt 1 (epoch +1, parked on T2's state-json lock)
     lands its rename during attempt 2, whose epoch is then unchanged: T2 moves from a folder not yet
     counted into one already counted, and the count would read one holder. The retry must wait for
     the move to settle (and require `inFlight` 0 at both ends), so the count refuses instead. */
  it('P5. a move begun in count attempt 1 and parked on its state-json lock lands in attempt 2: refused, never accepted', async () => {
    const t = threeBooks(false, false);
    seed(t.a1, 'S', 'P', 'p-book', true, true);
    seed(t.a1, 'X', 'Q', 'q-book', true, true);
    const [s0, s1] = listed(at(t.a1));
    const t1 = seed(t.a0, 'S', 'T', 'dup-twin', true, true);
    const a3 = 'Au4';
    const t2 = seed(a3, 'S', 'T', 'dup-twin', true, true);
    seed(a3, 'S', 'Q', 'q2-book', true, true);
    const authors = listed(paths.BOOKS_ROOT);
    expect(authors[0]).toBe(t.a0);
    expect(authors[3]).toBe(a3);
    const moved = at(t.a1, s1, 'T');

    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const holding = fileLock.withStateJsonLock(paths.stateJsonPath(t2), () => gate);
    let moving: Promise<unknown> | undefined;
    const epoch0 = bookOp.bookMoveState().epoch;
    /* Attempt 1's root listing: T2 starts moving to a folder the count will already have listed. */
    listHooks.push({
      path: paths.BOOKS_ROOT,
      nth: 1,
      seen: 0,
      fn: async () => {
        moving = moveBook('dup-twin', t2, [t.a1, s1, 'T'])();
        await vi.waitFor(() => expect(bookOp.bookMoveState().epoch).toBe(epoch0 + 1));
      },
    });
    /* Attempt 2, after the first two authors are counted: the lock frees and the rename lands. */
    listHooks.push({
      path: at(t.a2),
      nth: 2,
      seen: 0,
      fn: async () => {
        releaseLock();
        await holding;
        await moving;
      },
    });
    /* The walk's read of the second author's first series' book: T1 goes, T2 takes its folder. */
    onRead(at(t.a1, s0, 'P'), 1, async () => {
      rmSync(t1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await moveBook('dup-twin', moved, [t.a0, 'S', 'T'])();
    });

    const budget = relist.relistSettleBudget.ms;
    relist.relistSettleBudget.ms = 60;
    try {
      const err = await usage.clearLibraryVoiceReferences(UUID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(scanBlind.ScanBlindError);
      expect((err as InstanceType<typeof scanBlind.ScanBlindError>).detail).toBe('a book move did not finish before the count');
    } finally {
      relist.relistSettleBudget.ms = budget;
      releaseLock();
      await holding;
      await moving?.catch?.(() => undefined);
    }
    /* Refused before any walk: T1 was neither cleared nor deleted. */
    expect(usesVoice(t1)).toBe(true);
    expect(fired()).toBe(false);
  });

  /* #5552 pass 2: a move whose path claim is granted in the microtask gap between the count's settle
     check and its `before` read enters `trackMove` (epoch +1, inFlight 1) before `before` is taken, so
     `before` is `{E+1, 1}`. If its rename lands during the count, `after` is `{E+1, 0}`: an attempt that
     checks only the end would accept it, missing a twin moved from a folder not yet counted into one
     already counted. The delay between starting the move and the call is not pinned to one microtask
     count: every delay in the range refuses (some land the claim in the gap, the rest before or after it). */
  it.each(Array.from({ length: 10 }, (_, i) => i))(
    'P5b. a move already in flight when a count attempt starts, landing during it (start delay %i microtasks): refused, never accepted',
    async (delay) => {
      const t = threeBooks(false, false);
      seed(t.a1, 'S', 'P', 'p-book', true, true);
      seed(t.a1, 'X', 'Q', 'q-book', true, true);
      const [s0, s1] = listed(at(t.a1));
      const t1 = seed(t.a0, 'S', 'T', 'dup-twin', true, true);
      const a3 = 'Au4';
      const t2 = seed(a3, 'S', 'T', 'dup-twin', true, true);
      seed(a3, 'S', 'Q', 'q2-book', true, true);
      const moved = at(t.a1, s1, 'T');

      /* Hold T2's book-op handle and its state-json lock: the move parks inside `trackMove`. */
      let releaseOp!: () => void;
      const opGate = new Promise<void>((resolve) => {
        releaseOp = resolve;
      });
      let handle: Parameters<typeof bookOp.moveBookFolder>[0] | undefined;
      const holdingOp = bookOp.withBookOp(
        'dup-twin',
        async (b) => {
          handle = b;
          await opGate;
        },
        { hintDir: t2 },
      );
      await vi.waitFor(() => expect(handle).toBeDefined());
      let releaseLock!: () => void;
      const lockGate = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const holding = fileLock.withStateJsonLock(paths.stateJsonPath(t2), () => lockGate);

      const moving = bookOp.moveBookFolder(handle!, moved, (f) => ({ ...f, author: t.a1, series: s1, title: 'T' }));
      moving.catch(() => undefined);
      for (let i = 0; i < delay; i++) await Promise.resolve();

      /* Mid-count: the lock frees and the rename lands, into a folder already counted. */
      listHooks.push({
        path: at(t.a2),
        nth: 1,
        seen: 0,
        fn: async () => {
          releaseLock();
          await holding;
          await moving.catch(() => undefined);
          releaseOp();
          await holdingOp;
        },
      });
      /* The walk's read of the second author's first series' book: T1 goes, T2 takes its folder. */
      onRead(at(t.a1, s0, 'P'), 1, async () => {
        rmSync(t1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        await moveBook('dup-twin', moved, [t.a0, 'S', 'T'])();
      });

      const budget = relist.relistSettleBudget.ms;
      relist.relistSettleBudget.ms = 60;
      try {
        await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
      } finally {
        relist.relistSettleBudget.ms = budget;
        releaseLock();
        await holding;
        await moving.catch(() => undefined);
        releaseOp();
        await holdingOp;
      }
    },
  );

  it('P4b. a twin already in the known-duplicate set: any epoch rise refuses', async () => {
    const t = threeBooks(false, false);
    const solo = seed(t.a1, 'S', 'T', 'dup-solo', true, true);
    bookOp.__duplicateBookIdsForTest().add('dup-solo');
    onRead(solo, 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B2']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
  });
});

describe('scanLibraryVoiceUsage: a book moved into a folder the walk had listed refuses', () => {
  it('5. control reads the voice as used; with the move the scan refuses instead of reporting it unused', async () => {
    const t = hiddenBook();
    expect(await usage.scanLibraryVoiceUsage(UUID)).toHaveLength(1);
    onRead(t.b(t.a1), 1, moveBook('x-book', t.x, [t.a0, 'S', 'X']));

    await expect(usage.scanLibraryVoiceUsage(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
  });

  it('5b. the scan refuses when an unconfirmed user is moved into a folder it had listed', async () => {
    const t = hiddenBook(false);
    expect(await usage.scanLibraryVoiceUsage(UUID)).toHaveLength(1);
    onRead(t.b(t.a1), 1, moveBook('x-book', t.x, [t.a0, 'S', 'X']));

    await expect(usage.scanLibraryVoiceUsage(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
  });
});

/* PR #5487 review pass 3 (A): a folder is "handled" for the BOOK decided there, so a
   path that changes hands (one book renamed away, another renamed onto its old
   folder) is never mistaken for the book already written. The call either
   refuses or clears every book -- never returns with one left behind. */
async function clearedOrRefused(): Promise<'cleared' | 'refused'> {
  try {
    await usage.clearLibraryVoiceReferences(UUID);
    return 'cleared';
  } catch (e) {
    expect(e).toBeInstanceOf(scanBlind.ScanBlindError);
    return 'refused';
  }
}

describe('DELETE clearing: a folder that changed hands is not read as already handled (pass 3 A)', () => {
  it('A1. through the step: W cleared, W renamed away, X renamed onto its folder before X is reached', async () => {
    const t = threeBooks(false, false);
    const w = seed(t.a0, 'S', 'W', 'w-book', true, true);
    const x = seed(t.a2, 'S', 'X', 'x-book', true, true);
    seed(t.a2, 'S', 'Z', 'z-book', false, false);
    /* Right after the walk's lock-free read of X: W (already cleared) leaves, X takes its path. */
    onRead(x, 1, async () => {
      await moveBook('w-book', w, [t.a0, 'S', 'W2'])();
      await moveBook('x-book', x, [t.a0, 'S', 'W'])();
      /* The walk reads X's cast.json at its old path next (it is yielded, then stepped):
         leave one there so X still reaches its book-op step. */
      mkdirSync(join(x, '.audiobook'), { recursive: true });
      writeFileSync(paths.castJsonPath(x), JSON.stringify({ characters: [{ id: 'hero', name: 'Hero' }] }));
    });

    const outcome = await clearedOrRefused();
    expect(fired()).toBe(true);
    if (outcome === 'cleared') expect(usesVoice(at(t.a0, 'S', 'W'))).toBe(false);
    expect(usesVoice(at(t.a0, 'S', 'W2'))).toBe(false);
  });

  it('A2. through the re-list: B cleared and renamed away, C (never stepped) renamed onto its folder', async () => {
    const t = threeBooks(false, false);
    const b = seed(t.a0, 'S', 'Q', 'q-book', true, true);
    const c = seed(t.a2, 'S', 'C', 'c-book', true, true);
    seed(t.a2, 'S', 'Z', 'z-book', false, false);
    /* While the second author's book is read (the third author's series is not listed yet). */
    onRead(t.b(t.a1), 1, async () => {
      await moveBook('q-book', b, [t.a0, 'S', 'Q2'])();
      await moveBook('c-book', c, [t.a0, 'S', 'Q'])();
    });

    const outcome = await clearedOrRefused();
    expect(fired()).toBe(true);
    if (outcome === 'cleared') expect(usesVoice(at(t.a0, 'S', 'Q'))).toBe(false);
    expect(outcome).toBe('refused');
  });
});

describe('DELETE clearing: a move counted before the re-list but landing during it (pass 3 B)', () => {
  it('B1. a parked second move of the hidden book lands in a folder the re-list already listed', async () => {
    const t = hiddenBook();
    /* No characters, so no step reads its state again: its second read is the re-list's. */
    emptyCast(t.b(t.a0));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let parked: Promise<void> | undefined;
    let moving: Promise<unknown> | undefined;
    /* While the walk reads the second author's book: X jumps into a listed folder, then
       starts a SECOND move that counts itself and parks on X's book lock. */
    onRead(t.b(t.a1), 1, async () => {
      await moveBook('x-book', t.x, [t.a1, 'S', 'X'])();
      parked = bookLock.withBookLock('x-book', () => gate);
      moving = bookOp.withBookOp(
        'x-book',
        (b) => bookOp.moveBookFolder(b, at(t.a0, 'S', 'X2'), (f) => ({ ...f, author: t.a0, series: 'S', title: 'X2' })),
        { hintDir: at(t.a1, 'S', 'X') },
      );
      await vi.waitFor(() => expect(bookOp.bookMoveState().inFlight).toBe(1));
      setTimeout(() => release(), 30);
    });
    /* The re-list's read of the first author's book (its series is already listed): the parked move lands. */
    onRead(t.b(t.a0), 2, async () => {
      release();
      await moving?.catch(() => undefined);
    });

    try {
      await expect(usage.clearLibraryVoiceReferences(UUID)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    } finally {
      release();
      await moving?.catch(() => undefined);
      await parked;
    }
    expect(usesVoice(at(t.a0, 'S', 'X2'))).toBe(true);
  });

  it('B2. a move that never finishes: the re-list gives up with a refusal after its bound', async () => {
    const t = hiddenBook();
    /* No characters, so the walk takes no book-op for the book whose move is parked. */
    emptyCast(at(t.a2, 'S2', 'Y'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let parked: Promise<void> | undefined;
    let moving: Promise<unknown> | undefined;
    onRead(t.b(t.a1), 1, async () => {
      parked = bookLock.withBookLock('y-book', () => gate);
      moving = bookOp.withBookOp(
        'y-book',
        (b) => bookOp.moveBookFolder(b, at(t.a0, 'S', 'Y2'), (f) => ({ ...f, author: t.a0, series: 'S', title: 'Y2' })),
        { hintDir: at(t.a2, 'S2', 'Y') },
      );
      await vi.waitFor(() => expect(bookOp.bookMoveState().inFlight).toBe(1));
    });
    const budget = relist.relistSettleBudget.ms;
    relist.relistSettleBudget.ms = 60;
    try {
      const err = await usage.clearLibraryVoiceReferences(UUID).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(scanBlind.ScanBlindError);
      expect((err as InstanceType<typeof scanBlind.ScanBlindError>).detail).toBe('a book move did not finish before the re-list');
    } finally {
      relist.relistSettleBudget.ms = budget;
      release();
      await moving?.catch(() => undefined);
      await parked;
    }
  });
});

describe('DELETE clearing: a move still in flight when the walk ends is waited out (#5426 pass 4 E)', () => {
  it('P1. a rename counted in flight during the last read lands during the re-list: clears every book', async () => {
    for (const a of ['Au1', 'Au2', 'Au3', 'Au4']) seed(a, 'S', 'B', `${a}-b`.toLowerCase(), true, true);
    const walked = listed(paths.BOOKS_ROOT);
    const first = walked[0];
    const last = walked[walked.length - 1];
    /* The last-walked book has no characters, so no step runs for it: the walk's final read is of it. */
    emptyCast(at(last, 'S', 'B'));
    const firstId = `${first}-b`.toLowerCase();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let parked: Promise<void> | undefined;
    let moving: Promise<unknown> | undefined;
    /* On the walk's read of the last book, the first (already cleared) book starts a real rename
       that counts itself in flight and parks on its book lock; it lands a moment after the walk ends. */
    onRead(at(last, 'S', 'B'), 1, async () => {
      parked = bookLock.withBookLock(firstId, () => gate);
      moving = bookOp.withBookOp(
        firstId,
        (b) => bookOp.moveBookFolder(b, at(first, 'S', 'B-renamed'), (f) => ({ ...f, title: 'B-renamed' })),
        { hintDir: at(first, 'S', 'B') },
      );
      await vi.waitFor(() => expect(bookOp.bookMoveState().inFlight).toBe(1));
      setTimeout(() => release(), 30);
    });

    try {
      await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    } finally {
      release();
      await moving?.catch(() => undefined);
      await parked;
    }
    expect(fired()).toBe(true);
    for (const a of walked.slice(0, -1)) {
      expect(usesVoice(at(a, 'S', a === first ? 'B-renamed' : 'B'))).toBe(false);
    }
  });
});

/* A confirmed book whose cast has no characters is never yielded by the walk, so
   no step marks it handled; it holds nothing to clear, so the re-list must not
   count it as a book the walk missed. */
const emptyCast = (dir: string) => writeFileSync(paths.castJsonPath(dir), JSON.stringify({ characters: [] }));

describe('DELETE clearing: a confirmed book with no characters does not make a move refuse (#5491 C)', () => {
  it('C1. a character-less confirmed book, then a cleared book renamed during the walk: clears every book', async () => {
    const t = threeBooks(true, true);
    emptyCast(seed(t.a2, 'S', 'E', 'e-book', true, false));
    onRead(t.b(t.a1), 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B-renamed']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
    expect(usesVoice(at(t.a0, 'S', 'B-renamed'))).toBe(false);
    expect(usesVoice(t.b(t.a1))).toBe(false);
    expect(usesVoice(t.b(t.a2))).toBe(false);
  });

  it('C2. the character-less confirmed book is itself moved into a folder the walk had listed: not refused', async () => {
    const t = hiddenBook();
    emptyCast(t.x);
    onRead(t.b(t.a1), 1, moveBook('x-book', t.x, [t.a0, 'S', 'X']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
  });

  it('C3. the re-list does nothing while the epoch is unchanged, and refuses the same library once a move raised it', async () => {
    const t = threeBooks(false, false);
    seed(t.a1, 'S', 'N', 'n-book', true, true);
    const before = bookOp.bookMoveState().epoch;
    const relistFrom = (epoch: number) => relist.refuseIfMoveHidAnyBook(epoch, relist.newWalkTrack(), () => true);

    await expect(relistFrom(before)).resolves.toBeUndefined();

    await moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B2'])();
    await expect(relistFrom(before)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
  });
});
