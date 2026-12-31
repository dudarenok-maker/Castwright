/* #4227 -- the restructure route journals the edits rewrite before writing
 * state.json and clears the journal once manuscript-edits.json has landed.
 * Harness mirrors chapters-restructure.manuscript-hints.test.ts. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  cpSync,
} from 'node:fs';
import { mkdtemp, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { fromBuffer as yauzlFromBuffer } from 'yauzl';

const spy = vi.hoisted(() => ({
  log: [] as string[],
  editsFail: false,
  journalFail: false,
  journalUnlinkFail: false,
  editsHidden: false,
  journalLocked: false,
  /* The next N reads of the journal miss it. */
  journalMisses: 0,
  /* Every rename onto state.json fails, the restore of it included. */
  stateRenameFail: false,
  /* state.json answers ENOENT to reads and stats. */
  stateHidden: false,
  /* ... from the next time the state-json lock is taken. */
  hideStateUnderLock: false,
  /* state.json is hidden for as long as one `backupBook` call runs. */
  hideStateForBackup: false,
  /* Called just after each write a stopped process could end on (#6929). */
  moment: null as null | ((name: string) => void),
  /* The next N renames that would put the matching copy in place fail. */
  copyRenameFails: 0,
  /* The options of each rename of the matching copy, one entry per try. */
  copyTries: [] as Array<{ retry?: boolean } | undefined>,
  /* Every read of state.json fails EBUSY, as beside a scanner's lock (#6928). */
  stateLocked: false,
  /* The next `readCurrentStateJson` call misses state.json this many times. */
  missCurrentLooks: 0,
  stateReadMisses: 0,
}));
vi.mock('../workspace/auto-backup.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/auto-backup.js')>();
  return {
    ...real,
    backupBook: (async (...args) => {
      if (!spy.hideStateForBackup) return real.backupBook(...args);
      spy.stateHidden = true;
      try {
        return await real.backupBook(...args);
      } finally {
        spy.stateHidden = false;
      }
    }) as typeof real.backupBook,
  };
});
/* #3506 pass 2 -- an unlink of the journal that fails (EBUSY), as on a Windows box
   with the file held open, so the route's best-effort clear leaves it behind. */
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const hidden = (path: unknown): void => {
    if (spy.stateHidden && String(path).endsWith('state.json')) {
      throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    }
  };
  return {
    ...real,
    stat: (async (...args: Parameters<typeof real.stat>) => {
      hidden(args[0]);
      return real.stat(...args);
    }) as typeof real.stat,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      hidden(args[0]);
      if (spy.stateLocked && String(args[0]).endsWith('state.json')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      if (spy.stateReadMisses && String(args[0]).endsWith('state.json')) {
        spy.stateReadMisses--;
        throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
      }
      if (spy.editsHidden && String(args[0]).endsWith('manuscript-edits.json')) {
        throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
      }
      if (spy.journalMisses && String(args[0]).endsWith('restructure-edits-journal.json')) {
        spy.journalMisses--;
        throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
      }
      if (spy.journalLocked && String(args[0]).endsWith('restructure-edits-journal.json')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
    unlink: vi.fn(async (...args: Parameters<typeof real.unlink>) => {
      if (spy.journalUnlinkFail && String(args[0]).endsWith('restructure-edits-journal.json')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      await real.unlink(...args);
      if (String(args[0]).endsWith('restructure-edits-journal.json')) spy.moment?.('journal cleared');
    }),
  };
});
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...real,
    renameWithRetry: (async (...args: Parameters<typeof real.renameWithRetry>) => {
      if (spy.stateRenameFail && String(args[1]).endsWith('state.json')) {
        throw Object.assign(new Error('mock EPERM'), { code: 'EPERM' });
      }
      const isCopy = /state\.json\.bak\.1\.tmp-[^\\/]*$/.test(String(args[0]));
      if (isCopy) spy.copyTries.push(args[2]);
      if (isCopy && spy.copyRenameFails) {
        spy.copyRenameFails--;
        throw Object.assign(new Error('mock EPERM'), { code: 'EPERM' });
      }
      await real.renameWithRetry(...args);
      if (isCopy) spy.moment?.('copy written');
    }) as typeof real.renameWithRetry,
  };
});
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return {
    ...real,
    withStateJsonLock: ((path, fn) =>
      real.withStateJsonLock(path, () => {
        if (spy.hideStateUnderLock) spy.stateHidden = true;
        return fn();
      })) as typeof real.withStateJsonLock,
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: vi.fn(async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      const path = String(args[0]);
      spy.log.push(path);
      if (spy.editsFail && path.endsWith('manuscript-edits.json')) throw new Error('edits write boom');
      if (spy.journalFail && path.endsWith('restructure-edits-journal.json')) {
        throw new Error('journal write boom');
      }
      await real.writeJsonAtomic(...args);
      if (path.endsWith('manuscript-edits.json')) spy.moment?.('sentences written');
    }),
  };
});
vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  return {
    ...real,
    writeStateJsonAtomic: vi.fn(async (...args: Parameters<typeof real.writeStateJsonAtomic>) => {
      spy.log.push('STATE');
      await real.writeStateJsonAtomic(...args);
      spy.moment?.('state written');
    }),
    readCurrentStateJson: ((path) => {
      spy.stateReadMisses = spy.missCurrentLooks;
      spy.missCurrentLooks = 0;
      return real.readCurrentStateJson(path);
    }) as typeof real.readCurrentStateJson,
  };
});

let CACHE_DIR: string;

const AUTHOR = 'Edits Journal Test';
const SERIES = 'Standalones';
const TITLE = 'Edits Journal Test Book';
const MANUSCRIPT_ID = 'm_edits_journal_test';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let cachePath: string;

const MANUSCRIPT_BODY =
  '# Chapter One\n\nAlpha first.\nAlpha second.\n\n# Chapter Two\n\nBeta first.\nBeta second.\n\n# Chapter Three\n\nGamma first.\nGamma second.\n';

const editsPath = (): string => join(bookDir, '.audiobook', 'manuscript-edits.json');
const statePath = (): string => join(bookDir, '.audiobook', 'state.json');
const journalPath = (): string => join(bookDir, '.audiobook', 'restructure-edits-journal.json');

