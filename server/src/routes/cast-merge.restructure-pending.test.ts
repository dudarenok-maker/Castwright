/* #7048 -- a merge of characters finishes a stopped chapter change before it rewrites the
 * sentences, or is refused. Real routes; only single files are held or hidden. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const spy = vi.hoisted(() => ({
  /* Writes of the sentences fail, as they do while a scanner holds the file. */
  holdWrite: false,
  /* Reads of the sentences fail too. */
  holdRead: false,
  /* Every read of state.json misses it, as while a sync program swaps it. */
  hideState: false,
}));

const busy = (): Error => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (spy.holdRead && String(args[0]).endsWith('manuscript-edits.json')) throw busy();
      if (spy.hideState && String(args[0]).endsWith('state.json'))
        throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: (async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (spy.holdWrite && String(args[0]).endsWith('manuscript-edits.json')) throw busy();
      await real.writeJsonAtomic(...args);
    }) as typeof real.writeJsonAtomic,
  };
});

const AUTHOR = 'Pending Merge Test';
const TITLE = 'Pending Merge Test Book';
const MANUSCRIPT_ID = 'm_pending_merge_test';
const BODY =
  '# Chapter One\n\nAlpha first.\nAlpha second.\n\n# Chapter Two\n\nBeta first.\nBeta second.\n\n# Chapter Three\n\nGamma first.\nGamma second.\n';
const PENDING = "This book's last chapter change could not be finished. Try again in a moment.";

/* `wren` speaks the second line of every chapter and is merged into `sam`. */
const SENTENCES = ['Alpha', 'Beta', 'Gamma'].flatMap((name, i) => [
  { id: 1, chapterId: i + 1, characterId: 'narr', text: `${name} first.` },
  { id: 2, chapterId: i + 1, characterId: 'wren', text: `${name} second.` },
]);
const CAST = ['narr', 'wren', 'sam'].map((id) => ({
  id,
  name: id,
  role: 'character',
  color: 'narrator',
  lines: 3,
  scenes: 3,
}));

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;

const inBook = (name: string): string => join(bookDir, '.audiobook', name);
const journalPath = (): string => inBook('restructure-edits-journal.json');

const OPS = {
  reorder: ['reorder', { order: [3, 1, 2] }],
  merge: ['merge', { chapterIds: [1, 2] }],
  split: ['split', { chapterId: 1, afterSentenceId: 1 }],
  rename: ['2/rename', { title: 'Renamed' }],
} as const;
type Op = keyof typeof OPS;
const change = (op: Op) =>
  request(app).post(`/api/books/${bookId}/chapters/${OPS[op][0]}`).send(OPS[op][1]);

const ROUTES = [
  ['manual merge', 'cast/merge'],
  ['accepted suggestion', 'cast/merge-suggestions/accept'],
] as const;
const mergeCast = (path: string, sourceId = 'wren') =>
  request(app).post(`/api/books/${bookId}/${path}`).send({ sourceId, targetId: 'sam' });

const sentences = () =>
  (
    JSON.parse(readFileSync(inBook('manuscript-edits.json'), 'utf8')) as {
      sentences: typeof SENTENCES;
    }
  ).sentences.map((s) => [s.chapterId, s.id, s.characterId, s.text]);
const suggestions = () =>
  (
    JSON.parse(readFileSync(inBook('cast-merge-suggestions.json'), 'utf8')) as {
      suggestions: unknown[];
    }
  ).suggestions.length;

const files = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(bookDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((p) => [p, readFileSync(p, 'base64')]),
  );

