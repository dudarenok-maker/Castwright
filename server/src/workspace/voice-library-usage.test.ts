/* fs-38 Wave 1, Task 5 — unit tests for the voice-library usage scan +
   reference-clearing helpers. Mirrors the tempdir-workspace pattern from
   routes/voices.test.ts: a real books/ tree under a WORKSPACE_DIR temp
   root, seeded state.json + cast.json per book. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* #2123 — hoisted `vi.mock` (NOT a runtime `vi.spyOn`) so the lock-detector
   test at the bottom of this file can intercept this module's OWN in-lock
   `readJson(cast.json)` call inside `clearLibraryVoiceReferences`. Defaults
   to a plain passthrough — every other test in this file (including the
   `vi.resetModules()` + fresh dynamic import each `beforeEach` below) behaves
   exactly as if this mock weren't here. Same idiom as
   `cast-not-linked-to.test.ts`'s own #2123 mock. */
vi.mock('./state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});

/* #5426 — passthrough wrapper so a test can make one directory listing throw
   (an EPERM on a book folder the walk cannot see into). scan-blind.ts binds
   `readdirSync` at its own module load, so a runtime spy could not reach it.
   Same idiom as routes/voices.test.ts. */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

let dir: string;
let usageMod: typeof import('./voice-library-usage.js');

function writeBookOnDisk(
  workspace: string,
  author: string,
  series: string,
  title: string,
  bookId: string,
  characters: object[],
  castConfirmed = true,
) {
  const bookDir = join(workspace, 'books', author, series, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title,
      author,
      series,
      seriesPosition: null,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
  return bookDir;
}

/* #5426 — make listing exactly `dirPath` throw an fs error with `code` through
   the hoisted `node:fs` passthrough above; every other listing still reaches
   the real `readdirSync`. `fired()` is the positive control (the fault was
   actually reached); `undo()` restores the passthrough. Mirrors
   routes/voices.test.ts's `failListingOf`. */
async function failListingOf(dirPath: string, code: string) {
  const fs = await import('node:fs');
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  let fired = false;
  vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
    if (String(p) === dirPath) {
      fired = true;
      throw Object.assign(new Error(`${code}: injected listing failure, scandir`), { code });
    }
    return real.readdirSync(p, o);
  }) as unknown as typeof fs.readdirSync);
  return {
    undo: async () => {
      vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync);
    },
    fired: () => fired,
  };
}

function castBytes(workspace: string, author: string, series: string, title: string): string {
  return readFileSync(join(workspace, 'books', author, series, title, '.audiobook', 'cast.json'), 'utf8');
}

function readCastFromDisk(workspace: string, author: string, series: string, title: string) {
  const path = join(workspace, 'books', author, series, title, '.audiobook', 'cast.json');
  return JSON.parse(readFileSync(path, 'utf8')) as { characters: Array<Record<string, unknown>> };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cw-voicelib-usage-'));
  process.env.WORKSPACE_DIR = dir;
  vi.resetModules();
  usageMod = await import('./voice-library-usage.js');
});

