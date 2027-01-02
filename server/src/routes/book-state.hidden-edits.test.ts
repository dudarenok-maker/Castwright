/* #6933 -- opening a book while manuscript-edits.json is hidden for a moment must not answer with
 * the older lines of the analysis cache. Real route, real files, and the waits of production. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
    /* Reads of the edits so far. */
    reads: 0,
    held: false,
    /* From the `hideAt`th read (0: never) the file is not found for 75 ms. */
    hideAt: 0,
    hiddenUntil: 0,
    /* Run once, right after the route has found its book. */
    onLocate: null as null | (() => void),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      if (String(args[0]).endsWith('manuscript-edits.json')) {
        if (++spy.reads === spy.hideAt) spy.hiddenUntil = Date.now() + 75;
        if (Date.now() < spy.hiddenUntil) throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
        if (spy.held) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return real.readFile(...args);
    }) as typeof real.readFile,
  };
});
vi.mock('../workspace/scan.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/scan.js')>();
  return {
    ...real,
    findBookByBookId: (async (...args: Parameters<typeof real.findBookByBookId>) => {
      const found = await real.findBookByBookId(...args);
      spy.onLocate?.();
      spy.onLocate = null;
      return found;
    }) as typeof real.findBookByBookId,
  };
});

const AUTHOR = 'Hidden Open Test';
const TITLE = 'Hidden Open Test Book';
const MANUSCRIPT_ID = 'm_hidden_open_test';

/* The cache holds the lines as the analysis made them. */
const CACHED = [
  { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
  { id: 2, chapterId: 1, characterId: 'narr', text: 'Alpha second.' },
];
/* The user joined line 2 into line 1 and changed who speaks it. */
const EDITED = [{ id: 1, chapterId: 1, characterId: 'sam', text: 'Alpha first. Alpha second.' }];
const MARKS = ['1:2'];

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let titleVersion: number;

const inBook = (name: string): string => join(bookDir, '.audiobook', name);
const editsPath = (): string => inBook('manuscript-edits.json');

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
      /* Nothing left to migrate, so the route goes straight to its reads. */
      chapterTitleParserVersion: titleVersion,
      chapters: [{ id: 1, uuid: 'u-1', title: 'Chapter One', slug: '01-chapter-one' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
}

async function open() {
  spy.reads = 0;
  const started = performance.now();
  const res = await request(app).get(`/api/books/${bookId}/state`);
  return { res, ms: Math.round(performance.now() - started) };
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-hidden-open-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  titleVersion = (await import('../parsers/version.js')).CHAPTER_TITLE_PARSER_VERSION;
  bookId = makeBookId(AUTHOR, 'Standalones', TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, 'Standalones', TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  Object.assign(spy, { reads: 0, held: false, hideAt: 0, hiddenUntil: 0, onLocate: null });
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), '# Chapter One\n\nAlpha first.\nAlpha second.\n');
  seedState(true);
  writeFileSync(editsPath(), JSON.stringify({ sentences: EDITED, mergedAwayKeys: MARKS }));
  writeFileSync(inBook('cast.json'), JSON.stringify({ characters: [] }));
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(MANUSCRIPT_ID, { version: 2, chapters: { 1: CACHED } } as never);
});

describe('opening a book over a hidden sentences file (#6933)', () => {
  /* Red when: the route looks for the file once only. */
  it('hidden for 75 ms, the answer holds the lines and marks of the file', async () => {
    const away = `${editsPath()}.away`;
    let back: Promise<void> | undefined;
    spy.onLocate = () => {
      renameSync(editsPath(), away);
      back = new Promise((done) =>
        setTimeout(() => {
          renameSync(away, editsPath());
          done();
        }, 75),
      );
    };
    const { res } = await open();
    expect(back).toBeDefined();
    await back;
    expect(res.status).toBe(200);
    expect(res.body.manuscriptEdits).toEqual({ sentences: EDITED, mergedAwayKeys: MARKS });
  });

  /* Red when: the emptied-chapter mark is read from the file a second time. */
  it('hidden for 75 ms from the second read on, an emptied chapter stays complete', async () => {
    writeFileSync(
      editsPath(),
      JSON.stringify({ sentences: EDITED, mergedAwayKeys: MARKS, emptiedChapterIds: [2] }),
    );
    const state = JSON.parse(readFileSync(inBook('state.json'), 'utf8')) as { chapters: unknown[] };
    state.chapters.push({ id: 2, uuid: 'u-2', title: 'Chapter Two', slug: '02-chapter-two' });
    writeFileSync(inBook('state.json'), JSON.stringify(state));
    spy.hideAt = 2;
    const { res } = await open();
    expect(res.status).toBe(200);
    expect(res.body.analysis.noTextChapterIds).toEqual([2]);
    expect(res.body.analysis.unattributedChapterIds).toEqual([]);
  });

  it('a file that is really gone gives the cached lines after about a second', async () => {
    rmSync(editsPath());
    const { res, ms } = await open();
    console.log(`[#6933] file gone, book with sentences: ${ms} ms`);
    expect(res.status).toBe(200);
    expect(res.body.manuscriptEdits).toEqual({ sentences: CACHED });
    expect(ms).toBeGreaterThanOrEqual(950);
    expect(ms).toBeLessThan(5000);
  });

  /* Red when: the wait is made without asking for the sign. */
  it('a new book without sentences is not waited for', async () => {
    seedState(false);
    rmSync(editsPath());
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(MANUSCRIPT_ID, { version: 2, chapters: {} } as never);
    await open();
    const { res, ms } = await open();
    console.log(`[#6933] new book without sentences: ${ms} ms, ${spy.reads} read(s)`);
    expect(res.status).toBe(200);
    expect(res.body.manuscriptEdits).toBeNull();
    expect(spy.reads).toBeLessThanOrEqual(1);
  });

  it.each([
    [
      'held by another program',
      (): void => {
        spy.held = true;
      },
    ],
    ['damaged', () => writeFileSync(editsPath(), '{ torn')],
  ] as const)('a file that is %s answers as before', async (name, arm) => {
    arm();
    const { res } = await open();
    spy.held = false;
    console.log(`[#6933] ${name}: ${res.status} ${JSON.stringify(res.body)}`);
    expect(existsSync(editsPath())).toBe(true);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to read book state.' });
  });
});

