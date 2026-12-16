/* #4321 step 3 (#5095) - `restoreTake`, the journalled Reject audio step, and
   step 9 (#5101) - `rejectTake`, Reject's retry table (spec
   2026-11-13-chapter-take-lifecycle-design.md §5.A "Reject", §4.4; R6-8, R7-7,
   R8-3). WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load
   (paths.ts caches it at import). Real files, real handles, real ffmpeg. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { RestoreTakeJournal } from './chapter-take.js';
import type { StoredRevision } from './revisions-store.js';

/* Fault injection, pass-through unless a test arms it.
   - `rename`: a returned error is thrown in the rename's place.
   - `stamp`: thrown by `updateStateAtDir`.
   - `renames`: every completed rename, as `from -> to` base names.
   - `onDecode`: called as each ffmpeg full decode is spawned. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
  stamp: null as null | Error,
  renames: [] as string[],
  onDecode: null as null | (() => void),
}));
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./atomic-rename.js')>();
  const path = await import('node:path');
  return {
    ...actual,
    jitteredDelayMs: () => 0,
    renameWithRetry: async (from: string, to: string) => {
      const error = faults.rename?.(from, to);
      if (error) throw error;
      await actual.renameWithRetry(from, to);
      faults.renames.push(`${path.basename(from)} -> ${path.basename(to)}`);
    },
  };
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
/* `decodeDurationSec` is called from inside its own module, so the decoder seam
   is the ffmpeg process it spawns. */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const spawn = ((command: string, args: readonly string[], options: object) => {
    if (command === 'ffmpeg' && args.includes('null')) faults.onDecode?.();
    return actual.spawn(command, args, options);
  }) as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/* Captured while no lock is held: what runs through it queues for `book` like
   any other caller, even when called from inside a holder. */
const outsideEveryLock = AsyncLocalStorage.snapshot();

let workspaceRoot: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let bookLock: typeof import('./book-lock.js');
let paths: typeof import('./paths.js');

const SLUG = 'ch-01';
const CHAPTER_ID = 3;
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const A_AT = '2026-01-01T00:00:00.000Z';
const B_AT = '2026-02-02T00:00:00.000Z';
type Ext = 'mp3' | 'm4a' | 'ogg';
const MAGIC: Record<Ext, string> = { mp3: 'ID3', m4a: '\0\0\0\u0018ftyp', ogg: 'OggS' };
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-restore-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  bookLock = await import('./book-lock.js');
  paths = await import('./paths.js');
}, 60_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  faults.rename = null;
  faults.stamp = null;
  faults.onDecode = null;
  faults.renames.length = 0;
  vi.restoreAllMocks();
});

/* ---- the two takes --------------------------------------------------------- */

const SIDECARS = ['segments.json', 'peaks.json', 'lufs.json'] as const;

function segments(takeId: typeof A | typeof B): Record<string, unknown> {
  return {
    chapterId: CHAPTER_ID,
    durationSec: takeId === A ? 30 : 20,
    modelKey: 'kokoro-v1',
    synthesizedAt: takeId === A ? A_AT : B_AT,
    segments: [],
    characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
    takeId,
    /* Only the rejected take was scored. */
    ...(takeId === B ? { qa: { status: 'ok', flagged: 0 } } : {}),
  };
}

/** The files of take `takeId`, live or previous, with audio of `ext`. */
function takeOf(takeId: typeof A | typeof B, role: 'live' | 'previous', ext: Ext): Record<string, string> {
  const stem = role === 'live' ? SLUG : `${SLUG}.previous`;
  const tag = takeId === A ? 'take-A' : 'take-B-the-longer-one';
  return Object.fromEntries([
    [`${stem}.${ext}`, `${MAGIC[ext]}${tag}`],
    ...SIDECARS.map((s) => [
      `${stem}.${s}`,
      s === 'segments.json' ? JSON.stringify(segments(takeId)) : JSON.stringify({ of: tag, part: s }),
    ]),
  ]);
}

/** Take A as the live take, whatever role its files were built in. */
const asLiveA = (ext: Ext): Record<string, string> => takeOf(A, 'live', ext);

/* ---- fixtures -------------------------------------------------------------- */

