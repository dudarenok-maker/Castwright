/* #7012 — `POST /:bookId/backups/restore?idFromFolder=1` puts a snapshot in place of a damaged
   state.json, keeping the damaged files, then restores as for any book. Real routers against a
   temp workspace; the two mocks below pass through unless a test arms them. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const faults = vi.hoisted(() => ({
  /* Runs once while the sentences are judged: after the rule, before the state lock. */
  onEditsRead: null as null | (() => void),
  /* The nth copy from now fails. */
  failCopy: 0,
  /* The next take reconcile (part B only) fails. */
  failPartB: false,
}));

vi.mock('../cover/store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cover/store.js')>()),
  backgroundFetchCover: vi.fn(async () => {}),
}));

vi.mock('../workspace/hints-proof-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/hints-proof-io.js')>();
  return {
    ...real,
    readEditsForHintsCheck: async (dir: string) => {
      const hook = faults.onEditsRead;
      faults.onEditsRead = null;
      hook?.();
      return real.readEditsForHintsCheck(dir);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile: typeof real.copyFile = async (...args) => {
    if (faults.failCopy > 0 && --faults.failCopy === 0) {
      throw Object.assign(new Error(`ENOSPC: ${String(args[1])}`), { code: 'ENOSPC' });
    }
    return real.copyFile(...args);
  };
  return { ...real, default: { ...real, copyFile }, copyFile };
});

vi.mock('../workspace/chapter-take.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/chapter-take.js')>();
  return {
    ...real,
    listTakeJournals: async (...args: Parameters<typeof real.listTakeJournals>) => {
      if (faults.failPartB) {
        faults.failPartB = false;
        throw new Error('part B fails once');
      }
      return real.listTakeJournals(...args);
    },
  };
});

const AUTHOR = 'Two';
const SERIES = 'Saga';
const ROW_ID = 'two__saga__book';
const CHAPTERS = [
  {
    title: 'Chapter One',
    lines: [
      'The lighthouse keeper counted seventeen gulls on the broken railing that morning.',
      'Marta folded the letter twice and slid it under the chipped blue saucer.',
    ],
  },
  {
    title: 'Chapter Two',
    lines: [
      'Down at the harbour a red trawler coughed smoke and would not start.',
      'Nobody remembered who had painted the anchor on the chandlery door.',
    ],
  },
  {
    title: 'Chapter Three',
    lines: [
      'Winter arrived early and froze the rain barrel solid beside the kitchen step.',
      'The old surveyor unrolled his maps across the billiard table and frowned.',
    ],
  },
];

