/* #4324 step 2 (#5373) - `dropAllTakes`, the journalled exclude of one
   chapter's takes (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A
   "Exclude", §4.2; OD6, F16, and the Phase 4 obligation carried over from PR
   #5220: a `promote: false` settle skips step 6's orphan quarantine, so the drop
   discards every live part itself). WORKSPACE_DIR is pointed at a tempdir BEFORE
   the modules load (paths.ts caches it at import). Real files, real handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Fault injection, pass-through unless a test arms it. `rename`: a returned
   error is thrown in the rename's place. `excludeWrite`: thrown ONCE by the
   `state.json` write that would set `excluded`, so no earlier write meets it.
   `journals`: every take journal written, as written. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
  excludeWrite: null as null | Error,
  journals: [] as Array<{ op: string; jid: string; eventFolder?: string }>,
}));
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./atomic-rename.js')>();
  return {
    ...actual,
    jitteredDelayMs: () => 0,
    renameWithRetry: async (from: string, to: string) => {
      const error = faults.rename?.(from, to);
      if (error) throw error;
      await actual.renameWithRetry(from, to);
    },
  };
});
vi.mock('./state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-io.js')>();
  return {
    ...actual,
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      if (String(args[0]).includes('.take-journal.')) faults.journals.push(structuredClone(args[1]) as never);
      return actual.writeJsonAtomic(...args);
    },
  };
});
vi.mock('./book-state-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./book-state-update.js')>();
  return {
    ...actual,
    updateStateAtDir: (...[dir, mutate, opts]: Parameters<typeof actual.updateStateAtDir>) =>
      actual.updateStateAtDir(
        dir,
        async (state) => {
          const next = await mutate(state);
          const error = faults.excludeWrite;
          if (error && next?.chapters.some((c) => c.excluded)) {
            faults.excludeWrite = null;
            throw error;
          }
          return next;
        },
        opts,
      ),
  };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let workspaceRoot: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');

const SLUG = 'ch-01';
const CHAPTER_ID = 3;
const OTHER = { id: 4, title: 'Two', slug: 'ch-02', uuid: 'uuid-4' };
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const A_AT = '2026-01-01T00:00:00.000Z';
const B_AT = '2026-02-02T00:00:00.000Z';
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-drop-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
}, 60_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  faults.journals.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  faults.rename = null;
  faults.excludeWrite = null;
  vi.restoreAllMocks();
});

/* ---- the takes ------------------------------------------------------------- */

type Ext = 'mp3' | 'm4a';
const EXTS: Ext[] = ['mp3', 'm4a'];
/* Bytes the sniffer agrees with, so the migration renames nothing. */
const audioBytes = (ext: Ext, tag: string): string => (ext === 'mp3' ? `ID3-${tag}` : `0000ftypM4A -${tag}`);

const segments = (takeId: string, synthesizedAt: string): string =>
  JSON.stringify({ chapterId: CHAPTER_ID, durationSec: 20, modelKey: 'kokoro-v1', segments: [], takeId, synthesizedAt });

const liveSidecars = (): Record<string, string> => ({
  [`${SLUG}.segments.json`]: segments(B, B_AT),
  [`${SLUG}.peaks.json`]: '{"of":"live"}',
  [`${SLUG}.lufs.json`]: '{"of":"live"}',
});

const liveTake = (ext: Ext): Record<string, string> => ({
  [`${SLUG}.${ext}`]: audioBytes(ext, 'live'),
  ...liveSidecars(),
});

const previousTake = (ext: Ext): Record<string, string> => ({
  [`${SLUG}.previous.${ext}`]: audioBytes(ext, 'previous'),
  [`${SLUG}.previous.segments.json`]: segments(A, A_AT),
  [`${SLUG}.previous.peaks.json`]: '{"of":"previous"}',
});

const TAKE_FIELD_VALUES = {
  duration: '00:20',
  audioModelKey: 'kokoro-v1',
  audioEngines: { kokoro: 1 },
  audioRenderedAt: B_AT,
  audioQa: { status: 'ok', reasons: [] },
  audioTakeId: B,
};

const entryOf = (chapterId: number, chapterUuid: string) => ({
  id: `revision:${chapterId}:${B}`,
  chapterId,
  chapterUuid,
  characterId: 'narrator',
  playable: true,
  hasPreviousAudio: true,
  segments: [],
  origin: 'server',
  renderedAt: B_AT,
  takeId: B,
  previousTakeId: A,
  previousRenderedAt: A_AT,
});

/* ---- fixtures -------------------------------------------------------------- */