function seedState(): void {
  writeFileSync(
    statePath(),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      editEpoch: 'epoch-4227',
      chapters: [
        { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        { id: 3, title: 'Chapter Three', slug: '03-chapter-three' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
}

function seedManuscriptEdits(): void {
  writeFileSync(
    editsPath(),
    JSON.stringify({
      sentences: [
        { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
        { id: 2, chapterId: 1, characterId: 'narr', text: 'Alpha second.' },
        { id: 1, chapterId: 2, characterId: 'narr', text: 'Beta first.' },
        { id: 2, chapterId: 2, characterId: 'sam', text: 'Beta second.' },
        { id: 1, chapterId: 3, characterId: 'narr', text: 'Gamma first.' },
        { id: 2, chapterId: 3, characterId: 'narr', text: 'Gamma second.' },
      ],
    }),
  );
}

type Sentence = { id: number; chapterId: number; characterId: string; text: string };
const readEdits = (): { sentences: Sentence[] } =>
  JSON.parse(readFileSync(editsPath(), 'utf8')) as { sentences: Sentence[] };
const readState = (): { chapters: Array<{ id: number; uuid: string }> } =>
  JSON.parse(readFileSync(statePath(), 'utf8')) as { chapters: Array<{ id: number; uuid: string }> };

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-edits-journal-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  CACHE_DIR = (await import('../workspace/paths.js')).analysisCacheDir();
  mkdirSync(CACHE_DIR, { recursive: true });
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  cachePath = join(CACHE_DIR, `${MANUSCRIPT_ID}.json`);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
  app.use('/api/books', (await import('./backup.js')).backupRouter);
  app.use('/api/books', (await import('./exports-portable.js')).portableExportRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (cachePath && existsSync(cachePath)) rmSync(cachePath, { force: true });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  spy.log.length = 0;
  spy.editsFail = false;
  spy.journalFail = false;
  spy.journalUnlinkFail = false;
  spy.editsHidden = false;
  spy.journalLocked = false;
  spy.journalMisses = 0;
  spy.stateRenameFail = false;
  spy.stateHidden = false;
  spy.hideStateUnderLock = false;
  spy.hideStateForBackup = false;
  spy.moment = null;
  spy.copyRenameFails = 0;
  spy.copyTries.length = 0;
  spy.stateLocked = false;
  spy.missCurrentLooks = 0;
  spy.stateReadMisses = 0;
  for (const name of readdirSync(join(bookDir, '.audiobook'))) {
    if (name.startsWith('state.json.')) rmSync(join(bookDir, '.audiobook', name), { force: true });
  }
  seedState();
  seedManuscriptEdits();
  rmSync(journalPath(), { force: true });
  rmSync(join(bookDir, '.audiobook', 'manuscript-hints.json'), { force: true });
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
});

afterEach(() => {
  spy.editsFail = false;
  spy.journalFail = false;
  spy.journalUnlinkFail = false;
});

const merge12 = () =>
  request(app).post(`/api/books/${bookId}/chapters/merge`).send({ chapterIds: [1, 2] });

describe('a chapter change over a pending journal it cannot finish (#6856)', () => {
  /* Red when: the change goes on over a kept journal, or a locked one is discarded. */
  it.each([
    ['merge', 'editsHidden', { chapterIds: [1, 2] }],
    ['reorder', 'editsHidden', { order: [2, 1] }],
    ['exclude', 'editsHidden', { chapterIds: [1], excluded: true }],
    ['merge', 'journalLocked', { chapterIds: [1, 2] }],
    ['reorder', 'journalLocked', { order: [2, 1] }],
    ['exclude', 'journalLocked', { chapterIds: [1], excluded: true }],
  ] as const)('%s (%s) answers 409 and changes no file, then goes through', async (op, fault, body) => {
    spy.editsFail = true;
    expect((await merge12()).status).toBe(500);
    spy.editsFail = false;
    const files = () => [statePath(), editsPath(), journalPath()].map((p) => readFileSync(p, 'utf8'));
    const before = files();
    const post = () => request(app).post(`/api/books/${bookId}/chapters/${op}`).send(body);

    spy[fault] = true;
    const refused = await post();
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      error: "This book's last chapter change could not be finished. Try again in a moment.",
      code: 'restructure_pending',
    });
    spy[fault] = false;
    expect(files()).toEqual(before);

    expect((await post()).status).toBe(200);
    expect(existsSync(journalPath())).toBe(false);
    const ids = new Set(readState().chapters.map((c) => c.id));
    expect(readEdits().sentences).toHaveLength(6);
    for (const s of readEdits().sentences) expect(ids.has(s.chapterId)).toBe(true);
  });
});

describe('restructure journals the edits rewrite (#4227)', () => {
  /* Red when: the clearRestructureEditsJournal call is deleted from the route. */
  it('W1 a clean restructure leaves no journal', async () => {
    const res = await merge12();
    expect(res.status).toBe(200);
    expect(existsSync(journalPath())).toBe(false);
    expect(readEdits().sentences.some((s) => s.chapterId === 3)).toBe(false);
  });

  /* Red when: the journal write moves to after writeStateJsonAtomic, or the
     edits write moves before the state write. */
  it('W2 the journal is written before state.json, and state.json before the edits', async () => {
    const res = await merge12();
    expect(res.status).toBe(200);
    const j = spy.log.findIndex((p) => p.endsWith('restructure-edits-journal.json'));
    const s = spy.log.indexOf('STATE');
    const e = spy.log.findIndex((p) => p.endsWith('manuscript-edits.json'));
    expect(j).toBeGreaterThanOrEqual(0);
    expect(s).toBeGreaterThan(j);
    expect(e).toBeGreaterThan(s);
  });

  /* Red when: the journal is not written, is written from the OLD chapter list,
     or carries a remap/sha that does not match the edits on disk. */
  it('W3 a failing edits write leaves a journal that re-keys the old edits', async () => {
    const editsBefore = readFileSync(editsPath());
    spy.editsFail = true;
    const res = await merge12();
    expect(res.status).toBe(500);

    const state = readState();
    expect(state.chapters).toHaveLength(2);
    expect(readFileSync(editsPath()).equals(editsBefore)).toBe(true);
    expect(readEdits().sentences.some((s) => s.chapterId === 3)).toBe(true);

    expect(existsSync(journalPath())).toBe(true);
    const journal = JSON.parse(readFileSync(journalPath(), 'utf8')) as {
      editsSha256: string;
      chapters: Array<{ id: number; uuid: string }>;
      remap: import('../workspace/restructure.js').SentenceRemap[];
    };
    expect(journal.chapters).toEqual(state.chapters.map((c) => ({ id: c.id, uuid: c.uuid })));
    expect(journal.editsSha256).toBe(createHash('sha256').update(editsBefore).digest('hex'));

    const { applySentenceRemap } = await import('../workspace/restructure.js');
    const rebuilt = applySentenceRemap(readEdits().sentences, journal.remap);
    expect(rebuilt.some((s) => s.chapterId === 3)).toBe(false);
    const gamma = rebuilt.filter((s) => s.text.startsWith('Gamma'));
    expect(gamma.map((s) => [s.chapterId, s.id])).toEqual([
      [2, 1],
      [2, 2],
    ]);
  });

  /* Red when: the journal is written without the editsRead.kind === 'ok' guard. */
  it('W4 no edits file means no journal', async () => {
    rmSync(editsPath(), { force: true });
    /* An unconfirmed book: a confirmed one without the file is refused (#6912). */
    writeFileSync(statePath(), JSON.stringify({ ...JSON.parse(readFileSync(statePath(), 'utf8')), castConfirmed: false }));
    const res = await merge12();
    expect(res.status).toBe(200);
    expect(spy.log.some((p) => p.endsWith('restructure-edits-journal.json'))).toBe(false);
    expect(existsSync(journalPath())).toBe(false);
  });

  /* Red when: the state.json write is allowed to run before the journal write
     settles, so a journal failure no longer leaves state.json untouched. */
  it('W5 a failing journal write changes nothing', async () => {
    const editsBefore = readFileSync(editsPath());
    spy.journalFail = true;
    const res = await merge12();
    expect(res.status).toBe(500);
    expect(readState().chapters).toHaveLength(3);
    expect(readFileSync(editsPath()).equals(editsBefore)).toBe(true);
  });
});

const rename1 = () =>
  request(app).post(`/api/books/${bookId}/chapters/1/rename`).send({ title: 'Opening' });

/* Parks the edits write: the merge answers 500 with state.json on the new chapter
   list, the journal on disk and the edits still keyed to the OLD chapters. Then
   clears the failure flag and drops the in-memory record, as a restart would. */
async function parkThenRestart(): Promise<void> {
  spy.editsFail = true;
  const res = await merge12();
  expect(res.status).toBe(500);
  expect(existsSync(journalPath())).toBe(true);
  expect(readEdits().sentences.some((s) => s.chapterId === 3)).toBe(true);
  spy.editsFail = false;
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
}

describe('the next restructure replays an interrupted edits journal (#4227)', () => {
  /* Red when: the replayRestructureEditsJournal call is deleted from
     applyRestructureClaimed (chapterId === 3 survives), or moved after
     judgeParsePairing (the sha backstop answers 409 / edits stay old-keyed). */
  it('P1 a parked edits write, then replay -> edits keyed to the new chapters', async () => {
    await parkThenRestart();

    const res = await rename1();
    expect(res.status).toBe(200);

    const sentences = readEdits().sentences;
    expect([...new Set(sentences.map((s) => s.chapterId))].sort()).toEqual([1, 2]);
    expect(sentences.some((s) => s.chapterId === 3)).toBe(false);
    const ch1 = sentences.filter((s) => s.chapterId === 1);
    expect(ch1.map((s) => [s.id, s.text])).toEqual([
      [1, 'Alpha first.'],
      [2, 'Alpha second.'],
      [3, 'Beta first.'],
      [4, 'Beta second.'],
    ]);
    expect(ch1[3].characterId).toBe('sam');
    expect(ch1.slice(0, 3).every((s) => s.characterId === 'narr')).toBe(true);
    const ch2 = sentences.filter((s) => s.chapterId === 2);
    expect(ch2.map((s) => [s.id, s.text])).toEqual([
      [1, 'Gamma first.'],
      [2, 'Gamma second.'],
    ]);
    expect(existsSync(journalPath())).toBe(false);
  });

  /* Red when: the sha guard (editsSha256 compare) is deleted from the replay, so a
     journal is applied to edits it was not computed from. */
  it('P2 a stale journal is discarded, not applied', async () => {
    await parkThenRestart();
    const edited = readEdits();
    edited.sentences[0].text = 'Alpha first, edited by a client save.';
    writeFileSync(editsPath(), JSON.stringify(edited));
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(MANUSCRIPT_ID);

    await rename1();

    expect(existsSync(journalPath())).toBe(false);
    /* The rename's own restructure rewrites the file pretty-printed, so compare the
       parsed content: the client's edit survives and nothing was re-keyed. */
    expect(readEdits()).toEqual(edited);
    expect(readEdits().sentences.some((s) => s.chapterId === 3)).toBe(true);
  });

  /* Red when: the replay call breaks the no-journal path (throws, or rewrites
     edits it has no journal for). */
  it('P3 a clean book is unaffected', async () => {
    const editsBefore = readEdits();
    const res = await rename1();
    expect(res.status).toBe(200);
    expect(existsSync(journalPath())).toBe(false);
    expect(readEdits()).toEqual(editsBefore);
  });
});

describe('the replay precedes the parse-fallback pairing check (#4227)', () => {
  /* Red when: the replay call moves after judgeParsePairing. That check reads the
     OLD-keyed edits first, so the pairing judges against stale evidence (and the
     closure's sha backstop sees the replay's rewrite) and the rename no longer
     answers 200 with the edits re-keyed. Needs a parse-fallback record (no hints
     file), which P1's persisted-hints record never reaches. */
  it('P4 a parse-fallback record pairs against the replayed edits', async () => {
    await parkThenRestart();
    writeFileSync(
      join(bookDir, 'manuscript.md'),
      '# Chapter One\n\nAlpha first.\nAlpha second.\nBeta first.\nBeta second.\n\n# Chapter Three\n\nGamma first.\nGamma second.\n',
    );
    rmSync(join(bookDir, '.audiobook', 'manuscript-hints.json'), { force: true });

    const res = await rename1();
    expect(res.status).toBe(200);
    expect(readEdits().sentences.some((s) => s.chapterId === 3)).toBe(false);
    expect(existsSync(journalPath())).toBe(false);
  });
});

/* #4227 pass 1 -- the replay re-keys manuscript-edits.json behind an open client, and
   a client that then applies this response's remap to its OLD-keyed copy drops lines.
   The response therefore names the manuscript slice token of the edits this request
   read (after its own replay, before its own rewrite); a client whose learned token
   differs knows the edits moved under it and adopts the re-read instead of remapping. */
const exclude2 = () =>
  request(app).post(`/api/books/${bookId}/chapters/exclude`).send({ chapterIds: [2], excluded: true });

/* What a client learns at book open: GET /state's `sliceRevisions.manuscript`. */
async function clientToken(): Promise<Record<string, string>> {
  const res = await request(app).get(`/api/books/${bookId}/state`);
  expect(res.status).toBe(200);
  return (res.body as { sliceRevisions: { manuscript: Record<string, string> } }).sliceRevisions.manuscript;
}

describe('the response names the edits revision it read, so a stale client can adopt (#4227)', () => {
  /* Red when: editsRevisionBefore is not returned, or is computed from anything but
     the manuscript slice of the file the request read. */
  it('R1 nothing moved: the response token equals the client token, so the client remaps', async () => {
    const learned = await clientToken();
    const res = await merge12();
    expect(res.status).toBe(200);
    expect(res.body.editsRevisionBefore).toEqual(learned);
  });

  /* Red when: the token is read before the replay instead of after it, or the replay
     is skipped. Trigger 1: the replay runs inside this very request. The expected token
     is what a sweep of the same parked book leaves on disk (same content, same salt):
     the sweep runs first, then the parked files are put back for the request. */
  it('R2 replay inside the request: the token is the re-keyed file, not the one the client holds', async () => {
    const learned = await clientToken();
    await parkThenRestart();
    const parkedEdits = readFileSync(editsPath());
    const parkedJournal = readFileSync(journalPath());
    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);
    const rekeyed = await clientToken();
    writeFileSync(editsPath(), parkedEdits);
    writeFileSync(journalPath(), parkedJournal);

    const res = await exclude2();
    expect(res.status).toBe(200);
    expect(res.body.editsRevisionBefore).toEqual(rekeyed);
    expect(res.body.editsRevisionBefore).not.toEqual(learned);
  });
});

describe('boot-sweep replay, stale client (#4227)', () => {
  /* Red when: the token reflects only "this request replayed". The sweep re-keyed the
     file before the request arrived, so the request itself replays nothing; the token
     still differs from the one the client learned. */
  it('R3 the sweep replayed before the request: the token equals the post-sweep file and differs from the client', async () => {
    const learned = await clientToken();
    await parkThenRestart();
    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    const sweep = await replayAllRestructureEditsJournals();
    expect(sweep.replayed).toEqual([bookId]);
    const afterSweep = await clientToken();
    expect(afterSweep).not.toEqual(learned);

    const res = await exclude2();
    expect(res.status).toBe(200);
    expect(res.body.editsRevisionBefore).toEqual(afterSweep);
    expect(res.body.editsRevisionBefore).not.toEqual(learned);
  });
});

/* #3506 -- the replay rebuilds the analysis cache with the route's chapter-key
   remap, carried in the journal: an interrupted merge's records follow the new
   ids, and the merged chapter is reset, exactly as an uninterrupted merge leaves
   them. */
describe('the replay remaps the analysis cache records (#3506)', () => {
  const cast = (id: string) => [{ id, name: id, role: 'minor', color: '#abc' }];
  const failure = {
    code: 'analyzer-timeout',
    message: 'Chapter three failed.',
    remediation: 'Retry.',
    phase: 'cast' as const,
  };

  async function seedCache(): Promise<void> {
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    const take = (chapterId: number) =>
      readEdits().sentences.filter((s) => s.chapterId === chapterId);
    await saveAnalysisCache(MANUSCRIPT_ID, {
      version: 2,
      confirmReached: true,
      stage1: { characters: cast('narr'), chapters: [] },
      chapterCast: { 1: cast('a'), 2: cast('b'), 3: cast('c') },
      failedChapterIds: [3],
      failedChapterErrors: { '3': failure },
      pendingAttributionChapterIds: [3],
      chapters: { 1: take(1), 2: take(2), 3: take(3) },
    } as never);
  }

  /* Red when: the replay rebuilds the cache without the journal's remap, or the
     route stops writing `cacheRemap` into the journal. */
  it('J1 an interrupted merge, then replay: records follow the new ids and the merged chapter is reset', async () => {
    await seedCache();
    await parkThenRestart();
    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    /* The interrupted merge never reached the cache. */
    expect(Object.keys((await loadAnalysisCache(MANUSCRIPT_ID)).chapterCast ?? {})).toEqual(['1', '2', '3']);

    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);

    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    /* Old 3 is new 2; the merged chapter 1 lost its cast and joined P. */
    expect(after.chapterCast).toEqual({ 2: cast('c') });
    expect(after.failedChapterIds).toEqual([2]);
    expect(after.failedChapterErrors).toEqual({ '2': failure });
    expect(after.pendingAttributionChapterIds).toEqual([1, 2]);
    expect(after.restructureResetChapterIds).toEqual([1]);
    expect(Object.keys(after.chapters).sort()).toEqual(['1', '2']);
  });

  /* Red when: a journal written before `cacheRemap` existed is refused or
     remapped with a guess, instead of replayed as before. */
  it('J2 a journal without cacheRemap replays as before: records keep their ids', async () => {
    await seedCache();
    await parkThenRestart();
    const journal = JSON.parse(readFileSync(journalPath(), 'utf8')) as Record<string, unknown>;
    expect(journal.cacheRemap).toBeDefined();
    delete journal.cacheRemap;
    writeFileSync(journalPath(), JSON.stringify(journal));

    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);

    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(Object.keys(after.chapterCast ?? {})).toEqual(['1', '2', '3']);
    expect(after.pendingAttributionChapterIds).toEqual([3]);
    expect(Object.keys(after.chapters).sort()).toEqual(['1', '2']);
  });

  /* #3506 pass 2 -- the route's clear of the journal fails (EBUSY) after the route
     has already remapped the cache. When the edits come out byte-identical (no
     sentences, or sentences only in chapters whose id is unchanged), the sha guard
     still matches, so the replay runs; it must not remap the cache a second time. */
  async function seedEdits(sentences: Sentence[]): Promise<void> {
    /* The bytes writeJsonAtomic writes, so a rewrite that changes nothing keeps the sha. */
    writeFileSync(editsPath(), JSON.stringify({ sentences }, null, 2));
  }
  async function seedCastCache(): Promise<void> {
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(MANUSCRIPT_ID, {
      version: 2,
      chapterCast: { 1: cast('a'), 2: cast('b') },
      failedChapterIds: [3],
      failedChapterErrors: { '3': failure },
      chapters: {},
    } as never);
  }
  const reorder = (order: number[]) =>
    request(app).post(`/api/books/${bookId}/chapters/reorder`).send({ order });
  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

  async function reorderLeavingJournal(order: number[]): Promise<void> {
    spy.journalUnlinkFail = true;
    const res = await reorder(order);
    expect(res.status).toBe(200);
    spy.journalUnlinkFail = false;
    /* The trigger: the journal survived and its sha guard still matches. */
    expect(existsSync(journalPath())).toBe(true);
    const journal = JSON.parse(readFileSync(journalPath(), 'utf8')) as { editsSha256: string };
    expect(journal.editsSha256).toBe(sha(editsPath()));
  }

  /* Red when: the replay re-applies the journal's cacheRemap to a cache the route
     already remapped (no nonce stamp in the route's cache op, or no nonce check in
     the replay). */
  it('J3 probe A: no sentences, a leftover journal does not remap the cache twice', async () => {
    await seedEdits([]);
    await seedCastCache();
    await reorderLeavingJournal([3, 1, 2]);

    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const routed = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(routed.chapterCast).toEqual({ 2: cast('a'), 3: cast('b') });
    expect(routed.failedChapterIds).toEqual([1]);

    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);

    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(after.chapterCast).toEqual({ 2: cast('a'), 3: cast('b') });
    expect(after.failedChapterIds).toEqual([1]);
    expect(after.failedChapterErrors).toEqual({ '1': failure });
    expect(existsSync(journalPath())).toBe(false);
  });

  /* Red when: as J3, for edits whose sentences sit only in a chapter whose id the
     reorder leaves unchanged. */
  it('J4 probe B: sentences only in an unmoved chapter, a leftover journal does not remap the cache twice', async () => {
    await seedEdits([
      { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
      { id: 2, chapterId: 1, characterId: 'narr', text: 'Alpha second.' },
    ]);
    await seedCastCache();
    await reorderLeavingJournal([1, 3, 2]);

    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const routed = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(routed.chapterCast).toEqual({ 1: cast('a'), 3: cast('b') });
    expect(routed.failedChapterIds).toEqual([2]);

    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);

    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(after.chapterCast).toEqual({ 1: cast('a'), 3: cast('b') });
    expect(after.failedChapterIds).toEqual([2]);
    expect(Object.keys(after.chapters)).toEqual(['1']);
  });

  /* Red when: a replay whose nonce the cache already carries still replaces the
     cache's takes from the edits, dropping a Phase-1 take a paused run wrote to
     the cache after the restructure without persisting the edits. */
  it('J6 a leftover journal does not drop a take written to the cache after the restructure', async () => {
    await seedEdits([
      { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
      { id: 2, chapterId: 1, characterId: 'narr', text: 'Alpha second.' },
    ]);
    await seedCastCache();
    await reorderLeavingJournal([1, 3, 2]);

    const { loadAnalysisCache, mutateAnalysisCache } = await import('../store/analysis-cache.js');
    const take = [{ id: 3, chapterId: 3, characterId: 'narr', text: 'Gamma first.' }];
    await mutateAnalysisCache(MANUSCRIPT_ID, { chapters: { 3: take } });
    expect(Object.keys((await loadAnalysisCache(MANUSCRIPT_ID)).chapters).sort()).toEqual(['1', '3']);

    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);

    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(after.chapters[3]).toEqual(take);
    expect(Object.keys(after.chapters).sort()).toEqual(['1', '3']);
    expect(after.chapterCast).toEqual({ 1: cast('a'), 3: cast('b') });
    expect(existsSync(journalPath())).toBe(false);
  });

  /* Red when: the replay's own remap does not stamp the nonce, so a replay whose
     clear also fails remaps the cache again on the next replay. No sentences, so
     the replay's rewrite leaves the edits byte-identical and the sha still matches. */
  it('J5 an interrupted reorder replayed twice (its clear failing) remaps the cache once', async () => {
    await seedEdits([]);
    await seedCastCache();
    spy.editsFail = true;
    expect((await reorder([3, 1, 2])).status).toBe(500);
    spy.editsFail = false;
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(MANUSCRIPT_ID);

    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    spy.journalUnlinkFail = true;
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);
    spy.journalUnlinkFail = false;
    expect(existsSync(journalPath())).toBe(true);
    expect((await replayAllRestructureEditsJournals()).replayed).toEqual([bookId]);

    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(after.chapterCast).toEqual({ 2: cast('a'), 3: cast('b') });
    expect(after.failedChapterIds).toEqual([1]);
    expect(existsSync(journalPath())).toBe(false);
  });

  /* #3506 pass 3 -- a cache with no nonce is not always one the route never
     reached: one created or cleared after the route has none either. So an
     analysis run consumes a pending journal when it registers, before it can
     write a record on the new ids; a later replay then finds no journal. */
  const runRecords = {
    chapterCast: { 1: cast('three'), 2: cast('one'), 3: cast('two') },
    failedChapterIds: [2],
    failedChapterErrors: { '2': failure },
  };

  /* A run registered as both analysis routes register it, which creates the
     cache (or clears and recreates it), writes Phase 0a records on the new ids
     and stops in Phase 0, so it writes no edits. */
  async function runStoppingInPhase0(resetFirst: boolean): Promise<void> {
    const { runBookJob } = await import('../workspace/book-jobs.js');
    const { clearAnalysisCache, mutateAnalysisCache } = await import('../store/analysis-cache.js');
    const registered = await runBookJob(
      bookId,
      'analysis',
      async () => {
        if (resetFirst) await clearAnalysisCache(MANUSCRIPT_ID);
        await mutateAnalysisCache(MANUSCRIPT_ID, { createIfAbsent: true, version: 2 });
        await mutateAnalysisCache(MANUSCRIPT_ID, { fields: runRecords });
      },
      { refuseIfLive: 'render' },
    );
    if (typeof registered !== 'object' || !('done' in registered)) throw new Error('not registered');
    await registered.done;
  }

  async function expectRunRecordsKept(): Promise<void> {
    const { replayAllRestructureEditsJournals } = await import('../workspace/restructure-edits-journal.js');
    await replayAllRestructureEditsJournals();
    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const after = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(after.chapterCast).toEqual(runRecords.chapterCast);
    expect(after.failedChapterIds).toEqual([2]);
    expect(after.failedChapterErrors).toEqual({ '2': failure });
    expect(existsSync(journalPath())).toBe(false);
  }

  /* Red when: an analysis run's registration does not consume the pending journal,
     so the replay remaps the cache the run created (no nonce: the route left the
     absent cache absent). */
  it('C1 probe P1: no sentences and no cache, a run creates the cache, the replay keeps its records', async () => {
    await seedEdits([]);
    await reorderLeavingJournal([3, 1, 2]);
    expect(existsSync(cachePath)).toBe(false);

    await runStoppingInPhase0(false);
    await expectRunRecordsKept();
  });

  /* Red when: as C1, for a legacy cache the route stamped and the run's legacy
     clear then recreated without the nonce. */
  it('C2 probe P2: a legacy cache stamped by the route, cleared and recreated by a run, the replay keeps its records', async () => {
    await seedEdits([]);
    const { saveAnalysisCache, loadAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(MANUSCRIPT_ID, {
      chapterCast: { 1: cast('a'), 2: cast('b') },
      failedChapterIds: [3],
      failedChapterErrors: { '3': failure },
      chapters: {},
    } as never);
    await reorderLeavingJournal([3, 1, 2]);
    const routed = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(routed.version).toBeUndefined();
    expect(routed.restructureRemapNonce).toBeDefined();

    await runStoppingInPhase0(true);
    await expectRunRecordsKept();
  });

  /* Red when: the registration's consume breaks the route-stamped case (control). */
  it('C3 probe P3: a v2 cache the route stamped, then a run, the replay keeps its records', async () => {
    await seedEdits([]);
    await seedCastCache();
    await reorderLeavingJournal([3, 1, 2]);

    await runStoppingInPhase0(false);
    await expectRunRecordsKept();
  });

  /* Red when: a run registers although its consume could not remove the journal,
     which would leave the journal to replay over the records the run writes. */
  it('C4 a run whose consume cannot clear the journal is refused, and writes nothing', async () => {
    await seedEdits([]);
    await reorderLeavingJournal([3, 1, 2]);

    spy.journalUnlinkFail = true;
    await expect(runStoppingInPhase0(false)).rejects.toThrow();
    spy.journalUnlinkFail = false;
    expect(existsSync(cachePath)).toBe(false);
    const { bookJobKinds } = await import('../workspace/book-op-lock.js');
    expect(bookJobKinds(bookId)).toEqual([]);

    await runStoppingInPhase0(false);
    await expectRunRecordsKept();
  });
});