afterEach(() => {
  delete process.env.WORKSPACE_DIR;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('scanLibraryVoiceUsage', () => {
  it('finds a character whose cast.json overrideTtsVoices slot references the library voice', async () => {
    writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book One', 'book-one', [
      {
        id: 'char-marlow',
        name: 'Marlow',
        overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-uuid-1' } },
      },
      { id: 'char-other', name: 'Other' },
    ]);

    const usage = await usageMod.scanLibraryVoiceUsage('lib-uuid-1');

    expect(usage).toEqual([
      {
        bookId: 'book-one',
        bookTitle: 'Book One',
        characterId: 'char-marlow',
        characterName: 'Marlow',
      },
    ]);
  });

  it('returns empty when no cast.json references the voiceUuid', async () => {
    writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book One', 'book-one', [
      { id: 'char-marlow', name: 'Marlow', overrideTtsVoices: { qwen: { name: 'x' } } },
    ]);

    expect(await usageMod.scanLibraryVoiceUsage('lib-uuid-unused')).toEqual([]);
  });

  it('lists a user in a book whose cast is not confirmed', async () => {
    writeBookOnDisk(
      dir,
      'Della Renwick',
      'The Hollow Tide',
      'Draft Book',
      'draft-book',
      [{ id: 'char-x', overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'lib-uuid-1' } } }],
      false,
    );

    expect(await usageMod.scanLibraryVoiceUsage('lib-uuid-1')).toEqual([
      { bookId: 'draft-book', bookTitle: 'Draft Book', characterId: 'char-x', characterName: 'char-x' },
    ]);
  });

  it('ignores a book with no characters and a book with no cast file', async () => {
    writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Empty Book', 'empty-book', [], false);
    const noCast = writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'No Cast', 'no-cast', [], false);
    rmSync(join(noCast, '.audiobook', 'cast.json'));

    expect(await usageMod.scanLibraryVoiceUsage('lib-uuid-1')).toEqual([]);
    await expect(usageMod.clearLibraryVoiceReferences('lib-uuid-1')).resolves.toBeUndefined();
  });

  it('finds references across multiple books and multiple engine slots', async () => {
    writeBookOnDisk(dir, 'Author A', 'Series A', 'Book A', 'book-a', [
      { id: 'char-a', name: 'A', overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'lib-uuid-1' } } },
    ]);
    writeBookOnDisk(dir, 'Author B', 'Series B', 'Book B', 'book-b', [
      {
        id: 'char-b',
        name: 'B',
        overrideTtsVoices: {
          coqui: { name: 'y' },
          xtts: { name: 'z', libraryUuid: 'lib-uuid-1' },
        },
      },
    ]);

    const usage = await usageMod.scanLibraryVoiceUsage('lib-uuid-1');
    const bookIds = usage.map((u) => u.bookId).sort();
    expect(bookIds).toEqual(['book-a', 'book-b']);
  });
});

describe('clearLibraryVoiceReferences', () => {
  /* #6610 — an analysis writes a waiting book's rows into cast.json between the
     walk's read and the book's lock: the file the rows are in now is written. */
  it('writes cast.json when the rows left the waiting file after the walk read them', async () => {
    const row = { id: 'wren', overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'lib-uuid-1' } } };
    const bookDir = writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book Three', 'book-three', [], false);
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    const waitingPath = join(bookDir, '.audiobook', 'cast-reuse-carryover.json');
    const waiting = JSON.stringify({ characters: [row] });
    writeFileSync(waitingPath, waiting);
    rmSync(castPath);
    const stateIo = await import('./state-io.js');
    const real = await vi.importActual<typeof import('./state-io.js')>('./state-io.js');
    let moved = false;
    vi.mocked(stateIo.readJson).mockImplementation((async (path: string) => {
      const out = await real.readJson(path);
      if (path === waitingPath && !moved) {
        moved = true;
        writeFileSync(castPath, waiting);
      }
      return out;
    }) as typeof stateIo.readJson);

    try {
      await usageMod.clearLibraryVoiceReferences('lib-uuid-1');
    } finally {
      vi.mocked(stateIo.readJson).mockImplementation(real.readJson);
    }

    expect(moved).toBe(true);
    expect(readCastFromDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book Three').characters).toEqual([
      { id: 'wren', overrideTtsVoices: {} },
    ]);
    expect(readFileSync(waitingPath, 'utf8')).toBe(waiting);
  });

  it('removes only the matching engine slot, leaving sibling slots and other characters untouched', async () => {
    writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book One', 'book-one', [
      {
        id: 'char-marlow',
        name: 'Marlow',
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-uuid-1' },
          coqui: { name: 'preset-voice' },
        },
      },
      { id: 'char-other', name: 'Other', overrideTtsVoices: { qwen: { name: 'unrelated' } } },
    ]);

    await usageMod.clearLibraryVoiceReferences('lib-uuid-1');

    const cast = readCastFromDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book One');
    const marlow = cast.characters.find((c) => c.id === 'char-marlow')!;
    const overrides = marlow.overrideTtsVoices as Record<string, unknown>;
    expect(overrides.qwen).toBeUndefined();
    expect(overrides.coqui).toEqual({ name: 'preset-voice' });

    const other = cast.characters.find((c) => c.id === 'char-other')!;
    expect((other.overrideTtsVoices as Record<string, unknown>).qwen).toEqual({ name: 'unrelated' });
  });

  it('clears the slot in a book whose cast is not confirmed, and leaves its state.json byte for byte', async () => {
    const bookDir = writeBookOnDisk(
      dir,
      'Della Renwick',
      'The Hollow Tide',
      'Book Three',
      'book-three',
      [{ id: 'wren', name: 'Wren', overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'lib-uuid-1' } } }],
      false,
    );
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const stateBefore = readFileSync(statePath, 'utf8');

    await usageMod.clearLibraryVoiceReferences('lib-uuid-1');

    expect(readCastFromDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book Three').characters).toEqual([
      { id: 'wren', name: 'Wren', overrideTtsVoices: {} },
    ]);
    expect(readFileSync(statePath, 'utf8')).toBe(stateBefore);
  });

  it('is a no-op (no write) when nothing references the voiceUuid', async () => {
    writeBookOnDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book One', 'book-one', [
      { id: 'char-marlow', name: 'Marlow', overrideTtsVoices: { qwen: { name: 'unrelated' } } },
    ]);

    await usageMod.clearLibraryVoiceReferences('lib-uuid-does-not-exist');

    const cast = readCastFromDisk(dir, 'Della Renwick', 'The Hollow Tide', 'Book One');
    expect((cast.characters[0].overrideTtsVoices as Record<string, unknown>).qwen).toEqual({
      name: 'unrelated',
    });
  });
});

