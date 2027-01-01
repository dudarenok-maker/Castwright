/* srv-2 — per-book state.json auto-backup: stamp format, snapshot + retention
   prune, newest-first listing, and restore (happy path + error paths).

   Mirrors the temp-workspace pattern (mkdtemp + WORKSPACE_DIR + vi.resetModules
   so paths.ts re-reads the override, then dynamic import). */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* #6714 -- the next `times` reads of this path miss it (OneDrive). */
const { fsFault } = vi.hoisted(() => ({ fsFault: { path: '', times: 0, code: 'ENOENT' } }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFileSeam = (async (...args: Parameters<typeof actual.readFile>) => {
    if (fsFault.times && String(args[0]) === fsFault.path) {
      fsFault.times--;
      throw Object.assign(new Error(`mock ${fsFault.code}`), { code: fsFault.code });
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, readFile: readFileSeam };
});

let workspaceRoot: string;
let mod: typeof import('./auto-backup.js');
let paths: typeof import('./paths.js');

/* Book whose display names are already slug-identical (lowercase, no spaces) so
   the slug-based bookId resolves back to this exact path however findBookByBookId
   maps id → dir. */
function bookDirFor(name: string): { bookId: string; bookDir: string } {
  return {
    bookId: `tester__myseries__${name}`,
    bookDir: join(workspaceRoot, 'books', 'tester', 'myseries', name),
  };
}

/* A realistic-enough state.json. `findBookByBookId` walks every book's state
   and iterates `state.chapters`, so the seeded file must carry at least an
   (empty) chapters array + the identity fields, or the scan throws before it
   can match. */
function makeState(bookId: string, extra: object): Record<string, unknown> {
  return {
    bookId,
    manuscriptId: bookId,
    title: 'Test Book',
    author: 'tester',
    series: 'myseries',
    seriesPosition: null,
    isStandalone: false,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: false,
    chapters: [],
    coverGradient: ['#111111', '#222222'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

/* Seed a discoverable book: a manuscript file + a state.json carrying its
   bookId (so findBookByBookId can match it on restore). */
async function seedBook(bookId: string, bookDir: string, extra: object): Promise<void> {
  await mkdir(join(bookDir, '.audiobook'), { recursive: true });
  await writeFile(join(bookDir, 'manuscript.txt'), 'chapter one', 'utf8');
  await writeFile(paths.stateJsonPath(bookDir), JSON.stringify(makeState(bookId, extra)), 'utf8');
}

beforeEach(async () => {
  Object.assign(fsFault, { path: '', times: 0, code: 'ENOENT' });
  workspaceRoot = await mkdtemp(join(tmpdir(), 'backup-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  vi.resetModules();
  paths = await import('./paths.js');
  mod = await import('./auto-backup.js');
});

afterEach(async () => {
  delete process.env.WORKSPACE_DIR;
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('backupStamp', () => {
  it('formats a zero-padded, lexically sortable stamp', () => {
    expect(mod.backupStamp(new Date(2026, 4, 31, 9, 7, 3))).toBe('20260531-090703');
  });
});

describe('backupBook + retention', () => {
  it('snapshots state.json and prunes to the newest N', async () => {
    const { bookId, bookDir } = bookDirFor('retention');
    await seedBook(bookId, bookDir, { v: 1 });

    for (let i = 0; i < 16; i += 1) {
      const now = new Date(2026, 0, 1 + i, 12, 0, 0); // one per day
      const file = await mod.backupBook({ bookId, bookDir }, { keep: 14, now });
      expect(file).toMatch(/^\d{8}-\d{6}\.json$/);
    }

    const snaps = await mod.listBackups(bookId);
    expect(snaps).toHaveLength(14); // oldest 2 pruned
    expect(snaps[0].file > snaps[snaps.length - 1].file).toBe(true); // newest first
  });

  it('takes no snapshot from the older copy while a chapter change is pending (#6856)', async () => {
    const { bookId, bookDir } = bookDirFor('pending');
    await seedBook(bookId, bookDir, { v: 2 });
    const state = paths.stateJsonPath(bookDir);
    await writeFile(`${state}.bak.1`, JSON.stringify(makeState(bookId, { v: 1 })), 'utf8');
    await writeFile(paths.restructureEditsJournalPath(bookDir), '{}', 'utf8');
    const snap = () => mod.backupBook({ bookId, bookDir }, { keep: 5, now: new Date() });

    Object.assign(fsFault, { path: state, times: 3 });
    await expect(snap()).resolves.toBeNull();
    expect(fsFault.times).toBe(0);

    /* One missed look is not missing. */
    Object.assign(fsFault, { path: state, times: 1 });
    const file = await snap();
    expect(JSON.parse(await readFile(join(paths.bookBackupsDir(bookId), file!), 'utf8')).v).toBe(2);
  });

  it('returns null when there is no state.json', async () => {
    const { bookId, bookDir } = bookDirFor('nostate');
    await mkdir(bookDir, { recursive: true });
    const file = await mod.backupBook({ bookId, bookDir }, { keep: 5, now: new Date() });
    expect(file).toBeNull();
  });

  /* Two misses: both timed looks. The one after the existence check finds it. */
  it('snapshots the current state.json when it is missed, not the older backup (#6714)', async () => {
    const { bookId, bookDir } = bookDirFor('hidden');
    await seedBook(bookId, bookDir, { v: 2 });
    const sp = paths.stateJsonPath(bookDir);
    await writeFile(`${sp}.bak.1`, JSON.stringify(makeState(bookId, { v: 1 })), 'utf8');
    Object.assign(fsFault, { path: sp, times: 2 });
    const file = await mod.backupBook({ bookId, bookDir }, { keep: 5, now: new Date() });
    const snap = await readFile(join(paths.bookBackupsDir(bookId), file!), 'utf8');
    expect(JSON.parse(snap).v).toBe(2);
    expect(fsFault.times).toBe(0);
  });

  it('skips a snapshot that is not yet due (minIntervalMs)', async () => {
    const { bookId, bookDir } = bookDirFor('due');
    await seedBook(bookId, bookDir, { v: 1 });
    const first = await mod.backupBook(
      { bookId, bookDir },
      { keep: 5, now: new Date(2026, 0, 1, 12, 0, 0) },
    );
    expect(first).toBeTruthy();
    const second = await mod.backupBook(
      { bookId, bookDir },
      { keep: 5, now: new Date(2026, 0, 1, 12, 10, 0), minIntervalMs: 60 * 60 * 1000 },
    );
    expect(second).toBeNull();
    expect(await mod.listBackups(bookId)).toHaveLength(1);
  });
});

describe('runBackupSweep', () => {
  /* The recovering read asks for a missing main twice at once, so it takes two
     misses to drop a never-rewritten book from the sweep. */
  it('looks again for a state.json it missed, so the book is still snapshotted (#6714)', async () => {
    const a = bookDirFor('alpha');
    await seedBook(a.bookId, a.bookDir, { v: 1 });
    /* A second book, found first time, must not be swept again. */
    const b = bookDirFor('beta');
    await seedBook(b.bookId, b.bookDir, { v: 1 });
    Object.assign(fsFault, { path: paths.stateJsonPath(a.bookDir), times: 2 });
    const res = await mod.runBackupSweep({ keep: 5, now: new Date(2026, 0, 1, 12, 0, 0) });
    expect(fsFault.times).toBe(0);
    expect(res.booksBackedUp).toBe(2);
  });

  it('snapshots every book in the workspace with a state.json', async () => {
    const a = bookDirFor('alpha');
    const b = bookDirFor('beta');
    await seedBook(a.bookId, a.bookDir, { v: 1 });
    await seedBook(b.bookId, b.bookDir, { v: 1 });
    const res = await mod.runBackupSweep({ keep: 5, now: new Date(2026, 0, 1, 12, 0, 0) });
    expect(res.booksBackedUp).toBe(2);
    expect(await mod.listBackups(a.bookId)).toHaveLength(1);
    expect(await mod.listBackups(b.bookId)).toHaveLength(1);
  });

  /* #3625 pass 6 (🟠1): a rotating write renames main to `.bak.1` before its
     rename-in. A book caught in that window is still a book: the sweep finds
     it and snapshots the state before the write. */
  it('snapshots a book whose state.json is mid-write (main renamed away, .bak.1 holding it)', async () => {
    const a = bookDirFor('alpha');
    const b = bookDirFor('beta');
    await seedBook(a.bookId, a.bookDir, { v: 1 });
    await seedBook(b.bookId, b.bookDir, { v: 7 });
    const sp = paths.stateJsonPath(b.bookDir);
    await rename(sp, `${sp}.bak.1`);
    /* The marker a real write leaves beside it. */
    await writeFile(`${sp}.writing-1-1`, '', 'utf8');
    const res = await mod.runBackupSweep({ keep: 5, now: new Date(2026, 0, 1, 12, 0, 0) });
    expect(res.booksBackedUp).toBe(2);
    const [snap] = await mod.listBackups(b.bookId);
    expect(snap).toBeDefined();
    const saved = JSON.parse(await readFile(join(paths.bookBackupsDir(b.bookId), snap.file), 'utf8'));
    expect(saved.v).toBe(7);
  });
});

describe('runBackupSweep: a book whose state.json is gone (#6928)', () => {
  /* Red when: the sweep snapshots the older copy, or skips the book silently. */
  it('backs up the others and logs one line with the book id', async () => {
    const a = bookDirFor('alpha');
    const b = bookDirFor('beta');
    await seedBook(a.bookId, a.bookDir, { v: 1 });
    await seedBook(b.bookId, b.bookDir, { v: 2 });
    const sp = paths.stateJsonPath(b.bookDir);
    await rename(sp, `${sp}.bak.1`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await mod.runBackupSweep({ keep: 5, now: new Date(2026, 0, 1, 12, 0, 0) });
    const lines = warn.mock.calls.map((args) => args.join(' '));
    warn.mockRestore();
    expect(res.booksBackedUp).toBe(1);
    expect(await mod.listBackups(b.bookId)).toHaveLength(0);
    expect(lines.filter((line) => line.includes(b.bookId))).toHaveLength(1);
  });
});

describe('runBackupSweep: a book whose state.json cannot be read (#7044)', () => {
  const sweep = async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await mod.runBackupSweep({ keep: 5, now: new Date(2026, 0, 1, 12, 0, 0) });
    const lines = warn.mock.calls.map((args) => args.map(String).join(' '));
    warn.mockRestore();
    return { res, lines };
  };

  it('logs one line with the folder id and no path when another program holds it', async () => {
    const a = bookDirFor('alpha');
    const b = bookDirFor('beta');
    await seedBook(a.bookId, a.bookDir, { v: 1 });
    await seedBook(b.bookId, b.bookDir, { v: 1 });
    Object.assign(fsFault, { path: paths.stateJsonPath(b.bookDir), times: 99, code: 'EBUSY' });

    const { res, lines } = await sweep();

    expect(res.booksBackedUp).toBe(1);
    const named = lines.filter((line) => line.includes(b.bookId));
    expect(named).toHaveLength(1);
    expect(named[0]).not.toContain(workspaceRoot);
  });

  it('logs nothing for a damaged state.json', async () => {
    const b = bookDirFor('beta');
    await seedBook(b.bookId, b.bookDir, { v: 1 });
    await writeFile(paths.stateJsonPath(b.bookDir), '{ torn', 'utf8');

    const { res, lines } = await sweep();

    expect(res.booksBackedUp).toBe(0);
    expect(lines.filter((line) => line.startsWith('[backup]'))).toEqual([]);
  });
});

/* `restoreBackup` takes the handle its caller's `withBookOp` resolved, as the
   restore route passes it. A book that cannot be resolved never reaches it. */
async function restore(bookId: string, file: string): Promise<void> {
  const { withBookOp, BOOK_GONE } = await import('./book-op-lock.js');
  const outcome = await withBookOp(bookId, (book) => mod.restoreBackup(book, file));
  if (outcome === BOOK_GONE) throw new mod.BackupRestoreError('book not found');
}

describe('restoreBackup', () => {
  it('reverts state.json to a chosen snapshot', async () => {
    const { bookId, bookDir } = bookDirFor('restore');
    await seedBook(bookId, bookDir, { v: 'original' });
    const file = await mod.backupBook(
      { bookId, bookDir },
      { keep: 5, now: new Date(2026, 0, 1, 9, 0, 0) },
    );
    /* Mutate the live state (still a valid, chapters-bearing state), then restore. */
    await writeFile(
      paths.stateJsonPath(bookDir),
      JSON.stringify(makeState(bookId, { v: 'edited' })),
      'utf8',
    );
    await restore(bookId, file!);
    const after = JSON.parse(await readFile(paths.stateJsonPath(bookDir), 'utf8'));
    expect(after.v).toBe('original');
    expect(after.bookId).toBe(bookId);
  });

  it('rejects an invalid backup filename before touching disk', async () => {
    const { bookId, bookDir } = bookDirFor('bad-name');
    await seedBook(bookId, bookDir, { v: 1 });
    await expect(restore(bookId, 'not-a-stamp')).rejects.toThrow(/invalid backup filename/);
  });

  it('reports book not found when state.json is gone by the time it writes', async () => {
    const { bookId, bookDir } = bookDirFor('gone');
    await seedBook(bookId, bookDir, { v: 1 });
    const file = await mod.backupBook({ bookId, bookDir }, { keep: 5, now: new Date(2026, 0, 1, 9, 0, 0) });
    const { withBookOp } = await import('./book-op-lock.js');
    await expect(
      withBookOp(bookId, async (book) => {
        await rm(paths.stateJsonPath(bookDir));
        await mod.restoreBackup(book, file!);
      }),
    ).rejects.toThrow(/book not found/);
    await expect(readFile(paths.stateJsonPath(bookDir), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a corrupt snapshot', async () => {
    const { bookId, bookDir } = bookDirFor('corrupt');
    await seedBook(bookId, bookDir, { v: 1 });
    const bdir = paths.bookBackupsDir(bookId);
    await mkdir(bdir, { recursive: true });
    await writeFile(join(bdir, '20260101-000000.json'), '{ not valid json', 'utf8');
    await expect(restore(bookId, '20260101-000000.json')).rejects.toThrow(/corrupt/);
  });

  it('restores a no-language snapshot as language:null with a schema stamp', async () => {
    const { bookId, bookDir } = bookDirFor('restore-nolang');
    await seedBook(bookId, bookDir, {}); // no `language` in the seeded state
    const file = await mod.backupBook(
      { bookId, bookDir },
      { keep: 5, now: new Date(2026, 0, 2, 9, 0, 0) },
    );
    /* Replace the live state so the restore has something real to write over. */
    await writeFile(
      paths.stateJsonPath(bookDir),
      JSON.stringify(makeState(bookId, { v: 'edited' })),
      'utf8',
    );
    await restore(bookId, file!);
    const after = JSON.parse(await readFile(paths.stateJsonPath(bookDir), 'utf8'));
    expect('language' in after).toBe(true);
    expect(after.language).toBeNull();
    expect(after.schema).toBe(1);
  });

  it('round-trips a language the snapshot carries, with a schema stamp', async () => {
    const { bookId, bookDir } = bookDirFor('restore-lang');
    await seedBook(bookId, bookDir, { language: 'fr' });
    const file = await mod.backupBook(
      { bookId, bookDir },
      { keep: 5, now: new Date(2026, 0, 2, 9, 0, 0) },
    );
    await restore(bookId, file!);
    const after = JSON.parse(await readFile(paths.stateJsonPath(bookDir), 'utf8'));
    expect(after.language).toBe('fr');
    expect(after.schema).toBe(1);
  });

  /* #3400 pass 8 -- the restore runs under the book lock: a restore queued
     behind a chapter restructure must wait for it, not write the snapshot into
     the middle of it. */
  it('waits for the book lock before writing the snapshot', async () => {
    const { bookId, bookDir } = bookDirFor('restore-locked');
    await seedBook(bookId, bookDir, { v: 'original' });
    const file = await mod.backupBook(
      { bookId, bookDir },
      { keep: 5, now: new Date(2026, 0, 3, 9, 0, 0) },
    );
    await writeFile(
      paths.stateJsonPath(bookDir),
      JSON.stringify(makeState(bookId, { v: 'edited' })),
      'utf8',
    );
    const { withBookLock } = await import('./book-lock.js');
    let release!: () => void;
    let entered!: () => void;
    const holderIn = new Promise<void>((r) => (entered = r));
    const holder = withBookLock(bookId, async () => {
      entered();
      await new Promise<void>((r) => (release = r));
    });
    await holderIn;
    const pending = restore(bookId, file!);
    await new Promise((r) => setTimeout(r, 150));
    const during = JSON.parse(await readFile(paths.stateJsonPath(bookDir), 'utf8'));
    expect(during.v).toBe('edited');
    release();
    await holder;
    await pending;
    const after = JSON.parse(await readFile(paths.stateJsonPath(bookDir), 'utf8'));
    expect(after.v).toBe('original');
  });
});
