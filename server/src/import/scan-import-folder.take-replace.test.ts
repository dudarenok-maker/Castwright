/* #4320 step 15 (#4842) - the bundle overwrite installs takes through
   `replaceTakesFromBundle` (spec 2026-11-13-chapter-take-lifecycle-design.md
   §5.A "Ownership": R3-8, A14, R5-5, R5-7, R6-6, R6-7, R8-5, E14). The generic
   rename loop skips `audio/`; pending journals are replayed BEFORE the path
   claim; a target with no bookId is held by an unaddressed handle.

   WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load (paths.ts
   caches it at import). Real files, real locks; the hooks below are
   pass-through unless a test arms them. ffmpeg is never run: a spawn of it is
   answered by a stub that reports 65 s. */
import { it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { describeForms, inCurrentForm } from '../test-utils/portable-import-forms.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { ZipFile } from 'yazl';
import type { AnyBookHandle } from '../workspace/book-op-lock.js';
import type { TakeJournal } from '../workspace/chapter-take.js';

const hooks = vi.hoisted(() => ({
  /* `renameWithRetry` (the module's and state.json's writes). */
  moveFault: null as null | ((from: string, to: string) => Error | undefined),
  /* node:fs/promises. */
  renameFault: null as null | ((from: string, to: string) => Error | undefined),
  readFault: null as null | ((path: string) => Error | undefined),
  unlinkFault: null as null | ((path: string) => Error | undefined),
  renames: [] as Array<[string, string]>,
  journals: [] as Array<Record<string, unknown>>,
  stateLockDepth: 0,
  replaceCalls: [] as Array<{ handle: unknown; stateLockDepth: number }>,
  beforeReplace: null as null | ((handle: unknown) => Promise<void>),
  beforeCarried: null as null | ((handle: unknown, slug: string) => Promise<void>),
  afterCarried: null as null | ((handle: unknown, slug: string) => Promise<void>),
  decodes: [] as string[],
  bookLockKeys: [] as string[],
}));

vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  const fs = await import('node:fs');
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      const error = hooks.moveFault?.(from, to);
      if (error) throw error;
      if (/\.take-journal\.[a-z2-7]{16}\.json$/.test(to)) {
        hooks.journals.push(JSON.parse(fs.readFileSync(from, 'utf8')) as Record<string, unknown>);
      }
      await actual.renameWithRetry(from, to);
    },
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rename = (async (from: string, to: string) => {
    const error = hooks.renameFault?.(String(from), String(to));
    if (error) throw error;
    hooks.renames.push([String(from), String(to)]);
    await actual.rename(from, to);
  }) as typeof actual.rename;
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const error = hooks.readFault?.(String(args[0]));
    if (error) throw error;
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  const unlink = (async (...args: Parameters<typeof actual.unlink>) => {
    const error = hooks.unlinkFault?.(String(args[0]));
    if (error) throw error;
    await actual.unlink(...args);
  }) as typeof actual.unlink;
  return { ...actual, rename, readFile, unlink, default: { ...actual, rename, readFile, unlink } };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawn = ((cmd: string, args: string[], opts: object) => {
    if (cmd !== 'ffmpeg') return actual.spawn(cmd, args, opts);
    hooks.decodes.push(args[2]);
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => true });
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('size=N/A time=00:01:05.00 bitrate=N/A\n'));
      child.emit('close', 0);
    });
    return child;
  }) as unknown as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return {
    ...actual,
    withStateJsonLock: <T>(path: string, fn: () => Promise<T>) =>
      actual.withStateJsonLock(path, async () => {
        hooks.stateLockDepth += 1;
        try {
          return await fn();
        } finally {
          hooks.stateLockDepth -= 1;
        }
      }),
  };
});
vi.mock('../workspace/book-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-lock.js')>();
  return {
    ...actual,
    withBookLock: <T>(key: string, fn: () => Promise<T>) => {
      hooks.bookLockKeys.push(key);
      return actual.withBookLock(key, fn);
    },
  };
});
vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...actual,
    replaceTakesFromBundle: async (...args: Parameters<typeof actual.replaceTakesFromBundle>) => {
      hooks.replaceCalls.push({ handle: args[0], stateLockDepth: hooks.stateLockDepth });
      await hooks.beforeReplace?.(args[0]);
      return actual.replaceTakesFromBundle(...args);
    },
    settleCarriedSlug: async (...args: Parameters<typeof actual.settleCarriedSlug>) => {
      await hooks.beforeCarried?.(args[0], args[1]);
      await actual.settleCarriedSlug(...args);
      await hooks.afterCarried?.(args[0], args[1]);
    },
  };
});