/* #5426 (owner decision 2026-12-08: fail closed on writes) — the walker feeds
   the DELETE route's "is this voice still used?" decision and its confirmed
   clear, so a book folder it cannot list must fail the walk with a
   `ScanBlindError`, never read as "no books there". */
describe('#5426 — a book folder the walk cannot list', () => {
  const VOICE_UUID = 'lib-uuid-blind';
  const marlow = {
    id: 'char-marlow',
    name: 'Marlow',
    overrideTtsVoices: { qwen: { name: 'qwen-lib-blind', libraryUuid: VOICE_UUID } },
  };

  it('scan and clear both reject with ScanBlindError on an unlistable author folder; no cast.json changes; both succeed after', async () => {
    const { ScanBlindError, SCAN_BLIND_MESSAGE } = await import('./scan-blind.js');
    writeBookOnDisk(dir, 'Gamma Author', 'Gamma Series', 'Gamma Book', 'gamma-book', [marlow]);
    const before = castBytes(dir, 'Gamma Author', 'Gamma Series', 'Gamma Book');

    const { undo, fired } = await failListingOf(join(dir, 'books', 'Gamma Author'), 'EPERM');
    try {
      const scanErr = await usageMod.scanLibraryVoiceUsage(VOICE_UUID).then(
        () => null,
        (e: unknown) => e,
      );
      expect(scanErr).toBeInstanceOf(ScanBlindError);
      expect((scanErr as Error).message).toBe(SCAN_BLIND_MESSAGE);
      expect((scanErr as Error).message).not.toContain(dir);

      const clearErr = await usageMod.clearLibraryVoiceReferences(VOICE_UUID).then(
        () => null,
        (e: unknown) => e,
      );
      expect(clearErr).toBeInstanceOf(ScanBlindError);
      expect((clearErr as Error).message).toBe(SCAN_BLIND_MESSAGE);
      expect((clearErr as Error).message).not.toContain(dir);

      expect(fired()).toBe(true);
      expect(castBytes(dir, 'Gamma Author', 'Gamma Series', 'Gamma Book')).toBe(before);
    } finally {
      await undo();
    }

    expect(await usageMod.scanLibraryVoiceUsage(VOICE_UUID)).toEqual([
      { bookId: 'gamma-book', bookTitle: 'Gamma Book', characterId: 'char-marlow', characterName: 'Marlow' },
    ]);
    await usageMod.clearLibraryVoiceReferences(VOICE_UUID);
    const cast = readCastFromDisk(dir, 'Gamma Author', 'Gamma Series', 'Gamma Book');
    expect((cast.characters[0].overrideTtsVoices as Record<string, unknown>).qwen).toBeUndefined();
  });

  it('a fault on a SECOND author folder: the scan rejects first, so the first author\'s book is never rewritten; the clear alone also rejects', async () => {
    const { ScanBlindError } = await import('./scan-blind.js');
    writeBookOnDisk(dir, 'Alpha Author', 'Alpha Series', 'Alpha Book', 'alpha-book', [marlow]);
    writeBookOnDisk(dir, 'Beta Author', 'Beta Series', 'Beta Book', 'beta-book', [marlow]);
    const alphaBefore = castBytes(dir, 'Alpha Author', 'Alpha Series', 'Alpha Book');
    const betaBefore = castBytes(dir, 'Beta Author', 'Beta Series', 'Beta Book');

    const { undo, fired } = await failListingOf(join(dir, 'books', 'Beta Author'), 'EPERM');
    try {
      /* The DELETE route's order: scan first, and clear only once the scan
         came back whole. The scan's rejection stops it before any write. */
      let cleared = false;
      const routeOrder = usageMod.scanLibraryVoiceUsage(VOICE_UUID).then(async () => {
        cleared = true;
        await usageMod.clearLibraryVoiceReferences(VOICE_UUID);
      });
      await expect(routeOrder).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired()).toBe(true);
      expect(cleared).toBe(false);
      expect(castBytes(dir, 'Alpha Author', 'Alpha Series', 'Alpha Book')).toBe(alphaBefore);
      expect(castBytes(dir, 'Beta Author', 'Beta Series', 'Beta Book')).toBe(betaBefore);

      // Called directly (not the route's order), the clear still refuses.
      await expect(usageMod.clearLibraryVoiceReferences(VOICE_UUID)).rejects.toBeInstanceOf(ScanBlindError);
    } finally {
      await undo();
    }
  });

  it('a workspace with no books folder yet is an empty library, not a blind spot', async () => {
    expect(await usageMod.scanLibraryVoiceUsage(VOICE_UUID)).toEqual([]);
    await expect(usageMod.clearLibraryVoiceReferences(VOICE_UUID)).resolves.toBeUndefined();
  });
});

