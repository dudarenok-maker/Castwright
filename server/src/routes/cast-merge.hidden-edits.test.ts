/* #6933 -- a merge of characters over a manuscript-edits.json that is hidden must not answer
 * "done" while the lines stay with the character that is gone. Real routes, real files, and the
 * waits of production; only the file is moved away. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const spy = vi.hoisted(() => {
  /* Before any module reads them: this file waits as production does. */
  delete (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs;
  delete (globalThis as { castwrightHiddenEditsWaitMs?: number }).castwrightHiddenEditsWaitMs;
  return {
    /* Reads of the edits so far; at the `hideAt`th (0: never) the file goes away for 75 ms. */
    reads: 0,
    hideAt: 0,
    back: null as null | Promise<void>,
    /* The next write of the edits fails; or the file is gone for good right after it. */
    failWrite: false,
    loseAfterWrite: false,
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      const path = String(args[0]);
      if (path.endsWith('manuscript-edits.json') && ++spy.reads === spy.hideAt) {
        renameSync(path, `${path}.away`);
        spy.back = new Promise((done) =>
          setTimeout(() => {
            renameSync(`${path}.away`, path);
            done();
          }, 75),
        );
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: (async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      const isEdits = String(args[0]).endsWith('manuscript-edits.json');
      if (isEdits && spy.failWrite) {
        spy.failWrite = false;
        throw new Error('mock write failure');
      }
      await real.writeJsonAtomic(...args);
      if (isEdits && spy.loseAfterWrite) rmSync(String(args[0]));
    }) as typeof real.writeJsonAtomic,
  };
});

const AUTHOR = 'Hidden Merge Test';
const TITLE = 'Hidden Merge Test Book';
const MANUSCRIPT_ID = 'm_hidden_merge_test';
const REFUSAL = {
  error:
    "Castwright could not read this book's sentences, so nothing was changed. Try again in a moment. If it keeps happening, open the manuscript view. If it shows the lines, change who speaks one of them to save them all again, then check your latest changes. If it shows none, reload the page. If there are still none, use Re-analyse (or Retry) on every chapter in the Generate view, twice.",
  code: 'sentences_unreadable',
};

/* `wren` speaks the second line of both chapters and is merged into `sam`. */
const SENTENCES = ['Alpha', 'Beta'].flatMap((name, i) => [
  { id: 1, chapterId: i + 1, characterId: 'narr', text: `${name} first.` },
  { id: 2, chapterId: i + 1, characterId: 'wren', text: `${name} second.` },
]);
const CAST = ['narr', 'wren', 'sam'].map((id) => ({
  id,
  name: id,
  role: 'character',
  color: 'narrator',
  lines: 2,
  scenes: 2,
}));

let workspaceRoot: string;
let bookDir: string;
let cachePath: string;
let app: Express;
let bookId: string;

const inBook = (name: string): string => join(bookDir, '.audiobook', name);
const editsPath = (): string => inBook('manuscript-edits.json');

const ROUTES = [
  ['manual merge', 'cast/merge'],
  ['accepted suggestion', 'cast/merge-suggestions/accept'],
] as const;

async function merge(path: string) {
  const started = performance.now();
  const res = await request(app)
    .post(`/api/books/${bookId}/${path}`)
    .send({ sourceId: 'wren', targetId: 'sam' });
  return { res, ms: Math.round(performance.now() - started) };
}

/* Every file of the book and of its analysis cache, byte for byte. */
const files = (): Record<string, string> => ({
  ...Object.fromEntries(
    readdirSync(bookDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .map((p) => [p, readFileSync(p, 'base64')]),
  ),
  cache: existsSync(cachePath) ? readFileSync(cachePath, 'base64') : '',
});

const speakers = (): string[] =>
  (JSON.parse(readFileSync(editsPath(), 'utf8')) as { sentences: typeof SENTENCES }).sentences.map(
    (s) => s.characterId,
  );
const castIds = (): string[] =>
  (JSON.parse(readFileSync(inBook('cast.json'), 'utf8')) as { characters: typeof CAST }).characters.map(
    (c) => c.id,
  );
const suggestions = (): number =>
  (JSON.parse(readFileSync(inBook('cast-merge-suggestions.json'), 'utf8')) as { suggestions: unknown[] })
    .suggestions.length;

function seedState(castConfirmed: boolean): void {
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
      castConfirmed,
      language: null,
      schema: 1,
      chapters: [
        { id: 1, uuid: 'u-1', title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, uuid: 'u-2', title: 'Chapter Two', slug: '02-chapter-two' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
}

async function seedCache(chapters: Record<number, typeof SENTENCES>): Promise<void> {
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(MANUSCRIPT_ID, { version: 2, chapters } as never);
}

async function seedBook(): Promise<void> {
  await spy.back;
  Object.assign(spy, { reads: 0, hideAt: 0, back: null, failWrite: false, loseAfterWrite: false });
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, 'manuscript.md'),
    '# Chapter One\n\nAlpha first.\nAlpha second.\n\n# Chapter Two\n\nBeta first.\nBeta second.\n',
  );
  seedState(true);
  writeFileSync(editsPath(), JSON.stringify({ sentences: SENTENCES }));
  writeFileSync(inBook('cast.json'), JSON.stringify({ characters: CAST }));
  writeFileSync(
    inBook('cast-merge-suggestions.json'),
    JSON.stringify({ suggestions: [{ sourceId: 'wren', targetId: 'sam', reason: 'same' }] }),
  );
  await seedCache({
    1: SENTENCES.filter((s) => s.chapterId === 1),
    2: SENTENCES.filter((s) => s.chapterId === 2),
  });
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-hidden-merge-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { castMergeRouter } = await import('./cast-merge.js');
  const { castMergeSuggestionsRouter } = await import('./cast-merge-suggestions.js');
  const { makeBookId, analysisCacheDir } = await import('../workspace/paths.js');
  mkdirSync(analysisCacheDir(), { recursive: true });
  cachePath = join(analysisCacheDir(), `${MANUSCRIPT_ID}.json`);
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', chaptersRestructureRouter);
  app.use('/api/books', castMergeRouter);
  app.use('/api/books', castMergeSuggestionsRouter);
});

