/* #4324 step 1 (#5372) - the `drop` take journal and its replay (spec
   2026-11-13-chapter-take-lifecycle-design.md §5.A "Exclude" and the drop
   journal's phase table; E12, E18, R11-1 to R11-3, OD6, F16). Nothing writes a
   drop journal yet, so each test plants the journal with `writeTakeJournal` and
   the files by hand. WORKSPACE_DIR is pointed at a tempdir BEFORE the modules
   load (paths.ts caches it at import). Real files, real handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DropTakeJournal, ReplayOutcome, TakeJournalPart } from './chapter-take.js';

/* `stamp`: thrown by `updateStateAtDir`; pass-through unless a test arms it. */
const faults = vi.hoisted(() => ({ stamp: null as null | Error }));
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
const JID = 'jjjjjjjjjjjjjjjj';
const A_AT = '2026-01-01T00:00:00.000Z';
const B_AT = '2026-02-02T00:00:00.000Z';
const ENTRY = `revision:${CHAPTER_ID}:${B}`;
const WRITTEN_ON = '2026-03-03';
const NEXT_DAY = new Date('2026-03-04T10:00:00.000Z');
const EVENT = `${WRITTEN_ON}-${JID}`;
const SUFFIXES = ['mp3', 'segments.json', 'peaks.json', 'lufs.json'] as const;
type Suffix = (typeof SUFFIXES)[number];
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-drop-replay-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  faults.stamp = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ---- the two takes --------------------------------------------------------- */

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