/* #5426 — the walk lists the author and series levels, then READS each listed
   book's state.json. A book folder moved between the two used to read as "no
   state.json" and drop out, so the scan reported a voice unused while a book
   still named it, and the DELETE route then erased the voice under that book. */
describe('#5426 — a book folder moved during the walk', () => {
  const VOICE_UUID = 'lib-uuid-moved';
  const hero = {
    id: 'hero',
    name: 'Hero',
    overrideTtsVoices: { qwen: { name: 'qwen-lib-moved', libraryUuid: VOICE_UUID } },
  };

  /* After the walk lists `listedDir`, run `fn` (a rename of a book folder). */
  async function afterListing(listedDir: string, fn: () => void) {
    const fs = await import('node:fs');
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    let fired = false;
    vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
      const names = real.readdirSync(p, o);
      if (String(p) === listedDir && !fired) {
        fired = true;
        fn();
      }
      return names;
    }) as unknown as typeof fs.readdirSync);
    return {
      undo: () => vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync),
      fired: () => fired,
    };
  }

  it('a book renamed between the series listing and its state.json read: scan and clear both reject, nothing is written, both succeed after', async () => {
    const { ScanBlindError } = await import('./scan-blind.js');
    const bookDir = writeBookOnDisk(dir, 'Zzz', 'S2', 'BookZ', 'zzz-bookz', [hero]);
    const before = castBytes(dir, 'Zzz', 'S2', 'BookZ');
    const seriesDir = join(dir, 'books', 'Zzz', 'S2');
    const { undo, fired } = await afterListing(seriesDir, () => renameSync(bookDir, join(seriesDir, 'BookZ-moved')));
    try {
      await expect(usageMod.scanLibraryVoiceUsage(VOICE_UUID)).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired()).toBe(true);
    } finally {
      undo();
    }
    renameSync(join(seriesDir, 'BookZ-moved'), bookDir);
    const { undo: undo2, fired: fired2 } = await afterListing(seriesDir, () =>
      renameSync(bookDir, join(seriesDir, 'BookZ-moved')),
    );
    try {
      await expect(usageMod.clearLibraryVoiceReferences(VOICE_UUID)).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired2()).toBe(true);
    } finally {
      undo2();
    }
    renameSync(join(seriesDir, 'BookZ-moved'), bookDir);
    expect(castBytes(dir, 'Zzz', 'S2', 'BookZ')).toBe(before);
    expect(await usageMod.scanLibraryVoiceUsage(VOICE_UUID)).toHaveLength(1);
  });

  it('a book move in flight as the scan starts rejects it; one that ran during the walk rejects it after the walk', async () => {
    const { ScanBlindError } = await import('./scan-blind.js');
    const lock = await import('./book-op-lock.js');
    const { makeBookId } = await import('./paths.js');
    const { withBookLock } = await import('./book-lock.js');
    const bookId = makeBookId('Zzz', 'S2', 'BookZ');
    writeBookOnDisk(dir, 'Zzz', 'S2', 'BookZ', bookId, [hero]);
    const target = join(dir, 'books', 'Zzz', 'S2', 'BookZ-moved');
    const move = () => lock.withBookOp(bookId, (b) => lock.moveBookFolder(b, target, (fresh) => fresh));

    /* In flight as the walk starts: the mover is parked on the book lock, after it counted itself in flight. */
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = withBookLock(bookId, () => gate);
    const moving = move();
    try {
      await vi.waitFor(() => expect(lock.bookMoveState().inFlight).toBe(1));
      await expect(usageMod.scanLibraryVoiceUsage(VOICE_UUID)).rejects.toBeInstanceOf(ScanBlindError);
    } finally {
      release();
      await moving.catch(() => undefined);
      await parked;
    }

    /* Began mid-walk: while the walk reads Aaa's cast, Zzz's book moves into the
       Aaa series it has already listed past. It is neither listed nor "gone"
       (its folder still exists, now where the walk will never look). */
    writeBookOnDisk(dir, 'Aaa', 'S1', 'Other', 'aaa-other', [hero]);
    /* An unconfirmed sibling keeps Zzz/S2 from being pruned when BookZ leaves, so
       the refusal below comes from the move counter and not from the walk's own
       listing of the vanished folder failing. */
    writeBookOnDisk(dir, 'Zzz', 'S2', 'Sibling', 'zzz-sibling', [], false);
    const stateIo = await import('./state-io.js');
    const actual = await vi.importActual<typeof import('./state-io.js')>('./state-io.js');
    let moved = 0;
    vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (moved === 0 && path.includes('Other') && path.endsWith('cast.json')) {
        moved++;
        await lock.withBookOp(bookId, (b) =>
          lock.moveBookFolder(b, join(dir, 'books', 'Aaa', 'S1', 'BookZ'), (fresh) => fresh),
        );
      }
      return actual.readJson(path);
    });
    try {
      await expect(usageMod.scanLibraryVoiceUsage(VOICE_UUID)).rejects.toBeInstanceOf(ScanBlindError);
      expect(moved).toBe(1);
    } finally {
      vi.mocked(stateIo.readJson).mockImplementation(actual.readJson);
    }
  });

  it('control: a move that finished before the scan started does not blind it', async () => {
    const lock = await import('./book-op-lock.js');
    const { makeBookId } = await import('./paths.js');
    const bookId = makeBookId('Zzz', 'S2', 'BookZ');
    writeBookOnDisk(dir, 'Zzz', 'S2', 'BookZ', bookId, [hero]);
    await lock.withBookOp(bookId, (b) =>
      lock.moveBookFolder(b, join(dir, 'books', 'Zzz', 'S2', 'BookZ-moved'), (fresh) => fresh),
    );
    expect(lock.bookMoveState().inFlight).toBe(0);
    expect(await usageMod.scanLibraryVoiceUsage(VOICE_UUID)).toHaveLength(1);
  });
});