vi.setConfig({ testTimeout: 30_000 });

let workspaceRoot: string;
let importer: typeof import('./scan-import-folder.js');
let take: typeof import('../workspace/chapter-take.js');
let lock: typeof import('../workspace/book-op-lock.js');
let paths: typeof import('../workspace/paths.js');
let dirKey: typeof import('../workspace/book-dir-key.js');
let fileLock: typeof import('../workspace/file-lock.js');
let revisions: typeof import('../workspace/revisions-store.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-replace-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  importer = await import('./scan-import-folder.js');
  take = await import('../workspace/chapter-take.js');
  lock = await import('../workspace/book-op-lock.js');
  paths = await import('../workspace/paths.js');
  dirKey = await import('../workspace/book-dir-key.js');
  fileLock = await import('../workspace/file-lock.js');
  revisions = await import('../workspace/revisions-store.js');
}, 60_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  hooks.moveFault = null;
  hooks.renameFault = null;
  hooks.readFault = null;
  hooks.unlinkFault = null;
  hooks.beforeReplace = null;
  hooks.beforeCarried = null;
  hooks.afterCarried = null;
  hooks.renames.length = 0;
  hooks.journals.length = 0;
  hooks.replaceCalls.length = 0;
  hooks.decodes.length = 0;
  hooks.bookLockKeys.length = 0;
  hooks.stateLockDepth = 0;
  vi.restoreAllMocks();
});

/* ---- fixtures -------------------------------------------------------------- */

const ONE = '01-chapter-1';
const TWO = '02-chapter-2';
const LOCAL_ID = 'llllllllllllllll';
const PREV_ID = 'pppppppppppppppp';
const BUNDLE_ID = 'bbbbbbbbbbbbbbbb';
const JID = 'jjjjjjjjjjjjjjjj';
const LOCAL_AT = '2026-02-02T00:00:00.000Z';
const BUNDLE_AT = '2026-03-03T00:00:00.000Z';
const BOOK_SENTENCE =
  "Some of this book's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.";
let seq = 0;

const segments = (synthesizedAt: string, durationSec: number, takeId?: string) => ({
  chapterId: 1,
  durationSec,
  modelKey: 'kokoro-v1',
  synthesizedAt,
  segments: [],
  characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
  ...(takeId ? { takeId } : {}),
});
const mp3 = (tag: string) => Buffer.from(`ID3-${tag}`);
const m4a = (tag: string) => Buffer.from(`0000ftyp-${tag}`);
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2), 'utf8');

interface Book {
  title: string;
  bookId: string;
  dir: string;
  audio: string;
  state: Record<string, unknown>;
}

function stateOf(title: string, bookId: string | undefined): Record<string, unknown> {
  return {
    ...(bookId ? { bookId } : {}),
    manuscriptId: `mns_${title.replace(/[^a-z0-9]/gi, '')}`,
    title,
    author: 'Replace Author',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: true,
    language: 'en',
    chapters: [
      { id: 1, title: 'Chapter 1', slug: ONE },
      { id: 2, title: 'Chapter 2', slug: TWO },
    ],
    coverGradient: ['#abc', '#def'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  };
}

/** A local book with a live take (mp3 + segments + lufs + embeddings) and a
    previous take on chapter 1. */
function seedBook(opts: { addressed?: boolean; title?: string } = {}): Book {
  seq += 1;
  const title = opts.title ?? `Replace Book ${seq}`;
  const bookId = `replace__standalones__book-${seq}`;
  const dir = paths.bookDirByDisplay('Replace Author', 'Standalones', title);
  const audio = paths.audioDir(dir);
  mkdirSync(paths.dotAudiobook(dir), { recursive: true });
  mkdirSync(audio, { recursive: true });
  const state = stateOf(title, opts.addressed === false ? undefined : bookId);
  writeFileSync(paths.stateJsonPath(dir), json(state));
  writeFileSync(join(dir, 'manuscript.txt'), 'local manuscript\n');
  writeFileSync(join(audio, `${ONE}.mp3`), mp3('local'));
  writeFileSync(join(audio, `${ONE}.segments.json`), json(segments(LOCAL_AT, 10, LOCAL_ID)));
  writeFileSync(join(audio, `${ONE}.lufs.json`), json({ local: true }));
  writeFileSync(join(audio, `${ONE}.embeddings.json`), json({ version: 'v', rows: [], takeId: LOCAL_ID }));
  writeFileSync(join(audio, `${ONE}.previous.mp3`), mp3('previous'));
  writeFileSync(join(audio, `${ONE}.previous.segments.json`), json(segments(LOCAL_AT, 9, PREV_ID)));
  return { title, bookId, dir, audio, state };
}

const bundleTake = (): Record<string, Buffer> => ({
  [`audio/${ONE}.m4a`]: m4a('bundle'),
  [`audio/${ONE}.segments.json`]: json(segments(BUNDLE_AT, 125, BUNDLE_ID)),
});

function makeBundle(book: Book, audio: Record<string, Buffer> = bundleTake()): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new ZipFile();
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    const state = {
      ...stateOf(book.title, book.bookId),
      chapters: [
        { id: 1, title: 'Chapter 1', slug: ONE, duration: '02:05', audioRenderedAt: BUNDLE_AT },
        { id: 2, title: 'Chapter 2', slug: TWO },
      ],
    };
    zip.addBuffer(json({ schemaVersion: 1 }), 'MANIFEST.json');
    zip.addBuffer(json(state), 'state.json');
    zip.addBuffer(Buffer.from('bundle manuscript\n'), 'manuscript.txt');
    for (const [name, buf] of Object.entries(audio)) zip.addBuffer(buf, name);
    zip.end();
  });
}

