/* #4324 step 10 (#5381) - `reconcileBook` replays a relabel journal: did
   `state.json` land (the cursor, or `relabelJid` at `planned`, never a chapter
   map), roll back the hints if not, roll forward from the cursor if so (spec
   2026-11-13-chapter-take-lifecycle-design.md §5.A "Restructure": "Did
   `state.json` land?", the rollback window, R5-3, R6-5). Nothing writes a
   relabel journal yet, so each test builds one and plants the files by hand.
   WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load. Real files,
   real handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { RelabelJournal, RelabelStage, TakeSuffix } from './chapter-take.js';

/* `rename`: a returned error is thrown in the call's place; pass-through unless a
   test arms it. */
const faults = vi.hoisted(() => ({ rename: null as null | ((from: string) => Error | undefined) }));
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      const error = faults.rename?.(from);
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

const JID = 'jjjjjjjjjjjjjjjj';
const A = 'aaaaaaaaaaaaaaaa';
const EVENT = `2026-03-03-${JID}`;
const HINTS_PRIOR = '{"schema":1,\n  "entries": [] }  \n';
const PARTS: TakeSuffix[] = ['mp3', 'segments.json'];
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-relabel-replay-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  faults.rename = null;
  vi.restoreAllMocks();
});

/* ---- fixtures -------------------------------------------------------------- */

interface Seeded {
  bookId: string;
  bookDir: string;
  audio: string;
}