/* #2123 (srv-87) — voice-library-usage.ts was one of two cast-lock-sweep
   sites with no BEHAVIOURAL lock detector (the other being
   cast-add-from-roster.ts). Correction to the sweep's own premise, found
   while building this test: the #2040-era measurement that flagged this
   file assumed it called `withCastLocks` (plural) — it doesn't.
   `clearLibraryVoiceReferences` calls `withCastLock` (singular, see its own
   block comment above: "never `withCastLocks` across every book at once —
   because ... this loop holds at most ONE cast lock at a time"). Neutralising
   `withCastLocks` therefore never touches this module at all; the racer below
   uses `withCastLock`, the SAME primitive the site calls, per this branch's
   own established convention (cast-not-linked-to.test.ts's #2123 comment).

   `clearLibraryVoiceReferences` reads `castJsonPath(bookDir)` TWICE per
   qualifying book: once inside `walkConfirmedCasts()`'s own scan (OUTSIDE any
   lock, deciding which books to visit) and once again, fresh, inside
   `withCastLock` (the real in-lock read the write is based on). Gating the
   FIRST occurrence would intercept the walker's unlocked scan read — a
   placebo, since the racer would then finish before the target ever asks for
   its lock. The fixture below seeds exactly one qualifying book, so the two
   reads of that book's cast.json happen in a known, strict order; the gate
   below tracks occurrences and only intercepts the SECOND.

   The racer touches `narrator.raceProbe` — a field `clearLibraryVoiceReferences`
   never reads or writes (it only ever rewrites characters whose
   `overrideTtsVoices` matched the target voiceUuid), so its survival is a
   clean signal independent of the module's own override-clearing logic. The
   fixture's `char-marlow` DOES reference the target voiceUuid, so the
   target's own write is exercised too — `assertRouteOutcome` checks marlow's
   `qwen` slot actually got cleared, so a no-op target trivially "preserving"
   the racer's write can't pass by accident.

   Same `racerEntered` mechanism assertion as cast-not-linked-to.test.ts's
   #2123 detector, for the same reason: the survival assertion alone would
   also pass if the unlocked racer's read+write happened to lose outright
   against the 80ms head start on a slow/contended box, which would mask a
   real regression. */