const overwrite = async (book: Book, audio?: Record<string, Buffer>) =>
  inCurrentForm(importer.importPortableBundle)(await makeBundle(book, audio), { onConflict: 'overwrite' });

const readState = (book: Book) =>
  JSON.parse(readFileSync(paths.stateJsonPath(book.dir), 'utf8')) as {
    bookId?: string;
    chapters: Array<Record<string, unknown>>;
  };
const chapterOne = (book: Book) => readState(book).chapters[0];
const audioNames = (book: Book) => readdirSync(book.audio).sort();
const journalNames = (book: Book) => audioNames(book).filter((n) => n.includes('.take-journal.'));
const read = (book: Book, name: string) => readFileSync(join(book.audio, name), 'utf8');

function plantJournal(book: Book, over: Partial<TakeJournal> = {}): TakeJournal {
  const journal: TakeJournal = {
    op: 'commit',
    jid: JID,
    phase: 'installed',
    newTakeId: LOCAL_ID,
    liveTakeId: null,
    prevTakeId: null,
    keepPrevious: false,
    parts: { live: [], previous: [], staged: [] },
    chapter: { id: 1, slug: ONE },
    clearGenerationState: true,
    preserved: false,
    oldDuration: '',
    newDuration: '',
    entry: null,
    supersedes: [],
    lost: [],
    ...over,
  };
  writeFileSync(join(book.audio, `${ONE}.take-journal.${journal.jid}.json`), json(journal));
  return journal;
}

/** A commit stopped mid-move whose rollback meets a held file. */
function plantMoveStuckJournal(book: Book): void {
  const held = join(book.audio, `${ONE}.discard-${JID}.live.mp3`);
  const live = join(book.audio, `${ONE}.mp3`);
  const bytes = readFileSync(live);
  writeFileSync(held, bytes);
  rmSync(live);
  plantJournal(book, {
    phase: 'preserve',
    newTakeId: 'nnnnnnnnnnnnnnnn',
    liveTakeId: LOCAL_ID,
    keepPrevious: true,
    parts: { live: [{ part: 'audio', ext: 'mp3', size: bytes.length }], previous: [], staged: [] },
  });
  hooks.moveFault = (from) =>
    from === held ? Object.assign(new Error('EBUSY: held'), { code: 'EBUSY' }) : undefined;
}

/** Fail the next `count` writes of the book's state.json made by the module. The
    import's own swap uses node's rename, so it is not counted. */
function failStamps(book: Book, count: number): void {
  let left = count;
  hooks.moveFault = (from, to) => {
    /* The temp file's rename-in only, never state-io's restore of `.bak.1`. */
    if (to !== paths.stateJsonPath(book.dir) || !from.includes('.tmp-') || left === 0) return undefined;
    left -= 1;
    return Object.assign(new Error('EBUSY: stamp'), { code: 'EBUSY', syscall: 'rename' });
  };
}

function expectBundleInstalled(book: Book): void {
  expect(audioNames(book)).toEqual([`${ONE}.m4a`, `${ONE}.segments.json`]);
  expect(read(book, `${ONE}.m4a`)).toBe(m4a('bundle').toString());
  expect(chapterOne(book)).toMatchObject({
    duration: '02:05',
    audioRenderedAt: BUNDLE_AT,
    audioTakeId: BUNDLE_ID,
  });
}

