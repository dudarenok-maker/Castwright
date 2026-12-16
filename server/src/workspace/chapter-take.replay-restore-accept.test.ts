/* #4321 step 2 (#5094) - replay of the `restore` (and R3-5 promotion) and
   `accept` journals, each in its spec direction (spec
   2026-11-13-chapter-take-lifecycle-design.md §5.A "Accept", "Reject", "Journal
   rules"; E15, E18, R8-1, R9-2, R11-1). Nothing writes these journals yet, so
   each test plants the journal with `writeTakeJournal` and the files by hand.
   WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load (paths.ts caches
   it at import). Real files, real handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  AcceptTakeJournal,
  AnyTakeJournal,
  ReplayOutcome,
  RestoreTakeJournal,
  TakeJournalPart,
} from './chapter-take.js';

/* Fault injection, pass-through unless a test arms it.
   - `rename`: a returned error is thrown in the rename's place.
   - `crashAfter`: the process "dies" after that many completed renames and
     unlinks: that call throws, and so does every one after it until disarmed.
   - `stamp`: thrown by `updateStateAtDir`.
   - `sleep`: called at each delay of the lost-part re-probe schedule, which then
     waits no time.
   - `renames`: every completed rename's source name. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
  crashAfter: null as null | number,
  dead: false,
  stamp: null as null | Error,
  sleep: null as null | ((delay: number) => void),
  renames: [] as string[],
}));
const disk = vi.hoisted(() => {
  const crash = (): Error => Object.assign(new Error('injected crash'), { code: 'ECRASH' });
  return {
    crash,
    done: (): void => {
      if (faults.crashAfter === null) return;
      faults.crashAfter -= 1;
      if (faults.crashAfter > 0) return;
      faults.dead = true;
      throw crash();
    },
  };
});
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./atomic-rename.js')>();
  const path = await import('node:path');
  return {
    ...actual,
    jitteredDelayMs: (delay: number) => {
      faults.sleep?.(delay);
      return 0;
    },
    renameWithRetry: async (from: string, to: string) => {
      if (faults.dead) throw disk.crash();
      const error = faults.rename?.(from, to);
      if (error) throw error;
      await actual.renameWithRetry(from, to);
      faults.renames.push(path.basename(from));
      disk.done();
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const unlink = (async (...args: Parameters<typeof actual.unlink>) => {
    if (faults.dead) throw disk.crash();
    await actual.unlink(...args);
    disk.done();
  }) as typeof actual.unlink;
  return { ...actual, unlink, default: { ...actual, unlink } };
});
vi.mock('./book-state-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./book-state-update.js')>();
  return {
    ...actual,
    updateStateAtDir: async (...args: Parameters<typeof actual.updateStateAtDir>) => {
      if (faults.stamp) throw faults.stamp;
      return actual.updateStateAtDir(...args);
    },
  };
});

/* A crash-point test seeds and replays a book per disk change: on a loaded box
   that outlasts the 15 s default many times over. */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let workspaceRoot: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');
let renames: typeof import('./atomic-rename.js');

const SLUG = 'ch-01';
const CHAPTER_ID = 3;
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const JID = 'jjjjjjjjjjjjjjjj';
const A_AT = '2026-01-01T00:00:00.000Z';
const B_AT = '2026-02-02T00:00:00.000Z';
const ENTRY = `revision:${CHAPTER_ID}:${B}`;
const SUFFIXES = ['mp3', 'segments.json', 'peaks.json', 'lufs.json'] as const;
type Suffix = (typeof SUFFIXES)[number];
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-restore-accept-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
  renames = await import('./atomic-rename.js');
}, 60_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function disarm(): void {
  faults.rename = null;
  faults.crashAfter = null;
  faults.dead = false;
  faults.stamp = null;
  faults.sleep = null;
}

afterEach(() => {
  disarm();
  faults.renames.length = 0;
  vi.restoreAllMocks();
});

/* ---- the two takes --------------------------------------------------------- */

/* B's parts and A's differ in size, so E15 can tell two copies apart. */
const TAG = { [A]: 'take-A', [B]: 'take-B-the-longer-one' } as const;
type TakeKey = keyof typeof TAG;