describe('#2123 — cast.json lock is real, and its read stays inside it', () => {
  const AUTHOR = 'Della Renwick';
  const SERIES = 'The Hollow Tide';
  const TITLE = 'Lock Detector Book';
  const VOICE_UUID = 'lib-uuid-lock-detector';

  beforeEach(() => {
    writeBookOnDisk(dir, AUTHOR, SERIES, TITLE, 'lock-detector-book', [
      { id: 'narrator', name: 'Narrator', role: 'narrator' },
      {
        id: 'char-marlow',
        name: 'Marlow',
        overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: VOICE_UUID } },
      },
    ]);
  });

  async function runLockDetector(
    targetCall: () => Promise<void>,
    assertRouteOutcome: () => void,
  ): Promise<void> {
    const stateIo = await import('./state-io.js');
    const actual = await vi.importActual<typeof import('./state-io.js')>('./state-io.js');
    const { castJsonPath } = await import('./paths.js');
    const { withCastLock } = await import('./cast-lock.js');
    const bookDir = join(dir, 'books', AUTHOR, SERIES, TITLE);
    const bookCastPath = castJsonPath(bookDir);

    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    // Two unlocked reads of this book's cast.json happen per qualifying book
    // (see block comment above): the walker's scan read (1st), then the
    // real in-lock read (2nd). Only the 2nd is the one under test.
    let seen = 0;
    let intercepted = false;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path === bookCastPath) {
        seen += 1;
        if (seen === 2 && !intercepted) {
          intercepted = true;
          const value = await actual.readJson(path); // real bytes, now — happens-before the racer's write
          await gate; // hold the RESOLUTION open until released below
          return value;
        }
      }
      return actual.readJson(path);
    });

    // Bypasses the spy entirely (uses `actual` directly) so the racer's own
    // read/write are never accidentally re-intercepted (and never counted
    // toward `seen`) — a plain, faithful `withCastLock` consumer.
    let racerEntered = false;
    async function raceWrite(): Promise<void> {
      await withCastLock(bookDir, async () => {
        racerEntered = true; // set on entry, before the read
        const cast = await actual.readJson<{
          characters: Array<Record<string, unknown>>;
        }>(bookCastPath);
        const narrator = cast!.characters.find((c) => c.id === 'narrator')!;
        (narrator as Record<string, unknown>).raceProbe = 'concurrent-writer-survived';
        await actual.writeJsonAtomic(bookCastPath, { characters: cast!.characters });
      });
    }

    let targetPromise: Promise<void> | undefined;
    let racePromise: Promise<void> | undefined;
    try {
      targetPromise = targetCall();
      targetPromise.catch(() => {});

      // Poll rather than a fixed sleep — same precedent as
      // cast-not-linked-to.test.ts's own #2123 detector.
      const deadline = Date.now() + 2000;
      while (!intercepted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(intercepted).toBe(true);

      racePromise = raceWrite();
      racePromise.catch(() => {});

      // Generous head start: completes fully when unlocked (the bug
      // window), or queues behind the target's held lock when locked (the
      // fix) — either way nothing depends on tuning a tight timing window.
      await new Promise((r) => setTimeout(r, 80));

      // Must hold even when the survival assertions below would still pass
      // by luck (a slow unlocked racer that loses the race anyway).
      expect(racerEntered).toBe(false);

      released();
      await Promise.all([targetPromise, racePromise]);
    } finally {
      // Idempotent: also fires here so a throw ANYWHERE above still
      // releases a held `readJson` rather than leaving it stuck forever.
      released();
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory above), not a `vi.spyOn` spy, so restore its
      // default passthrough behaviour explicitly.
      spy.mockImplementation(actual.readJson);
      // On the failure path these are still in-flight — await them so the
      // test can't return while either is still running against fixtures
      // `afterEach` is about to delete.
      await Promise.allSettled([targetPromise, racePromise]);
    }

    assertRouteOutcome();

    const cast = readCastFromDisk(dir, AUTHOR, SERIES, TITLE);
    const narrator = cast.characters.find((c) => c.id === 'narrator');
    expect((narrator as Record<string, unknown>)?.raceProbe).toBe('concurrent-writer-survived');
  }

  it('a concurrent withCastLock writer on the same book survives clearLibraryVoiceReferences', async () => {
    await runLockDetector(
      () => usageMod.clearLibraryVoiceReferences(VOICE_UUID),
      () => {
        const cast = readCastFromDisk(dir, AUTHOR, SERIES, TITLE);
        const marlow = cast.characters.find((c) => c.id === 'char-marlow')!;
        const overrides = marlow.overrideTtsVoices as Record<string, unknown>;
        expect(overrides?.qwen).toBeUndefined();
      },
    );
  });
});