interface Seeded {
  bookId: string;
  bookDir: string;
  audio: string;
}

/** A book whose state describes take B, holding exactly `onDisk` in `audio/`. */
function seed(onDisk: Record<string, string | Buffer>): Seeded {
  seq += 1;
  const title = `Restore Book ${seq}`;
  /* One book at a time: a lookup scans the whole library. */
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bookId = paths.makeBookId('Restorer', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Restorer', 'Ser', title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const audio = join(bookDir, 'audio');
  mkdirSync(audio, { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `ms-restore-${seq}`,
      title,
      author: 'Restorer',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [
        {
          id: CHAPTER_ID,
          title: 'One',
          slug: SLUG,
          uuid: 'uuid-3',
          duration: '00:20',
          audioModelKey: 'kokoro-v1',
          audioEngines: { kokoro: 1 },
          audioRenderedAt: B_AT,
          audioQa: { status: 'ok', flagged: 0 },
          audioTakeId: B,
        },
      ],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  for (const [name, data] of Object.entries(onDisk)) writeFileSync(join(audio, name), data);
  return { bookId, bookDir, audio };
}

const rejectable = (ext: Ext = 'mp3'): Seeded =>
  seed({ ...takeOf(B, 'live', ext), ...takeOf(A, 'previous', ext) });

async function inSpan<T>(
  book: Seeded,
  fn: (handle: import('./book-op-lock.js').BookHandle) => Promise<T>,
): Promise<T> {
  const out = await lock.withBookOp(book.bookId, fn);
  if (out === lock.BOOK_GONE) throw new Error('book gone');
  return out as T;
}

const restore = (book: Seeded, promotion = false) =>
  inSpan(book, (h) => take.restoreTake(h, SLUG, { promotion }));

const reconcile = (book: Seeded) => inSpan(book, (h) => take.reconcileSlug(h, SLUG));

/** Count the full decodes spawned, and those spawned while `book` was held. */
function watchDecoder(book: Seeded): { calls: number; underBookLock: number } {
  const seen = { calls: 0, underBookLock: 0 };
  faults.onDecode = () => {
    seen.calls += 1;
    let free = false;
    outsideEveryLock(() => {
      void bookLock.withBookLock(book.bookId, async () => {
        free = true;
      });
    });
    /* A free lock is taken within microtasks; a held one is not. */
    setImmediate(() => {
      if (!free) seen.underBookLock += 1;
    });
  };
  return seen;
}

/* ---- observers ------------------------------------------------------------- */

const read = (path: string): string => readFileSync(path, 'utf8');
function audioFiles(book: Seeded): Record<string, string> {
  return Object.fromEntries(
    readdirSync(book.audio, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.includes('.tmp-'))
      .map((e) => e.name)
      .sort()
      .map((n) => [n, read(join(book.audio, n))]),
  );
}
const journalNames = (book: Seeded): string[] =>
  Object.keys(audioFiles(book)).filter((n) => n.includes('.take-journal.'));
function onlyJournal(book: Seeded): RestoreTakeJournal {
  const names = journalNames(book);
  expect(names).toHaveLength(1);
  return JSON.parse(read(join(book.audio, names[0]))) as RestoreTakeJournal;
}
function takeFiles(book: Seeded): Record<string, string> {
  return Object.fromEntries(Object.entries(audioFiles(book)).filter(([n]) => !n.includes('.take-journal.')));
}
const chapterState = (book: Seeded): Record<string, unknown> =>
  (JSON.parse(read(join(book.bookDir, '.audiobook', 'state.json'))) as { chapters: Record<string, unknown>[] })
    .chapters[0];

function expectStampedA(book: Seeded): void {
  const state = chapterState(book);
  const derived = take.deriveTakeFields(segments(A));
  for (const field of take.TAKE_STATE_FIELDS) expect(state[field], field).toEqual(derived[field]);
  expect(state.audioRenderedAt).toBe(A_AT);
}

const refused = (names: (from: string, to: string) => boolean) => (from: string, to: string) =>
  names(basename(from), basename(to))
    ? Object.assign(new Error('injected EBUSY'), { code: 'EBUSY' })
    : undefined;

/* ---- tests ----------------------------------------------------------------- */

describe('restoreTake', () => {
  it.each(['mp3', 'm4a', 'ogg'] as const)(
    'on an %s book leaves A live whole, B gone, no journal, and state describing A',
    async (ext) => {
      const book = rejectable(ext);
      await expect(restore(book)).resolves.toBe('restored');
      expect(audioFiles(book)).toEqual(asLiveA(ext));
      expectStampedA(book);
      expect(chapterState(book)).not.toHaveProperty('audioQa');
    },
  );

  it('moves the live audio first out of the way, then the previous audio first onto it', async () => {
    const book = rejectable();
    await restore(book);
    const moved = faults.renames.filter((r) => r.startsWith(`${SLUG}.`) && !r.includes('.tmp-'));
    expect(moved[0]).toMatch(/^ch-01\.mp3 -> ch-01\.discard-[a-z2-7]{16}\.live\.mp3$/);
    expect(moved.filter((r) => r.startsWith(`${SLUG}.previous.`))[0]).toBe('ch-01.previous.mp3 -> ch-01.mp3');
  });

  it("answers 'none' and touches nothing when there is no previous take", async () => {
    const book = seed(takeOf(B, 'live', 'mp3'));
    await expect(restore(book)).resolves.toBe('none');
    expect(audioFiles(book)).toEqual(takeOf(B, 'live', 'mp3'));
    expect(chapterState(book).audioTakeId).toBe(B);
  });

  it('refuses a handle whose span has closed', async () => {
    const book = rejectable();
    const stale = await inSpan(book, async (h) => h);
    await expect(take.restoreTake(stale, SLUG, { promotion: false })).rejects.toThrow(/restoreTake/);
    expect(audioFiles(book)).toEqual({ ...takeOf(B, 'live', 'mp3'), ...takeOf(A, 'previous', 'mp3') });
  });

  it('as a promotion writes no live discard and moves no live part', async () => {
    const book = seed(takeOf(A, 'previous', 'mp3'));
    await expect(restore(book, true)).resolves.toBe('restored');
    expect(audioFiles(book)).toEqual(asLiveA('mp3'));
    expect(faults.renames.filter((r) => r.includes('.live.'))).toEqual([]);
    expectStampedA(book);
  });

  it('as a promotion refuses a chapter that has live audio, moving nothing', async () => {
    const onDisk = { ...takeOf(B, 'live', 'mp3'), ...takeOf(A, 'previous', 'm4a') };
    const book = seed(onDisk);
    await expect(restore(book, true)).rejects.toThrow(/live audio/);
    expect(audioFiles(book)).toEqual(onDisk);
    expect(faults.renames).toEqual([]);
  });
});

describe('restoreTake onto an unindexed previous take (R7-7, R8-3)', () => {
  /* 20 s of silence then 5 s of tone, VBR with no Xing header: ffprobe's
     estimate of its length is wrong, a full decode is not. */
  let noXing: Buffer;
  beforeAll(() => {
    const out = join(workspaceRoot, 'vbr-noxing.mp3');
    const r = spawnSync(
      'ffmpeg',
      [
        '-y', '-v', 'error',
        '-filter_complex', 'anullsrc=r=44100:cl=mono:d=20[a];sine=frequency=440:sample_rate=44100:duration=5[b];[a][b]concat=n=2:v=0:a=1',
        '-c:a', 'libmp3lame', '-q:a', '9', '-write_xing', '0', out,
      ],
      { windowsHide: true },
    );
    expect(r.status, r.stderr?.toString()).toBe(0);
    noXing = readFileSync(out);
  });

  const unindexed = (previousAudio: string | Buffer): Seeded =>
    seed({ ...takeOf(B, 'live', 'mp3'), [`${SLUG}.previous.mp3`]: previousAudio });

  it('clears every take member but duration, which is the decoded length, never decoding under book', async () => {
    const book = unindexed(noXing);
    const decoder = watchDecoder(book);
    await expect(restore(book)).resolves.toBe('restored');
    expect(decoder).toEqual({ calls: 1, underBookLock: 0 });
    const state = chapterState(book);
    expect(state.duration).toBe('00:25');
    for (const field of take.TAKE_STATE_FIELDS.filter((f) => f !== 'duration')) {
      expect(state, field).not.toHaveProperty(field);
    }
    expect(Object.keys(audioFiles(book))).toEqual([`${SLUG}.mp3`]);
  });

  it('records the decoded seconds in the journal, so a replay stamps without decoding again', async () => {
    const book = unindexed(noXing);
    faults.stamp = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    await expect(restore(book)).rejects.toBe(faults.stamp);
    expect(Math.abs((onlyJournal(book).restoredDurationSec as number) - 25)).toBeLessThan(0.2);
    faults.stamp = null;
    const decoder = watchDecoder(book);
    await reconcile(book);
    expect(decoder.calls).toBe(0);
    expect(chapterState(book).duration).toBe('00:25');
  });

  it('clears duration when the decode fails', async () => {
    const book = unindexed('ID3 not decodable');
    await expect(restore(book)).resolves.toBe('restored');
    expect(chapterState(book)).not.toHaveProperty('duration');
    expect(journalNames(book)).toEqual([]);
  });
});

describe('restoreTake and the stamp', () => {
  it('parks a failed stamp: A is live, the discard set is gone, the journal stays at stamp', async () => {
    const book = rejectable();
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(restore(book)).rejects.toBe(error);
    expect(takeFiles(book)).toEqual(asLiveA('mp3'));
    expect(onlyJournal(book).phase).toBe('stamp');
    expect(chapterState(book).audioTakeId).toBe(B);
    faults.stamp = null;
    await reconcile(book);
    expect(journalNames(book)).toEqual([]);
    expectStampedA(book);
  });

  it('leaves nothing for the next boot to decode (PR #4390)', async () => {
    const book = rejectable();
    await restore(book);
    const decoder = watchDecoder(book);
    await reconcile(book);
    expect(decoder.calls).toBe(0);
    expectStampedA(book);
  });
});

describe('restoreTake failing before promote has finished', () => {
  const before = { ...takeOf(B, 'live', 'mp3'), ...takeOf(A, 'previous', 'mp3') };

  it.each([
    ['part-way through discard-live', refused((from) => from === `${SLUG}.peaks.json`)],
    ['part-way through promote', refused((from) => from === `${SLUG}.previous.peaks.json`)],
  ])('rolls back %s: both takes are where they were and no journal is left', async (_when, rename) => {
    const book = rejectable();
    faults.rename = rename;
    await expect(restore(book)).rejects.toThrow('injected EBUSY');
    expect(audioFiles(book)).toEqual(before);
    expect(chapterState(book).audioTakeId).toBe(B);
  });

  it("leaves the journal when A cannot be moved back, and the next reconcile finishes the restore", async () => {
    const book = rejectable();
    faults.rename = refused(
      (from, to) => from === `${SLUG}.previous.peaks.json` || to === `${SLUG}.previous.mp3`,
    );
    await expect(restore(book)).rejects.toThrow('injected EBUSY');
    expect(onlyJournal(book).phase).toBe('promote');
    faults.rename = null;
    await reconcile(book);
    expect(audioFiles(book)).toEqual(asLiveA('mp3'));
    expectStampedA(book);
  });

  it('leaves the journal when B cannot be moved back, and the next reconcile finishes the rollback', async () => {
    const book = rejectable();
    faults.rename = refused(
      (from, to) =>
        from === `${SLUG}.previous.peaks.json` || (from.includes('.discard-') && to === `${SLUG}.mp3`),
    );
    await expect(restore(book)).rejects.toThrow('injected EBUSY');
    expect(onlyJournal(book).phase).toBe('discard-live');
    faults.rename = null;
    await reconcile(book);
    expect(audioFiles(book)).toEqual(before);
    expect(chapterState(book).audioTakeId).toBe(B);
  });
});

/* ---- #4321 step 9 (#5101): the equivalents of the Phase 1 restore cases ----- */

describe('restoreTake across a format switch, and over an id-less take', () => {
  it('a live .m4a is discarded and a .previous.mp3 comes back as .mp3', async () => {
    const book = seed({ ...takeOf(B, 'live', 'm4a'), ...takeOf(A, 'previous', 'mp3') });
    await expect(restore(book)).resolves.toBe('restored');
    expect(audioFiles(book)).toEqual(asLiveA('mp3'));
  });

  it('never leaves state naming the discarded take: an id-less restored take removes audioTakeId', async () => {
    const idless = { ...segments(A), takeId: undefined };
    const book = seed({
      ...takeOf(B, 'live', 'mp3'),
      ...takeOf(A, 'previous', 'mp3'),
      [`${SLUG}.previous.segments.json`]: JSON.stringify(idless),
    });
    await restore(book);
    const state = chapterState(book);
    expect(state).not.toHaveProperty('audioTakeId');
    expect(state).toMatchObject({ id: CHAPTER_ID, title: 'One', slug: SLUG, uuid: 'uuid-3', audioRenderedAt: A_AT });
  });
});

/* ---- #4321 step 9 (#5101): `rejectTake`, Reject's retry-recognition table --- */

const REVISION_ID = `revision:${CHAPTER_ID}:${B}`;

/** An entry as a Phase 3 commit records it: B live, A previous. */
const pendingEntry = (over: Partial<StoredRevision> = {}): StoredRevision => ({
  id: REVISION_ID,
  chapterId: CHAPTER_ID,
  characterId: 'narrator',
  playable: true,
  hasPreviousAudio: true,
  segments: [],
  origin: 'server',
  chapterUuid: 'uuid-3',
  renderedAt: B_AT,
  takeId: B,
  previousTakeId: A,
  previousRenderedAt: A_AT,
  ...over,
});

const revisionsPath = (book: Seeded): string => join(book.bookDir, '.audiobook', 'revisions.json');

function pend(book: Seeded, entry: StoredRevision): void {
  writeFileSync(
    revisionsPath(book),
    JSON.stringify({
      schema: 1,
      fileId: '000000000000001-aaaaaaaa',
      rev: 1,
      pending: [entry],
      dismissed: [],
      acceptedSelections: {},
      timeline: {},
    }),
  );
}

const revisions = (book: Seeded) =>
  JSON.parse(read(revisionsPath(book))) as {
    pending: Array<{ id: string }>;
    timeline: Record<string, Array<{ id: string; eventKind: string }>>;
  };

const rejectWith = (book: Seeded, entry: StoredRevision) => inSpan(book, (h) => take.rejectTake(h, SLUG, entry));

function expectRejected(book: Seeded): void {
  const file = revisions(book);
  expect(file.pending).toEqual([]);
  expect(file.timeline[String(CHAPTER_ID)]).toMatchObject([{ id: REVISION_ID, eventKind: 'rejected' }]);
}

function expectNothingRecorded(book: Seeded): void {
  const file = revisions(book);
  expect(file.pending.map((p) => p.id)).toEqual([REVISION_ID]);
  expect(file.timeline).toEqual({});
}

/** The live take with some segments members replaced, `undefined` removing one. */
const liveWith = (over: Record<string, unknown>): Record<string, string> => ({
  ...takeOf(A, 'live', 'mp3'),
  [`${SLUG}.segments.json`]: JSON.stringify({ ...segments(A), ...over }),
});

describe('rejectTake: the B row', () => {
  it('restores A, stamps it and records `rejected`', async () => {
    const book = rejectable();
    pend(book, pendingEntry());
    await expect(rejectWith(book, pendingEntry())).resolves.toMatchObject({ kind: 'rejected', file: { pending: [] } });
    expect(audioFiles(book)).toEqual(asLiveA('mp3'));
    expectStampedA(book);
    expectRejected(book);
  });

  it("answers 'none' and records nothing when there is no previous take", async () => {
    const book = seed(takeOf(B, 'live', 'mp3'));
    pend(book, pendingEntry());
    await expect(rejectWith(book, pendingEntry())).resolves.toMatchObject({ kind: 'none' });
    expect(audioFiles(book)).toEqual(takeOf(B, 'live', 'mp3'));
    expectNothingRecorded(book);
  });

  it("answers 'restore-failed' for a restore that rolled back, recording nothing", async () => {
    const book = rejectable();
    pend(book, pendingEntry());
    faults.rename = refused((from) => from === `${SLUG}.previous.peaks.json`);
    await expect(rejectWith(book, pendingEntry())).resolves.toMatchObject({ kind: 'restore-failed' });
    expect(audioFiles(book)).toMatchObject({ ...takeOf(B, 'live', 'mp3'), ...takeOf(A, 'previous', 'mp3') });
    expectNothingRecorded(book);
  });

  it('throws a parked stamp error and records nothing; the retry replays and records `rejected`', async () => {
    const book = rejectable();
    pend(book, pendingEntry());
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(rejectWith(book, pendingEntry())).rejects.toBe(error);
    expectNothingRecorded(book);
    faults.stamp = null;
    await reconcile(book);
    await expect(rejectWith(book, pendingEntry())).resolves.toMatchObject({ kind: 'rejected' });
    expectRejected(book);
  });
});

describe('rejectTake: the A row records `rejected` with the audio step already done', () => {
  it.each([
    ['the live take id is previousTakeId', {}, {}],
    ['previousTakeId is null and the live synthesizedAt is previousRenderedAt (R9-4)', { takeId: 'cccccccccccccccc' }, { previousTakeId: null }],
    ['an entry with no takeId matches previousRenderedAt', {}, { takeId: undefined, previousTakeId: undefined }],
  ])('when %s', async (_name, live, over) => {
    const onDisk = liveWith(live);
    const book = seed(onDisk);
    pend(book, pendingEntry(over));
    await expect(rejectWith(book, pendingEntry(over))).resolves.toMatchObject({ kind: 'rejected' });
    expect(audioFiles(book)).toEqual(onDisk);
    expectRejected(book);
  });
});

describe('rejectTake: any other live take', () => {
  it.each([
    ['previousRenderedAt is absent (R10-4)', { synthesizedAt: undefined }, { previousTakeId: null, previousRenderedAt: undefined }],
    ['previousRenderedAt is null (R10-4)', { synthesizedAt: undefined }, { previousTakeId: null, previousRenderedAt: null }],
    ['the entry names a previousTakeId, whatever the time', {}, {}],
  ])('answers gone, moving and recording nothing, when %s', async (_name, live, over) => {
    const onDisk = { ...liveWith({ takeId: 'cccccccccccccccc', ...live }), ...takeOf(A, 'previous', 'mp3') };
    const book = seed(onDisk);
    pend(book, pendingEntry(over));
    await expect(rejectWith(book, pendingEntry(over))).resolves.toMatchObject({ kind: 'gone' });
    expect(audioFiles(book)).toEqual(onDisk);
    expectNothingRecorded(book);
  });
});

/* ---- PR #5220 pass 1: an unparseable previous segments file ------------------ */

describe('restoreTake over a previous take whose segments file is unparseable', () => {
  const corrupt = (): Seeded =>
    seed({ ...takeOf(B, 'live', 'mp3'), ...takeOf(A, 'previous', 'mp3'), [`${SLUG}.previous.segments.json`]: '{"truncated": ' });

  it('restores it as an unindexed take and settles: no journal left, state stamped, no parked error', async () => {
    const book = corrupt();
    await expect(restore(book)).resolves.toBe('restored');
    expect(journalNames(book)).toEqual([]);
    expect(Object.keys(audioFiles(book))).toContain(`${SLUG}.mp3`);
    const state = chapterState(book);
    expect(state).not.toHaveProperty('audioTakeId');
    expect(state).not.toHaveProperty('audioRenderedAt');
  });

  it('clears `duration` rather than keeping the discarded one, when its audio cannot be decoded either (pass 2, D)', async () => {
    const book = corrupt();
    expect(chapterState(book).duration).toBe('00:20');
    await expect(restore(book)).resolves.toBe('restored');
    expect(chapterState(book)).not.toHaveProperty('duration');
  });

  it('a replay of the journal clears it too: the journal records that the take was unindexed', async () => {
    const book = corrupt();
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(restore(book)).rejects.toBe(error);
    faults.stamp = null;
    await reconcile(book);
    expect(chapterState(book)).not.toHaveProperty('duration');
  });

  it('a Reject of it records `rejected`, and a later reconcile finds nothing left to replay', async () => {
    const book = corrupt();
    pend(book, pendingEntry());
    await expect(rejectWith(book, pendingEntry())).resolves.toMatchObject({ kind: 'rejected' });
    expectRejected(book);
    await expect(reconcile(book)).resolves.toEqual({ promoted: false, restored: false });
    expect(journalNames(book)).toEqual([]);
  });

  it('a journal a failed stamp left at stamp finishes on the next reconcile instead of throwing forever', async () => {
    const book = corrupt();
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(restore(book)).rejects.toBe(error);
    faults.stamp = null;
    await expect(reconcile(book)).resolves.toEqual({ promoted: false, restored: true });
    expect(journalNames(book)).toEqual([]);
  });
});

describe("restoreTake: an OS-refused rename is classified a move step, not a record step (the routes wrap the entry's own moves as a 500; only the settling at entry answers take_repair_pending)", () => {
  const classOf = async (run: () => Promise<unknown>): Promise<string> => {
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    return take.classifyReplayFailure(err);
  };

  it('a Reject discarding the live take', async () => {
    const book = rejectable();
    faults.rename = refused((from) => from === `${SLUG}.mp3`);
    expect(await classOf(() => restore(book))).toBe('move');
  });

  it('a Reject promoting the previous take', async () => {
    const book = rejectable();
    faults.rename = refused((from) => from === `${SLUG}.previous.mp3`);
    expect(await classOf(() => restore(book))).toBe('move');
  });

  it('the promotion at an entry point, over a lone previous take', async () => {
    const book = seed(takeOf(A, 'previous', 'mp3'));
    faults.rename = refused((from) => from === `${SLUG}.previous.mp3`);
    expect(await classOf(() => reconcile(book))).toBe('move');
    expect(journalNames(book)).toEqual([]);
  });
});

/* ---- PR #5220 pass 2 (A): a restore journal the retry rolled forward ----------- */

describe('rejectTake: an entry with no stamps whose first Reject parked its stamp', () => {
  const noStamps = (): StoredRevision => {
    const e = pendingEntry() as unknown as Record<string, unknown>;
    for (const k of ['chapterUuid', 'renderedAt', 'takeId', 'previousTakeId', 'previousRenderedAt']) delete e[k];
    return e as unknown as StoredRevision;
  };

  async function parkedFirstReject(): Promise<Seeded> {
    const book = rejectable();
    pend(book, noStamps());
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(rejectWith(book, noStamps())).rejects.toBe(error);
    faults.stamp = null;
    /* A is live already. */
    expect(audioFiles(book)[`${SLUG}.mp3`]).toBe(asLiveA('mp3')[`${SLUG}.mp3`]);
    return book;
  }

  it('reports the restore journal its replay rolled forward, and records `rejected` on the retry', async () => {
    const book = await parkedFirstReject();
    /* The route's retry: reconcileSlugForEntry (restamp: false), then rejectTake. */
    const settled = await inSpan(book, (h) => take.reconcileSlug(h, SLUG, { restamp: false }));
    expect(settled).toEqual({ promoted: false, restored: true });
    await expect(
      inSpan(book, (h) => take.rejectTake(h, SLUG, noStamps(), { restored: settled.restored })),
    ).resolves.toMatchObject({ kind: 'rejected' });
    expectRejected(book);
    expect(audioFiles(book)[`${SLUG}.mp3`]).toBe(asLiveA('mp3')[`${SLUG}.mp3`]);
    expectStampedA(book);
  });

  it('a later Accept of the settled entry cannot record `accepted` over the take the user rejected', async () => {
    const book = await parkedFirstReject();
    const settled = await inSpan(book, (h) => take.reconcileSlug(h, SLUG, { restamp: false }));
    await inSpan(book, (h) => take.rejectTake(h, SLUG, noStamps(), { restored: settled.restored }));
    const accepted = await inSpan(book, (h) =>
      take.acceptTake(h, SLUG, noStamps(), { revisionId: REVISION_ID, selection: {} }),
    );
    expect(accepted.kind).toBe('gone');
    expectRejected(book);
  });
});
