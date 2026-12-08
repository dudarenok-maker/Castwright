/* #5426 PR #5487 review pass 2 -- the fan-out's re-list (forEachMatchingCastCharacter,
   run when a book move began during the walk) must refuse for a confirmed,
   in-scope book that no per-book step actually wrote or ruled out-of-scope.
   Three holes, each a REAL `moveBookFolder` fired right after one of the walk's
   own lock-free state.json reads (`afterRead`), so the move lands where the walk
   is in the middle of looking:
     1. a sibling moved OUT of the series (skipped, #3711) and then back;
     2. a second move during the re-list itself, into a folder it already listed;
     3. duplicate-bookId twins (#3714), one moved into an already-listed folder. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Hook {
  path: string;
  nth: number;
  seen: number;
  fn: () => Promise<void>;
}
const hooks = vi.hoisted(() => [] as Hook[]);

vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-migrate.js')>();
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

const VOICE_ID = 'voice-1';

let workspaceRoot: string;
let paths: typeof import('../workspace/paths.js');
let bookOp: typeof import('../workspace/book-op-lock.js');
let voices: typeof import('./voices.js');
let scanBlind: typeof import('../workspace/scan-blind.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-fanout-relist-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  paths = await import('../workspace/paths.js');
  bookOp = await import('../workspace/book-op-lock.js');
  voices = await import('./voices.js');
  scanBlind = await import('../workspace/scan-blind.js');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  delete process.env.WORKSPACE_DIR;
});

afterEach(() => {
  hooks.length = 0;
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true });
  bookOp.__bookDirIndexForTest().clear();
  bookOp.__duplicateBookIdsForTest().clear();
});

function seed(author: string, series: string, title: string, bookId: string, castConfirmed: boolean): string {
  const dir = join(paths.BOOKS_ROOT, author, series, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({ bookId, title, author, series, isStandalone: false, castConfirmed, chapters: [], language: 'en' }),
  );
  writeFileSync(
    paths.castJsonPath(dir),
    JSON.stringify({ characters: [{ id: 'alice', name: 'Alice', voiceId: VOICE_ID }] }),
  );
  return dir;
}

/* The real mover, from `from` to `to`, rewriting the book's author/series/title. */
const moveBook = (bookId: string, from: string, to: [string, string, string]) => async () => {
  await bookOp.withBookOp(
    bookId,
    (b) =>
      bookOp.moveBookFolder(b, join(paths.BOOKS_ROOT, ...to), (f) => ({
        ...f,
        author: to[0],
        series: to[1],
        title: to[2],
      })),
    { hintDir: from },
  );
};

const onRead = (path: string, nth: number, fn: () => Promise<void>) => hooks.push({ path, nth, seen: 0, fn });
const fired = () => hooks.every((h) => h.seen >= h.nth);
const touched = (c: object) => ({ ...c, touched: true });
const wasWritten = (dir: string): boolean =>
  (JSON.parse(readFileSync(paths.castJsonPath(dir), 'utf8')) as { characters: Array<{ touched?: boolean }> })
    .characters[0].touched === true;

describe('forEachMatchingCastCharacter re-list: a confirmed, in-scope book no step wrote is refused', () => {
  it('1. a sibling moved out of the series (skipped) and back before the walk ends', async () => {
    const b = seed('Au', 'S', 'B1', 'au__s__b1', true);
    const c = seed('Au', 'S', 'C1', 'au__s__c1', true);
    /* Out: right after the walk's lock-free read of B1, before its book-op step. */
    onRead(paths.stateJsonPath(b), 1, moveBook('au__s__b1', b, ['Au', 'T', 'B1']));
    /* Back: right after the walk's read of C1, once B1's step has skipped it. */
    onRead(paths.stateJsonPath(c), 1, moveBook('au__s__b1', join(paths.BOOKS_ROOT, 'Au', 'T', 'B1'), ['Au', 'S', 'B1']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, { author: 'Au', series: 'S' }, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(b)).toBe(false); // the book it refused for was never written
  });

  it('2. a second move during the re-list, into a folder the re-list already listed', async () => {
    const k = seed('A00', 'S0', 'K', 'a00__s0__k', false);
    const p = seed('Aaa', 'S1', 'P', 'aaa__s1__p', false);
    const x = seed('Zzz', 'S2', 'X', 'zzz__s2__x', true);
    seed('Zzz', 'S2', 'Y', 'zzz__s2__y', false); // keeps Zzz/S2 from being pruned
    /* The main walk is in Aaa/S1 (titles already listed): X jumps in. */
    onRead(paths.stateJsonPath(p), 1, moveBook('zzz__s2__x', x, ['Aaa', 'S1', 'X']));
    /* The re-list's second read of K (A00/S0 is already listed): X jumps in there. */
    onRead(paths.stateJsonPath(k), 2, moveBook('zzz__s2__x', join(paths.BOOKS_ROOT, 'Aaa', 'S1', 'X'), ['A00', 'S0', 'X']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(join(paths.BOOKS_ROOT, 'A00', 'S0', 'X'))).toBe(false);
  });

  it('3. duplicate-bookId twins: the moved twin is not skipped because the other twin was written', async () => {
    const id = 'dup__twin';
    const p = seed('Aaa', 'S1', 'P', 'aaa__s1__p', false);
    const t1 = seed('Mmm', 'S', 'T', id, true);
    seed('Mmm', 'S', 'Q', 'mmm__s__q', false); // keeps Mmm/S from being pruned
    const t2 = seed('Zzz', 'S', 'T', id, true);
    /* The main walk is in Aaa/S1 (already listed): the Mmm twin jumps in. */
    onRead(paths.stateJsonPath(p), 1, moveBook(id, t1, ['Aaa', 'S1', 'T']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(t2)).toBe(true); // the twin the walk reached later was written
    expect(wasWritten(join(paths.BOOKS_ROOT, 'Aaa', 'S1', 'T'))).toBe(false);
  });
});