async function seedBook(): Promise<void> {
  Object.assign(spy, { holdWrite: false, holdRead: false, hideState: false });
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), BODY);
  writeFileSync(
    inBook('state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      language: null,
      schema: 1,
      chapters: [
        { id: 1, uuid: 'u-1', title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, uuid: 'u-2', title: 'Chapter Two', slug: '02-chapter-two' },
        { id: 3, uuid: 'u-3', title: 'Chapter Three', slug: '03-chapter-three' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  writeFileSync(inBook('manuscript-edits.json'), JSON.stringify({ sentences: SENTENCES }));
  writeFileSync(inBook('cast.json'), JSON.stringify({ characters: CAST }));
  writeFileSync(
    inBook('cast-merge-suggestions.json'),
    JSON.stringify({ suggestions: [{ sourceId: 'wren', targetId: 'sam', reason: 'same' }] }),
  );
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
}

/* The sentences as the change and then the merge leave them when nothing stops the change. */
async function wholeAfter(op: Op): Promise<ReturnType<typeof sentences>> {
  await request(app).get(`/api/books/${bookId}/state`); // as the page does (titles may refresh)
  expect((await change(op)).status).toBe(200);
  const whole = sentences().map(([c, i, who, text]) => [c, i, who === 'wren' ? 'sam' : who, text]);
  await seedBook();
  await request(app).get(`/api/books/${bookId}/state`);
  return whole;
}

/* The change writes state.json and fails on the sentences; the file is then free. */
async function stopped(op: Op): Promise<void> {
  spy.holdWrite = true;
  expect((await change(op)).status).toBeGreaterThanOrEqual(400);
  spy.holdWrite = false;
  expect(existsSync(journalPath())).toBe(true);
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-pending-merge-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { castMergeRouter } = await import('./cast-merge.js');
  const { castMergeSuggestionsRouter } = await import('./cast-merge-suggestions.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
  app.use('/api/books', castMergeRouter);
  app.use('/api/books', castMergeSuggestionsRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(seedBook);

describe.each(ROUTES)('%s after a stopped chapter change (#7048)', (_name, path) => {
  it.each(['reorder', 'merge', 'split'] as const)(
    '%s: finishes the change, then merges, and says the lines were renumbered',
    async (op) => {
      const whole = await wholeAfter(op);
      await stopped(op);

      const res = await mergeCast(path);

      expect(res.status).toBe(200);
      expect(sentences()).toEqual(whole);
      expect(existsSync(journalPath())).toBe(false);
      expect(res.body.sentencesRenumbered).toBe(true);
    },
  );

  it('rename: finishes the change and does not say lines were renumbered', async () => {
    const whole = await wholeAfter('rename');
    await stopped('rename');

    const res = await mergeCast(path);

    expect(res.status).toBe(200);
    expect(sentences()).toEqual(whole);
    expect(existsSync(journalPath())).toBe(false);
    expect(res.body).not.toHaveProperty('sentencesRenumbered');
  });

  it('says the lines were renumbered when the merge is then refused', async () => {
    await stopped('reorder');

    const res = await mergeCast(path, 'nobody');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Character "nobody" not found.', sentencesRenumbered: true });
    expect(existsSync(journalPath())).toBe(false);
  });

  it.each(['holdRead', 'holdWrite', 'hideState'] as const)(
    'answers restructure_pending and writes nothing when it cannot finish (%s)',
    async (hold) => {
      await stopped('reorder');
      const before = files();
      spy[hold] = true;

      const res = await mergeCast(path);
      spy[hold] = false;

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('restructure_pending');
      if (hold !== 'hideState') expect(res.body.error).toBe(PENDING);
      expect(files()).toEqual(before);
      expect(suggestions()).toBe(1);
    },
  );

  it('answers restructure_pending while a render is registered', async () => {
    await stopped('reorder');
    const { runBookJob } = await import('../workspace/book-jobs.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const job = (await runBookJob(bookId, 'render', () => held)) as { done: Promise<void> };
    const before = files();

    const res = await mergeCast(path);
    const during = files();
    release();
    await job.done;

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: PENDING, code: 'restructure_pending' });
    expect(during).toEqual(before);
  });

  it('adds nothing to the answers of a book without a journal', async () => {
    const refused = await mergeCast(path, 'nobody');
    const res = await mergeCast(path);

    expect(refused.body).toEqual({ error: 'Character "nobody" not found.' });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(
      path === 'cast/merge'
        ? ['characters', 'sourceId', 'mergeRevisions']
        : ['characters', 'mergeRevisions'],
    );
  });
});