const reorderTwo = () =>
  request(app).post(`/api/books/${bookId}/chapters/reorder`).send({ order: [2, 1] });

const reorder = () =>
  request(app)
    .post(`/api/books/${bookId}/chapters/reorder`)
    .send({ order: [3, 1, 2] });

/* The text of each chapter's sentences, in chapter order: what a user would read. */
const bodies = (
  chapters: Array<{ id: number }>,
  sentences: Sentence[],
): string[] =>
  chapters.map((c) =>
    sentences
      .filter((s) => s.chapterId === c.id)
      .map((s) => s.text.split(' ')[0])
      .join(' '),
  );
const titled = (chapters: Array<{ title?: string }>): string[] =>
  chapters.map((c) => ({ 'Chapter One': 'Alpha Alpha', 'Chapter Two': 'Beta Beta', 'Chapter Three': 'Gamma Gamma' })[c.title!]!);
const diskChapters = () => readState().chapters as unknown as Array<{ id: number; title: string }>;
const expectPaired = (): void =>
  expect(bodies(diskChapters(), readEdits().sentences)).toEqual(titled(diskChapters()));

const WAY_OUT =
    "Castwright could not read one of this book's files. Try again in a moment. If this keeps happening, the file may be missing. To bring it back from the last saved copy, open Edit details from the book's menu in your library, change something (a tag, for example) and choose Save changes. Then check your latest changes and try again.";

