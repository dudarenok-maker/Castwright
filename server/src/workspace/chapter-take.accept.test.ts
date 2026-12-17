/* #4321 step 8 (#5100) - `acceptTake`: the live-token table and the accept
   journal (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A "Accept",
   "Retry recognition", E6, R9-4, R10-4; owner decision 2026-12-04 on entries
   with no `takeId`). WORKSPACE_DIR is pointed at a tempdir BEFORE the modules
   load (paths.ts caches it at import). Real files, real handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredRevision } from './revisions-store.js';

/* Fault injection, pass-through unless a test arms it: a returned error is
   thrown in the rename's place. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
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

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let workspaceRoot: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');

const SLUG = 'ch-01';
const CHAPTER_ID = 3;
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const C = 'cccccccccccccccc';
const A_AT = '2026-01-01T00:00:00.000Z';
const B_AT = '2026-02-02T00:00:00.000Z';
const C_AT = '2026-03-03T00:00:00.000Z';
const ID = `revision:${CHAPTER_ID}:${B}`;
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-accept-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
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
  vi.restoreAllMocks();
});

const segments = (takeId: string | undefined, synthesizedAt: string | undefined): string =>
  JSON.stringify({ chapterId: CHAPTER_ID, durationSec: 20, modelKey: 'kokoro-v1', segments: [], takeId, synthesizedAt });

const liveTake = (takeId: string | undefined, at: string | undefined): Record<string, string> => ({
  [`${SLUG}.mp3`]: 'ID3-live',
  [`${SLUG}.segments.json`]: segments(takeId, at),
});

const previousTake = (takeId: string = A, at: string = A_AT): Record<string, string> => ({
  [`${SLUG}.previous.mp3`]: 'ID3-previous',
  [`${SLUG}.previous.segments.json`]: segments(takeId, at),
  [`${SLUG}.previous.peaks.json`]: '{"of":"previous"}',
});

const base = {
  id: ID,
  chapterId: CHAPTER_ID,
  characterId: 'narrator',
  playable: true,
  hasPreviousAudio: true,
  segments: [],
};

/** An entry as a Phase 3 commit records it: B live, A previous. */
const stamped = (over: Partial<StoredRevision> = {}): StoredRevision => ({
  ...base,
  origin: 'server',
  chapterUuid: 'uuid-3',
  renderedAt: B_AT,
  takeId: B,
  previousTakeId: A,
  previousRenderedAt: A_AT,
  ...over,
});

/** A Phase 2 entry: a render stamp and no take ids. */
const timeOnly = (over: Partial<StoredRevision> = {}): StoredRevision => ({
  ...base,
  origin: 'server',
  chapterUuid: 'uuid-3',
  renderedAt: B_AT,
  ...over,
});

/** A client-written entry: no stamps at all, and no `origin`. */
const unstamped = (): StoredRevision => ({ ...base });