function expectNothingSwapped(book: Book): void {
  expect(readFileSync(join(book.dir, 'manuscript.txt'), 'utf8')).toBe('local manuscript\n');
  expect(existsSync(join(book.audio, `${ONE}.m4a`))).toBe(false);
  expect(hooks.replaceCalls).toHaveLength(0);
}

/* ---- the install ----------------------------------------------------------- */

describeForms('bundle overwrite: takes are installed by replaceTakesFromBundle (#4320)', () => {
  it('replaces both local takes whole: no part of either survives', async () => {
    const book = seedBook();
    await overwrite(book);
    expectBundleInstalled(book);
    expect(hooks.journals[0]).toMatchObject({ op: 'replace', preserved: false, keepPrevious: false });
  });

  it('keeps a local chapter the bundle does not carry', async () => {
    const book = seedBook();
    writeFileSync(join(book.audio, `${TWO}.mp3`), mp3('two'));
    await overwrite(book);
    expect(read(book, `${TWO}.mp3`)).toBe(mp3('two').toString());
  });

  it('the generic rename loop skips audio/: nothing staged is renamed onto a live name', async () => {
    const book = seedBook();
    const result = await overwrite(book, {
      ...bundleTake(),
      'audio/notes.txt': Buffer.from('not a take part'),
      [`audio/${ONE}.previous.mp3`]: mp3('bundle previous'),
      [`audio/${TWO}.segments.json`]: json(segments(BUNDLE_AT, 3)),
    });
    const fromStage = hooks.renames.filter(
      ([from, to]) => from.includes(`${sep}.staging${sep}`) && to.startsWith(`${book.audio}${sep}`),
    );
    expect(fromStage).toHaveLength(2);
    for (const [, to] of fromStage) expect(basename(to)).toContain('.next-');
    expectBundleInstalled(book);
    /* state.json, manuscript.txt and the two parts of the one take. */
    expect(result.importedFiles).toBe(4);
  });

  it('installs the takes after the rename loop, outside its state-json lock', async () => {
    const book = seedBook();
    await overwrite(book);
    expect(hooks.replaceCalls.map((c) => c.stateLockDepth)).toEqual([0]);
    expectBundleInstalled(book);
  });

  it('mints a take id for a bundle take whose segments lack one', async () => {
    const book = seedBook();
    await overwrite(book, {
      [`audio/${ONE}.mp3`]: mp3('bundle'),
      [`audio/${ONE}.segments.json`]: json(segments(BUNDLE_AT, 125)),
      [`audio/${ONE}.embeddings.json`]: json({ version: 'v', rows: [] }),
    });
    const id = (JSON.parse(read(book, `${ONE}.segments.json`)) as { takeId: string }).takeId;
    expect(take.isTakeId(id)).toBe(true);
    expect((JSON.parse(read(book, `${ONE}.embeddings.json`)) as { takeId: string }).takeId).toBe(id);
    expect(chapterOne(book).audioTakeId).toBe(id);
  });

  it('decodes an unindexed bundle take before the stamp and journals its duration first', async () => {
    const book = seedBook();
    await overwrite(book, { [`audio/${ONE}.mp3`]: mp3('bundle') });
    expect(hooks.decodes).toHaveLength(1);
    expect(hooks.decodes[0]).toContain(`${sep}.staging${sep}`);
    expect(hooks.journals[0]).toMatchObject({ phase: 'discard', newDuration: '01:05' });
    expect(chapterOne(book).duration).toBe('01:05');
    expect(chapterOne(book).audioRenderedAt).toBeUndefined();
    expect(audioNames(book)).toEqual([`${ONE}.mp3`]);
  });

  it("drops the chapter's pending review entry", async () => {
    const book = seedBook();
    await revisions.recordPending(book.dir, [{ id: 1, slug: ONE }], {
      id: 'revision:1:x',
      chapterId: 1,
      characterId: 'narrator',
      triggeredBy: 'test',
      triggeredAgo: 'just now',
      oldDuration: '',
      newDuration: '',
      confidence: 1,
      playable: true,
      hasPreviousAudio: true,
      segments: [],
      origin: 'server',
    });
    await overwrite(book);
    const file = JSON.parse(readFileSync(paths.revisionsJsonPath(book.dir), 'utf8')) as { pending: unknown[] };
    expect(file.pending).toEqual([]);
  });

  it('keeps the journal and fails the import when the entry drop fails', async () => {
    const book = seedBook();
    writeFileSync(
      paths.revisionsJsonPath(book.dir),
      json({ pending: [{ id: 'r', chapterId: 1, characterId: 'narrator' }], drift: [] }),
    );
    hooks.readFault = (path) =>
      path === paths.revisionsJsonPath(book.dir)
        ? Object.assign(new Error('EBUSY: revisions'), { code: 'EBUSY' })
        : undefined;
    await expect(overwrite(book)).rejects.toThrow('EBUSY: revisions');
    expect(journalNames(book)).toHaveLength(1);
    expect(JSON.parse(read(book, journalNames(book)[0]))).toMatchObject({ op: 'replace', phase: 'installed' });
  });

  it('parks a failed chapter: the others are installed, then the error is rethrown', async () => {
    const book = seedBook();
    hooks.moveFault = (from, to) =>
      from.includes(`${ONE}.next-`) && to === join(book.audio, `${ONE}.m4a`)
        ? Object.assign(new Error('EIO: injected install'), { code: 'EIO' })
        : undefined;
    await expect(
      overwrite(book, { ...bundleTake(), [`audio/${TWO}.mp3`]: mp3('bundle two') }),
    ).rejects.toThrow('EIO: injected install');
    /* Chapter 1 is rolled back to the local take; chapter 2 landed. */
    expect(read(book, `${ONE}.mp3`)).toBe(mp3('local').toString());
    expect(read(book, `${ONE}.previous.mp3`)).toBe(mp3('previous').toString());
    expect(read(book, `${TWO}.mp3`)).toBe(mp3('bundle two').toString());
    expect(audioNames(book).filter((n) => /\.(next|discard|take-journal)[-.]/.test(n))).toEqual([]);
  });
});