/* Plan 317 task 11 (#6610): a row also plays a My voice's file through its
   `voiceUuid`, when its Qwen slot holds only a name. */
describe('#6610 — a row that plays the voice file through its voiceUuid', () => {
  const L = 'lib-uuid-own-file';
  const M = 'lib-uuid-another';
  const kokoro = { name: 'af_heart' };
  const byFile = {
    id: 'by-file',
    name: 'By File',
    voiceUuid: L,
    overrideTtsVoices: { qwen: { name: `qwen-${L}` }, kokoro },
  };
  const oldForm = {
    id: 'old-form',
    name: 'Old Form',
    voiceUuid: L,
    overrideTtsVoice: { engine: 'qwen', name: `qwen-${L}` },
  };
  const otherEntry = {
    id: 'other-entry',
    name: 'Other Entry',
    voiceUuid: L,
    overrideTtsVoices: { qwen: { name: `qwen-${M}`, libraryUuid: M } },
  };
  const noSlot = { id: 'no-slot', name: 'No Slot', voiceUuid: L, overrideTtsVoices: { kokoro } };
  const coquiOnly = {
    id: 'coqui-only',
    name: 'Coqui Only',
    voiceUuid: M,
    overrideTtsVoices: {
      coqui: { name: 'c', libraryUuid: L },
      qwen: { name: `qwen-${M}`, libraryUuid: M },
    },
  };
  const unrelated = { id: 'unrelated', name: 'Unrelated', overrideTtsVoices: { qwen: { name: 'x' } } };

  const put = (characters: object[]) => writeBookOnDisk(dir, 'A', 'S', 'B', 'book-own', characters);
  const rows = () => readCastFromDisk(dir, 'A', 'S', 'B').characters;
  const listed = async () => (await usageMod.scanLibraryVoiceUsage(L)).map((u) => u.characterId);

  it('lists a row with a name-only slot, and clears the slot and the voiceUuid but not the Kokoro slot', async () => {
    put([byFile]);

    expect(await listed()).toEqual(['by-file']);
    await usageMod.clearLibraryVoiceReferences(L);

    expect(rows()).toEqual([{ id: 'by-file', name: 'By File', overrideTtsVoices: { kokoro } }]);
  });

  it('does the same for the old single-slot form', async () => {
    put([oldForm]);

    expect(await listed()).toEqual(['old-form']);
    await usageMod.clearLibraryVoiceReferences(L);

    expect(rows()).toEqual([{ id: 'old-form', name: 'Old Form' }]);
  });

  it('neither lists nor changes a row whose Qwen slot is another entry', async () => {
    put([otherEntry]);
    const before = castBytes(dir, 'A', 'S', 'B');

    expect(await listed()).toEqual([]);
    await usageMod.clearLibraryVoiceReferences(L);

    expect(castBytes(dir, 'A', 'S', 'B')).toBe(before);
  });

  it('lists a linked row with the voiceUuid and no Qwen slot, and clears only the uuid', async () => {
    const matchedFrom = { bookId: 'gone', characterId: 'x' };
    put([{ ...noSlot, matchedFrom }]);

    expect(await listed()).toEqual(['no-slot']);
    await usageMod.clearLibraryVoiceReferences(L);

    expect(rows()).toEqual([{ id: 'no-slot', name: 'No Slot', overrideTtsVoices: { kokoro }, matchedFrom }]);
  });

  it('neither lists nor changes a row with the voiceUuid, no link and no Qwen slot', async () => {
    put([noSlot]);
    const before = castBytes(dir, 'A', 'S', 'B');

    expect(await listed()).toEqual([]);
    await usageMod.clearLibraryVoiceReferences(L);

    expect(castBytes(dir, 'A', 'S', 'B')).toBe(before);
  });

  it('removes only the Coqui slot from a row whose Qwen voice and voiceUuid are another entry', async () => {
    put([coquiOnly]);

    expect(await listed()).toEqual(['coqui-only']);
    await usageMod.clearLibraryVoiceReferences(L);

    expect(rows()).toEqual([
      { ...coquiOnly, overrideTtsVoices: { qwen: { name: `qwen-${M}`, libraryUuid: M } } },
    ]);
  });

  it('lists a row by link only when a render of her plays the voice, also through a waiting book', async () => {
    const linkTo = (characterId: string, more: object = {}) => ({
      id: `to-${characterId}`,
      name: characterId,
      matchedFrom: { bookId: 'book-own', characterId },
      ...more,
    });
    const waiting = put([byFile, otherEntry, coquiOnly]);
    writeFileSync(
      join(waiting, '.audiobook', 'cast-reuse-carryover.json'),
      JSON.stringify({ characters: [byFile, otherEntry, coquiOnly] }),
    );
    rmSync(join(waiting, '.audiobook', 'cast.json'));
    const statePath = join(waiting, '.audiobook', 'state.json');
    writeFileSync(statePath, readFileSync(statePath, 'utf8').replace('"castConfirmed":true', '"castConfirmed":false'));
    const ownCoqui = { overrideTtsVoices: { coqui: { name: 'c', libraryUuid: M, provenance: 'designed' } } };
    writeBookOnDisk(dir, 'A', 'S', 'C', 'book-links', [
      linkTo('by-file'),
      linkTo('other-entry'),
      linkTo('coqui-only'),
      { ...linkTo('by-file', ownCoqui), id: 'has-her-own' },
    ]);

    const byLink = (await usageMod.scanLibraryVoiceUsage(L)).filter((u) => u.viaLink);
    expect(byLink.map((u) => [u.characterId, u.viaLink])).toEqual([
      ['to-by-file', { bookId: 'book-own', characterId: 'by-file' }],
      ['to-coqui-only', { bookId: 'book-own', characterId: 'coqui-only' }],
    ]);
  });

  it('changes exactly the rows that it listed', async () => {
    const all = [byFile, oldForm, otherEntry, noSlot, coquiOnly, unrelated];
    put(all);

    const inList = await listed();
    await usageMod.clearLibraryVoiceReferences(L);

    const changed = rows()
      .filter((row, i) => JSON.stringify(row) !== JSON.stringify(all[i]))
      .map((row) => row.id);
    expect(changed).toEqual(inList);
    expect(inList).toEqual(['by-file', 'old-form', 'coqui-only']);
  });
});