afterAll(async () => {
  await spy.back;
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(seedBook);

describe.each(ROUTES)('%s over a hidden sentences file (#6933)', (name, path) => {
  /* Red when: a merge answers 200 with a line on the merged-away character, or a refused one
     has written something. */
  it('hidden for 75 ms from any read on, the merge is complete or changes nothing', async () => {
    expect((await merge(path)).res.status).toBe(200);
    const reads = spy.reads;
    expect(reads).toBeGreaterThan(0);

    const rows: string[] = [];
    const bad: string[] = [];
    for (let k = 1; k <= reads; k++) {
      await seedBook();
      const before = files();
      spy.hideAt = k;
      const { res } = await merge(path);
      expect(spy.back, `read ${k} was not made`).not.toBeNull();
      await spy.back;

      const left = speakers().filter((who) => who === 'wren').length;
      const merged = !castIds().includes('wren');
      const unchanged = JSON.stringify(files()) === JSON.stringify(before);
      const row = `${name}, hidden from read ${k} of ${reads}: ${res.status}, merged away: ${merged}, lines left behind: ${left}, files unchanged: ${unchanged}`;
      rows.push(row);
      const complete = res.status === 200 && merged && left === 0;
      const refused = res.status === 409 && res.body.code === 'sentences_unreadable' && unchanged;
      if (!complete && !refused) bad.push(row);
    }
    console.log(rows.join('\n'));
    expect(bad).toEqual([]);
  });

  /* Red when: the merge does not wait for the file before it takes the cast lock. */
  it('hidden for 75 ms when the merge starts, it completes', async () => {
    spy.hideAt = 1;
    const { res } = await merge(path);
    expect(spy.back).not.toBeNull();
    await spy.back;

    expect(res.status).toBe(200);
    expect(castIds()).toEqual(['narr', 'sam']);
    expect(speakers().filter((who) => who === 'wren')).toEqual([]);
  });

  /* Red when: the refusal is taken out, or made after a file has been written. */
  it('gone for good on a book with sentences: refused, and no file changes', async () => {
    rmSync(editsPath());
    const before = files();

    const { res } = await merge(path);

    expect([res.status, res.body]).toEqual([409, REFUSAL]);
    expect(files()).toEqual(before);
    expect(suggestions()).toBe(1);
  });

  /* Red when: a book is refused, or waited for, without asking for the sign. */
  it('a book without sentences and without the file merges without a wait', async () => {
    seedState(false);
    await seedCache({});
    rmSync(editsPath());

    const { res, ms } = await merge(path);

    console.log(`[#6933] ${name}, new book without sentences: ${ms} ms, ${spy.reads} read(s)`);
    expect(res.status).toBe(200);
    expect(castIds()).toEqual(['narr', 'sam']);
    expect(existsSync(editsPath())).toBe(false);
    expect(ms).toBeLessThan(950);
  });

  it('says the lines were renumbered when a finished change is followed by a refusal', async () => {
    spy.failWrite = true;
    const stopped = await request(app)
      .post(`/api/books/${bookId}/chapters/reorder`)
      .send({ order: [2, 1] });
    expect(stopped.status).toBe(500);
    expect(existsSync(inBook('restructure-edits-journal.json'))).toBe(true);
    spy.loseAfterWrite = true;

    const { res } = await merge(path);

    expect([res.status, res.body]).toEqual([409, { ...REFUSAL, sentencesRenumbered: true }]);
    expect(existsSync(inBook('restructure-edits-journal.json'))).toBe(false);
    expect(castIds()).toContain('wren');
    expect(suggestions()).toBe(1);
  });
});