/** A two-chapter book, both chapters' state describing take B, the first with a
    pending entry, holding exactly `onDisk` in `audio/`. */
function seed(onDisk: Record<string, string>) {
  seq += 1;
  const title = `Drop Book ${seq}`;
  /* One book at a time: a lookup scans the whole library. */
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bookId = paths.makeBookId('Dropper', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Dropper', 'Ser', title);
  const audio = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audio, { recursive: true });
  const statePath = join(bookDir, '.audiobook', 'state.json');
  const revisionsPath = join(bookDir, '.audiobook', 'revisions.json');
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: `ms-drop-${seq}`,
      title,
      author: 'Dropper',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [
        { id: CHAPTER_ID, title: 'One', slug: SLUG, uuid: 'uuid-3', ...TAKE_FIELD_VALUES },
        { ...OTHER, ...TAKE_FIELD_VALUES },
      ],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  writeFileSync(
    revisionsPath,
    JSON.stringify({
      schema: 1,
      fileId: '000000000000001-aaaaaaaa',
      rev: 1,
      pending: [entryOf(CHAPTER_ID, 'uuid-3')],
      dismissed: [],
      acceptedSelections: {},
      timeline: {},
    }),
  );
  for (const [name, data] of Object.entries(onDisk)) writeFileSync(join(audio, name), data);
  return { bookId, audio, statePath, revisionsPath };
}
type Seeded = ReturnType<typeof seed>;

async function inSpan<T>(
  book: Seeded,
  fn: (handle: import('./book-op-lock.js').BookHandle) => Promise<T>,
): Promise<T> {
  const out = await lock.withBookOp(book.bookId, fn);
  if (out === lock.BOOK_GONE) throw new Error('book gone');
  return out as T;
}

const drop = (book: Seeded, chapterId: number = CHAPTER_ID) =>
  inSpan(book, (h) => take.dropAllTakes(h, SLUG, chapterId));

/* ---- observers ------------------------------------------------------------- */

/** The files directly in `dir`, by name -> text. */
function filesIn(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [e.name, readFileSync(join(dir, e.name), 'utf8')]),
  );
}
const orphanFolders = (book: Seeded): string[] => {
  const root = join(book.audio, '.orphaned');
  return existsSync(root) ? readdirSync(root) : [];
};
const chapters = (book: Seeded): Record<string, unknown>[] =>
  (JSON.parse(readFileSync(book.statePath, 'utf8')) as { chapters: Record<string, unknown>[] }).chapters;
const pendingChapters = (book: Seeded): number[] =>
  (JSON.parse(readFileSync(book.revisionsPath, 'utf8')) as { pending: Array<{ chapterId: number }> }).pending.map(
    (p) => p.chapterId,
  );

function expectExcluded(book: Seeded, otherBefore: Record<string, unknown>): void {
  const [dropped, other] = chapters(book);
  expect(dropped.excluded).toBe(true);
  for (const field of take.TAKE_STATE_FIELDS) expect(dropped).not.toHaveProperty(field);
  expect(other).toEqual(otherBefore);
  expect(pendingChapters(book)).not.toContain(CHAPTER_ID);
}

/** The one event folder, named for the drop journal that was written. */
function recordedEventFolder(book: Seeded): string {
  const folders = orphanFolders(book);
  expect(folders).toHaveLength(1);
  expect(folders[0]).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z2-7]{16}$/);
  const journal = faults.journals.find((j) => j.op === 'drop')!;
  expect(folders[0]).toBe(journal.eventFolder);
  expect(folders[0].endsWith(`-${journal.jid}`)).toBe(true);
  return join(book.audio, '.orphaned', folders[0]);
}

/* ---- the cases ------------------------------------------------------------- */

