/* #5426 PR #5487 review passes 2-3 -- the move counter in voice-library-usage.ts's
   `walkConfirmedCasts`, driven through its two consumers:
     - `scanLibraryVoiceUsage` refuses when a move began during the walk (any
       epoch rise), so a book moved into a folder it already listed cannot read as
       "does not use the voice";
     - `clearLibraryVoiceReferences` takes each book's book-op INSIDE the walk, so
       a rename queued behind one book's clear step is expected (#3711): it refuses
       only when a confirmed book was left uncleared, never because a book it HAD
       cleared moved on afterwards.
   A REAL `moveBookFolder` is fired from a hook on the walk's own state.json read.
   Order independent: roles (first / second / third walked) are read back from the
   same `readdirSync` listing the walk uses, never assumed to sort. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const UUID = 'lib-uuid-moved';

let workspaceRoot: string;
let paths: typeof import('./paths.js');
let bookOp: typeof import('./book-op-lock.js');
let usage: typeof import('./voice-library-usage.js');
let scanBlind: typeof import('./scan-blind.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-usage-move-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  paths = await import('./paths.js');
  bookOp = await import('./book-op-lock.js');
  usage = await import('./voice-library-usage.js');
  scanBlind = await import('./scan-blind.js');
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

/* The hidden book: confirmed, using the voice, in the third author's series `S2`
   beside a sibling that keeps the folder from being pruned when it leaves. */
function hiddenBook() {
  const t = threeBooks(false, false);
  const x = seed(t.a2, 'S2', 'X', 'x-book', true, true);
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
  it('4. twins both cleared, then an unrelated move: not refused (the folder, not the shared id, vouches for each)', async () => {
    const t = threeBooks(false, false);
    const t1 = seed(t.a1, 'S', 'T', 'dup-twin', true, true);
    const t2 = seed(t.a2, 'S', 'T', 'dup-twin', true, true);
    /* An unconfirmed book moves while the second twin is read: the epoch rises, nothing is hidden. */
    onRead(t2, 1, moveBook(t.id(t.a0), t.b(t.a0), [t.a0, 'S', 'B2']));

    await expect(usage.clearLibraryVoiceReferences(UUID)).resolves.toBeUndefined();
    expect(fired()).toBe(true);
    expect(usesVoice(t1)).toBe(false);
    expect(usesVoice(t2)).toBe(false);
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
});