/* ---- the pre-claim replay -------------------------------------------------- */

describeForms('bundle overwrite: pending journals are replayed before the path claim (#4320)', () => {
  it('a slow replay on book A does not hold an import into book B', async () => {
    const a = seedBook();
    const b = seedBook();
    plantJournal(a);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    hooks.beforeCarried = async (handle) => {
      if ((handle as AnyBookHandle).bookDir !== a.dir) return;
      reached();
      await gate;
    };
    const first = overwrite(a);
    await atGate;
    let timer!: NodeJS.Timeout;
    const outcome = await Promise.race([
      overwrite(b).then(() => 'b imported'),
      new Promise<string>((resolve) => (timer = setTimeout(() => resolve('b held'), 8_000))),
    ]);
    clearTimeout(timer);
    release();
    await first;
    expect(outcome).toBe('b imported');
  });

  it('replays a carried commit journal without migration, then installs the bundle take', async () => {
    const book = seedBook();
    /* A second live file: migration would decode to choose between them. */
    writeFileSync(join(book.audio, `${ONE}.m4a`), m4a('stray'));
    plantJournal(book);
    let journalsAfterReplay: string[] | null = null;
    hooks.afterCarried = async () => {
      journalsAfterReplay = journalNames(book);
    };
    await overwrite(book);
    expect(journalsAfterReplay).toEqual([]);
    expect(hooks.decodes).toEqual([]);
    expectBundleInstalled(book);
  });

  it("a crash after the swap leaves no local journal to replay against the bundle's state", async () => {
    const book = seedBook();
    plantJournal(book);
    hooks.beforeReplace = async () => {
      throw new Error('injected crash');
    };
    await expect(overwrite(book)).rejects.toThrow('injected crash');
    const pending = journalNames(book);
    /* The next entry point on the slug. */
    await lock.withBookOp(book.bookId, (h) => take.reconcileSlug(h, ONE, { migrate: false }));
    expect(chapterOne(book).audioRenderedAt).toBe(BUNDLE_AT);
    expect(pending).toEqual([]);
  });

  it('refuses with take_repair_pending when a carried journal is stuck on a move step', async () => {
    const book = seedBook();
    plantMoveStuckJournal(book);
    await expect(overwrite(book)).rejects.toMatchObject({
      code: 'take_repair_pending',
      message: BOOK_SENTENCE,
    });
    expectNothingSwapped(book);
  });

  it('refuses with take_repair_pending when a journal of an uncarried chapter is stuck on a move step', async () => {
    const book = seedBook();
    plantMoveStuckJournal(book);
    await expect(overwrite(book, { [`audio/${TWO}.mp3`]: mp3('two') })).rejects.toMatchObject({
      code: 'take_repair_pending',
      message: BOOK_SENTENCE,
    });
    expectNothingSwapped(book);
  });

  it('refuses with the curated sentence when a carried journal cannot be read', async () => {
    const book = seedBook();
    plantJournal(book);
    hooks.readFault = (path) =>
      path.includes('.take-journal.')
        ? Object.assign(new Error(`EBUSY: ${path}`), { code: 'EBUSY', syscall: 'open' })
        : undefined;
    await expect(overwrite(book)).rejects.toMatchObject({ message: fileLock.FS_FAILURE_REQUEST_ERROR });
    expectNothingSwapped(book);
  });

  it('refuses with the curated sentence when an uncarried journal is stuck on its stamp', async () => {
    const book = seedBook();
    plantJournal(book);
    failStamps(book, 99);
    await expect(overwrite(book, { [`audio/${TWO}.mp3`]: mp3('two') })).rejects.toMatchObject({
      message: fileLock.FS_FAILURE_REQUEST_ERROR,
    });
    expectNothingSwapped(book);
  });

  it('supersedes a carried commit journal stuck on its stamp with the replace journal', async () => {
    const book = seedBook();
    plantJournal(book);
    /* The pre-claim replay's stamp and the one before the replace journal. Armed
       at the replay, past the lock resolve's own state.json backfill. */
    hooks.beforeCarried = async () => failStamps(book, 2);
    await overwrite(book);
    expectBundleInstalled(book);
    expect(hooks.journals[0]).toMatchObject({ op: 'replace', supersedes: [{ jid: JID }] });
  });

  it("supersedes an earlier import's replace journal stuck at installed", async () => {
    const book = seedBook();
    failStamps(book, 99);
    await expect(overwrite(book)).rejects.toThrow('EBUSY: stamp');
    const [stuck] = journalNames(book);
    const first = JSON.parse(read(book, stuck)) as TakeJournal;
    expect(first).toMatchObject({ op: 'replace', phase: 'installed' });
    hooks.journals.length = 0;
    hooks.moveFault = null;
    hooks.beforeCarried = async () => failStamps(book, 2);
    await overwrite(book);
    expectBundleInstalled(book);
    expect(hooks.journals[0]).toMatchObject({ op: 'replace', supersedes: [{ jid: first.jid }] });
  });

  it('a BundleConflictError after the pre-claim replay leaves nothing pending', async () => {
    const book = seedBook();
    plantJournal(book);
    hooks.afterCarried = async () => {
      writeFileSync(paths.stateJsonPath(book.dir), json({ ...book.state, bookId: 'someone__else__now' }));
    };
    await expect(overwrite(book)).rejects.toBeInstanceOf(importer.BundleConflictError);
    expect(journalNames(book)).toEqual([]);
    expectNothingSwapped(book);
  });
});