function content(takeId: TakeKey, suffix: Suffix): string {
  const tag = TAG[takeId];
  if (suffix === 'mp3') return `ID3${tag}`;
  if (suffix === 'segments.json') {
    return JSON.stringify({
      chapterId: CHAPTER_ID,
      durationSec: takeId === A ? 30 : 20,
      modelKey: 'kokoro-v1',
      synthesizedAt: takeId === A ? A_AT : B_AT,
      segments: [],
      characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
      takeId,
    });
  }
  return JSON.stringify({ of: tag, part: suffix });
}

const liveName = (s: Suffix) => `${SLUG}.${s}`;
const prevName = (s: Suffix) => `${SLUG}.previous.${s}`;
const discardName = (role: 'live' | 'prev', s: Suffix) => `${SLUG}.discard-${JID}.${role}.${s}`;
const JOURNAL = `${SLUG}.take-journal.${JID}.json`;

/** The files of take `takeId` under `name`, for the parts in `suffixes`. */
const files = (
  takeId: TakeKey,
  name: (s: Suffix) => string,
  suffixes: readonly Suffix[] = SUFFIXES,
): Record<string, string> => Object.fromEntries(suffixes.map((s) => [name(s), content(takeId, s)]));

const parts = (takeId: TakeKey, suffixes: readonly Suffix[] = SUFFIXES): TakeJournalPart[] =>
  suffixes.map((s) => {
    const size = Buffer.byteLength(content(takeId, s));
    return s === 'mp3'
      ? { part: 'audio', ext: 'mp3', size }
      : { part: s.replace('.json', '') as 'segments' | 'peaks' | 'lufs', size };
  });

function restoreJournal(over: Partial<RestoreTakeJournal> = {}): RestoreTakeJournal {
  return {
    op: 'restore',
    jid: JID,
    phase: 'promote',
    promotion: false,
    chapter: { id: CHAPTER_ID, slug: SLUG, uuid: 'uuid-3' },
    liveTakeId: B,
    prevTakeId: A,
    parts: { live: parts(B), previous: parts(A) },
    previousRenderedAt: A_AT,
    restoredDurationSec: null,
    lost: [],
    ...over,
  };
}

function acceptJournal(over: Partial<AcceptTakeJournal> = {}): AcceptTakeJournal {
  return {
    op: 'accept',
    jid: JID,
    phase: 'discard-prev',
    chapter: { id: CHAPTER_ID, slug: SLUG, uuid: 'uuid-3' },
    liveTakeId: B,
    prevTakeId: A,
    parts: { previous: parts(A) },
    revisionId: ENTRY,
    selection: { '1': 'B' },
    lost: [],
    ...over,
  };
}

/* ---- fixtures -------------------------------------------------------------- */

interface Seeded {
  bookId: string;
  bookDir: string;
  audio: string;
}

async function inSpan<T>(
  book: Seeded,
  fn: (handle: import('./book-op-lock.js').BookHandle) => Promise<T>,
): Promise<T> {
  const out = await lock.withBookOp(book.bookId, fn);
  if (out === lock.BOOK_GONE) throw new Error('book gone');
  return out as T;
}

/** A book whose state describes take B, with B's entry pending, holding exactly
    `onDisk` in `audio/` and `journal` planted over it. */