describe('a state.json write cut off by the change itself (#6856)', () => {
  /* The rename-in and the restore both fail: no state.json, the old list in
     .bak.1, the write's marker and the journal. The change never landed. */
  async function cutOff(): Promise<void> {
    spy.stateRenameFail = true;
    expect((await reorder()).status).toBe(500);
    spy.stateRenameFail = false;
    expect(existsSync(statePath())).toBe(false);
    expect(existsSync(journalPath())).toBe(true);
    const names = readdirSync(join(bookDir, '.audiobook'));
    expect(names.some((n) => n.startsWith('state.json.writing-'))).toBe(true);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(MANUSCRIPT_ID);
  }

  /* Each is red when the journal of a cut-off write is kept. */
  it('the startup sweep discards the journal', async () => {
    await cutOff();
    const { replayAllRestructureEditsJournals } = await import(
      '../workspace/restructure-edits-journal.js'
    );
    expect((await replayAllRestructureEditsJournals()).discarded).toContain(bookId);
    expect(existsSync(journalPath())).toBe(false);
  });

  it('the automatic backup takes its snapshot', async () => {
    await cutOff();
    const { backupBook } = await import('../workspace/auto-backup.js');
    await expect(backupBook({ bookId, bookDir }, { keep: 5, now: new Date() })).resolves.not.toBeNull();
  });

  it('POST /backups/now answers 200', async () => {
    await cutOff();
    expect((await request(app).post(`/api/books/${bookId}/backups/now`)).status).toBe(200);
  });

  it('the export answers 200 at once and drops the journal', async () => {
    await cutOff();
    const res = await request(app).get(`/api/books/${bookId}/export/portable`);
    expect(res.status).toBe(200);
    expect(existsSync(journalPath())).toBe(false);
  });

  it('a new reorder goes through', async () => {
    await cutOff();
    expect((await reorder()).status).toBe(200);
    expectPaired();
  });
});