/* ---- a carried drop journal (E14) ------------------------------------------ */

describeForms('bundle overwrite: a carried drop journal (E14, #4324)', () => {
  /** Fail every `state.json` write that would exclude chapter 1: the drop's own
      write, and no write of the bundle's state or of its take's stamp. */
  function failExcludeWrites(book: Book): void {
    hooks.moveFault = (from, to) => {
      if (to !== paths.stateJsonPath(book.dir) || !from.includes('.tmp-')) return undefined;
      const next = JSON.parse(readFileSync(from, 'utf8')) as { chapters: Array<{ excluded?: boolean }> };
      return next.chapters[0].excluded
        ? Object.assign(new Error('EBUSY: exclude'), { code: 'EBUSY', syscall: 'rename' })
        : undefined;
    };
  }

  const heldAt = (marker: string) => (path: string) =>
    path.includes(marker)
      ? Object.assign(new Error('EISDIR: held'), { code: 'EISDIR', syscall: 'unlink' })
      : undefined;

  /** A real `dropAllTakes` of chapter 1 whose `state.json` write fails and whose
      discards cannot be unlinked: its journal stays at `installed`. Both faults
      are left armed. */
  async function stuckDrop(book: Book): Promise<{ jid: string; discards: string[] }> {
    failExcludeWrites(book);
    hooks.unlinkFault = heldAt('.discard-');
    await expect(lock.withBookOp(book.bookId, (h) => take.dropAllTakes(h, ONE, 1))).rejects.toThrow(
      'EBUSY: exclude',
    );
    const [name] = journalNames(book);
    const journal = JSON.parse(read(book, name)) as { op: string; phase: string; jid: string };
    expect(journal).toMatchObject({ op: 'drop', phase: 'installed' });
    const discards = audioNames(book).filter((n) => n.includes(`.discard-${journal.jid}.`));
    expect(discards.length).toBeGreaterThan(0);
    hooks.journals.length = 0;
    return { jid: journal.jid, discards };
  }

  const pendingFile = () =>
    json({ pending: [{ id: 'r', chapterId: 1, characterId: 'narrator', origin: 'server' }], drift: [] });
  const pendingOf = (book: Book) =>
    (JSON.parse(readFileSync(paths.revisionsJsonPath(book.dir), 'utf8')) as { pending: unknown[] }).pending;
  const takeFiles = (book: Book) => audioNames(book).filter((n) => n !== '.orphaned');

  it.each([
    ['both takes', false],
    ['an only copy', true],
  ])(
    'supersedes a drop journal stuck on its state write (%s): the bundle decides excluded',
    async (_label, onlyCopy) => {
      const book = seedBook();
      /* The live sidecars stay: they are what an only-copy drop discards. */
      if (onlyCopy) rmSync(join(book.audio, `${ONE}.mp3`));
      const { jid, discards } = await stuckDrop(book);
      writeFileSync(paths.revisionsJsonPath(book.dir), pendingFile());
      /* The discards stay held through the pre-claim replay only. */
      hooks.afterCarried = async () => {
        hooks.unlinkFault = null;
      };

      await overwrite(book);

      expect(hooks.journals[0]).toMatchObject({ op: 'replace', supersedes: [{ jid, dropEntry: true }] });
      expect((hooks.journals[0].supersedes as Array<{ discards: string[] }>)[0].discards.sort()).toEqual(
        discards,
      );
      expect(takeFiles(book)).toEqual([`${ONE}.m4a`, `${ONE}.segments.json`]);
      expect(chapterOne(book).excluded).toBeUndefined();
      expect(chapterOne(book)).toMatchObject({ duration: '02:05', audioTakeId: BUNDLE_ID });
      expect(pendingOf(book)).toEqual([]);
      if (onlyCopy) {
        const [folder] = readdirSync(join(book.audio, '.orphaned'));
        expect(folder).toContain(jid);
        expect(readdirSync(join(book.audio, '.orphaned', folder))).toContain(`${ONE}.previous.mp3`);
      }
    },
  );

  it('does not replay the superseded drop after the swap, when its write would now succeed', async () => {
    const book = seedBook();
    await stuckDrop(book);
    hooks.afterCarried = async () => {
      hooks.unlinkFault = null;
      hooks.moveFault = null;
    };
    await overwrite(book);
    expect(chapterOne(book).excluded).toBeUndefined();
    expectBundleInstalled(book);
  });

  /** A drop stopped mid-`discard`: the live audio has moved, nothing else has. */
  function plantMidDiscardDrop(book: Book): void {
    const bytes = readFileSync(join(book.audio, `${ONE}.mp3`));
    writeFileSync(join(book.audio, `${ONE}.discard-${JID}.live.mp3`), bytes);
    rmSync(join(book.audio, `${ONE}.mp3`));
    writeFileSync(
      join(book.audio, `${ONE}.take-journal.${JID}.json`),
      json({
        op: 'drop',
        jid: JID,
        phase: 'discard',
        chapter: { id: 1, slug: ONE },
        eventFolder: `2026-01-01-${JID}`,
        onlyCopy: false,
        parts: { live: [{ part: 'audio', ext: 'mp3', size: bytes.length }], previous: [] },
        lost: [],
      }),
    );
  }

  it('rolls a carried drop journal before installed back, then imports over the restored takes', async () => {
    const book = seedBook();
    plantMidDiscardDrop(book);
    let replayed: { journals: string[]; live: string } | null = null;
    hooks.afterCarried = async () => {
      replayed = { journals: journalNames(book), live: read(book, `${ONE}.mp3`) };
    };
    await overwrite(book);
    expect(replayed).toEqual({ journals: [], live: mp3('local').toString() });
    expect(chapterOne(book).excluded).toBeUndefined();
    expectBundleInstalled(book);
  });

  it('rolls back, and does not supersede, a drop journal before installed that the replace finds', async () => {
    const book = seedBook();
    hooks.beforeReplace = async () => plantMidDiscardDrop(book);
    await overwrite(book);
    expect(hooks.journals.find((j) => j.op === 'replace')).toMatchObject({ supersedes: [] });
    expectBundleInstalled(book);
  });

  it('never supersedes a drop journal before installed: a rollback that cannot unlink it refuses', async () => {
    const book = seedBook();
    plantMidDiscardDrop(book);
    hooks.unlinkFault = heldAt('.take-journal.');
    await expect(overwrite(book)).rejects.toMatchObject({ name: 'BookTakesError' });
    expectNothingSwapped(book);
  });

  it('still refuses a carried Accept journal stuck on its record, and swaps nothing', async () => {
    const book = seedBook();
    writeFileSync(paths.revisionsJsonPath(book.dir), pendingFile());
    writeFileSync(
      join(book.audio, `${ONE}.take-journal.${JID}.json`),
      json({
        op: 'accept',
        jid: JID,
        phase: 'installed',
        chapter: { id: 1, slug: ONE },
        liveTakeId: LOCAL_ID,
        prevTakeId: PREV_ID,
        parts: { previous: [] },
        revisionId: 'r',
        selection: {},
        lost: [],
      }),
    );
    hooks.readFault = (path) =>
      path === paths.revisionsJsonPath(book.dir)
        ? Object.assign(new Error('EBUSY: revisions'), { code: 'EBUSY', syscall: 'open' })
        : undefined;
    await expect(overwrite(book)).rejects.toMatchObject({
      name: 'BookTakesError',
      message: fileLock.FS_FAILURE_REQUEST_ERROR,
    });
    expect(journalNames(book)).toHaveLength(1);
    expectNothingSwapped(book);
  });
});