async function plant(journal: AnyTakeJournal, onDisk: Record<string, string>): Promise<Seeded> {
  seq += 1;
  const title = `Restore Accept Book ${seq}`;
  /* One book at a time: a lookup scans the whole library. */
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bookId = paths.makeBookId('Taker', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Taker', 'Ser', title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const audio = join(bookDir, 'audio');
  mkdirSync(audio, { recursive: true });
  const chapter = { id: CHAPTER_ID, title: 'One', slug: SLUG, uuid: 'uuid-3' };
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `ms-restore-accept-${seq}`,
      title,
      author: 'Taker',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [{ ...chapter, duration: '00:20', audioRenderedAt: B_AT, audioTakeId: B }],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  /* The entry is recorded while a previous take is on disk. */
  writeFileSync(join(audio, prevName('mp3')), content(A, 'mp3'));
  await take.applyReview({
    bookDir,
    chapter,
    review: { characterId: 'amy', triggeredBy: 'voice-change' },
    entry: { id: ENTRY, oldDuration: '00:30', newDuration: '00:20', renderedAt: B_AT },
    chapters: async () => [chapter],
  });
  rmSync(join(audio, prevName('mp3')));
  for (const [name, data] of Object.entries(onDisk)) writeFileSync(join(audio, name), data);
  const book = { bookId, bookDir, audio };
  await inSpan(book, (h) => take.writeTakeJournal(h, SLUG, journal));
  faults.renames.length = 0;
  return book;
}

const replay = (book: Seeded): Promise<ReplayOutcome> =>
  inSpan(book, async (h) => take.replaySlugJournals(h, SLUG, await take.listTakeJournals(h)));

const replayFailure = (book: Seeded): Promise<unknown> =>
  replay(book).then(
    () => null,
    (err: unknown) => err,
  );

/* ---- observers ------------------------------------------------------------- */

const read = (path: string): string => readFileSync(path, 'utf8');
/** Every file in `audio/` but temp leftovers, by name -> text. */
function audioFiles(book: Seeded): Record<string, string> {
  return Object.fromEntries(
    readdirSync(book.audio, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.includes('.tmp-'))
      .map((e) => e.name)
      .sort()
      .map((n) => [n, read(join(book.audio, n))]),
  );
}
/** The take files: `audioFiles` without the journal. */
function takeFiles(book: Seeded): Record<string, string> {
  const { [JOURNAL]: _journal, ...rest } = audioFiles(book);
  return rest;
}
function orphaned(book: Seeded): Record<string, string> {
  const root = join(book.audio, '.orphaned');
  if (!existsSync(root)) return {};
  return Object.fromEntries(
    readdirSync(root).flatMap((event) =>
      readdirSync(join(root, event)).map((name) => [basename(name), read(join(root, event, name))]),
    ),
  );
}
const journalOnDisk = (book: Seeded): AnyTakeJournal =>
  JSON.parse(read(join(book.audio, JOURNAL))) as AnyTakeJournal;
const chapterState = (book: Seeded): Record<string, unknown> =>
  (JSON.parse(read(join(book.bookDir, '.audiobook', 'state.json'))) as { chapters: Record<string, unknown>[] })
    .chapters[0];
interface Revisions {
  pending: Array<{ id: string }>;
  timeline: Record<string, Array<{ id: string; eventKind: string }>>;
  acceptedSelections: Record<string, unknown>;
}
const revisions = (book: Seeded): Revisions =>
  JSON.parse(read(join(book.bookDir, '.audiobook', 'revisions.json'))) as Revisions;
const outcomes = (book: Seeded): string[] =>
  (revisions(book).timeline[String(CHAPTER_ID)] ?? []).map((t) => `${t.id} ${t.eventKind}`);

function expectStampedA(book: Seeded): void {
  expect(chapterState(book)).toMatchObject({ audioTakeId: A, audioRenderedAt: A_AT, duration: '00:30' });
}
function expectUnrecorded(book: Seeded): void {
  expect(revisions(book).pending.map((p) => p.id)).toEqual([ENTRY]);
  expect(outcomes(book)).toEqual([]);
}
function expectAccepted(book: Seeded): void {
  expect(revisions(book).pending).toEqual([]);
  expect(outcomes(book)).toEqual([`${ENTRY} accepted`]);
  expect(revisions(book).acceptedSelections).toEqual({ [ENTRY]: { '1': 'B' } });
}

/** A second replay finds no journal and changes nothing. */
async function expectSettled(book: Seeded): Promise<void> {
  /* Opening a span looks the book up, and that scan fills absent take members of
     a chapter no journal names any more: not the replay's write. */
  await inSpan(book, async () => undefined);
  const before = [audioFiles(book), chapterState(book), revisions(book), orphaned(book)];
  await expect(replay(book)).resolves.toEqual({ result: 'none', gone: true });
  expect([audioFiles(book), chapterState(book), revisions(book), orphaned(book)]).toEqual(before);
}

/** Kill the replay after its 1st, 2nd, ... disk change until one run survives;
    each time a replay after the crash must reach `check`. Answers the number of
    crash points. */
async function atEveryCrashPoint(
  seed: () => Promise<Seeded>,
  check: (book: Seeded) => void,
): Promise<number> {
  for (let n = 1; ; n++) {
    const book = await seed();
    faults.crashAfter = n;
    await replay(book).catch(() => undefined);
    const crashed = faults.dead;
    disarm();
    await replay(book);
    check(book);
    await expectSettled(book);
    if (!crashed) return n - 1;
  }
}

/* ---- restore --------------------------------------------------------------- */

/* Stopped part-way through `discard-live`: B's audio and segments have moved. */
const midDiscardLive = () =>
  plant(restoreJournal({ phase: 'discard-live' }), {
    ...files(B, (s) => discardName('live', s), ['mp3', 'segments.json']),
    ...files(B, liveName, ['peaks.json', 'lufs.json']),
    ...files(A, prevName),
  });

/* Stopped part-way through `promote`: B is all discarded, A's audio and
   segments are live. */
const midPromoteFiles = () => ({
  ...files(B, (s) => discardName('live', s)),
  ...files(A, liveName, ['mp3', 'segments.json']),
  ...files(A, prevName, ['peaks.json', 'lufs.json']),
});
const midPromote = () => plant(restoreJournal(), midPromoteFiles());

function expectRolledBack(book: Seeded): void {
  expect(audioFiles(book)).toEqual({ ...files(B, liveName), ...files(A, prevName) });
  expect(chapterState(book)).toMatchObject({ audioTakeId: B, audioRenderedAt: B_AT, duration: '00:20' });
  expectUnrecorded(book);
}
function expectRestored(book: Seeded): void {
  expect(audioFiles(book)).toEqual(files(A, liveName));
  expectStampedA(book);
}

describe('replay of a restore journal', () => {
  it('rolls back at discard-live: B is live whole again and A is untouched', async () => {
    const book = await midDiscardLive();
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expectRolledBack(book);
    /* The audio moves back last. */
    expect(faults.renames.filter((n) => n.includes('.discard-')).at(-1)).toBe(discardName('live', 'mp3'));
    await expectSettled(book);
  });

  it.each([
    ['part-way through promote', 'promote', midPromoteFiles()],
    ['at stamp', 'stamp', { ...files(B, (s) => discardName('live', s)), ...files(A, liveName) }],
    [
      'at cleanup, part of the discard set gone',
      'cleanup',
      { ...files(B, (s) => discardName('live', s), ['peaks.json']), ...files(A, liveName) },
    ],
  ] as const)('rolls forward %s: A is live whole and B is gone', async (_what, phase, onDisk) => {
    const book = await plant(restoreJournal({ phase }), onDisk);
    /* `cleanup` is journalled only once the stamp has landed. */
    if (phase === 'cleanup') await inSpan(book, (h) => take.stampStateFromLiveTake(h, SLUG, { takeChanged: true }));
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true, restored: true });
    expectRestored(book);
    expect(orphaned(book)).toEqual({});
    await expectSettled(book);
  });

  it('rolls a promotion journal forward, with no live take to discard', async () => {
    const book = await plant(
      restoreJournal({ promotion: true, liveTakeId: null, parts: { live: [], previous: parts(A) } }),
      files(A, prevName),
    );
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true, restored: true });
    expectRestored(book);
    await expectSettled(book);
  });

  it.each([
    ['the journalled length', 61.25, '01:01'],
    ['no duration after a failed decode', null, undefined],
  ] as const)('stamps an unindexed previous take with %s', async (_what, restoredDurationSec, duration) => {
    const unindexed = ['mp3', 'peaks.json'] as const;
    const book = await plant(
      restoreJournal({ parts: { live: [], previous: parts(A, unindexed) }, restoredDurationSec }),
      files(A, prevName, unindexed),
    );
    await replay(book);
    expect(chapterState(book).duration).toBe(duration);
    expect(chapterState(book)).not.toHaveProperty('audioRenderedAt');
  });

  it.each([
    ['discard-live', midDiscardLive, expectRolledBack],
    ['promote', midPromote, expectRestored],
  ] as const)('survives a crash at every disk change of a replay from %s', async (_phase, seed, check) => {
    await expect(atEveryCrashPoint(seed, check)).resolves.toBeGreaterThan(2);
  });

  it.each([
    ['lufs', ['mp3', 'segments.json'], 'lufs.json'],
    ['audio', [], 'mp3'],
  ] as const)(
    "the two-fault Reject: B's live %s restored mid-promote is quarantined and A is live whole",
    async (_part, promoted, refilled) => {
      const done: readonly Suffix[] = promoted;
      const book = await plant(restoreJournal(), {
        ...files(B, (s) => discardName('live', s)),
        ...files(A, liveName, done),
        ...files(A, prevName, SUFFIXES.filter((s) => !done.includes(s))),
        [liveName(refilled)]: content(B, refilled),
      });
      await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true, restored: true });
      expectRestored(book);
      expect(orphaned(book)).toEqual({ [liveName(refilled)]: content(B, refilled) });
      await expectSettled(book);
    },
  );

  it('records a part deleted under both names as lost, only after the re-probe schedule', async () => {
    const { [prevName('peaks.json')]: _deleted, ...onDisk } = midPromoteFiles() as Record<string, string>;
    const book = await plant(restoreJournal(), onDisk);
    const delays: number[] = [];
    faults.sleep = (delay) => delays.push(delay);
    /* The stamp fails, so the journal stays to be read. */
    faults.stamp = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    await expect(replay(book)).resolves.toMatchObject({ result: 'parked', gone: false });
    expect(delays).toEqual([...renames.RENAME_RETRY_DELAYS_MS]);
    expect(journalOnDisk(book).lost).toEqual([
      { part: 'peaks', take: 'previous', basenames: [prevName('peaks.json'), liveName('peaks.json')] },
    ]);
    faults.stamp = null;
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true, restored: true });
    expect(audioFiles(book)).toEqual(files(A, liveName, ['mp3', 'segments.json', 'lufs.json']));
    await expectSettled(book);
  });

  it('renames a part that drops back during the re-probe schedule', async () => {
    const { [prevName('peaks.json')]: _away, ...onDisk } = midPromoteFiles() as Record<string, string>;
    const book = await plant(restoreJournal(), onDisk);
    faults.sleep = () =>
      writeFileSync(join(book.audio, prevName('peaks.json')), content(A, 'peaks.json'));
    await replay(book);
    expectRestored(book);
  });

  it('parks a failed stamp: the discard set goes, the journal stays at stamp, and a replay finishes', async () => {
    const book = await midPromote();
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(replay(book)).resolves.toEqual({ result: 'parked', gone: false, error });
    expect(takeFiles(book)).toEqual(files(A, liveName));
    expect(journalOnDisk(book).phase).toBe('stamp');
    expect(chapterState(book).audioTakeId).toBe(B);
    await expect(inSpan(book, (h) => take.reconcileSlug(h, SLUG))).rejects.toBe(error);
    expect(take.classifyReplayFailure(error)).toBe('record');
    faults.stamp = null;
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true, restored: true });
    expectRestored(book);
    await expectSettled(book);
  });

  it('blocks on a refused promote rename, keeping the journal at promote', async () => {
    const book = await midPromote();
    faults.rename = (from) =>
      basename(from) === prevName('lufs.json')
        ? Object.assign(new Error('injected EBUSY'), { code: 'EBUSY' })
        : undefined;
    expect(take.classifyReplayFailure(await replayFailure(book))).toBe('move');
    expect(journalOnDisk(book).phase).toBe('promote');
    faults.rename = null;
    await replay(book);
    expectRestored(book);
  });
});