function dropJournal(over: Partial<DropTakeJournal> = {}): DropTakeJournal {
  return {
    op: 'drop',
    jid: JID,
    phase: 'discard',
    chapter: { id: CHAPTER_ID, slug: SLUG, uuid: 'uuid-3' },
    eventFolder: EVENT,
    onlyCopy: false,
    parts: { live: parts(B), previous: parts(A) },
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

const TAKE_FIELD_VALUES = {
  duration: '00:20',
  audioModelKey: 'kokoro-v1',
  audioEngines: { kokoro: 1 },
  audioRenderedAt: B_AT,
  audioQa: { status: 'ok', reasons: [] },
  audioTakeId: B,
};

const statePath = (bookDir: string) => join(bookDir, '.audiobook', 'state.json');
const revisionsPath = (bookDir: string) => join(bookDir, '.audiobook', 'revisions.json');

interface Revisions {
  pending: Array<Record<string, unknown> & { id: string; chapterId: number }>;
}
const read = (path: string): string => readFileSync(path, 'utf8');
const revisions = (book: { bookDir: string }): Revisions =>
  JSON.parse(read(revisionsPath(book.bookDir))) as Revisions;

/** A two-chapter book whose first chapter's state describes take B, with a
    pending entry (`stamps: false` strips its take stamps), holding exactly
    `onDisk` in `audio/`, `inEvent` in the journal's event folder, and `journal`
    planted over them. */
async function plant(
  journal: DropTakeJournal,
  onDisk: Record<string, string>,
  inEvent: Record<string, string> = {},
  { stamps = true }: { stamps?: boolean } = {},
): Promise<Seeded> {
  seq += 1;
  const title = `Drop Replay Book ${seq}`;
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const bookId = paths.makeBookId('Taker', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Taker', 'Ser', title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const audio = join(bookDir, 'audio');
  mkdirSync(audio, { recursive: true });
  const chapter = { id: CHAPTER_ID, title: 'One', slug: SLUG, uuid: 'uuid-3' };
  writeFileSync(
    statePath(bookDir),
    JSON.stringify({
      bookId,
      manuscriptId: `ms-drop-replay-${seq}`,
      title,
      author: 'Taker',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [
        { ...chapter, ...TAKE_FIELD_VALUES },
        { ...OTHER, ...TAKE_FIELD_VALUES },
      ],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  /* An entry is recorded while a previous take is on disk. */
  const otherPrevious = join(audio, `${OTHER.slug}.previous.mp3`);
  for (const [ch, id] of [
    [chapter, ENTRY],
    [OTHER, `revision:${OTHER.id}:${B}`],
  ] as const) {
    writeFileSync(join(audio, `${ch.slug}.previous.mp3`), content(A, 'mp3'));
    await take.applyReview({
      bookDir,
      chapter: ch,
      review: { characterId: 'amy', triggeredBy: 'voice-change' },
      entry: { id, oldDuration: '00:30', newDuration: '00:20', renderedAt: B_AT },
      chapters: async () => [chapter, OTHER],
    });
  }
  rmSync(join(audio, prevName('mp3')));
  rmSync(otherPrevious);
  writeFileSync(otherPrevious, content(A, 'mp3'));
  if (!stamps) {
    const file = revisions({ bookDir });
    for (const entry of file.pending.filter((p) => p.chapterId === CHAPTER_ID)) {
      for (const key of ['takeId', 'renderedAt', 'previousTakeId', 'previousRenderedAt']) delete entry[key];
    }
    writeFileSync(revisionsPath(bookDir), JSON.stringify(file));
  }
  for (const [name, data] of Object.entries(onDisk)) writeFileSync(join(audio, name), data);
  if (Object.keys(inEvent).length > 0) {
    const dir = join(audio, '.orphaned', EVENT);
    mkdirSync(dir, { recursive: true });
    for (const [name, data] of Object.entries(inEvent)) writeFileSync(join(dir, name), data);
  }
  const book = { bookId, bookDir, audio };
  await inSpan(book, (h) => take.writeTakeJournal(h, SLUG, journal));
  return book;
}

const replay = (book: Seeded): Promise<ReplayOutcome> =>
  inSpan(book, async (h) => take.replaySlugJournals(h, SLUG, await take.listTakeJournals(h)));

/* ---- observers ------------------------------------------------------------- */

/** Every file directly in `dir` but temp leftovers, by name -> text. */
function filesIn(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.includes('.tmp-'))
      .map((e) => e.name)
      .sort()
      .map((n) => [n, read(join(dir, n))]),
  );
}
/** This chapter's files in `audio/`. */
const chapterFiles = (book: Seeded): Record<string, string> =>
  Object.fromEntries(Object.entries(filesIn(book.audio)).filter(([n]) => n.startsWith(`${SLUG}.`)));
const orphanFolders = (book: Seeded): string[] => readdirSync(join(book.audio, '.orphaned')).sort();
const eventFiles = (book: Seeded) => filesIn(join(book.audio, '.orphaned', EVENT));
const foreignFiles = (book: Seeded) => filesIn(join(book.audio, '.orphaned', EVENT, 'foreign'));
const chapters = (book: Seeded): Record<string, unknown>[] =>
  (JSON.parse(read(statePath(book.bookDir))) as { chapters: Record<string, unknown>[] }).chapters;
const pendingChapters = (book: Seeded): number[] => revisions(book).pending.map((p) => p.chapterId);

/* ---- before `installed`: roll back ----------------------------------------- */

/* The only copy (A's audio and segments) is already in the event folder. */
const A_ONLY = ['mp3', 'segments.json'] as const;
const onlyCopyAtDiscard = (foreign: Record<string, string> = {}) =>
  plant(
    dropJournal({ onlyCopy: true, parts: { live: [], previous: parts(A, A_ONLY) } }),
    foreign,
    files(A, prevName, A_ONLY),
  );

describe('replay of a drop journal before installed', () => {
  it('(a) rolls back mid-discard: every part is back, state.json is byte-identical', async () => {
    const book = await plant(dropJournal(), {
      ...files(B, (s) => discardName('live', s), ['mp3']),
      ...files(B, liveName, ['segments.json', 'peaks.json', 'lufs.json']),
      ...files(A, prevName),
    });
    const before = read(statePath(book.bookDir));
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expect(chapterFiles(book)).toEqual({ ...files(B, liveName), ...files(A, prevName) });
    expect(read(statePath(book.bookDir))).toBe(before);
    expect(pendingChapters(book)).toContain(CHAPTER_ID);
  });

  it('(b) brings the only copy back from the recorded folder on a later day (R11-2)', async () => {
    const book = await onlyCopyAtDiscard();
    vi.setSystemTime(NEXT_DAY);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expect(chapterFiles(book)).toEqual(files(A, prevName, A_ONLY));
    expect(eventFiles(book)).toEqual({});
  });

  it('(c) moves a foreign copy at a slug name to the folder\'s foreign/ subfolder (R11-3)', async () => {
    const book = await onlyCopyAtDiscard({ [prevName('mp3')]: 'ID3foreign' });
    vi.setSystemTime(NEXT_DAY);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expect(foreignFiles(book)).toEqual({ [prevName('mp3')]: 'ID3foreign' });
    expect(chapterFiles(book)).toEqual(files(A, prevName, A_ONLY));
    expect(eventFiles(book)).toEqual({});
    expect(orphanFolders(book)).toEqual([EVENT]);
  });

  it('puts a foreign copy under foreign/ when the drop never made its event folder', async () => {
    const book = await plant(dropJournal(), {
      ...files(B, (s) => discardName('live', s), ['mp3']),
      [liveName('mp3')]: 'ID3foreign',
      ...files(B, liveName, ['segments.json', 'peaks.json', 'lufs.json']),
      ...files(A, prevName),
    });
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-back', gone: true });
    expect(foreignFiles(book)).toEqual({ [liveName('mp3')]: 'ID3foreign' });
    expect(chapterFiles(book)).toEqual({ ...files(B, liveName), ...files(A, prevName) });
  });
});

/* ---- from `installed` on: roll forward ------------------------------------- */

const LIVE_SIDECARS = ['peaks.json', 'lufs.json'] as const;
const installedShapes = {
  /* Both takes in the discard set. */
  'both takes discarded': (phase: DropTakeJournal['phase'], opts?: { stamps?: boolean }) =>
    plant(
      dropJournal({ phase }),
      { ...files(B, (s) => discardName('live', s)), ...files(A, (s) => discardName('prev', s)) },
      {},
      opts,
    ),
  /* No live audio: stray live sidecars discarded, the only copy quarantined. */
  'only copy quarantined': (phase: DropTakeJournal['phase'], opts?: { stamps?: boolean }) =>
    plant(
      dropJournal({ phase, onlyCopy: true, parts: { live: parts(B, LIVE_SIDECARS), previous: parts(A) } }),
      files(B, (s) => discardName('live', s), LIVE_SIDECARS),
      files(A, prevName),
      opts,
    ),
};
type Shape = keyof typeof installedShapes;

function expectDropped(book: Seeded, shape: Shape, otherBefore: string): void {
  const [dropped, other] = chapters(book);
  expect(dropped.excluded).toBe(true);
  for (const field of take.TAKE_STATE_FIELDS) expect(dropped).not.toHaveProperty(field);
  expect(JSON.stringify(other)).toBe(otherBefore);
  expect(pendingChapters(book)).toEqual([OTHER.id]);
  expect(chapterFiles(book)).toEqual({});
  expect(eventFiles(book)).toEqual(shape === 'only copy quarantined' ? files(A, prevName) : {});
}

describe('replay of a drop journal from installed on', () => {
  it.each(
    (Object.keys(installedShapes) as Shape[]).flatMap((shape) => [
      [shape, true],
      [shape, false],
    ]) as Array<[Shape, boolean]>,
  )('(d) excludes the chapter and drops its entry: %s, stamped entry %s', async (shape, stamps) => {
    const book = await installedShapes[shape]('installed', { stamps });
    const entry = revisions(book).pending.find((p) => p.chapterId === CHAPTER_ID);
    expect(entry).toBeDefined();
    expect('renderedAt' in entry!).toBe(stamps);
    const otherBefore = JSON.stringify(chapters(book)[1]);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expectDropped(book, shape, otherBefore);
  });

  it('(e) parks a failed state write, keeps the journal, and a later replay finishes', async () => {
    const book = await installedShapes['only copy quarantined']('installed');
    const otherBefore = JSON.stringify(chapters(book)[1]);
    const error = Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
    faults.stamp = error;
    await expect(replay(book)).resolves.toEqual({ result: 'parked', gone: false, error });
    expect(Object.keys(chapterFiles(book))).toEqual([JOURNAL]);
    expect(chapters(book)[0]).not.toHaveProperty('excluded');
    /* The entry drop still ran. */
    expect(pendingChapters(book)).toEqual([OTHER.id]);
    expect(take.classifyReplayFailure(error)).toBe('record');
    await expect(inSpan(book, (h) => take.reconcileSlug(h, SLUG))).rejects.toBe(error);
    faults.stamp = null;
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expectDropped(book, 'only copy quarantined', otherBefore);
  });

  it('keeps the journal at dropEntry when only the entry drop fails', async () => {
    const book = await installedShapes['both takes discarded']('installed');
    const good = read(revisionsPath(book.bookDir));
    rmSync(revisionsPath(book.bookDir));
    mkdirSync(revisionsPath(book.bookDir));
    await expect(replay(book)).resolves.toMatchObject({ result: 'parked', gone: false });
    expect(chapters(book)[0].excluded).toBe(true);
    expect((JSON.parse(read(join(book.audio, JOURNAL))) as DropTakeJournal).phase).toBe('dropEntry');
    rmSync(revisionsPath(book.bookDir), { recursive: true, maxRetries: 5, retryDelay: 100 });
    writeFileSync(revisionsPath(book.bookDir), good);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expect(pendingChapters(book)).toEqual([OTHER.id]);
    expect(chapterFiles(book)).toEqual({});
  });

  it.each(['state', 'dropEntry', 'cleanup'] as const)('rolls forward from %s', async (phase) => {
    const book = await installedShapes['both takes discarded'](phase);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expect(chapterFiles(book)).toEqual({});
    expect(chapters(book)[0].excluded).toBe(phase === 'state' ? true : undefined);
    expect(pendingChapters(book).includes(CHAPTER_ID)).toBe(phase === 'cleanup');
  });
});

/* ---- a restructure reissued the journal's slug and id (#4324 pass 3) -------- */

/** Rewrites state.json's chapters, as a reorder leaves them. A merge is tested through its route (chapters-restructure.test.ts, c4b). */
function restructured(book: Seeded, edit: (chapters: Record<string, unknown>[]) => Record<string, unknown>[]): void {
  const state = JSON.parse(read(statePath(book.bookDir))) as { chapters: Record<string, unknown>[] };
  state.chapters = edit(state.chapters);
  writeFileSync(statePath(book.bookDir), JSON.stringify(state));
}

describe('replay of a drop journal after a restructure reissued its chapter id', () => {
  it('(h) a reorder gave the id to another chapter: its pending entry is kept, the dropped chapter is excluded', async () => {
    const book = await installedShapes['both takes discarded']('installed');
    restructured(book, (cs) => [
      { ...cs[0], id: 9, slug: 'ch-09' },
      { ...cs[1], id: CHAPTER_ID, slug: 'ch-xx', uuid: 'uuid-x' },
    ]);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    const [moved, holder] = chapters(book);
    expect(moved.excluded).toBe(true);
    expect(holder).not.toHaveProperty('excluded');
    expect(pendingChapters(book)).toContain(CHAPTER_ID);
  });

  it('(g) no chapter holds the journal\'s uuid, and another holds its slug and id: nothing is excluded and that chapter\'s entry is kept', async () => {
    const book = await installedShapes['both takes discarded']('installed');
    restructured(book, (cs) => [{ ...cs[0], uuid: 'uuid-y' }, cs[1]]);
    await expect(replay(book)).resolves.toEqual({ result: 'rolled-forward', gone: true });
    expect(chapters(book).map((c) => c.excluded)).toEqual([undefined, undefined]);
    expect(pendingChapters(book)).toContain(CHAPTER_ID);
  });
});

/* ---- schema and supersession ----------------------------------------------- */

describe('a drop journal', () => {
  it('(f) is never supersedable (E12)', () => {
    for (const phase of ['discard', 'installed', 'state', 'dropEntry', 'cleanup'] as const) {
      expect([phase, take.isSupersedable(dropJournal({ phase }))]).toEqual([phase, false]);
    }
  });

  it.each([
    ['no eventFolder', { eventFolder: undefined }],
    ['another jid\'s eventFolder', { eventFolder: `${WRITTEN_ON}-kkkkkkkkkkkkkkkk` }],
    ['an eventFolder with no date', { eventFolder: JID }],
    ['an eventFolder that is a path', { eventFolder: `../${EVENT}` }],
    ['no onlyCopy', { onlyCopy: undefined }],
    ['an unknown phase', { phase: 'record' }],
    ['no live part list', { parts: { previous: [] } }],
  ])('(f) reads as unparseable with %s', async (_name, over) => {
    const book = await installedShapes['both takes discarded']('installed');
    const path = join(book.audio, JOURNAL);
    await expect(take.readTakeJournal(path)).resolves.toMatchObject({ kind: 'ok' });
    writeFileSync(path, JSON.stringify({ ...dropJournal(), ...over }));
    await expect(take.readTakeJournal(path)).resolves.toMatchObject({ kind: 'unparseable' });
  });
});
