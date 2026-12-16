/* #4320 step 16 (#4843) - a backup restore resolves the book's pending take
   journals before it swaps state.json, then re-derives every chapter's take
   fields from its live take, outside `book` (spec 2026-11-13-chapter-take-
   lifecycle-design.md §4.4 R8-3, §5.A "Ownership" R5-5 / R6-6, R3-9).
   WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load (paths.ts
   caches it at import). Real router, real files; ffmpeg's full decode is
   stubbed, and the stub records whether `book` was held when it ran. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* - `rename`: a returned error is thrown in a `renameWithRetry` call's place.
   - `crashAt`: `true` for a completed rename kills the process there: that call
     throws, and so does every rename after it, until disarmed. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Error | undefined),
  crashAt: null as null | ((from: string, to: string) => boolean),
  dead: false,
  /* Thrown by `updateStateAtDir`: a take's state stamp fails. */
  stamp: null as null | Error,
  cacheClear: null as null | Error,
}));
/* The full decode: every call, and whether the book's `book` lock was held. */
const decode = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; bookHeld: boolean }>,
  exitCode: 0,
  bookHeld: null as null | (() => Promise<boolean>),
}));
const located = vi.hoisted(() => ({ calls: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const path = await import('node:path');
  const spawn = ((...args: Parameters<typeof actual.spawn>) => {
    const argv = args[1] as readonly string[] | undefined;
    if (args[0] !== 'ffmpeg' || !argv?.includes('null')) return actual.spawn(...args);
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => true });
    void (async () => {
      const bookHeld = await decode.bookHeld!();
      decode.calls.push({ file: path.basename(argv[argv.indexOf('-i') + 1]), bookHeld });
      child.stderr.emit('data', Buffer.from('size=N/A time=00:00:12.00 bitrate=N/A'));
      child.emit('close', decode.exitCode);
    })();
    return child;
  }) as unknown as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  const crash = () => Object.assign(new Error('injected crash'), { code: 'ECRASH' });
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      if (faults.dead) throw crash();
      const error = faults.rename?.(from, to);
      if (error) throw error;
      const dies = faults.crashAt?.(from, to) ?? false;
      await actual.renameWithRetry(from, to);
      if (dies) {
        faults.dead = true;
        throw crash();
      }
    },
  };
});
vi.mock('../workspace/book-state-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-state-update.js')>();
  return {
    ...actual,
    updateStateAtDir: async (...args: Parameters<typeof actual.updateStateAtDir>) => {
      if (faults.stamp) throw faults.stamp;
      return actual.updateStateAtDir(...args);
    },
    withLocatedBook: ((...args: Parameters<typeof actual.withLocatedBook>) => {
      located.calls += 1;
      return actual.withLocatedBook(...args);
    }) as typeof actual.withLocatedBook,
  };
});
vi.mock('../store/analysis-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/analysis-cache.js')>();
  return {
    ...actual,
    clearAnalysisCacheWithRetry: async (...args: Parameters<typeof actual.clearAnalysisCacheWithRetry>) => {
      if (faults.cacheClear) throw faults.cacheClear;
      return actual.clearAnalysisCacheWithRetry(...args);
    },
  };
});

/* Each journal test runs a real commit (fsyncs and renames). */
vi.setConfig({ testTimeout: 60_000 });

/* A context that holds no `book` lock, captured before any test runs. */
const outsideAnyHold = AsyncLocalStorage.snapshot();

const BOOK_SENTENCE =
  "Some of this book's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.";
const SNAPSHOT = '20260101-000000.json';
const LIVE_AT = '2026-02-02T00:00:00.000Z';
const OLD_AT = '2026-01-01T00:00:00.000Z';
const LIVE_ID = 'bbbbbbbbbbbbbbbb';
const OLD_ID = 'aaaaaaaaaaaaaaaa';
/* What a snapshot carries for a take that is no longer on disk. */
const STALE = {
  duration: '9:59',
  audioModelKey: 'qwen-old',
  audioRenderedAt: OLD_AT,
  audioTakeId: OLD_ID,
  audioQa: { flagged: 3 },
};

type Ch = Record<string, unknown> & { id: number; slug: string };

let workspaceRoot: string;
let app: Express;
let take: typeof import('../workspace/chapter-take.js');
let lock: typeof import('../workspace/book-op-lock.js');
let bookLock: typeof import('../workspace/book-lock.js');
let paths: typeof import('../workspace/paths.js');
let formatDuration: (sec: number) => string;
let seq = 0;