function seedBook(): Seeded {
  seq += 1;
  const title = `Replay Book ${seq}`;
  const bookId = paths.makeBookId('Relabeller', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Relabeller', 'Ser', title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const audio = join(bookDir, 'audio');
  mkdirSync(audio, { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `ms-replay-${seq}`,
      title,
      author: 'Relabeller',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'ch-01' }],
      coverGradient: ['#000', '#fff'],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  return { bookId, bookDir, audio };
}

const stateFile = (book: Seeded): string => join(book.bookDir, '.audiobook', 'state.json');
const hintsFile = (book: Seeded): string => paths.manuscriptHintsJsonPath(book.bookDir);

/** Rewrite `state.json` with `over` merged in (what a later writer does). */
function patchState(book: Seeded, over: Record<string, unknown>): void {
  const state = JSON.parse(readFileSync(stateFile(book), 'utf8')) as Record<string, unknown>;
  writeFileSync(stateFile(book), JSON.stringify({ ...state, ...over }));
}

const bytes = (name: string, takeId?: string): string =>
  takeId ? JSON.stringify({ of: name, takeId }) : `bytes of ${name}`;
const original = (slug: string, suffix: string): string =>
  bytes(`${slug}.${suffix}`, suffix === 'segments.json' ? A : undefined);

function plant(book: Seeded, slug: string): void {
  for (const s of PARTS) writeFileSync(join(book.audio, `${slug}.${s}`), original(slug, s));
}

/* The metadata group rewrites a segments file pretty-printed: compare its value. */
const compact = (text: string): string => {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
};

/** Every file under `audio/`: relative name -> text. */
function files(book: Seeded): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}${e.name}/`);
      else out[`${rel}${e.name}`] = compact(readFileSync(join(dir, e.name), 'utf8'));
    }
  };
  walk(book.audio, '');
  return Object.fromEntries(Object.entries(out).sort());
}

const temp = (from: string, k: number): string => `${from}.relabel-${JID}-${k}`;
const journalFile = (book: Seeded): string => join(book.audio, `.take-journal.relabel.${JID}.json`);

function stageEntry(from: string, to: string, k: number): RelabelStage {
  return {
    from,
    to,
    temp: temp(from, k),
    takeId: A,
    prevTakeId: null,
    parts: [...PARTS],
    newChapterId: k + 1,
    newChapterTitle: `Chapter ${k + 1}`,
  };
}

/** One source, ch-01 -> ch-02: the smallest full relabel. */
function journal(over: Partial<RelabelJournal> = {}): RelabelJournal {
  return {
    op: 'relabel',
    jid: JID,
    cursor: 'planned',
    hintsPrior: { existed: false, content: null },
    stage: [stageEntry('ch-01', 'ch-02', 0)],
    drop: [],
    clearStalePrevious: [],
    landing: [],
    lost: [],
    unreadable: [],
    eventFolder: EVENT,
    ...over,
  };
}

async function inSpan<T>(book: Seeded, fn: (h: import('./book-op-lock.js').BookHandle) => Promise<T>): Promise<T> {
  const out = await lock.withBookOp(book.bookId, fn);
  if (out === lock.BOOK_GONE) throw new Error('book gone');
  return out as T;
}
const reconcileBook = (book: Seeded, touches: readonly string[] | 'book-wide' = 'book-wide') =>
  inSpan(book, async (h) => take.reconcileBook(h, await take.listTakeJournals(h), { touches }));

/** A book holding ch-01's take, a journal at `cursor` and the groups it names already run. */
async function seeded(cursor: RelabelJournal['cursor'] = 'planned', over: Partial<RelabelJournal> = {}) {
  const book = seedBook();
  plant(book, 'ch-01');
  let j = journal(over);
  const order = ['stage', 'drop', 'clear-stale-previous', 'land', 'metadata'] as const;
  const upTo = cursor === 'planned' || cursor === 'state-landed' ? -1 : order.indexOf(cursor as never);
  for (const group of order.slice(0, upTo + 1)) {
    j = { ...(await inSpan(book, (h) => take.runRelabelGroup(h, j, group, { sleep: async () => {} }))), cursor: group };
  }
  await take.writeRelabelJournal(book.audio, { ...j, cursor });
  return book;
}

/** The files a finished relabel of `journal()` leaves. */
const FINISHED = {
  'ch-02.mp3': original('ch-01', 'mp3'),
  'ch-02.segments.json': JSON.stringify({ of: 'ch-01.segments.json', takeId: A, chapterId: 1, chapterTitle: 'Chapter 1' }),
};

/* ---- the state did not land ------------------------------------------------ */

describe('a journal at planned whose state did not land', () => {
  it('restores the hints byte for byte, unlinks the journal and moves no audio', async () => {
    const book = await seeded('planned', { hintsPrior: { existed: true, content: HINTS_PRIOR } });
    writeFileSync(hintsFile(book), '{"schema":1,"entries":[{"new":true}]}');
    const before = files(book);

    await reconcileBook(book);

    expect(readFileSync(hintsFile(book), 'utf8')).toBe(HINTS_PRIOR);
    const { [`.take-journal.relabel.${JID}.json`]: _gone, ...rest } = before;
    expect(files(book)).toEqual(rest);
    expect(existsSync(journalFile(book))).toBe(false);
  });

  it('removes the hints file when none existed', async () => {
    const book = await seeded('planned', { hintsPrior: { existed: false, content: null } });
    writeFileSync(hintsFile(book), '{"schema":1,"entries":[{"new":true}]}');

    await reconcileBook(book);

    expect(existsSync(hintsFile(book))).toBe(false);
    expect(existsSync(journalFile(book))).toBe(false);
    expect(Object.keys(files(book))).toEqual(['ch-01.mp3', 'ch-01.segments.json']);
  });

  it('a relabelJid that is another journal is not this one landing', async () => {
    const book = await seeded('planned');
    patchState(book, { relabelJid: 'zzzzzzzzzzzzzzzz' });

    await reconcileBook(book);

    expect(existsSync(journalFile(book))).toBe(false);
    expect(Object.keys(files(book))).toEqual(['ch-01.mp3', 'ch-01.segments.json']);
  });
});

/* ---- the state landed ------------------------------------------------------ */

describe('a journal whose state landed', () => {
  it('at planned with an equal relabelJid, rolls forward to the end state of a full relabel', async () => {
    const book = await seeded('planned');
    patchState(book, { relabelJid: JID });

    await reconcileBook(book);

    expect(files(book)).toEqual(FINISHED);
  });

  it('at planned, still rolls forward after a later PUT changed the chapter map', async () => {
    const book = await seeded('planned');
    patchState(book, {
      relabelJid: JID,
      chapters: [
        { id: 7, title: 'Rewritten', slug: 'ch-07' },
        { id: 8, title: 'Other', slug: 'ch-08' },
      ],
    });

    await reconcileBook(book);

    expect(files(book)).toEqual(FINISHED);
    expect(existsSync(hintsFile(book))).toBe(false);
  });

  it.each(['state-landed', 'stage', 'drop', 'clear-stale-previous', 'land', 'metadata'] as const)(
    'at cursor %s, rolls forward whatever state.json says',
    async (cursor) => {
      /* No relabelJid on the state: the cursor alone says it landed. */
      const book = await seeded(cursor);

      await reconcileBook(book);

      expect(files(book)).toEqual(FINISHED);
    },
  );

  it('an unreadable segments file is logged at the end', async () => {
    const book = await seeded('land');
    writeFileSync(join(book.audio, 'ch-02.segments.json'), '{ torn');

    await reconcileBook(book);

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ch-02.segments.json could not be read'));
    expect(existsSync(journalFile(book))).toBe(false);
  });
});

/* ---- scope (R5-3) ---------------------------------------------------------- */

describe('scope', () => {
  it('a journal out of scope is not attempted', async () => {
    const book = await seeded('state-landed');
    const before = files(book);

    await reconcileBook(book, ['other-slug']);

    expect(files(book)).toEqual(before);
    expect(existsSync(journalFile(book))).toBe(true);
  });

  it("'book-wide' attempts it", async () => {
    const book = await seeded('state-landed');

    await reconcileBook(book, 'book-wide');

    expect(files(book)).toEqual(FINISHED);
  });

  it('a slug the journal names brings it into scope', async () => {
    const book = await seeded('state-landed');

    await reconcileBook(book, ['ch-02']);

    expect(files(book)).toEqual(FINISHED);
  });
});

/* ---- a held file ----------------------------------------------------------- */

describe('a held file mid-land', () => {
  it("fails as a 'move' step, and the next call finishes", async () => {
    const book = await seeded('clear-stale-previous');
    faults.rename = (from) =>
      basename(from) === `${temp('ch-01', 0)}.segments.json`
        ? Object.assign(new Error('injected EBUSY'), { code: 'EBUSY' })
        : undefined;

    const err = await reconcileBook(book).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).not.toBeNull();
    expect(take.classifyReplayFailure(err)).toBe('move');
    expect(existsSync(journalFile(book))).toBe(true);
    faults.rename = null;

    await reconcileBook(book);

    expect(files(book)).toEqual(FINISHED);
  });
});