/** A book holding exactly `onDisk` in `audio/`, with `entry` pending. */
function seed(
  entry: StoredRevision,
  onDisk: Record<string, string>,
  chapter: { audioRenderedAt?: string; audioTakeId?: string } = {},
) {
  seq += 1;
  const title = `Accept Book ${seq}`;
  /* One book at a time: a lookup scans the whole library. */
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bookId = paths.makeBookId('Accepter', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Accepter', 'Ser', title);
  const audio = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audio, { recursive: true });
  const statePath = join(bookDir, '.audiobook', 'state.json');
  const revisionsPath = join(bookDir, '.audiobook', 'revisions.json');
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: `ms-accept-${seq}`,
      title,
      author: 'Accepter',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [{ id: CHAPTER_ID, title: 'One', slug: SLUG, uuid: 'uuid-3', duration: '00:20', ...chapter }],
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
      pending: [entry],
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

const accept = (book: Seeded, entry: StoredRevision) =>
  inSpan(book, (h) => take.acceptTake(h, SLUG, entry, { revisionId: entry.id, selection: { '0': 'B' } }));

/** The files directly in `audio/`, by name. */
const audioFiles = (book: Seeded): Record<string, string> =>
  Object.fromEntries(
    readdirSync(book.audio, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [e.name, readFileSync(join(book.audio, e.name), 'utf8')]),
  );

const revisions = (book: Seeded) =>
  JSON.parse(readFileSync(book.revisionsPath, 'utf8')) as {
    pending: Array<{ id: string }>;
    acceptedSelections: Record<string, unknown>;
    timeline: Record<string, Array<{ id: string; eventKind: string }>>;
  };

function expectAccepted(book: Seeded, live: Record<string, string>): void {
  /* No previous take under any slug name, no discard and no journal. */
  expect(audioFiles(book)).toEqual(live);
  const file = revisions(book);
  expect(file.pending).toEqual([]);
  expect(file.timeline[String(CHAPTER_ID)]).toMatchObject([{ id: ID, eventKind: 'accepted' }]);
  expect(file.acceptedSelections).toEqual({ [ID]: { '0': 'B' } });
}

function expectConverged(book: Seeded, onDisk: Record<string, string>): void {
  expect(audioFiles(book)).toEqual(onDisk);
  const file = revisions(book);
  expect(file.pending).toEqual([]);
  expect(file.timeline[String(CHAPTER_ID)]).toMatchObject([{ id: ID, eventKind: 'rejected' }]);
  expect(file.acceptedSelections).toEqual({});
}

function expectKept(book: Seeded, onDisk: Record<string, string>): void {
  expect(audioFiles(book)).toEqual(onDisk);
  const file = revisions(book);
  expect(file.pending.map((p) => p.id)).toEqual([ID]);
  expect(file.timeline).toEqual({});
}

describe('acceptTake: the B row', () => {
  it('discards every previous part, records `accepted` with the selection, and leaves no journal', async () => {
    const live = liveTake(B, B_AT);
    const book = seed(stamped(), { ...live, ...previousTake() }, { audioRenderedAt: B_AT, audioTakeId: B });

    const result = await accept(book, stamped());

    expect(result.kind).toBe('accepted');
    expect(result.file.pending).toEqual([]);
    expectAccepted(book, live);
    /* D1: Accept changes no take field. */
    const [chapter] = (JSON.parse(readFileSync(book.statePath, 'utf8')) as { chapters: object[] }).chapters;
    expect(chapter).toMatchObject({ duration: '00:20', audioRenderedAt: B_AT, audioTakeId: B });
  });
});

describe('acceptTake: the A row converges on `rejected`', () => {
  it("when the live take id is the entry's previousTakeId", async () => {
    const onDisk = liveTake(A, A_AT);
    const book = seed(stamped(), onDisk, { audioRenderedAt: A_AT });

    const result = await accept(book, stamped());

    expect(result.kind).toBe('converged');
    expect(result.file.pending).toEqual([]);
    expectConverged(book, onDisk);
  });

  it('when previousTakeId is null and the live synthesizedAt equals previousRenderedAt (R9-4)', async () => {
    const entry = stamped({ previousTakeId: null });
    const onDisk = liveTake(C, A_AT);
    const book = seed(entry, onDisk, { audioRenderedAt: A_AT });

    expect((await accept(book, entry)).kind).toBe('converged');
    expectConverged(book, onDisk);
  });

  it.each([
    ['previousRenderedAt is absent', { previousTakeId: null, previousRenderedAt: undefined }],
    ['previousRenderedAt is null', { previousTakeId: null, previousRenderedAt: null }],
  ])('never by time when %s and the live take has no synthesizedAt (R10-4)', async (_name, over) => {
    const entry = stamped(over);
    const onDisk = { ...liveTake(C, undefined), ...previousTake() };
    const book = seed(entry, onDisk, { audioRenderedAt: B_AT });

    expect((await accept(book, entry)).kind).toBe('gone');
    expectKept(book, onDisk);
  });

  it('never by time when the entry names a previousTakeId', async () => {
    const onDisk = { ...liveTake(C, A_AT), ...previousTake() };
    const book = seed(stamped(), onDisk, { audioRenderedAt: A_AT });

    expect((await accept(book, stamped())).kind).toBe('gone');
    expectKept(book, onDisk);
  });
});

describe('acceptTake: any other live take', () => {
  it('answers gone, keeps the entry and moves nothing', async () => {
    const onDisk = { ...liveTake(C, C_AT), ...previousTake() };
    const book = seed(stamped(), onDisk, { audioRenderedAt: B_AT });

    const result = await accept(book, stamped());

    expect(result.kind).toBe('gone');
    expectKept(book, onDisk);
  });

  it('does not read orphan live segments as a live take', async () => {
    const onDisk = { [`${SLUG}.segments.json`]: segments(B, B_AT) };
    const book = seed(stamped(), onDisk, { audioRenderedAt: B_AT });

    expect((await accept(book, stamped())).kind).toBe('gone');
    expectKept(book, onDisk);
  });
});

describe("acceptTake reads the live segments, never state.json's audioTakeId (E6)", () => {
  it('accepts B under a mirror that still names A', async () => {
    const live = liveTake(B, B_AT);
    const book = seed(stamped(), { ...live, ...previousTake() }, { audioRenderedAt: B_AT, audioTakeId: A });

    expect((await accept(book, stamped())).kind).toBe('accepted');
    expectAccepted(book, live);
  });

  it('converges on a live A under a mirror that still names B', async () => {
    const onDisk = liveTake(A, A_AT);
    const book = seed(stamped(), onDisk, { audioRenderedAt: A_AT, audioTakeId: B });

    expect((await accept(book, stamped())).kind).toBe('converged');
    expectConverged(book, onDisk);
  });
});

describe('acceptTake: entries with no takeId (owner decision 2026-12-04)', () => {
  it('(i) is the B row when renderedAt equals the live synthesizedAt', async () => {
    const live = liveTake(C, B_AT);
    const book = seed(timeOnly(), { ...live, ...previousTake() }, { audioRenderedAt: B_AT });

    expect((await accept(book, timeOnly())).kind).toBe('accepted');
    expectAccepted(book, live);
  });

  it('takes the A row by previousRenderedAt', async () => {
    const entry = timeOnly({ previousRenderedAt: A_AT });
    const onDisk = liveTake(C, A_AT);
    const book = seed(entry, onDisk, { audioRenderedAt: A_AT });

    expect((await accept(book, entry)).kind).toBe('converged');
    expectConverged(book, onDisk);
  });

  it('answers gone for a render stamp the live take does not carry', async () => {
    const onDisk = { ...liveTake(C, C_AT), ...previousTake() };
    const book = seed(timeOnly(), onDisk, { audioRenderedAt: B_AT });

    expect((await accept(book, timeOnly())).kind).toBe('gone');
    expectKept(book, onDisk);
  });

  it('(ii) is the B row when it carries no stamps at all', async () => {
    const live = liveTake(C, C_AT);
    const book = seed(unstamped(), { ...live, ...previousTake() });

    expect((await accept(book, unstamped())).kind).toBe('accepted');
    expectAccepted(book, live);
  });

  it('(iii) records `accepted` with nothing to discard after the entry-time promotion made A live', async () => {
    const book = seed(unstamped(), previousTake());
    await inSpan(book, (h) => take.reconcileSlug(h, SLUG));
    const promoted = audioFiles(book);
    expect(promoted[`${SLUG}.mp3`]).toBe('ID3-previous');

    expect((await accept(book, unstamped())).kind).toBe('accepted');
    expectAccepted(book, promoted);
  });
});

describe('acceptTake: the accept journal', () => {
  it('moves the previous parts back and leaves no journal when one cannot be discarded', async () => {
    const onDisk = { ...liveTake(B, B_AT), ...previousTake() };
    const book = seed(stamped(), onDisk, { audioRenderedAt: B_AT });
    faults.rename = (from) =>
      from.endsWith('.previous.peaks.json')
        ? Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY', syscall: 'rename' })
        : undefined;

    await expect(accept(book, stamped())).rejects.toThrow(/injected/);

    expectKept(book, onDisk);
  });

  it("throws a move step for an OS-refused discard, classified 'move' (the route wraps it as a 500: the move rolled back and no journal is left)", async () => {
    const book = seed(stamped(), { ...liveTake(B, B_AT), ...previousTake() }, { audioRenderedAt: B_AT });
    faults.rename = (from) =>
      from.endsWith('.previous.mp3')
        ? Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY', syscall: 'rename' })
        : undefined;

    const err = await accept(book, stamped()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(take.TakeMoveStepError);
    expect(take.classifyReplayFailure(err)).toBe('move');
  });

  it('keeps the journal when the record step fails, and the next reconcile records `accepted`', async () => {
    const live = liveTake(B, B_AT);
    const book = seed(stamped(), { ...live, ...previousTake() }, { audioRenderedAt: B_AT, audioTakeId: B });
    faults.rename = (_from, to) =>
      to.endsWith('revisions.json')
        ? Object.assign(new Error('EPERM: injected'), { code: 'EPERM', syscall: 'rename' })
        : undefined;

    await expect(accept(book, stamped())).rejects.toThrow(/injected/);

    const held = Object.keys(audioFiles(book));
    const journal = held.find((name) => name.includes('.take-journal.'))!;
    expect(JSON.parse(audioFiles(book)[journal])).toMatchObject({ op: 'accept', phase: 'installed' });
    expect(held.filter((name) => name.includes('.discard-'))).toHaveLength(3);
    expect(existsSync(join(book.audio, `${SLUG}.previous.mp3`))).toBe(false);
    expect(revisions(book).pending.map((p) => p.id)).toEqual([ID]);

    faults.rename = null;
    await inSpan(book, (h) => take.reconcileSlug(h, SLUG));

    expectAccepted(book, live);
  });
});