interface Seeded {
  bookId: string;
  bookDir: string;
  audio: string;
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'restore-takes-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('../workspace/chapter-take.js');
  lock = await import('../workspace/book-op-lock.js');
  bookLock = await import('../workspace/book-lock.js');
  paths = await import('../workspace/paths.js');
  formatDuration = (await import('../audio/format-duration.js')).formatDuration;
  const { backupRouter } = await import('./backup.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', backupRouter);
}, 120_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  decode.calls.length = 0;
  decode.exitCode = 0;
  located.calls = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  faults.rename = null;
  faults.crashAt = null;
  faults.dead = false;
  faults.stamp = null;
  faults.cacheClear = null;
  vi.restoreAllMocks();
});

/* Whether somebody holds `bookId`'s lock: a bystander's acquisition either runs
   at once or stays queued. */
function probeFor(bookId: string): () => Promise<boolean> {
  return () =>
    outsideAnyHold(async () => {
      let entered = false;
      void bookLock.withBookLock(bookId, async () => {
        entered = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      return !entered;
    });
}

const stateJson = (book: Seeded) => paths.stateJsonPath(book.bookDir);
const rawState = (book: Seeded) => readFileSync(stateJson(book), 'utf8');
const chapters = (book: Seeded) => (JSON.parse(rawState(book)) as { chapters: Ch[] }).chapters;
const chapter = (book: Seeded, slug: string) => chapters(book).find((c) => c.slug === slug)!;

function stateOf(bookId: string, title: string, list: Ch[], extra: object = {}): string {
  return JSON.stringify({
    bookId,
    manuscriptId: `ms-${bookId}`,
    title,
    author: 'Restorer',
    series: 'Ser',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: false,
    chapters: list,
    createdAt: OLD_AT,
    updatedAt: OLD_AT,
    ...extra,
  });
}

/* A book whose state.json lists `current`, with one snapshot listing `snapshot`. */
function seedBook(current: Ch[], snapshot: Ch[]): Seeded {
  seq += 1;
  const title = `Restore Takes Book ${seq}`;
  const bookId = paths.makeBookId('Restorer', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Restorer', 'Ser', title);
  const audio = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audio, { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'x');
  writeFileSync(paths.stateJsonPath(bookDir), stateOf(bookId, title, current));
  mkdirSync(paths.bookBackupsDir(bookId), { recursive: true });
  writeFileSync(
    join(paths.bookBackupsDir(bookId), SNAPSHOT),
    stateOf(bookId, title, snapshot, { notes: 'from the snapshot' }),
  );
  decode.bookHeld = probeFor(bookId);
  return { bookId, bookDir, audio };
}

const segmentsFile = (synthesizedAt: string, durationSec: number, takeId: string) => ({
  chapterId: 1,
  durationSec,
  modelKey: 'kokoro-v1',
  synthesizedAt,
  takeId,
  segments: [{ characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 }],
  characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
});

const seedAudio = (book: Seeded, slug: string) =>
  writeFileSync(join(book.audio, `${slug}.mp3`), Buffer.from(`ID3${slug}`));

function seedIndexed(book: Seeded, slug: string, takeId = LIVE_ID, at = LIVE_AT, sec = 65): void {
  seedAudio(book, slug);
  writeFileSync(join(book.audio, `${slug}.segments.json`), JSON.stringify(segmentsFile(at, sec, takeId)));
}

const restore = (book: Seeded) =>
  request(app).post(`/api/books/${book.bookId}/backups/restore`).send({ backupFile: SNAPSHOT });

const ch = (id: number, slug: string, extra: object = {}): Ch => ({
  id,
  slug,
  title: slug,
  uuid: `uuid-${id}`,
  ...extra,
});
const liveFields = { duration: '1:05', audioRenderedAt: LIVE_AT, audioTakeId: LIVE_ID };

describe('backup restore re-derives the take fields (#4320, R3-9, R6-6)', () => {
  it('stamps an indexed take from its live segments, through the handle withBookOp gave it', async () => {
    const book = seedBook([ch(1, '01-one', liveFields)], [ch(1, '01-one', STALE)]);
    seedIndexed(book, '01-one');

    const res = await restore(book);

    expect(res.status).toBe(200);
    expect(JSON.parse(rawState(book)).notes).toBe('from the snapshot');
    const after = chapter(book, '01-one');
    expect(after).toMatchObject({
      duration: formatDuration(65),
      audioModelKey: 'kokoro-v1',
      audioRenderedAt: LIVE_AT,
      audioTakeId: LIVE_ID,
    });
    /* The live segments carry no `qa`: the older take's must not survive. */
    expect(after).not.toHaveProperty('audioQa');
    expect(located.calls).toBe(0);
    expect(decode.calls).toEqual([]);
  });

  it('keeps the pre-restore duration of an unindexed take it matches, with no decode', async () => {
    const book = seedBook(
      [ch(1, '01-one', { duration: '3:21' }), ch(2, '02-two', { duration: '4:32' })],
      [ch(1, '01-one', STALE), ch(2, '02-two', STALE)],
    );
    seedAudio(book, '01-one');
    seedAudio(book, '02-two');

    expect((await restore(book)).status).toBe(200);

    expect(decode.calls).toEqual([]);
    expect(chapter(book, '01-one').duration).toBe('3:21');
    expect(chapter(book, '02-two').duration).toBe('4:32');
    for (const field of ['audioModelKey', 'audioRenderedAt', 'audioTakeId', 'audioQa']) {
      expect(chapter(book, '01-one')).not.toHaveProperty(field);
    }
  });

  it.each([
    ['no pre-restore chapter has its id and slug', [ch(9, '01-one', { duration: '3:21' })]],
    ['the matching pre-restore chapter has no duration', [ch(1, '01-one')]],
  ])('decodes an unindexed take once, outside `book`, when %s', async (_why, current) => {
    const book = seedBook(current, [ch(1, '01-one', STALE)]);
    seedAudio(book, '01-one');

    expect((await restore(book)).status).toBe(200);

    expect(decode.calls).toEqual([{ file: '01-one.mp3', bookHeld: false }]);
    expect(chapter(book, '01-one').duration).toBe(formatDuration(12));
    expect(chapter(book, '01-one')).not.toHaveProperty('audioQa');
  });

  it('clears duration when the decode fails', async () => {
    const book = seedBook([ch(1, '01-one')], [ch(1, '01-one', STALE)]);
    seedAudio(book, '01-one');
    decode.exitCode = 1;

    expect((await restore(book)).status).toBe(200);

    expect(decode.calls).toHaveLength(1);
    expect(chapter(book, '01-one')).not.toHaveProperty('duration');
  });

  it('clears the take fields of a chapter with no live audio, orphan segments included', async () => {
    const book = seedBook(
      [ch(1, '01-one'), ch(2, '02-two')],
      [ch(1, '01-one', STALE), ch(2, '02-two', STALE)],
    );
    writeFileSync(
      join(book.audio, '02-two.segments.json'),
      JSON.stringify(segmentsFile(LIVE_AT, 65, LIVE_ID)),
    );

    expect((await restore(book)).status).toBe(200);

    for (const slug of ['01-one', '02-two']) {
      for (const field of ['audioModelKey', 'audioRenderedAt', 'audioTakeId', 'audioQa']) {
        expect(chapter(book, slug)).not.toHaveProperty(field);
      }
      expect(chapter(book, slug).duration).toBe(STALE.duration);
    }
    expect(decode.calls).toEqual([]);
  });

  it('stamps every other chapter when one fails, then answers the curated 500', async () => {
    const book = seedBook(
      [ch(1, '01-one'), ch(2, '02-two', liveFields)],
      [ch(1, '01-one', STALE), ch(2, '02-two', STALE)],
    );
    seedAudio(book, '01-one');
    writeFileSync(join(book.audio, '01-one.segments.json'), '{ not json');
    seedIndexed(book, '02-two');

    const res = await restore(book);

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Files could not be read or written right now. Try again.');
    expect(chapter(book, '02-two').audioTakeId).toBe(LIVE_ID);
    expect(chapter(book, '02-two')).not.toHaveProperty('audioQa');
  });

  it('still re-derives the take fields when clearing the analysis cache fails after the swap', async () => {
    const book = seedBook(
      [ch(1, '01-one', liveFields)],
      /* Another title: with saved sentences the restore stamps the stale marker
         and clears the cache. */
      [{ ...ch(1, '01-one', STALE), title: 'Retitled' }],
    );
    seedIndexed(book, '01-one');
    writeFileSync(
      paths.manuscriptEditsJsonPath(book.bookDir),
      JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'A line.' }] }),
    );
    faults.cacheClear = new Error('cache is held');

    const res = await restore(book);

    expect(res.status).toBe(500);
    expect(chapter(book, '01-one').audioTakeId).toBe(LIVE_ID);
  });
});

