/* #4321 step 4 (#5096) - R3-5's promotion, §6.1 step 6 of `reconcileSlug`
   (spec 2026-11-13-chapter-take-lifecycle-design.md §4.2, §6.1). A chapter with
   no live audio and a previous take gets that take promoted by a journalled
   `restoreTake(.., { promotion: true })`, after its orphan live parts are
   quarantined. Step 5 (#5097) adds the promotion's `dropEntry` (R6-8): the
   chapter's pending A/B entry goes after the stamp. WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load
   (paths.ts caches it at import). Real files, real handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/* Fail the rename that lands a `revisions.json` or a `state.json` write. */
const failWrite = vi.hoisted(() => ({ revisions: false, state: false }));
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./atomic-rename.js')>();
  return {
    ...real,
    renameWithRetry: async (from: string, to: string) => {
      if (
        (failWrite.revisions && to.endsWith('revisions.json')) ||
        (failWrite.state && to.endsWith('state.json'))
      ) {
        throw Object.assign(new Error('EPERM: simulated write failure'), { code: 'EPERM', syscall: 'rename' });
      }
      return real.renameWithRetry(from, to);
    },
  };
});

let workspaceRoot: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');
let fsck: typeof import('./fsck-orphan-audio.js');

const SLUG = 'ch-01';
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const A_AT = '2026-01-01T00:00:00.000Z';
const B_AT = '2026-02-02T00:00:00.000Z';
const M4A_A = '\0\0\0\u0018ftyptake-A';
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-promotion-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
  fsck = await import('./fsck-orphan-audio.js');
}, 60_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  failWrite.revisions = false;
  failWrite.state = false;
  vi.restoreAllMocks();
});

const segments = (takeId: string): string =>
  JSON.stringify({
    chapterId: 3,
    durationSec: takeId === A ? 30 : 20,
    modelKey: 'kokoro-v1',
    synthesizedAt: takeId === A ? A_AT : B_AT,
    segments: [],
    characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
    takeId,
  });

/* Take A preserved as `.previous.*`, its audio an m4a. */
const previousA = (): Record<string, string> => ({
  [`${SLUG}.previous.m4a`]: M4A_A,
  [`${SLUG}.previous.segments.json`]: segments(A),
  [`${SLUG}.previous.peaks.json`]: '{"of":"A"}',
});

/* Take B's sidecars under the live names, with no live audio beside them. */
const orphanLiveB = (): Record<string, string> => ({
  [`${SLUG}.segments.json`]: segments(B),
  [`${SLUG}.peaks.json`]: '{"of":"B"}',
});

/** A book whose state describes take B, holding exactly `onDisk` in `audio/`. */
function seed(onDisk: Record<string, string>, chapter: { excluded?: boolean } = {}) {
  seq += 1;
  const title = `Promotion Book ${seq}`;
  /* One book at a time: a lookup scans the whole library. */
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bookId = paths.makeBookId('Promoter', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Promoter', 'Ser', title);
  const audio = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audio, { recursive: true });
  const statePath = join(bookDir, '.audiobook', 'state.json');
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: `ms-promotion-${seq}`,
      title,
      author: 'Promoter',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [
        {
          id: 3,
          title: 'One',
          slug: SLUG,
          uuid: 'uuid-3',
          duration: '00:20',
          audioRenderedAt: B_AT,
          audioTakeId: B,
          ...chapter,
        },
      ],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  for (const [name, data] of Object.entries(onDisk)) writeFileSync(join(audio, name), data);
  return { bookId, bookDir, audio, statePath };
}
type Seeded = ReturnType<typeof seed>;

async function reconcile(book: Seeded, opts?: { promote?: boolean }): Promise<void> {
  const out = await lock.withBookOp(book.bookId, (h) => take.reconcileSlug(h, SLUG, opts));
  if (out === lock.BOOK_GONE) throw new Error('book gone');
}

/** The files directly in `audio/`, by name. */
const audioFiles = (book: Seeded): Record<string, string> =>
  Object.fromEntries(
    readdirSync(book.audio, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [e.name, readFileSync(join(book.audio, e.name), 'utf8')]),
  );

/** The files under `audio/.orphaned/`, by base name. */
function orphaned(book: Seeded): Record<string, string> {
  const dir = join(book.audio, '.orphaned');
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [basename(e.name), readFileSync(join(e.parentPath, e.name), 'utf8')]),
  );
}

const chapterState = (book: Seeded): Record<string, unknown> =>
  (JSON.parse(readFileSync(book.statePath, 'utf8')) as { chapters: Record<string, unknown>[] }).chapters[0];

