/* #3507 — a restructure must not turn a no-text chapter back into a failure.
 *
 * A no-text chapter is a finished analysis whose own cache key is `[]`
 * (`isNoTextChapter`). Every restructure route rebuilds the cache in 'replace'
 * mode from manuscript-edits.json, which never carries a `[]` chapter, so the
 * key was deleted for every no-text chapter in the book, touched or not. The
 * book then listed the chapter under `unattributedChapterIds` again, generation
 * took the no-own-key branch (chapter_failed) and export refused it.
 *
 * Pins, per route (rename, exclude, refresh-titles, reorder, merge, split):
 * the no-text chapter's `[]` take follows its chapter (by uuid) to its new id,
 * `GET /state` still lists it in `noTextChapterIds` and not in
 * `unattributedChapterIds`, and `isNoTextChapter` (the condition generation and
 * export skip on) holds at the new id.
 *
 * Pattern mirrors chapters-restructure.test.ts. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import express, { type Express } from 'express';
import request from 'supertest';

/* Pass-through spy: records every journal the route writes so a test can read the
   carry map the route itself built (the journal is cleared once the route finishes). */
const journalWrites = vi.hoisted(() => [] as Array<{ carryNoText?: Record<number, number> }>);
vi.mock('../workspace/restructure-edits-journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/restructure-edits-journal.js')>();
  return {
    ...actual,
    writeRestructureEditsJournal: (...args: Parameters<typeof actual.writeRestructureEditsJournal>) => {
      journalWrites.push(args[1] as never);
      return actual.writeRestructureEditsJournal(...args);
    },
  };
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(__dirname, '..', '..');
const CACHE_DIR = join(SERVER_ROOT, 'handoff', 'cache');

const AUTHOR = 'NoText Carry Test';
const SERIES = 'Standalones';
const TITLE = 'NoText Carry Test Book';
const MANUSCRIPT_ID = 'm_notext_carry_test';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let cachePath: string;

/* Chapter Three is an ornament-only body: `isBodyEmpty` does not prune it, so it
   survives every restructure as a chapter with no sentences. The markdown parser
   drops such a chapter, so the book's four chapters are carried by a persisted
   manuscript-hints.json (seedHints) instead of a fresh parse. */
const MANUSCRIPT_BODY =
  '# Chapter One\n\nAlpha first.\nAlpha second.\n\n# Chapter Two\n\nBeta first.\nBeta second.\n\n# Chapter Three\n\n* * *\n\n# Chapter Four\n\nDelta first.\nDelta second.\n';

const UUIDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
];
const BODIES = [
  'Alpha first. Alpha second.',
  'Beta first. Beta second.',
  '* * *',
  'Delta first. Delta second.',
];

function seedHints(): void {
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-hints.json'),
    JSON.stringify({
      schema: 1,
      entries: [
        {
          manuscriptId: MANUSCRIPT_ID,
          manuscriptFile: 'manuscript.md',
          sourceSha256: createHash('sha256').update(readFileSync(join(bookDir, 'manuscript.md'))).digest('hex'),
          writtenAt: new Date().toISOString(),
          chapters: BODIES.map((body, i) => ({ id: i + 1, uuid: UUIDS[i], body })),
        },
      ],
    }),
  );
}

const sentence = (chapterId: number, id: number, text: string) => ({
  id,
  chapterId,
  characterId: 'narrator',
  confidence: 0.9,
  text,
});

function seedState(): void {
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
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
      chapters: [
        { id: 1, uuid: UUIDS[0], title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, uuid: UUIDS[1], title: 'Chapter Two', slug: '02-chapter-two' },
        { id: 3, uuid: UUIDS[2], title: 'Chapter Three', slug: '03-chapter-three' },
        { id: 4, uuid: UUIDS[3], title: 'Chapter Four', slug: '04-chapter-four' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
}

function seedManuscriptEdits(): void {
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({
      sentences: [
        sentence(1, 1, 'Alpha first.'),
        sentence(1, 2, 'Alpha second.'),
        sentence(2, 1, 'Beta first.'),
        sentence(2, 2, 'Beta second.'),
        sentence(4, 1, 'Delta first.'),
        sentence(4, 2, 'Delta second.'),
      ],
    }),
  );
}

async function seedCache(): Promise<void> {
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(MANUSCRIPT_ID, {
    stage1: {
      characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
      chapters: [
        { id: 1, title: 'Chapter One' },
        { id: 2, title: 'Chapter Two' },
        { id: 3, title: 'Chapter Three' },
        { id: 4, title: 'Chapter Four' },
      ],
    },
    chapters: {
      1: [sentence(1, 1, 'Alpha first.'), sentence(1, 2, 'Alpha second.')],
      2: [sentence(2, 1, 'Beta first.'), sentence(2, 2, 'Beta second.')],
      3: [],
      4: [sentence(4, 1, 'Delta first.'), sentence(4, 2, 'Delta second.')],
    },
  } as never);
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-notext-carry-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  cachePath = join(CACHE_DIR, `${MANUSCRIPT_ID}.json`);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (cachePath && existsSync(cachePath)) rmSync(cachePath, { force: true });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT_BODY);
  seedState();
  seedManuscriptEdits();
  seedHints();
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  await seedCache();
  const { removeManuscript } = await import('../store/manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);
});