describe('backup restore resolves pending take journals first (#4320, R5-5)', () => {
  const SLUG = '01-one';

  /* A real commit over live take B, killed or failed part-way, leaving its
     journal. */
  async function leaveJournal(arm: () => void, current = [ch(1, SLUG, liveFields)]): Promise<Seeded> {
    const book = seedBook([ch(1, SLUG, liveFields)], [ch(1, SLUG, STALE)]);
    seedIndexed(book, SLUG);
    const signal = new AbortController().signal;
    const staged = await take.prepareTake(
      { bookDir: book.bookDir },
      {
        slug: SLUG,
        ext: 'mp3',
        audio: Buffer.from('ID3new'),
        segments: segmentsFile('2026-03-03T00:00:00.000Z', 30, 'cccccccccccccccc'),
        peaks: { peaks: [] },
      },
      signal,
    );
    arm();
    await expect(
      lock.withBookOp(book.bookId, (h) =>
        take.commitTake(h, staged, { base: undefined, startTakeId: null, signal, review: null }),
      ),
    ).rejects.toThrow();
    faults.rename = null;
    faults.crashAt = null;
    faults.dead = false;
    faults.stamp = null;
    if (current.length !== 1 || current[0].slug !== SLUG) {
      writeFileSync(stateJson(book), stateOf(book.bookId, basename(book.bookDir), current));
    }
    expect(journals(book)).toHaveLength(1);
    return book;
  }
  const journals = (book: Seeded) =>
    readdirSync(book.audio).filter((n) => n.includes('.take-journal.') && !n.includes('.tmp-'));
  const killBeforeInstalled = () => {
    faults.crashAt = (from, to) =>
      to.includes('.take-journal.') && readFileSync(from, 'utf8').includes('"phase": "install"');
  };
  /* The rollback's move of the old audio back to its live name is refused. */
  const holdLiveAudio = () => {
    faults.rename = (_from, to) =>
      to.endsWith(`${SLUG}.mp3`)
        ? Object.assign(new Error(`EBUSY: injected C:\\secret\\path`), { code: 'EBUSY', syscall: 'rename' })
        : undefined;
  };

  it('replays a journal left before `installed`, then restores', async () => {
    const book = await leaveJournal(killBeforeInstalled);
    expect(existsSync(join(book.audio, `${SLUG}.mp3`))).toBe(false);

    const res = await restore(book);

    expect(res.status).toBe(200);
    expect(journals(book)).toEqual([]);
    expect(readFileSync(join(book.audio, `${SLUG}.mp3`), 'utf8')).toBe(`ID3${SLUG}`);
    expect(chapter(book, SLUG).audioTakeId).toBe(LIVE_ID);
  });

  it('answers 409 take_repair_pending for a journal stuck on a move step, and swaps nothing', async () => {
    const book = await leaveJournal(killBeforeInstalled);
    const before = rawState(book);
    holdLiveAudio();

    const res = await restore(book);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: BOOK_SENTENCE, code: 'take_repair_pending' });
    expect(rawState(book)).toBe(before);
    expect(journals(book)).toHaveLength(1);
  });

  it('replays a journal on a slug the current state.json no longer lists', async () => {
    const book = await leaveJournal(killBeforeInstalled, [ch(2, '02-two')]);
    const before = rawState(book);
    holdLiveAudio();

    const res = await restore(book);

    expect(res.status).toBe(409);
    expect(rawState(book)).toBe(before);
  });

  it('answers the curated 500 for a journal stuck on a record step, and swaps nothing', async () => {
    const heldStamp = () =>
      Object.assign(new Error(`EACCES: injected C:\\secret\\path`), { code: 'EACCES', syscall: 'rename' });
    const book = await leaveJournal(() => {
      faults.stamp = heldStamp();
    });
    const before = rawState(book);
    faults.stamp = heldStamp();

    const res = await restore(book);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Files could not be read or written. Check free disk space and folder permissions.',
    });
    expect(rawState(book)).toBe(before);
    expect(journals(book)).toHaveLength(1);
  });
});

describe('the decode stub', () => {
  it('reports `book` held while somebody holds it', async () => {
    const book = seedBook([ch(1, '01-one')], [ch(1, '01-one')]);
    const probe = probeFor(book.bookId);
    expect(await probe()).toBe(false);
    await bookLock.withBookLock(book.bookId, async () => {
      expect(await probe()).toBe(true);
    });
  });
});