/* ---- a target with no bookId ----------------------------------------------- */

describeForms('bundle overwrite of a target with no bookId (R5-7, R6-6)', () => {
  const respell = (dir: string) => {
    const folds = process.platform === 'win32' || process.platform === 'darwin';
    return `${(folds ? dir.toUpperCase() : dir).split(sep).join(`${sep}${sep}`)}${sep}`;
  };

  it('installs through an unaddressed handle, keyed on the directory, and fences the minted id', async () => {
    const book = seedBook({ addressed: false });
    const seen: { kind?: string; busy?: unknown; respelt?: boolean } = {};
    hooks.beforeReplace = async (h) => {
      seen.kind = (h as { kind?: string }).kind;
      const minted = readState(book).bookId!;
      seen.busy = await lock
        .withBookOp(minted, (handle) => take.reconcileSlug(handle, ONE), { hintDir: respell(book.dir) })
        .then(
          () => 'ran',
          (err: unknown) => err,
        );
      seen.respelt = dirKey.isUnaddressedDir(respell(book.dir));
      hooks.bookLockKeys.length = 0;
    };
    await overwrite(book);
    expect(seen.kind).toBe('unaddressed');
    expect(seen.busy).toBeInstanceOf(lock.BookBusyError);
    expect(seen.respelt).toBe(true);
    /* The stamp and the journal unlink both take `book` on the directory key,
       though the swap gave the book an id. */
    const canonical = dirKey.canonicalDirKey(book.dir);
    expect(hooks.bookLockKeys.filter((k) => k === canonical)).toHaveLength(2);
    expect(hooks.bookLockKeys[0]).toBe(canonical);
    expectBundleInstalled(book);
    expect(dirKey.isUnaddressedDir(book.dir)).toBe(false);
  });

  it('replays under the handle before the claim', async () => {
    const book = seedBook({ addressed: false });
    plantJournal(book);
    let kind: string | undefined;
    hooks.beforeCarried = async (h) => {
      kind = (h as { kind?: string }).kind;
    };
    await overwrite(book);
    expect(kind).toBe('unaddressed');
    expectBundleInstalled(book);
  });

  it('refuses a second holder of the folder with book_busy', async () => {
    const book = seedBook({ addressed: false });
    await lock.withBookOpAtDir(book.dir, async () => {
      await expect(overwrite(book)).rejects.toBeInstanceOf(lock.BookBusyError);
    });
    expectNothingSwapped(book);
  });

  it('an overwrite that throws mid-way leaves the unaddressed set empty', async () => {
    const book = seedBook({ addressed: false });
    hooks.renameFault = (_from, to) =>
      to === join(book.dir, 'manuscript.txt')
        ? Object.assign(new Error('EBUSY: manuscript'), { code: 'EBUSY' })
        : undefined;
    await expect(overwrite(book)).rejects.toThrow('EBUSY: manuscript');
    expect(dirKey.isUnaddressedDir(book.dir)).toBe(false);
  });

  it('does not match an NFD spelling against an NFC one (R7-11, out of scope by design)', () => {
    const nfc = join(workspaceRoot, 'Café');
    const nfd = join(workspaceRoot, 'Café');
    expect(dirKey.registerUnaddressedDir(nfc)).toBe(true);
    try {
      expect(dirKey.isUnaddressedDir(nfd)).toBe(false);
    } finally {
      dirKey.releaseUnaddressedDir(nfc);
    }
  });
});