function chapterIdByTitle(title: string): number {
  const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8')) as {
    chapters: Array<{ id: number; title: string }>;
  };
  const found = state.chapters.find((c) => c.title === title);
  if (!found) throw new Error(`no chapter titled ${title}`);
  return found.id;
}

async function expectChapterThreeStillNoText(): Promise<void> {
  const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
  const newId = chapterIdByTitle('Chapter Three');
  const cache = await loadAnalysisCache(MANUSCRIPT_ID);
  expect(isNoTextChapter(cache, newId)).toBe(true);
  const res = await request(app).get(`/api/books/${bookId}/state`);
  expect(res.status).toBe(200);
  expect(res.body.analysis.noTextChapterIds).toEqual([newId]);
  expect(res.body.analysis.unattributedChapterIds).toEqual([]);
}

describe('restructure keeps a no-text chapter no-text (#3507)', () => {
  it('baseline: the seeded book lists chapter 3 as no-text', async () => {
    await expectChapterThreeStillNoText();
  });

  it('rename of an unrelated chapter', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/rename`)
      .send({ title: 'Prologue' });
    expect(res.status).toBe(200);
    await expectChapterThreeStillNoText();
  });

  it('exclude of an unrelated chapter', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/exclude`)
      .send({ chapterIds: [1], excluded: true });
    expect(res.status).toBe(200);
    await expectChapterThreeStillNoText();
  });

  it('refresh-titles', async () => {
    const res = await request(app).post(`/api/books/${bookId}/chapters/refresh-titles`).send({});
    expect(res.status).toBe(200);
    await expectChapterThreeStillNoText();
  });

  it('reorder moves the no-text chapter to its new id', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/reorder`)
      .send({ order: [3, 1, 2, 4] });
    expect(res.status).toBe(200);
    expect(chapterIdByTitle('Chapter Three')).toBe(1);
    await expectChapterThreeStillNoText();
  });

  it('merge of two other chapters renumbers the no-text chapter', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/merge`)
      .send({ chapterIds: [1, 2] });
    expect(res.status).toBe(200);
    expect(chapterIdByTitle('Chapter Three')).toBe(2);
    await expectChapterThreeStillNoText();
  });

  it('split of another chapter renumbers the no-text chapter', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/split`)
      .send({ chapterId: 1, afterSentenceId: 1 });
    expect(res.status).toBe(200);
    expect(chapterIdByTitle('Chapter Three')).toBe(4);
    await expectChapterThreeStillNoText();
  });

  it("a stale failure record at the no-text chapter's new id does not shadow it", async () => {
    /* Chapter Two has a failure record; merging [1, 2] renumbers Chapter Three
       to id 2, where that record is keyed by the pre-restructure id. */
    const { mutateAnalysisCache } = await import('../store/analysis-cache.js');
    await mutateAnalysisCache(MANUSCRIPT_ID, {
      fields: {
        failedChapterIds: [2],
        failedChapterErrors: {
          '2': { code: 'unknown', message: 'boom', remediation: '', phase: 'attribution' },
        },
      },
    });
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/merge`)
      .send({ chapterIds: [1, 2] });
    expect(res.status).toBe(200);
    expect(chapterIdByTitle('Chapter Three')).toBe(2);
    await expectChapterThreeStillNoText();
  });

  it('merge [3, 4] writes a journal whose carry map sends 4 to the survivor 3', async () => {
    /* The journal is what a crash-replay reads: without mergedSources its carry
       would be {3: 3} and a replayed merge with 4 unanalysed would mark the merged
       chapter no-text (#3507). */
    journalWrites.length = 0;
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/merge`)
      .send({ chapterIds: [3, 4] });
    expect(res.status).toBe(200);
    expect(journalWrites).toHaveLength(1);
    expect(journalWrites[0].carryNoText?.[3]).toBe(3);
    expect(journalWrites[0].carryNoText?.[4]).toBe(3);
  });

  it('merge of the no-text chapter into a chapter with text does not leave a [] key', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/merge`)
      .send({ chapterIds: [2, 3] });
    expect(res.status).toBe(200);
    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(cache.chapters[2].length).toBeGreaterThan(0);
    const state = await request(app).get(`/api/books/${bookId}/state`);
    expect(state.body.analysis.noTextChapterIds).toEqual([]);
  });

  /* Chapter 3 is the survivor of merge [3, 4] (a merge keeps its first member's
     uuid). The map by uuid alone cannot tell "still only the ornament" from "now also
     holds chapter 4's text": the carry needs every source chapter to be no-text. */
  describe('merge of the no-text chapter with the chapter after it', () => {
    async function leaveChapterFourUnanalysed(withFailure: boolean): Promise<void> {
      const edits = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), 'utf8')) as {
        sentences: Array<{ chapterId: number }>;
      };
      edits.sentences = edits.sentences.filter((s) => s.chapterId !== 4);
      writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify(edits));
      const { mutateAnalysisCache } = await import('../store/analysis-cache.js');
      await mutateAnalysisCache(MANUSCRIPT_ID, {
        transform: (cache) => {
          delete cache.chapters[4];
          if (withFailure) {
            cache.failedChapterIds = [4];
            cache.failedChapterErrors = {
              '4': { code: 'unknown', message: 'boom', remediation: '', phase: 'attribution' },
            };
          }
          return cache;
        },
      });
    }

    for (const withFailure of [false, true]) {
      it(`4 unanalysed${withFailure ? ' with a failure record' : ''}: the merged chapter is not no-text`, async () => {
        await leaveChapterFourUnanalysed(withFailure);
        const res = await request(app)
          .post(`/api/books/${bookId}/chapters/merge`)
          .send({ chapterIds: [3, 4] });
        expect(res.status).toBe(200);
        const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
        const cache = await loadAnalysisCache(MANUSCRIPT_ID);
        expect(isNoTextChapter(cache, 3)).toBe(false);
        const state = await request(app).get(`/api/books/${bookId}/state`);
        expect(state.body.analysis.noTextChapterIds).toEqual([]);
        expect(state.body.analysis.unattributedChapterIds).toContain(3);
      });
    }

    it('4 analysed: the merged chapter holds 4 text and is not no-text', async () => {
      const res = await request(app)
        .post(`/api/books/${bookId}/chapters/merge`)
        .send({ chapterIds: [3, 4] });
      expect(res.status).toBe(200);
      const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
      const cache = await loadAnalysisCache(MANUSCRIPT_ID);
      expect(isNoTextChapter(cache, 3)).toBe(false);
      expect(cache.chapters[3].length).toBeGreaterThan(0);
      const state = await request(app).get(`/api/books/${bookId}/state`);
      expect(state.body.analysis.noTextChapterIds).toEqual([]);
      expect(state.body.analysis.unattributedChapterIds).toEqual([]);
    });
  });
});