describe.each(EXTS)('dropAllTakes (%s chapter)', (ext) => {
  it('(a) discards both takes, excludes the chapter, drops the entry and leaves no journal', async () => {
    const book = seed({ ...liveTake(ext), ...previousTake(ext) });
    const otherBefore = chapters(book)[1];

    await expect(drop(book)).resolves.toBe('dropped');

    /* No take part, journal or discard: nothing at all is left in `audio/`. */
    expect(filesIn(book.audio)).toEqual({});
    expect(orphanFolders(book)).toEqual([]);
    expectExcluded(book, otherBefore);
  });

  it('(b) quarantines a previous take that is the only copy (OD6, F16)', async () => {
    const book = seed(previousTake(ext));
    const otherBefore = chapters(book)[1];

    await expect(drop(book)).resolves.toBe('dropped');

    expect(filesIn(book.audio)).toEqual({});
    expect(filesIn(recordedEventFolder(book))).toEqual(previousTake(ext));
    expectExcluded(book, otherBefore);
  });

  it('(c) discards live sidecars that have no live audio', async () => {
    const book = seed(liveSidecars());
    const otherBefore = chapters(book)[1];

    await expect(drop(book)).resolves.toBe('dropped');

    expect(filesIn(book.audio)).toEqual({});
    expect(orphanFolders(book)).toEqual([]);
    expectExcluded(book, otherBefore);
  });

  it('(c) quarantines the previous take and discards the live sidecars beside it', async () => {
    const book = seed({ ...liveSidecars(), ...previousTake(ext) });
    const otherBefore = chapters(book)[1];

    await expect(drop(book)).resolves.toBe('dropped');

    expect(filesIn(book.audio)).toEqual({});
    expect(filesIn(recordedEventFolder(book))).toEqual(previousTake(ext));
    expectExcluded(book, otherBefore);
  });

  it('(d) never promotes a lone previous take', async () => {
    const book = seed(previousTake(ext));

    await drop(book);

    /* `restoreTake` writes a `restore` journal before it moves anything. */
    expect(faults.journals.length).toBeGreaterThan(0);
    expect(faults.journals.map((j) => j.op).filter((op) => op !== 'drop')).toEqual([]);
  });

  it('(e) answers gone for a chapter state.json does not hold, writing nothing', async () => {
    const onDisk = { ...liveTake(ext), ...previousTake(ext) };
    const book = seed(onDisk);
    const stateBefore = readFileSync(book.statePath, 'utf8');

    await expect(drop(book, 99)).resolves.toBe('gone');

    expect(filesIn(book.audio)).toEqual(onDisk);
    expect(orphanFolders(book)).toEqual([]);
    expect(readFileSync(book.statePath, 'utf8')).toBe(stateBefore);
    expect(pendingChapters(book)).toEqual([CHAPTER_ID]);
    expect(faults.journals).toEqual([]);
  });

  it('(f) moves every part back and leaves no journal when a discard rename is refused', async () => {
    const onDisk = { ...liveTake(ext), ...previousTake(ext) };
    const book = seed(onDisk);
    const stateBefore = readFileSync(book.statePath, 'utf8');
    let discards = 0;
    faults.rename = (_from, to) =>
      to.includes('.discard-') && ++discards === 2
        ? Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY', syscall: 'rename' })
        : undefined;

    const err = await drop(book).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(take.TakeMoveStepError);
    expect(String(err)).toMatch(/injected/);
    expect(filesIn(book.audio)).toEqual(onDisk);
    expect(readFileSync(book.statePath, 'utf8')).toBe(stateBefore);
    expect(pendingChapters(book)).toEqual([CHAPTER_ID]);
  });

  it('(g) keeps the journal when the state write fails, still drops the entry, and replay finishes', async () => {
    const book = seed({ ...liveTake(ext), ...previousTake(ext) });
    const otherBefore = chapters(book)[1];
    faults.excludeWrite = Object.assign(new Error('EACCES: injected'), { code: 'EACCES' });

    await expect(drop(book)).rejects.toThrow(/injected/);

    expect(chapters(book)[0]).not.toHaveProperty('excluded');
    expect(pendingChapters(book)).not.toContain(CHAPTER_ID);
    /* The discard set still goes; only the journal is left. */
    expect(Object.keys(filesIn(book.audio))).toEqual([expect.stringContaining('.take-journal.')]);

    await expect(
      inSpan(book, async (h) => take.replaySlugJournals(h, SLUG, await take.listTakeJournals(h))),
    ).resolves.toEqual({ result: 'rolled-forward', gone: true });

    expect(filesIn(book.audio)).toEqual({});
    expect(orphanFolders(book)).toEqual([]);
    expectExcluded(book, otherBefore);
  });

  it('writes no journal for a chapter with no take parts, and still excludes it', async () => {
    const book = seed({});
    const otherBefore = chapters(book)[1];

    await expect(drop(book)).resolves.toBe('dropped');

    expect(faults.journals).toEqual([]);
    expectExcluded(book, otherBefore);
  });

  it('with no take parts, drops the entry even when the state write fails, then throws', async () => {
    const book = seed({});
    faults.excludeWrite = Object.assign(new Error('EACCES: injected'), { code: 'EACCES' });

    await expect(drop(book)).rejects.toThrow(/injected/);

    expect(pendingChapters(book)).not.toContain(CHAPTER_ID);
    expect(faults.journals).toEqual([]);
  });
});