function expectAIsLive(book: Seeded): void {
  const files = audioFiles(book);
  expect(Object.keys(files).sort()).toEqual([`${SLUG}.m4a`, `${SLUG}.peaks.json`, `${SLUG}.segments.json`]);
  expect(files[`${SLUG}.m4a`]).toBe(M4A_A);
  expect(files[`${SLUG}.peaks.json`]).toBe('{"of":"A"}');
  expect(JSON.parse(files[`${SLUG}.segments.json`])).toMatchObject({ takeId: A, synthesizedAt: A_AT });
  expect(chapterState(book)).toMatchObject({ audioTakeId: A, audioRenderedAt: A_AT, duration: '00:30' });
}

describe('reconcileSlug step 6: R3-5 promotion', () => {
  it('H6: quarantines the orphan live sidecars, then promotes the previous take whole', async () => {
    const book = seed({ ...orphanLiveB(), ...previousA() });

    await reconcile(book);

    expectAIsLive(book);
    expect(orphaned(book)).toEqual(orphanLiveB());
  });

  /* Spec §6.1 step 6 and §4.2 ("live segments, no live audio, no previous"): the
     quarantine does not depend on there being a previous take (PR #5220). */
  it('quarantines orphan live sidecars when there is no previous take either', async () => {
    const book = seed({ ...orphanLiveB(), [`${SLUG}.lufs.json`]: '{"of":"B"}' });

    await reconcile(book);

    expect(audioFiles(book)).toEqual({});
    expect(Object.keys(orphaned(book)).sort()).toEqual(
      [`${SLUG}.lufs.json`, `${SLUG}.peaks.json`, `${SLUG}.segments.json`].sort(),
    );
    expect(chapterState(book)).toMatchObject({ audioTakeId: B, audioRenderedAt: B_AT });
  });

  it('does nothing for a book with no audio folder at all', async () => {
    const book = seed({});
    rmSync(book.audio, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    await expect(reconcile(book)).resolves.toBeUndefined();

    expect(existsSync(book.audio)).toBe(false);
  });

  it('leaves orphan sidecars alone with no previous take when a journal names the slug', async () => {
    const journal = `${SLUG}.take-journal.not-a-jid.json`;
    const book = seed({ ...orphanLiveB(), [journal]: '{ pending' });

    await reconcile(book);

    expect(audioFiles(book)[`${SLUG}.segments.json`]).toBe(orphanLiveB()[`${SLUG}.segments.json`]);
    expect(orphaned(book)).toEqual({});
  });

  it('leaves orphan sidecars alone with no previous take under promote: false', async () => {
    const book = seed(orphanLiveB());

    await reconcile(book, { promote: false });

    expect(Object.keys(audioFiles(book)).sort()).toEqual([`${SLUG}.peaks.json`, `${SLUG}.segments.json`]);
    expect(orphaned(book)).toEqual({});
  });

  it('promotes when there is no live audio and a previous take, and nothing to quarantine', async () => {
    const book = seed(previousA());

    await reconcile(book);

    expectAIsLive(book);
    expect(orphaned(book)).toEqual({});
  });

  it("quarantines an excluded chapter's previous take instead of promoting it (OD6)", async () => {
    const book = seed(previousA(), { excluded: true });

    await reconcile(book);

    expect(audioFiles(book)).toEqual({});
    expect(Object.keys(orphaned(book)).sort()).toEqual(Object.keys(previousA()).sort());
    expect(orphaned(book)[`${SLUG}.previous.m4a`]).toBe(M4A_A);
    expect(chapterState(book)).toMatchObject({ audioTakeId: B, audioRenderedAt: B_AT });
  });

  /* A journal of a name the listing cannot parse is one no replay settles. */
  it('leaves a slug a pending journal names untouched', async () => {
    const journal = `${SLUG}.take-journal.not-a-jid.json`;
    const book = seed({ ...orphanLiveB(), ...previousA(), [journal]: '{ pending' });
    const before = audioFiles(book);

    await reconcile(book);

    expect(Object.keys(audioFiles(book)).sort()).toEqual(Object.keys(before).sort());
    expect(audioFiles(book)[`${SLUG}.segments.json`]).toBe(before[`${SLUG}.segments.json`]);
    expect(orphaned(book)).toEqual({});
  });

  it('leaves the shape as it is with promote: false', async () => {
    const book = seed({ ...orphanLiveB(), ...previousA() });
    const before = audioFiles(book);

    await reconcile(book, { promote: false });

    expect(audioFiles(book)).toEqual(before);
    expect(orphaned(book)).toEqual({});
  });

  it('the boot fsck ends an m4a book with the previous take live and stamped, and no journal', async () => {
    const book = seed(previousA());

    const result = await fsck.fsckAllBooks();

    expectAIsLive(book);
    /* A boot promotion is reported, so index.ts logs it. */
    expect(result.recovered).toEqual([
      { audioRoot: book.audio, slug: SLUG, action: 'promoted-previous-to-live' },
    ]);
  });
});

/* A server-written entry with no render stamps at all (owner decision
   2026-12-05, PR #5220): it is Accepted with nothing to discard, so the
   promotion never drops it. */
const UNSTAMPED = {
  id: 'r1',
  chapterId: 3,
  characterId: 'narrator',
  playable: true,
  hasPreviousAudio: true,
  segments: [],
  origin: 'server',
};

/* A Phase 3 entry pairing B (live, lost) with A: it stays visible after A is
   promoted (`previousRenderedAt`), so only a drop removes it. */
const ENTRY = {
  ...UNSTAMPED,
  chapterUuid: 'uuid-3',
  renderedAt: B_AT,
  takeId: B,
  previousTakeId: A,
  previousRenderedAt: A_AT,
};

const revisionsPath = (book: Seeded): string => join(book.bookDir, '.audiobook', 'revisions.json');

function seedEntry(book: Seeded, entry: object = ENTRY): void {
  writeFileSync(
    revisionsPath(book),
    JSON.stringify({
      schema: 1,
      fileId: '000000000000001-aaaaaaaa',
      rev: 3,
      pending: [entry],
      dismissed: [],
      acceptedSelections: {},
      timeline: {},
    }),
  );
}

function revisionsOnDisk(book: Seeded): { ids: string[]; timeline: unknown } {
  const file = JSON.parse(readFileSync(revisionsPath(book), 'utf8')) as {
    pending: { id: string }[];
    timeline: unknown;
  };
  return { ids: file.pending.map((p) => p.id), timeline: file.timeline };
}

/** The phase of every take journal in `audio/`. */
const journalPhases = (book: Seeded): string[] =>
  Object.entries(audioFiles(book))
    .filter(([name]) => name.includes('.take-journal.'))
    .map(([, body]) => (JSON.parse(body) as { phase: string }).phase);

describe("the promotion's dropEntry (R6-8)", () => {
  it('leaves no pending entry after A is promoted over a lost B, and records no outcome', async () => {
    const book = seed({ ...orphanLiveB(), ...previousA() });
    seedEntry(book);

    await reconcile(book);

    expectAIsLive(book);
    expect(revisionsOnDisk(book)).toEqual({ ids: [], timeline: {} });
  });

  it('keeps a server-written entry with no stamps at all, which Accept records with nothing to discard', async () => {
    const book = seed({ ...orphanLiveB(), ...previousA() });
    seedEntry(book, UNSTAMPED);

    await reconcile(book);

    expectAIsLive(book);
    expect(revisionsOnDisk(book)).toEqual({ ids: ['r1'], timeline: {} });
  });

  it('keeps the journal past the stamp when the drop fails, and the next replay drops the entry', async () => {
    const book = seed(previousA());
    seedEntry(book);
    failWrite.revisions = true;

    await expect(reconcile(book)).rejects.toThrow('simulated write failure');

    expect(journalPhases(book)).toEqual(['stamp']);
    expect(chapterState(book)).toMatchObject({ audioTakeId: A, audioRenderedAt: A_AT });
    expect(revisionsOnDisk(book).ids).toEqual(['r1']);

    failWrite.revisions = false;
    await reconcile(book);

    expectAIsLive(book);
    expect(revisionsOnDisk(book)).toEqual({ ids: [], timeline: {} });
  });

  it('drops the entry even when the stamp fails, and keeps the journal', async () => {
    const book = seed(previousA());
    seedEntry(book);
    failWrite.state = true;

    await expect(reconcile(book)).rejects.toThrow('simulated write failure');

    expect(journalPhases(book)).toEqual(['stamp']);
    expect(revisionsOnDisk(book).ids).toEqual([]);
  });

  it('is logged and swallowed by the boot fsck, which keeps the journal', async () => {
    const book = seed(previousA());
    seedEntry(book);
    failWrite.revisions = true;

    await expect(fsck.fsckAllBooks()).resolves.toEqual({ recovered: [] });

    expect(journalPhases(book)).toEqual(['stamp']);
    expect(revisionsOnDisk(book).ids).toEqual(['r1']);
    expect(vi.mocked(console.warn).mock.calls.map((c) => String(c[0]))).toContain(
      `[fsck-orphan-audio] reconcile failed for ${SLUG}; continuing`,
    );
  });

  it("leaves the entry alone on a Reject's own restore (promotion: false)", async () => {
    const book = seed({
      [`${SLUG}.m4a`]: '\0\0\0\u0018ftyptake-B',
      [`${SLUG}.segments.json`]: segments(B),
      ...previousA(),
    });
    seedEntry(book);

    const out = await lock.withBookOp(book.bookId, (h) => take.restoreTake(h, SLUG, { promotion: false }));

    expect(out).toBe('restored');
    expect(audioFiles(book)[`${SLUG}.m4a`]).toBe(M4A_A);
    expect(revisionsOnDisk(book)).toEqual({ ids: ['r1'], timeline: {} });
  });
});