/* The owner's ruling (2026-12-04): only a merge survivor whose members are ALL no-text is kept out
   of the restructure reset. Any merge or split involving a text chapter still resets into the
   cache's pending set and `restructureResetChapterIds`. Read off the cache directly: for a confirmed
   book GET /state filters an edits-carried survivor out of `unattributedChapterIds` regardless, so
   the route-level view cannot tell a reset survivor from an unreset one. */
describe('the restructure reset still covers a text chapter (#3507)', () => {
  async function resetIds(): Promise<{ pending: number[]; reset: number[] }> {
    const { loadAnalysisCache } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    return {
      pending: cache.pendingAttributionChapterIds ?? [],
      reset: cache.restructureResetChapterIds ?? [],
    };
  }

  it('merge [1, 2] (both text): the survivor 1 is reset', async () => {
    const res = await request(app).post(`/api/books/${bookId}/chapters/merge`).send({ chapterIds: [1, 2] });
    expect(res.status).toBe(200);
    const { pending, reset } = await resetIds();
    expect(pending).toContain(1);
    expect(reset).toContain(1);
  });

  it('merge [3, 4] (no-text + analysed text): the survivor 3 is reset', async () => {
    const res = await request(app).post(`/api/books/${bookId}/chapters/merge`).send({ chapterIds: [3, 4] });
    expect(res.status).toBe(200);
    const { pending, reset } = await resetIds();
    expect(pending).toContain(3);
    expect(reset).toContain(3);
  });

  it('split of chapter 1: both halves [1, 2] are reset', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/split`)
      .send({ chapterId: 1, afterSentenceId: 1 });
    expect(res.status).toBe(200);
    const { pending, reset } = await resetIds();
    expect(pending).toEqual(expect.arrayContaining([1, 2]));
    expect(reset).toEqual(expect.arrayContaining([1, 2]));
  });

  it('merge of two no-text chapters: the survivor is NOT reset', async () => {
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    const edits = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), 'utf8')) as {
      sentences: Array<{ chapterId: number }>;
    };
    edits.sentences = edits.sentences.filter((s) => s.chapterId !== 4);
    writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify(edits));
    await saveAnalysisCache(MANUSCRIPT_ID, {
      stage1: { characters: [], chapters: [] },
      chapters: { 1: [sentence(1, 1, 'Alpha first.')], 2: [sentence(2, 1, 'Beta first.')], 3: [], 4: [] },
    } as never);
    const res = await request(app).post(`/api/books/${bookId}/chapters/merge`).send({ chapterIds: [3, 4] });
    expect(res.status).toBe(200);
    const { pending, reset } = await resetIds();
    expect(pending).not.toContain(3);
    expect(reset).not.toContain(3);
  });
});

/* A book whose every included chapter is no-text has zero sentences in
   manuscript-edits.json. `rebuildCacheFromEdits` used to clear the whole cache
   on zero sentences in replace mode, before the carry could apply: the `[]`
   keys and `stage1` were lost on a rename. */
describe('restructure of an all-no-text book (#3507)', () => {
  beforeEach(async () => {
    const orn = '* * *';
    writeFileSync(
      join(bookDir, 'manuscript.md'),
      `# Chapter One\n\n${orn}\n\n# Chapter Two\n\n${orn}\n`,
    );
    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    state.chapters = state.chapters.slice(0, 2);
    writeFileSync(join(bookDir, '.audiobook', 'state.json'), JSON.stringify(state));
    writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: [] }));
    writeFileSync(
      join(bookDir, '.audiobook', 'manuscript-hints.json'),
      JSON.stringify({
        schema: 1,
        entries: [
          {
            manuscriptId: MANUSCRIPT_ID,
            manuscriptFile: 'manuscript.md',
            sourceSha256: createHash('sha256')
              .update(readFileSync(join(bookDir, 'manuscript.md')))
              .digest('hex'),
            writtenAt: new Date().toISOString(),
            chapters: [
              { id: 1, uuid: UUIDS[0], body: orn },
              { id: 2, uuid: UUIDS[1], body: orn },
            ],
          },
        ],
      }),
    );
    rmSync(cachePath, { force: true });
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(MANUSCRIPT_ID, {
      stage1: {
        characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
        chapters: [
          { id: 1, title: 'Chapter One' },
          { id: 2, title: 'Chapter Two' },
        ],
      },
      chapters: { 1: [], 2: [] },
    } as never);
  });

  it('rename keeps every [] key and stage1', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/rename`)
      .send({ title: 'Prologue' });
    expect(res.status).toBe(200);
    const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(isNoTextChapter(cache, 1)).toBe(true);
    expect(isNoTextChapter(cache, 2)).toBe(true);
    expect(cache.stage1?.characters).toHaveLength(1);
    const state = await request(app).get(`/api/books/${bookId}/state`);
    expect(state.status).toBe(200);
    expect(state.body.analysis.noTextChapterIds).toEqual([1, 2]);
    expect(state.body.analysis.unattributedChapterIds).toEqual([]);
  });

  it('merge of two no-text chapters stays no-text', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/merge`)
      .send({ chapterIds: [1, 2] });
    expect(res.status).toBe(200);
    const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(isNoTextChapter(cache, 1)).toBe(true);
    const state = await request(app).get(`/api/books/${bookId}/state`);
    expect(state.body.analysis.noTextChapterIds).toEqual([1]);
    expect(state.body.analysis.unattributedChapterIds).toEqual([]);
  });
});