describe('a chapter change with a state.json it cannot read (#6856)', () => {
  const files = (): Record<string, string> =>
    Object.fromEntries(
      readdirSync(bookDir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name))
        .map((p) => [p, readFileSync(p, 'utf8')]),
    );
  const BUSY = { error: WAY_OUT, code: 'state_unreadable' };

  /* Each is red when the change builds on .bak.1. The first hides the file for
     the whole request; the second only from the read it writes from. */
  it.each(['stateHidden', 'hideStateUnderLock'] as const)(
    '%s: answers 409 and changes no file, then goes through',
    async (fault) => {
      expect((await reorder()).status).toBe(200);
      const before = files();
      spy[fault] = true;
      const refused = await reorder();
      spy.hideStateUnderLock = false;
      spy.stateHidden = false;
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual(BUSY);
      expect(files()).toEqual(before);
      expect((await reorder()).status).toBe(200);
      expectPaired();
    },
  );

  /* Red when: a corrupt main file is refused like a hidden one. */
  it('a corrupt state.json still recovers from the backup', async () => {
    expect((await reorder()).status).toBe(200);
    writeFileSync(`${statePath()}.bak.1`, readFileSync(statePath()));
    writeFileSync(statePath(), '{ torn');
    expect((await reorder()).status).toBe(200);
    expectPaired();
  });
});