/* ---- accept ---------------------------------------------------------------- */

/* Stopped part-way through `discard-prev`: A's audio and segments have moved. */
const midDiscardPrevFiles = () => ({
  ...files(B, liveName),
  ...files(A, (s) => discardName('prev', s), ['mp3', 'segments.json']),
  ...files(A, prevName, ['peaks.json', 'lufs.json']),
});
const midDiscardPrev = () => plant(acceptJournal(), midDiscardPrevFiles());

const installedFiles = () => ({ ...files(B, liveName), ...files(A, (s) => discardName('prev', s)) });
const atInstalled = () => plant(acceptJournal({ phase: 'installed' }), installedFiles());

function expectPreviousWhole(book: Seeded): void {
  expect(audioFiles(book)).toEqual({ ...files(B, liveName), ...files(A, prevName) });
  expectUnrecorded(book);
}
function expectPreviousDiscarded(book: Seeded): void {
  expect(audioFiles(book)).toEqual(files(B, liveName));
  expectAccepted(book);
}

describe('replay of an accept journal', () => {
  it('rolls back part-way through discard-prev: the previous take is whole and the entry pending', async () => {
    const book = await midDiscardPrev();
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expectPreviousWhole(book);
    /* The audio moves back last. */
    expect(faults.renames.filter((n) => n.includes('.discard-')).at(-1)).toBe(discardName('prev', 'mp3'));
    await expectSettled(book);
  });

  it.each(['installed', 'record'] as const)(
    'rolls forward at %s: accepted is recorded and the previous take is gone',
    async (phase) => {
      const book = await plant(acceptJournal({ phase }), installedFiles());
      await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
      expectPreviousDiscarded(book);
      await expectSettled(book);
    },
  );

  it('at cleanup only unlinks what is left', async () => {
    const book = await plant(acceptJournal({ phase: 'cleanup' }), {
      ...files(B, liveName),
      ...files(A, (s) => discardName('prev', s), ['lufs.json']),
    });
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expect(audioFiles(book)).toEqual(files(B, liveName));
    /* `cleanup` is journalled only after the record, which is not run again. */
    expectUnrecorded(book);
  });

  it('blocks on a failed revisions write, and rolls forward once it is lifted', async () => {
    const book = await atInstalled();
    faults.rename = (_from, to) =>
      basename(to) === 'revisions.json'
        ? Object.assign(new Error('injected EIO'), { code: 'EIO' })
        : undefined;
    const failure = await replayFailure(book);
    expect((failure as Error).message).toBe('injected EIO');
    expect(take.classifyReplayFailure(failure)).toBe('record');
    expect(takeFiles(book)).toEqual(installedFiles());
    expect(journalOnDisk(book).phase).toBe('installed');
    expectUnrecorded(book);
    faults.rename = null;
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expectPreviousDiscarded(book);
    await expectSettled(book);
  });

  it('quarantines a copy planted at a refilled source name and moves the discarded part back', async () => {
    const planted = 'ID3 a copy a sync client put back';
    const book = await plant(acceptJournal(), { ...midDiscardPrevFiles(), [prevName('mp3')]: planted });
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expectPreviousWhole(book);
    expect(orphaned(book)).toEqual({ [prevName('mp3')]: planted });
    await expectSettled(book);
  });

  it('finishes a rollback with one listed part deleted under both names', async () => {
    const { [prevName('peaks.json')]: _deleted, ...onDisk } = midDiscardPrevFiles() as Record<string, string>;
    const book = await plant(acceptJournal(), onDisk);
    const delays: number[] = [];
    faults.sleep = (delay) => delays.push(delay);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expect(delays).toEqual([...renames.RENAME_RETRY_DELAYS_MS]);
    expect(audioFiles(book)).toEqual({
      ...files(B, liveName),
      ...files(A, prevName, ['mp3', 'segments.json', 'lufs.json']),
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`lost ${discardName('prev', 'peaks.json')}`));
    await expectSettled(book);
  });

  it.each([
    ['discard-prev', midDiscardPrev, expectPreviousWhole],
    ['installed', atInstalled, expectPreviousDiscarded],
  ] as const)('survives a crash at every disk change of a replay from %s', async (_phase, seed, check) => {
    await expect(atEveryCrashPoint(seed, check)).resolves.toBeGreaterThan(2);
  });
});
