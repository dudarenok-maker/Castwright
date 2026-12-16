/* #4320 -- what the boot fsck owes a chapter's take journals (spec
   2026-11-13-chapter-take-lifecycle-design.md 2250-2256, 2093-2099): it
   quarantines every unsuperseded journal of a conflicting slug, promotes
   nothing a pending journal names, and replays or quarantines the journals of a
   slug state.json no longer lists (1187-1192). Real books and
   files; a leftover journal is made by failing a commit's state stamp.
   WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const faults = vi.hoisted(() => ({ stamp: false }));
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      if (faults.stamp && /[\\/]state\.json$/.test(to)) {
        throw Object.assign(new Error('injected EACCES'), { code: 'EACCES', syscall: 'rename' });
      }
      return actual.renameWithRetry(from, to);
    },
  };
});

vi.setConfig({ testTimeout: 60_000 });

const SLUG = 'ch-01';
let root: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');
let fsck: typeof import('./fsck-orphan-audio.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'fsck-take-journals-'));
  process.env.WORKSPACE_DIR = root;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
  fsck = await import('./fsck-orphan-audio.js');
}, 60_000);
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
beforeEach(() => {
  faults.stamp = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const segments = (synthesizedAt: string) => ({
  chapterId: 1,
  durationSec: 10,
  modelKey: 'kokoro-v1',
  synthesizedAt,
  segments: [{ characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 }],
  characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
});

function seedBook(title: string) {
  const bookId = paths.makeBookId('Fsck', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Fsck', 'Ser', title);
  const audio = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audio, { recursive: true });
  const statePath = join(bookDir, '.audiobook', 'state.json');
  writeFileSync(
    statePath,
    JSON.stringify({
      bookId,
      manuscriptId: `ms-${title}`,
      title,
      author: 'Fsck',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: [{ id: 1, title: 'One', slug: SLUG, uuid: 'uuid-1' }],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  writeFileSync(join(audio, `${SLUG}.mp3`), 'ID3old');
  writeFileSync(join(audio, `${SLUG}.segments.json`), JSON.stringify(segments('2026-01-01T00:00:00.000Z')));
  return { bookId, bookDir, audio, statePath };
}

/** A commit whose state stamp fails: its journal stays. Returns the journal's name. */
async function stuckJournal(book: ReturnType<typeof seedBook>): Promise<string> {
  const staged = await take.prepareTake(
    { bookDir: book.bookDir },
    { slug: SLUG, ext: 'mp3', audio: Buffer.from('ID3new'), segments: segments('2026-03-03T00:00:00.000Z'), peaks: { peaks: [] } },
    new AbortController().signal,
  );
  faults.stamp = true;
  await expect(
    lock.withBookOp(book.bookId, (h) =>
      take.commitTake(h, staged, { base: undefined, startTakeId: null, signal: new AbortController().signal }),
    ),
  ).rejects.toMatchObject({ code: 'EACCES' });
  faults.stamp = false;
  take.releaseStaging(staged.takeId);
  const [name] = journalNames(book.audio);
  return name;
}

const journalNames = (audio: string): string[] =>
  readdirSync(audio).filter((n) => n.includes('.take-journal.') && !n.includes('.tmp-'));
const orphaned = (audio: string): string[] =>
  existsSync(join(audio, '.orphaned'))
    ? (readdirSync(join(audio, '.orphaned'), { recursive: true }) as string[]).map((n) => basename(n))
    : [];

describe('boot fsck and take journals (#4320)', () => {
  it('quarantines every unsuperseded journal of a conflicting slug and leaves the live take', async () => {
    const book = seedBook('Conflict');
    const first = await stuckJournal(book);
    const journal = JSON.parse(readFileSync(join(book.audio, first), 'utf8')) as { jid: string };
    const second = first.replace(journal.jid, 'bbbbbbbbbbbbbbbb');
    writeFileSync(join(book.audio, second), JSON.stringify({ ...journal, jid: 'bbbbbbbbbbbbbbbb' }));
    const live = readFileSync(join(book.audio, `${SLUG}.mp3`), 'utf8');

    await fsck.fsckAllBooks();

    expect(journalNames(book.audio)).toEqual([]);
    expect(orphaned(book.audio)).toEqual(expect.arrayContaining([first, second]));
    expect(readFileSync(join(book.audio, `${SLUG}.mp3`), 'utf8')).toBe(live);
  });

  it('never promotes the previous take of a chapter a pending journal names', async () => {
    const book = seedBook('Pending');
    rmSync(join(book.audio, `${SLUG}.mp3`));
    writeFileSync(join(book.audio, `${SLUG}.previous.mp3`), 'ID3previous');
    /* A name the listing cannot parse: a journal no replay settles, so it stays pending. */
    writeFileSync(join(book.audio, `${SLUG}.take-journal.not-a-jid.json`), '{ pending');

    const result = await fsck.fsckAllBooks();

    expect(result.recovered).toEqual([]);
    expect(existsSync(join(book.audio, `${SLUG}.previous.mp3`))).toBe(true);
  });

  it('replays the journal of a slug state.json no longer lists', async () => {
    const book = seedBook('Unlisted');
    /* Read first: the failed stamp can leave only the rotated backup. */
    const state = JSON.parse(readFileSync(book.statePath, 'utf8')) as Record<string, unknown>;
    await stuckJournal(book);
    writeFileSync(book.statePath, JSON.stringify({ ...state, chapters: [] }));

    await fsck.fsckAllBooks();

    expect(journalNames(book.audio)).toEqual([]);
  });

  it('quarantines an unparseable journal of a slug state.json no longer lists', async () => {
    const book = seedBook('Ghost');
    const name = 'ghost.take-journal.dddddddddddddddd.json';
    writeFileSync(join(book.audio, name), '{ torn');

    await fsck.fsckAllBooks();

    expect(journalNames(book.audio)).toEqual([]);
    expect(orphaned(book.audio)).toContain(name);
  });
});