describe('back up now over a state.json hidden only while it looks (#6856)', () => {
  /* Red when: the reason is asked for again after the hide has ended. */
  it.each(['pending journal, older copy', 'no older copy'] as const)(
    '%s: says the file could not be read, then works',
    async (book) => {
      if (book === 'no older copy') rmSync(`${statePath()}.bak.1`, { force: true });
      else await parkThenRestart();
      expect(existsSync(`${statePath()}.bak.1`)).toBe(book !== 'no older copy');
      const backupNow = () => request(app).post(`/api/books/${bookId}/backups/now`);
      spy.hideStateForBackup = true;
      const refused = await backupNow();
      spy.hideStateForBackup = false;
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({ error: WAY_OUT });
      expect((await backupNow()).status).toBe(200);
    },
  );
});

describe('a refused change writes no take id (#6856)', () => {
  /* Settling a chapter's take mints an id into its segments file. Red when: the
     slug-plan build goes on over a kept journal, or reads the older state copy. */
  it.each(['editsHidden', 'stateHidden'] as const)('%s', async (fault) => {
    if (fault === 'editsHidden') await parkThenRestart();
    else expect((await reorder()).status).toBe(200);
    const audio = join(bookDir, 'audio');
    mkdirSync(audio, { recursive: true });
    const { slug } = readState().chapters[0] as unknown as { slug: string };
    const segments = join(audio, `${slug}.segments.json`);
    writeFileSync(segments, JSON.stringify({ segments: [] }));
    writeFileSync(join(audio, `${slug}.mp3`), 'audio');
    spy[fault] = true;
    const res = await (fault === 'editsHidden' ? reorderTwo() : reorder());
    spy[fault] = false;
    expect(res.status).toBe(409);
    expect(readFileSync(segments, 'utf8')).toBe(JSON.stringify({ segments: [] }));
    rmSync(audio, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('the refusal under the lock (#6856)', () => {
  /* Both builds of the slug plan miss the journal; only the last replay sees it.
     Red when: that replay goes on over a kept journal. */
  it('refuses a journal the slug-plan builds missed', async () => {
    await parkThenRestart();
    const before = readFileSync(editsPath(), 'utf8');
    spy.journalMisses = 2;
    spy.editsHidden = true;
    const res = await reorderTwo();
    spy.editsHidden = false;
    expect(spy.journalMisses).toBe(0);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('restructure_pending');
    expect(existsSync(journalPath())).toBe(true);
    expect(readFileSync(editsPath(), 'utf8')).toBe(before);
  });
});

/* Only `.bak.1` is left and there is no write marker: "try again" alone never
   comes true, so each refusal names the way out. Red when: a sentence does not. */
describe('a state.json that is gone for good (#6856)', () => {
  const loseState = (): void => {
    rmSync(statePath());
  };
  /* What "Save changes" in Edit details sends. */
  const saveDetails = () =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .send({
        slice: 'state',
        patch: {
          title: TITLE,
          author: AUTHOR,
          series: SERIES,
          seriesPosition: null,
          isStandalone: true,
          tags: ['restored'],
          language: null,
        },
      });
  const backupNow = () => request(app).post(`/api/books/${bookId}/backups/now`);
  const exportBook = () => request(app).get(`/api/books/${bookId}/export/portable`);

  async function worksAgain(change = reorder, check = expectPaired): Promise<void> {
    expect((await saveDetails()).status).toBe(200);
    expect(existsSync(statePath())).toBe(true);
    expect((await change()).status).toBe(200);
    check();
    expect((await exportBook()).status).toBe(200);
    expect((await backupNow()).status).toBe(200);
  }

  it('a chapter change names the way out, and saving the details is it', async () => {
    expect((await reorder()).status).toBe(200);
    /* A later save; since #6929 `.bak.1` already fits the sentences without it. */
    expect((await saveDetails()).status).toBe(200);
    loseState();
    const refused = await reorder();
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: WAY_OUT, code: 'state_unreadable' });
    await worksAgain();
  });

  it('with a pending journal too: chapter change, export and back up now', async () => {
    await parkThenRestart();
    loseState();
    const change = await reorderTwo();
    expect(change.status).toBe(409);
    expect(change.body).toEqual({ error: WAY_OUT, code: 'restructure_pending' });
    const exported = await exportBook();
    expect(exported.status).toBe(409);
    expect(exported.body).toEqual({ error: 'restructure_pending', message: WAY_OUT });
    const backup = await backupNow();
    expect(backup.status).toBe(409);
    expect(backup.body).toEqual({ error: WAY_OUT });
    /* #6929 -- the copy holds the merged list: two chapters. */
    await worksAgain(reorderTwo, () =>
      expect(bodies(diskChapters(), readEdits().sentences)).toEqual([
        'Gamma Gamma',
        'Alpha Alpha Beta Beta',
      ]),
    );
  });
});

/* #6928 -- with no chapter change pending, an older copy is never exported or
   backed up in place of a state.json that cannot be read. */
describe('export and back up now over a state.json they cannot read (#6928)', () => {
  const LOCKED =
    "The book's state file could not be read right now (it may be open in another program). Retry in a moment.";
  const backupDir = (): string => join(workspaceRoot, '.backups', bookId);
  const localDir = (): string => join(bookDir, 'exports');
  const backupNow = () => request(app).post(`/api/books/${bookId}/backups/now`);
  const exportBook = () =>
    request(app)
      .get(`/api/books/${bookId}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('end', () => callback(null, Buffer.concat(parts)));
      });
  const titles = (state: unknown): string[] =>
    (state as { chapters: Array<{ title: string }> }).chapters.map((c) => c.title);
  const zippedState = (zip: Buffer): Promise<unknown> =>
    new Promise((resolve, reject) => {
      yauzlFromBuffer(zip, { lazyEntries: true }, (err, file) => {
        if (err) return reject(err);
        file.on('entry', (entry) => {
          if (entry.fileName !== 'state.json') return file.readEntry();
          file.openReadStream(entry, (e, stream) => {
            if (e) return reject(e);
            const parts: Buffer[] = [];
            stream.on('data', (part: Buffer) => parts.push(part));
            stream.on('end', () => resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))));
          });
        });
        file.readEntry();
      });
    });
  const clearOutputs = (): void => {
    for (const dir of [backupDir(), localDir()]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
  beforeEach(clearOutputs);
  afterEach(clearOutputs);
  const expectNothingWritten = (): void => {
    expect(existsSync(backupDir())).toBe(false);
    expect(existsSync(localDir())).toBe(false);
  };

  it('both refuse a file hidden at every look, and write nothing', async () => {
    expect((await reorder()).status).toBe(200);
    spy.stateHidden = true;
    const exported = await exportBook();
    const backup = await backupNow();
    spy.stateHidden = false;
    expect(exported.status).toBe(409);
    expect(JSON.parse(exported.body.toString('utf8'))).toEqual({
      error: 'state_unreadable',
      message: WAY_OUT,
    });
    expect(backup.status).toBe(409);
    expect(backup.body).toEqual({ error: WAY_OUT });
    expectNothingWritten();
  });

  it('export uses a file that is back after two looks', async () => {
    expect((await reorder()).status).toBe(200);
    spy.missCurrentLooks = 2;
    const exported = await exportBook();
    expect(spy.missCurrentLooks + spy.stateReadMisses).toBe(0);
    expect(exported.status).toBe(200);
    expect(titles(await zippedState(exported.body))).toEqual(titles(readState()));
  });

  it('back up now uses a file that is back after two looks', async () => {
    expect((await reorder()).status).toBe(200);
    spy.missCurrentLooks = 2;
    const backup = await backupNow();
    expect(spy.missCurrentLooks + spy.stateReadMisses).toBe(0);
    expect(backup.status).toBe(200);
    const snapshot = readFileSync(join(backupDir(), backup.body.file as string), 'utf8');
    expect(titles(JSON.parse(snapshot))).toEqual(titles(readState()));
  });

  it('back up now answers a locked file with the sentence and no path', async () => {
    spy.stateLocked = true;
    const backup = await backupNow();
    spy.stateLocked = false;
    expect(backup.status).toBe(409);
    expect(backup.body).toEqual({ error: LOCKED });
    expectNothingWritten();
  });

  it('a book saved only once, with no older copy, still exports', async () => {
    expect(existsSync(`${statePath()}.bak.1`)).toBe(false);
    expect((await exportBook()).status).toBe(200);
  });
});

/* #6929 -- after a chapter change `.bak.1` must hold the new chapter list, so that
   bringing state.json back from it never puts sentences under the wrong chapter. */
describe('the matching copy of state.json after a chapter change (#6929)', () => {
  const stateDir = (): string => join(bookDir, '.audiobook');
  const chapterList = (path: string): unknown =>
    (JSON.parse(readFileSync(path, 'utf8')) as { chapters: unknown }).chapters;
  /* Each chapter with the sentences filed under it: what a user would read. */
  const pairs = () =>
    (readState().chapters as unknown as Array<{ id: number; title: string; excluded?: boolean }>).map(
      (c) => [
        c.title,
        Boolean(c.excluded),
        (readEdits().sentences as unknown as Array<{ chapterId: number; text: string }>)
          .filter((s) => s.chapterId === c.id)
          .map((s) => s.text)
          .join(' '),
      ],
    );
  const restart = async (): Promise<void> => {
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(MANUSCRIPT_ID);
  };
  const saveDetails = () =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .send({
        slice: 'state',
        patch: {
          title: TITLE,
          author: AUTHOR,
          series: SERIES,
          seriesPosition: null,
          isStandalone: true,
          tags: ['restored'],
          language: null,
        },
      });
  const replay = async (): Promise<void> => {
    const { replayRestructureEditsJournal } = await import(
      '../workspace/restructure-edits-journal.js'
    );
    await replayRestructureEditsJournal(bookDir, bookId);
  };
  const lose = async (): Promise<void> => {
    rmSync(statePath());
    expect((await saveDetails()).status).toBe(200);
  };
  const damage = async (): Promise<void> => {
    writeFileSync(statePath(), '{ torn');
    expect((await saveDetails()).status).toBe(200);
  };
  const ORDERS = {
    '(a) lose, save, replay': [lose, replay],
    '(b) replay, lose, save': [replay, lose],
    '(c) damage, save, replay': [damage, replay],
  };
  const MOMENTS = ['state written', 'copy written', 'sentences written', 'journal cleared'];

  /* Red when: the copy is written only after the sentences, or (order b) the replay writes none. */
  it.each([
    ['reorder', 'reorder', { order: [3, 1, 2] }],
    ['merge', 'merge', { chapterIds: [1, 2] }],
    ['split', 'split', { chapterId: 2, afterSentenceId: 1 }],
    ['exclude', 'exclude', { chapterIds: [1], excluded: true }],
    ['rename', '1/rename', { title: 'Opening' }],
  ] as const)('%s: stopped at any point, chapters and sentences still match', async (_n, op, body) => {
    const stopped = await mkdtemp(join(tmpdir(), 'audiobook-stopped-'));
    const taken = new Map<string, string>();
    const before = pairs();
    let changing = false;
    spy.moment = (name) => {
      /* Only the change's own state write has its journal on disk. */
      if (name === 'state written') changing ||= existsSync(journalPath());
      if (!changing || taken.has(name)) return;
      const to = join(stopped, String(taken.size));
      cpSync(bookDir, to, { recursive: true });
      taken.set(name, to);
    };
    try {
      const res = await request(app).post(`/api/books/${bookId}/chapters/${op}`).send(body);
      expect(res.status).toBe(200);
      spy.moment = null;
      expect([...taken.keys()].sort()).toEqual([...MOMENTS].sort());
      const after = pairs();
      expect(after).not.toEqual(before);

      const wrong: string[] = [];
      for (const [moment, copy] of taken) {
        for (const [order, steps] of Object.entries(ORDERS)) {
          rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          cpSync(copy, bookDir, { recursive: true });
          rmSync(cachePath, { force: true });
          await restart();
          for (const step of steps) await step();
          const now = JSON.stringify(pairs());
          if (now !== JSON.stringify(before) && now !== JSON.stringify(after)) {
            wrong.push(`${moment} ${order}: ${now}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    } finally {
      rmSync(stopped, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  /* Red when: the copy rotates the slots, or differs from the new main file. */
  it('a healthy change differs only in .bak.1, which equals the new state.json', async () => {
    expect((await reorder()).status).toBe(200);
    const first = readFileSync(statePath(), 'utf8');
    expect((await reorder()).status).toBe(200);
    expect(JSON.parse(readFileSync(`${statePath()}.bak.1`, 'utf8'))).toEqual(
      JSON.parse(readFileSync(statePath(), 'utf8')),
    );
    expect(chapterList(`${statePath()}.bak.2`)).toEqual(
      (JSON.parse(first) as { chapters: unknown }).chapters,
    );
    expect(readdirSync(stateDir()).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  /* Red when: a failed copy stops the sentences or fails the request. */
  it('a copy that fails once does not stop the change, and is logged once', async () => {
    const warn = vi.spyOn(console, 'warn');
    try {
      spy.copyRenameFails = 1;
      expect((await reorder()).status).toBe(200);
      expect(spy.copyRenameFails).toBe(0);
      expectPaired();
      expect(existsSync(journalPath())).toBe(false);
      const logged = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('[state-copy]'));
      expect(logged).toEqual([expect.stringContaining(bookId)]);
    } finally {
      warn.mockRestore();
    }
  });

  const listBefore = (): unknown => chapterList(statePath());
  const copyLines = (warn: { mock: { calls: unknown[][] } }): string[] =>
    warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('[state-copy]'));
  const retries = () => spy.copyTries.map((o) => o?.retry);
  /* A change whose sentences were not written: journal pending, `.bak.1` still on the old list. */
  const parkWithoutCopy = async (): Promise<unknown> => {
    const old = listBefore();
    spy.editsFail = true;
    spy.copyRenameFails = 2;
    expect((await reorder()).status).toBe(500);
    spy.editsFail = false;
    await restart();
    spy.copyTries.length = 0;
    expect(chapterList(`${statePath()}.bak.1`)).toEqual(old);
    return old;
  };
  const expectFinished = (): void => {
    expectPaired();
    expect(existsSync(journalPath())).toBe(false);
  };
  const FAILURES = [
    ['held throughout', 2, 'old'],
    ['failing only once', 1, 'new'],
  ] as const;

  /* Red when: there is no second try, it waits, or the option is not handed to the rename. */
  it.each(FAILURES)('a change with the copy %s: %i log lines, .bak.1 is the %s list', async (_n, fails, list) => {
    const warn = vi.spyOn(console, 'warn');
    try {
      const old = listBefore();
      spy.copyRenameFails = fails;
      expect((await reorder()).status).toBe(200);
      expectFinished();
      expect(retries()).toEqual([undefined, false]);
      expect(copyLines(warn)).toHaveLength(fails);
      expect(chapterList(`${statePath()}.bak.1`)).toEqual(list === 'old' ? old : listBefore());
    } finally {
      warn.mockRestore();
    }
  });

  it.each(FAILURES)('a replay with the copy %s: %i log lines, .bak.1 is the %s list', async (_n, fails, list) => {
    const old = await parkWithoutCopy();
    const warn = vi.spyOn(console, 'warn');
    try {
      spy.copyRenameFails = fails;
      await replay();
      expectFinished();
      expect(retries()).toEqual([undefined, false]);
      expect(copyLines(warn)).toHaveLength(fails);
      expect(chapterList(`${statePath()}.bak.1`)).toEqual(list === 'old' ? old : listBefore());
    } finally {
      warn.mockRestore();
    }
  });

  /* Red when: the second try is skipped because the sentences write was parked. */
  it('a change whose sentences write is parked still tries the copy again', async () => {
    spy.editsFail = true;
    spy.copyRenameFails = 1;
    expect((await reorder()).status).toBe(500);
    expect(existsSync(journalPath())).toBe(true);
    expect(retries()).toEqual([undefined, false]);
    expect(chapterList(`${statePath()}.bak.1`)).toEqual(listBefore());
  });

  /* Red when: a replay that finds the sentences already written drops the journal without the second try. */
  it('a replay that only has to drop the journal still tries the copy again', async () => {
    spy.journalUnlinkFail = true;
    spy.copyRenameFails = 2;
    expect((await reorder()).status).toBe(200);
    spy.journalUnlinkFail = false;
    expect(existsSync(journalPath())).toBe(true);
    spy.copyTries.length = 0;
    spy.copyRenameFails = 1;
    await replay();
    expectFinished();
    expect(retries()).toEqual([undefined, false]);
    expect(chapterList(`${statePath()}.bak.1`)).toEqual(listBefore());
  });

  /* The handle travels with the rotation to `.bak.1`, so both renames onto it fail for real. */
  it.runIf(process.platform === 'win32')('a change with state.json held open goes through', async () => {
    const old = listBefore();
    const warn = vi.spyOn(console, 'warn');
    const held = await open(statePath(), 'r');
    try {
      expect((await reorder()).status).toBe(200);
      expectFinished();
      expect(retries()).toEqual([undefined, false]);
      expect(copyLines(warn)).toHaveLength(2);
      expect(chapterList(`${statePath()}.bak.1`)).toEqual(old);
    } finally {
      await held.close();
      warn.mockRestore();
    }
  });

  /* A replay rotates nothing: hold `.bak.1` itself. */
  it.runIf(process.platform === 'win32')('a replay with .bak.1 held open goes through', async () => {
    const old = await parkWithoutCopy();
    const warn = vi.spyOn(console, 'warn');
    const held = await open(`${statePath()}.bak.1`, 'r');
    try {
      await replay();
      expectFinished();
      expect(retries()).toEqual([undefined, false]);
      expect(copyLines(warn)).toHaveLength(2);
      expect(chapterList(`${statePath()}.bak.1`)).toEqual(old);
    } finally {
      await held.close();
      warn.mockRestore();
    }
  });

  /* Red when: the copy lacks `relabelJid`, or the audio moves without the chapter list. */
  it.each([
    ['reorder', { order: [3, 1, 2] }],
    ['merge', { chapterIds: [1, 2] }],
  ] as const)('%s: a stopped change leaves audio names that match the chapters', async (op, body) => {
    const audio = join(bookDir, 'audio');
    const mp3s = () =>
      readdirSync(audio)
        .filter((n) => n.endsWith('.mp3'))
        .sort()
        .map((n) => `${n}=${readFileSync(join(audio, n), 'utf8')}`);
    const stopped = await mkdtemp(join(tmpdir(), 'audiobook-stopped-audio-'));
    const taken = new Map<string, string>();
    try {
      mkdirSync(audio, { recursive: true });
      for (const slug of ['01-chapter-one', '02-chapter-two', '03-chapter-three']) {
        writeFileSync(join(audio, `${slug}.mp3`), `audio-${slug}`);
        writeFileSync(join(audio, `${slug}.segments.json`), JSON.stringify({ segments: [] }));
      }
      const before = JSON.stringify([pairs(), mp3s()]);
      let changing = false;
      spy.moment = (name) => {
        if (name === 'state written') changing ||= existsSync(journalPath());
        if (!changing || taken.has(name) || !['state written', 'copy written'].includes(name)) return;
        const to = join(stopped, String(taken.size));
        cpSync(bookDir, to, { recursive: true });
        taken.set(name, to);
      };
      expect((await request(app).post(`/api/books/${bookId}/chapters/${op}`).send(body)).status).toBe(200);
      spy.moment = null;
      expect(taken.size).toBe(2);
      const after = JSON.stringify([pairs(), mp3s()]);
      expect(after).not.toEqual(before);

      const { withBookOp } = await import('../workspace/book-op-lock.js');
      const take = await import('../workspace/chapter-take.js');
      const wrong: string[] = [];
      for (const [moment, copy] of taken) {
        rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        cpSync(copy, bookDir, { recursive: true });
        rmSync(cachePath, { force: true });
        await restart();
        await lose();
        await replay();
        await withBookOp(bookId, async (h) =>
          take.reconcileBook(h, await take.listTakeJournals(h), { touches: 'book-wide' }),
        );
        const now = JSON.stringify([pairs(), mp3s()]);
        if (now !== before && now !== after) wrong.push(`${moment}: ${now}`);
      }
      expect(wrong).toEqual([]);
    } finally {
      spy.moment = null;
      rmSync(audio, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(stopped, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