let workspaceRoot: string;
let app: Express;
let paths: typeof import('../workspace/paths.js');
let backup: typeof import('../workspace/auto-backup.js');
let cache: typeof import('../store/analysis-cache.js');
let lock: typeof import('../workspace/book-op-lock.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'damaged-book-restore-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  paths = await import('../workspace/paths.js');
  backup = await import('../workspace/auto-backup.js');
  cache = await import('../store/analysis-cache.js');
  lock = await import('../workspace/book-op-lock.js');
  const { importRouter } = await import('./import.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { backupRouter } = await import('./backup.js');
  app = express();
  app.use(express.json());
  app.use('/api', importRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', backupRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

beforeEach(() => {
  for (const name of ['books', '.backups']) {
    rmSync(join(workspaceRoot, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

afterEach(() => {
  faults.onEditsRead = null;
  faults.failCopy = 0;
  faults.failPartB = false;
});

const dirOf = (title: string, author = AUTHOR) => join(workspaceRoot, 'books', author, SERIES, title);
const dot = (dir: string, name: string) => join(dir, '.audiobook', name);
type State = import('../workspace/scan.js').BookStateJson;
const stateOf = (dir: string) => JSON.parse(readFileSync(paths.stateJsonPath(dir), 'utf8')) as State;

async function importBook(title: string): Promise<string> {
  const text = CHAPTERS.map((c) => `# ${c.title}\n\n${c.lines.join('\n\n')}\n`).join('\n');
  const staged = await request(app).post('/api/import').send({ text });
  expect(staged.status).toBe(200);
  const res = await request(app).post('/api/books').send({
    tempId: staged.body.tempId,
    author: AUTHOR,
    series: SERIES,
    title,
    seriesPosition: null,
    isStandalone: false,
    language: 'en',
  });
  expect(res.status).toBe(201);
  return res.body.bookId as string;
}

let hour = 0;
async function snapshot(dir: string): Promise<string> {
  hour += 1;
  const file = await backup.backupBook(
    { bookId: stateOf(dir).bookId, bookDir: dir },
    { keep: 99, now: new Date(2026, 0, 1, 0, 0, hour) },
  );
  return file!;
}

/** Cut short: the text still names the manuscript. Each copy differs, so a mix-up shows. */
function cut(dir: string): void {
  const text = readFileSync(paths.stateJsonPath(dir), 'utf8');
  const short = text.slice(0, text.indexOf('"chapters"'));
  expect(short).toContain('"manuscriptId"');
  writeFileSync(paths.stateJsonPath(dir), short);
  for (const n of [1, 2, 3]) writeFileSync(`${paths.stateJsonPath(dir)}.bak.${n}`, short + ' '.repeat(n));
}

const STATE_FILES = ['state.json', 'state.json.bak.1', 'state.json.bak.2', 'state.json.bak.3'];

/** Every file under `dir` with its bytes. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(dir, path)] = readFileSync(path).toString('base64');
    }
  };
  walk(dir);
  return out;
}

const restore = (id: string, file: string, query: Record<string, string> = {}) =>
  request(app)
    .post(`/api/books/${id}/backups/restore`)
    .query({ idFromFolder: '1', ...query })
    .send({ backupFile: file });

function expectNoPath(body: { error: string }): void {
  expect(body.error).not.toContain(workspaceRoot);
  expect(body.error).not.toMatch(/[\\/]/);
}

/** Saved sentences keyed to `groups`: group i is chapter i + 1. */
function saveSentences(dir: string, groups: string[][]): void {
  let id = 0;
  const sentences = groups.flatMap((lines, i) =>
    lines.map((text) => ({ id: (id += 1), chapterId: i + 1, characterId: 'narrator', text })),
  );
  writeFileSync(dot(dir, 'manuscript-edits.json'), JSON.stringify({ sentences }));
}
const [ONE, TWO, THREE] = CHAPTERS.map((c) => c.lines);

const cachedChapters = async (manuscriptId: string) =>
  Object.keys((await cache.loadAnalysisCache(manuscriptId)).chapters ?? {});

async function cached(dir: string): Promise<string> {
  const { manuscriptId } = stateOf(dir);
  await cache.saveAnalysisCache(manuscriptId, { chapters: { 1: [] } });
  expect(await cachedChapters(manuscriptId)).toEqual(['1']);
  return manuscriptId;
}

describe('POST /:bookId/backups/restore?idFromFolder=1 — restoring a damaged book (#7012)', () => {
  it('keeps every damaged file byte for byte and puts the snapshot in place', async () => {
    const bookId = await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    const epoch = stateOf(dirOf('Book')).editEpoch;
    cut(dirOf('Book'));
    const damaged = STATE_FILES.map((f) => readFileSync(dot(dirOf('Book'), f)));

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, bookId });
    expect(stateOf(dirOf('Book'))).toMatchObject({ bookId, language: 'en' });
    expect(stateOf(dirOf('Book')).editEpoch).not.toBe(epoch);
    STATE_FILES.forEach((name, i) => {
      const kept = readdirSync(join(dirOf('Book'), '.audiobook')).filter((f) =>
        new RegExp(`^${name.replaceAll('.', '\\.')}\\.damaged-`).test(f),
      );
      expect(kept).toHaveLength(1);
      expect(readFileSync(dot(dirOf('Book'), kept[0])).equals(damaged[i])).toBe(true);
    });
  });

  it('a take journal at installed with audio on disk: no journal after, audio, stamp and length right', async () => {
    await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    const chapter = stateOf(dirOf('Book')).chapters[0];
    const audio = join(dirOf('Book'), 'audio');
    mkdirSync(audio, { recursive: true });
    const jid = 'cccccccccccccccc';
    writeFileSync(join(audio, `${chapter.slug}.mp3`), 'NEW AUDIO');
    writeFileSync(
      join(audio, `${chapter.slug}.segments.json`),
      JSON.stringify({
        chapterId: chapter.id,
        durationSec: 65,
        modelKey: 'kokoro-v1',
        synthesizedAt: '2026-01-02T03:04:05.000Z',
        takeId: jid,
        segments: [{ characterId: 'narrator', sentenceIds: [1], startSec: 0, endSec: 1 }],
        characterSnapshots: { narrator: { voiceEngine: 'kokoro' } },
      }),
    );
    const { takeJournalPath } = await import('../workspace/chapter-take.js');
    const journal = takeJournalPath(audio, chapter.slug, jid);
    writeFileSync(
      journal,
      JSON.stringify({
        op: 'commit',
        jid,
        phase: 'installed',
        newTakeId: jid,
        liveTakeId: null,
        prevTakeId: null,
        keepPrevious: false,
        parts: { live: [], previous: [], staged: [] },
        chapter: { id: chapter.id, slug: chapter.slug, uuid: chapter.uuid },
        clearGenerationState: true,
        preserved: false,
        oldDuration: '',
        newDuration: '1:05',
        entry: null,
        supersedes: [],
        lost: [],
      }),
    );
    cut(dirOf('Book'));

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(200);
    expect(existsSync(journal)).toBe(false);
    expect(readFileSync(join(audio, `${chapter.slug}.mp3`), 'utf8')).toBe('NEW AUDIO');
    expect(stateOf(dirOf('Book')).chapters[0]).toMatchObject({
      audioRenderedAt: '2026-01-02T03:04:05.000Z',
      audioModelKey: 'kokoro-v1',
      audioTakeId: jid,
      duration: '01:05',
    });
  });

  it('a renamed book: the answer and later requests use the real id, not the row id', async () => {
    const realId = await importBook('Book');
    const put = await request(app)
      .put(`/api/books/${realId}/state`)
      .send({ slice: 'state', patch: { title: 'New', author: 'Cee' } });
    expect(put.status).toBe(200);
    const moved = dirOf('New', 'Cee');
    const file = await snapshot(moved);
    cut(moved);

    const res = await restore('cee__saga__new', file, { folder: `Cee/${SERIES}/New` });

    expect(res.status).toBe(200);
    expect(res.body.bookId).toBe(realId);
    const listed = await request(app).get(`/api/books/${realId}/backups`);
    expect(listed.status).toBe(200);
    expect(listed.body.backups.map((s: { file: string }) => s.file)).toContain(file);
  });

  it('two books with one row id: the healthy book is untouched', async () => {
    await importBook('Book');
    await snapshot(dirOf('Book'));
    const put = await request(app)
      .put(`/api/books/${ROW_ID}/state`)
      .send({ slice: 'state', patch: { title: 'Renamed' } });
    expect(put.status).toBe(200);
    await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));
    const healthy = tree(dirOf('Renamed'));

    const res = await restore(ROW_ID, file, { folder: `${AUTHOR}/${SERIES}/Book` });

    expect(res.status).toBe(200);
    expect(res.body.bookId).toBe(`${ROW_ID}-2`);
    expect(tree(dirOf('Renamed'))).toEqual(healthy);
  });

  /** A damaged book with one snapshot; `before` is the folder as it must stay. */
  async function damagedBook(prepare: (dir: string) => void = () => {}) {
    const bookId = await importBook('Book');
    prepare(dirOf('Book'));
    const file = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));
    return { bookId, file, before: tree(dirOf('Book')) };
  }

  it('a job of the real id: 409 book_busy, nothing changed', async () => {
    const { bookId, file, before } = await damagedBook();
    /* The state names no book now, so the job is put in the registry directly. */
    const release = lock.__addBookJobToken(bookId, 'analysis');
    try {
      const res = await restore(ROW_ID, file);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('book_busy');
      expect(tree(dirOf('Book'))).toEqual(before);
    } finally {
      release();
    }
  });

  it('the startup check holds the folder: 409 book_busy, nothing changed', async () => {
    const { file, before } = await damagedBook();
    const { registerUnaddressedDir, releaseUnaddressedDir } = await import(
      '../workspace/book-dir-key.js'
    );
    expect(registerUnaddressedDir(dirOf('Book'))).toBe(true);
    try {
      const res = await restore(ROW_ID, file);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('book_busy');
      expect(tree(dirOf('Book'))).toEqual(before);
    } finally {
      releaseUnaddressedDir(dirOf('Book'));
    }
  });

  it('readable again since the list: 409 book_changed, nothing changed', async () => {
    await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    const before = tree(dirOf('Book'));

    for (const query of [{}, { folder: `${AUTHOR}/${SERIES}/Book` }] as Record<string, string>[]) {
      const res = await restore(ROW_ID, file, query);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('book_changed');
      expectNoPath(res.body);
    }
    expect(tree(dirOf('Book'))).toEqual(before);
  });

  it('readable again between the rule and the state lock: 409 book_changed, the new state stays', async () => {
    await importBook('Book');
    const good = readFileSync(paths.stateJsonPath(dirOf('Book')));
    const file = await snapshot(dirOf('Book'));
    saveSentences(dirOf('Book'), [ONE, TWO, THREE]);
    cut(dirOf('Book'));
    let expected: Record<string, string> = {};
    faults.onEditsRead = () => {
      writeFileSync(paths.stateJsonPath(dirOf('Book')), good);
      expected = tree(dirOf('Book'));
    };

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('book_changed');
    expect(tree(dirOf('Book'))).toEqual(expected);
  });

  it('the original came back since the list: the rule says 404, nothing changed', async () => {
    await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    cpSync(dirOf('Book'), dirOf('Copy'), { recursive: true });
    const original = readFileSync(paths.stateJsonPath(dirOf('Book')));
    rmSync(dirOf('Book'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    cut(dirOf('Copy'));
    const listed = await request(app)
      .get('/api/books/two__saga__copy/backups')
      .query({ idFromFolder: '1' });
    expect(listed.body.backups).toHaveLength(1);
    mkdirSync(join(dirOf('Book'), '.audiobook'), { recursive: true });
    writeFileSync(paths.stateJsonPath(dirOf('Book')), original);
    const before = tree(dirOf('Copy'));

    const res = await restore('two__saga__copy', file);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('backup not found');
    expect(tree(dirOf('Copy'))).toEqual(before);
  });

  it('a file that is not a snapshot of this book: 404, nothing changed', async () => {
    const { before } = await damagedBook();

    for (const file of ['20200101-000000.json', '../../../state.json']) {
      const res = await restore(ROW_ID, file);
      expect(res.status).toBe(404);
    }
    expect(tree(dirOf('Book'))).toEqual(before);
  });

  it('a snapshot without a chapter list: 409, nothing changed', async () => {
    const { bookId, file, before } = await damagedBook();
    const snap = join(paths.bookBackupsDir(bookId), file);
    const { chapters: _drop, ...rest } = JSON.parse(readFileSync(snap, 'utf8')) as State;
    writeFileSync(snap, JSON.stringify(rest));

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(409);
    expect(tree(dirOf('Book'))).toEqual(before);
  });

  it('a held file: 503 without a path, nothing changed', async () => {
    const { file } = await damagedBook();
    mkdirSync(dot(dirOf('Book'), 'analysis-state.json'));
    const before = tree(dirOf('Book'));

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(503);
    expectNoPath(res.body);
    expect(tree(dirOf('Book'))).toEqual(before);
  });

  it.each([1, 3])('copy %i fails: a fixed sentence, nothing changed', async (n) => {
    const { file, before } = await damagedBook();
    faults.failCopy = n;

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(500);
    expectNoPath(res.body);
    expect(tree(dirOf('Book'))).toEqual(before);
  });

  it('part B fails once: the book is readable and a restore from the normal list works', async () => {
    const { bookId, file } = await damagedBook();
    faults.failPartB = true;

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(500);
    expect(stateOf(dirOf('Book')).bookId).toBe(bookId);
    const again = await request(app)
      .post(`/api/books/${bookId}/backups/restore`)
      .send({ backupFile: file });
    expect(again.status).toBe(200);
  });

  it('saved sentences that fit: no mark, the cache is kept', async () => {
    await importBook('Book');
    saveSentences(dirOf('Book'), [ONE, TWO, THREE]);
    const manuscriptId = await cached(dirOf('Book'));
    const file = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(200);
    expect(stateOf(dirOf('Book'))).not.toHaveProperty('sentencesPredateChapters');
    expect(await cachedChapters(manuscriptId)).toEqual(['1']);
  });

  it.each([
    ['reordered', [TWO, ONE, THREE]],
    ['merged', [[...ONE, ...TWO], THREE]],
    ['split', [[ONE[0]], [ONE[1]], TWO, THREE]],
  ])('chapters %s since the snapshot: marked, the cache cleared', async (_what, groups) => {
    await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    saveSentences(dirOf('Book'), groups);
    const manuscriptId = await cached(dirOf('Book'));
    cut(dirOf('Book'));

    const res = await restore(ROW_ID, file);

    expect(res.status).toBe(200);
    expect(stateOf(dirOf('Book')).sentencesPredateChapters).toBe(true);
    expect(await cachedChapters(manuscriptId)).toEqual([]);
  });

  it('marked and part B fails: the cache is cleared already', async () => {
    await importBook('Book');
    const file = await snapshot(dirOf('Book'));
    saveSentences(dirOf('Book'), [TWO, ONE, THREE]);
    const manuscriptId = await cached(dirOf('Book'));
    cut(dirOf('Book'));
    faults.failPartB = true;

    expect((await restore(ROW_ID, file)).status).toBe(500);

    expect(stateOf(dirOf('Book')).sentencesPredateChapters).toBe(true);
    expect(await cachedChapters(manuscriptId)).toEqual([]);
  });

  it('a mark already in the snapshot stays, even with sentences that fit', async () => {
    await importBook('Book');
    saveSentences(dirOf('Book'), [ONE, TWO, THREE]);
    writeFileSync(
      paths.stateJsonPath(dirOf('Book')),
      JSON.stringify({ ...stateOf(dirOf('Book')), sentencesPredateChapters: true }),
    );
    const file = await snapshot(dirOf('Book'));
    cut(dirOf('Book'));

    expect((await restore(ROW_ID, file)).status).toBe(200);

    expect(stateOf(dirOf('Book')).sentencesPredateChapters).toBe(true);
  });

  it.each([[{ idFromFolder: 'yes' }], [{ idFromFolder: '0', folder: 'Two/Saga/Book' }]])(
    'refuses %j with 400',
    async (query) => {
      const { file, before } = await damagedBook();

      const res = await request(app)
        .post(`/api/books/${ROW_ID}/backups/restore`)
        .query(query)
        .send({ backupFile: file });

      expect(res.status).toBe(400);
      expect(tree(dirOf('Book'))).toEqual(before);
    },
  );
});