/* The manuscript save: the guard against an empty list and the mark of an emptied chapter both
   need the lines that are there. */
const TWO_CHAPTERS = [
  { id: 1, chapterId: 1, characterId: 'narr', text: 'Alpha first.' },
  { id: 1, chapterId: 2, characterId: 'narr', text: 'Beta first.' },
];
const REFUSED = {
  error: expect.stringContaining("Castwright could not read this book's sentences"),
  code: 'sentences_unreadable',
};

async function save(sentences: unknown[], baseRevision?: Record<string, string>) {
  spy.reads = 0;
  const started = performance.now();
  const res = await request(app)
    .put(`/api/books/${bookId}/state`)
    .send({ slice: 'manuscript', patch: { sentences }, ...(baseRevision ? { baseRevision } : {}) });
  return { res, ms: Math.round(performance.now() - started) };
}
const saved = () => JSON.parse(readFileSync(editsPath(), 'utf8')) as Record<string, unknown>;

describe('a sentence save over a hidden sentences file (#6933)', () => {
  beforeEach(() => writeFileSync(editsPath(), JSON.stringify({ sentences: TWO_CHAPTERS })));

  /* Red when: a miss is taken for "no file", before the lock or under it. */
  it.each([1, 2])('hidden for 75 ms from read %i, the emptied chapter is marked', async (n) => {
    spy.hideAt = n;
    const { res } = await save([TWO_CHAPTERS[0]]);
    console.log(
      `[#6933] save, hidden from read ${n}: ${res.status}, ${spy.reads} read(s), mark ${JSON.stringify(saved().emptiedChapterIds)}`,
    );
    expect(spy.reads).toBeGreaterThanOrEqual(n);
    expect(res.status).toBe(200);
    expect(saved().emptiedChapterIds).toEqual([2]);
  });

  /* Red when: the empty list is judged after the out-of-date check (the case with a revision). */
  it.each([
    ['without a revision', false],
    ['with a revision', true],
  ])('an empty list while the file is gone is refused, %s', async (_name, based) => {
    const base = based ? (await save(TWO_CHAPTERS)).res.body.revision : undefined;
    if (based) expect(base.sentences).toEqual(expect.any(String));
    rmSync(editsPath());
    const { res, ms } = await save([], base);
    console.log(`[#6933] empty save, file gone: ${res.status} ${res.body.code} after ${ms} ms`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual(REFUSED);
    expect(existsSync(editsPath())).toBe(false);
  });

  /* Red when: a save with lines is refused too. It is the way out for a file that is really gone. */
  it('a list with lines over an absent file is saved', async () => {
    rmSync(editsPath());
    const { res } = await save([TWO_CHAPTERS[0]]);
    expect(res.status).toBe(200);
    expect(saved().sentences).toEqual([TWO_CHAPTERS[0]]);
  });

  it('the first save of a new book without sentences is not waited for', async () => {
    seedState(false);
    rmSync(editsPath());
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(MANUSCRIPT_ID, { version: 2, chapters: {} } as never);
    const { res, ms } = await save([]);
    console.log(`[#6933] first save, new book: ${res.status}, ${ms} ms, ${spy.reads} read(s)`);
    expect(res.status).toBe(200);
    expect(spy.reads).toBeLessThanOrEqual(2);
    expect(ms).toBeLessThan(950);
  });
});
