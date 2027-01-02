/* #7044 -- the new piece of a split line survives a reload when a re-analysis has taken an
   excluded chapter's lines out of the edits while the analysis cache keeps them. Real chapter,
   book-state and analyzer job code against stub analyzers (the harness of
   analysis.restructure-recast.test.ts). The split is numbered as the page numbers it. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import type { CharacterOutput, SentenceOutput } from '../handoff/schemas.js';
import type { AnalysisJob } from './analysis.js';

type G = Record<string, unknown>;
const g = globalThis as G;

vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: () => (globalThis as G).__sar_selection,
    isPerPhaseModelSelectionActive: () => false,
  };
});

const AUTHOR = 'Split After Reanalysis Author';
const SERIES = 'Standalones';
const MODEL = 'gemini-3.6-flash';
const TITLES = ['Chapter One', 'Chapter Two', 'Chapter Three'];
/* Chapters of 8, 4 and 5 lines. */
const LINES = [8, 4, 5].map((count, c) =>
  Array.from({ length: count }, (_, i) =>
    i === 0
      ? '"The plan is set." Silence followed.'
      : `Clock ${c + 1} tick ${i + 1} ran on quietly.`,
  ),
);

let workspaceRoot: string;
let app: Express;
const originalCoverageRetries = process.env.STAGE2_COVERAGE_RETRIES;
const seeded: string[] = [];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-split-after-reanalysis-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.STAGE2_COVERAGE_RETRIES = '0';
  await import('./analysis.js');
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const { bookStateRouter } = await import('./book-state.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
}, 120_000);

afterEach(async () => {
  delete g.__sar_selection;
  const { clearAnalysisCache } = await import('../store/analysis-cache.js');
  const { removeManuscript } = await import('../store/manuscripts.js');
  for (const id of seeded.splice(0)) {
    removeManuscript(id);
    await clearAnalysisCache(id);
  }
});

afterAll(() => {
  if (workspaceRoot)
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  if (originalCoverageRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
  else process.env.STAGE2_COVERAGE_RETRIES = originalCoverageRetries;
});

const nova: CharacterOutput = {
  id: 'nova',
  name: 'Nova',
  role: 'character',
  color: '#abc',
  evidence: [{ quote: 'The plan is set.' }],
};

/* The page's slice, by path: it is outside this package's rootDir, so tsc must not follow. */
const pageSlice = () =>
  import(
    /* @vite-ignore */ new URL('../../../src/store/manuscript-slice.ts', import.meta.url).href
  );

/* A book past Confirm: stage1, a cast and a take for every chapter. */
async function seedBook(
  label: string,
  takes?: SentenceOutput[][],
  edits?: SentenceOutput[],
  chapters = TITLES.length,
) {
  const titles = TITLES.slice(0, chapters);
  const manuscriptId = `test-sar-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const title = `Split After Reanalysis ${label}`;
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const { makeBookId } = await import('../workspace/paths.js');
  const bookId = makeBookId(AUTHOR, SERIES, title);
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      language: 'en',
      chapters: titles.map((t, i) => ({
        id: i + 1,
        title: t,
        slug: `0${i + 1}-${t.toLowerCase().replace(' ', '-')}`,
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    join(bookDir, 'manuscript.md'),
    titles.map((t, i) => `# ${t}\n\n${LINES[i].join('\n\n')}\n`).join('\n'),
  );
  const lines = LINES.slice(0, chapters).map((chapter, i) =>
    chapter.map((text, n) => ({ id: n + 1, chapterId: i + 1, characterId: 'nova', text })),
  );
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: edits ?? lines.flat() }),
  );
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(manuscriptId, {
    version: 2,
    confirmReached: true,
    stage1: { characters: [nova], chapters: titles.map((t, i) => ({ id: i + 1, title: t })) },
    chapterCast: Object.fromEntries(titles.map((_, i) => [i + 1, [nova]])),
    chapters: Object.fromEntries((takes ?? lines).map((take, i) => [i + 1, take])),
  } as never);
  seeded.push(manuscriptId);

  const editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');
  const onDisk = () =>
    (JSON.parse(readFileSync(editsPath, 'utf8')) as { sentences: SentenceOutput[] }).sentences;

  /* The page: what it read, changed and saved back. */
  let page: SentenceOutput[] = [];
  const url = `/api/books/${bookId}`;
  const load = async () => {
    const res = await request(app).get(`${url}/state`);
    expect({ status: res.status, body: res.status === 200 ? '' : res.body }).toEqual({
      status: 200,
      body: '',
    });
    page = res.body.manuscriptEdits.sentences;
  };
  const save = async () => {
    const res = await request(app)
      .put(`${url}/state`)
      .send({ slice: 'manuscript', patch: { sentences: page } });
    expect({ status: res.status, body: res.status === 200 ? '' : res.body }).toEqual({
      status: 200,
      body: '',
    });
  };
  /* Cut a line in two and save; the new piece is numbered above every line the page has. */
  const split = async (chapterId: number, id: number) => {
    const at = page.findIndex((s) => s.chapterId === chapterId && s.id === id);
    const line = page[at]!;
    const newId = Math.max(...page.map((s) => s.id)) + 1;
    const cut = line.text.indexOf(' ran ') + 1;
    page.splice(
      at,
      1,
      { ...line, text: line.text.slice(0, cut) },
      { ...line, id: newId, text: line.text.slice(cut) },
    );
    await save();
    return newId;
  };
  const change = async (path: string, body: unknown) => {
    const res = await request(app)
      .post(`${url}/chapters/${path}`)
      .send(body as object);
    expect({ status: res.status, body: res.status === 200 ? '' : res.body }).toEqual({
      status: 200,
      body: '',
    });
    await load();
  };
  /* What a render does to the cache before it starts. */
  const render = async () => {
    const { refreshCacheFromEdits } = await import('../store/analysis-cache-rebuild.js');
    const state = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    await refreshCacheFromEdits(state, editsPath, {
      excludedChapterIds: state.chapters
        .filter((c: { excluded?: boolean }) => c.excluded)
        .map((c: { id: number }) => c.id),
    });
  };
  /* What an open page of an earlier version does with a finished re-analysis (#7125), by the same
     reducer; then its next save. */
  const merge = async (result: unknown) => {
    const { manuscriptSlice: slice, manuscriptActions: actions } = await pageSlice();
    const held = slice.reducer(
      undefined,
      actions.hydrateFromBookState({ state: { bookId, manuscriptId, title }, sentences: page }),
    );
    page = slice
      .reducer(held, actions.hydrateFromAnalysis(result))
      .sentences.map((x: SentenceOutput) => ({ ...x }));
    await save();
  };
  /* A chapter as the page reads it after a reload. The script review reads the same lines. */
  const reloaded = async (chapterId: number) => {
    await load();
    const { loadPostFoldSentencesByChapter } = await import('../store/post-fold-sentences.js');
    const own = page.filter((x) => x.chapterId === chapterId);
    expect((await loadPostFoldSentencesByChapter(manuscriptId, bookDir)).get(chapterId)).toEqual(
      own,
    );
    return own
      .map((x) => x.text)
      .join(' ')
      .replace(/\s+/g, ' ');
  };
  return {
    bookId,
    manuscriptId,
    bookDir,
    editsPath,
    onDisk,
    load,
    save,
    split,
    change,
    render,
    merge,
    reloaded,
    page: () => page,
  };
}

/* A subset re-analysis of a chapter; the stub answers with its first `count` lines. Returns what
   the page gets. */
async function reanalyse(manuscriptId: string, bookDir: string, count: number, target = 1) {
  const { runSubsetAnalyzerJob } = await import('./analysis.js');
  const { getOrHydrateManuscript } = await import('../store/manuscripts.js');
  const record = (await getOrHydrateManuscript(manuscriptId))!;
  const analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: async () => ({ characters: [nova] }),
    async runStage2Chapter(_m, chapterId) {
      const body = record.chapterHints.find((h) => h.id === chapterId)!.body;
      const lines = body.split(/\n+/).filter((l) => l.trim());
      /* A shorter answer joins the last two lines into one. */
      const joined = [...lines.slice(0, count - 1), lines.slice(count - 1).join(' ')];
      return {
        sentences: joined.map((text, i) => ({
          id: i + 1,
          chapterId,
          characterId: 'nova',
          confidence: 0.9,
          text,
        })),
      };
    },
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  const selection: AnalyzerSelection = {
    analyzer,
    engine: 'gemini',
    model: MODEL,
    fallbackModel: null,
    fallbackEngine: null,
  };
  g.__sar_selection = selection;

  const events: Array<{ kind: string; response?: unknown }> = [];
  const keepAlive = setInterval(() => {}, 100_000);
  clearInterval(keepAlive);
  const job = {
    controller: new AbortController(),
    subscribers: new Set(),
    manuscriptId,
    kind: 'subset',
    bookDir,
    engine: 'gemini',
    replay: {
      logs: [],
      lastPhase: null,
      lastEta: null,
      lastCastUpdate: null,
      failedByChapterId: new Map(),
      lastSeriesPrior: null,
      warnings: new Map(),
    },
    lastDiskWriteAt: 0,
  } as unknown as AnalysisJob;
  job.subscribers.add({
    send: (payload: unknown) => events.push(payload as { kind: string }),
    res: { end: () => {} } as unknown as import('express').Response,
    keepAlive,
  });
  const toRun = record.chapterHints.filter((h) => h.id === target);
  await runSubsetAnalyzerJob(job, record, selection, selection, toRun, false);
  expect(
    events.filter((e) => e.kind === 'result' || e.kind === 'error').map((e) => e.kind),
  ).toEqual(['result']);
  return events.find((e) => e.kind === 'result')!.response;
}

type Book = Awaited<ReturnType<typeof seedBook>>;

const exclude = (book: Book) => book.change('exclude', { chapterIds: [3], excluded: true });

const CASES: Array<[string, number, (book: Book) => Promise<unknown>]> = [
  [
    'split, then exclude',
    8,
    async (book) => {
      await book.split(1, 2);
      await book.split(3, 2);
      await exclude(book);
    },
  ],
  [
    'a render before the re-analysis',
    8,
    async (book) => {
      await book.split(1, 2);
      await book.split(3, 2);
      await exclude(book);
      await book.render();
    },
  ],
  [
    'chapter one comes back a line shorter',
    7,
    async (book) => {
      await book.split(3, 2);
      await exclude(book);
    },
  ],
  [
    'exclude, then split, then rename',
    8,
    async (book) => {
      await exclude(book);
      await book.split(1, 2);
      await book.split(3, 2);
      await book.change('3/rename', { title: 'Renamed' });
    },
  ],
];

describe('a split line after an exclude and a re-analysis (#7044)', () => {
  it.each(CASES)(
    '%s: the new piece survives a reload and the next save',
    async (name, count, before) => {
      const book = await seedBook(name.replace(/\W+/g, '-'));
      await book.load();
      await before(book);

      await reanalyse(book.manuscriptId, book.bookDir, count);
      /* The excluded chapter's lines are gone from the edits. */
      expect([...new Set(book.onDisk().map((s) => s.chapterId))].sort()).toEqual([1, 2]);

      await book.load();
      await book.split(2, 2);
      const piece = 'ran on quietly.';
      const pieces = () => book.page().filter((s) => s.chapterId === 2 && s.text === piece);
      expect(pieces()).toHaveLength(1);

      await book.load();
      expect(pieces()).toHaveLength(1);
      book.page()[0]!.characterId = 'narrator';
      await book.save();

      expect(book.onDisk().filter((s) => s.chapterId === 2 && s.text === piece)).toHaveLength(1);
    },
  );

  /* Chapter three has no line in the edits. Its cached numbers set no limit, but a line it
     still caches the number of is kept as before. */
  it('a reload keeps a number above the chapters in the edits, and one another chapter caches', async () => {
    const line = (chapterId: number, id: number) => ({
      id,
      chapterId,
      characterId: 'nova',
      text: `Line ${id}.`,
    });
    const book = await seedBook(
      'read-rule',
      [[line(1, 1), line(1, 2), line(1, 5)], [], [line(3, 3), line(3, 10)]],
      [line(1, 1), line(1, 2), line(1, 3), line(1, 4), line(1, 5), line(1, 9)],
    );

    await book.load();

    /* 4 is in no cached chapter and below the highest, so it is still dropped. */
    expect(book.page().map((s) => s.id)).toEqual([1, 2, 3, 5, 9]);
  });
});

/* #7092 -- a moved chapter keeps its numbers, so a piece can lie below the highest cached one. */
describe('an older piece of a split line and a re-analysis of its chapter (#7092)', () => {
  const whole = (chapter: number) => LINES[chapter].join(' ');

  it('survives when its chapter was moved before the re-analysis', async () => {
    const book = await seedBook('older-piece-moved');
    await book.load();
    await book.split(1, 2);
    await book.split(2, 2);
    await book.change('reorder', { order: [2, 1, 3] });

    await book.merge(await reanalyse(book.manuscriptId, book.bookDir, 8, 2));

    expect(await book.reloaded(2)).toBe(whole(0));
    expect(await book.reloaded(1)).toBe(whole(1));
  });

  it('survives when the book was rendered before the re-analysis', async () => {
    const book = await seedBook('older-piece-rendered');
    await book.load();
    await book.split(1, 2);
    await book.split(2, 2);
    await book.render();

    await book.merge(await reanalyse(book.manuscriptId, book.bookDir, 8));

    expect(await book.reloaded(1)).toBe(whole(0));
  });

  /* A shorter take. The page keeps its own text for every line, so the lines past the take's end
     are the only copy of theirs, not outdated ones. */
  it.each([
    ['the only chapter', 1, false],
    ['the longest chapter', 3, false],
    ['the longest chapter, a higher piece elsewhere', 3, true],
  ])('a take of fewer lines: %s has its text once', async (name, chapters, piece) => {
    const book = await seedBook(
      `shorter-${name.replace(/\W+/g, '-')}`,
      undefined,
      undefined,
      chapters,
    );
    await book.load();
    if (piece) {
      await book.split(2, 2);
      await book.render();
    }
    const before = readFileSync(book.editsPath);

    const result = await reanalyse(book.manuscriptId, book.bookDir, 5);
    expect(await book.reloaded(1)).toBe(whole(0)); // the take's own lines

    /* The run stopped before the edits: the take is new, the saved lines are all old. */
    writeFileSync(book.editsPath, before);
    expect(await book.reloaded(1)).toBe(whole(0));

    await book.merge(result);
    expect(await book.reloaded(1)).toBe(whole(0));
  });

  /* A longer take adds lines to an open page that already has their text. */
  it('does not bring back old lines whose text the chapter has', async () => {
    const book = await seedBook('doubled-tail');
    await book.load();
    await book.split(2, 2);
    await book.render();
    const tail = book.page().filter((s) => s.chapterId === 1 && s.id > 5);
    await reanalyse(book.manuscriptId, book.bookDir, 5);
    await book.load();
    book.page().splice(5, 0, ...tail);
    await book.save();
    expect(book.onDisk().filter((s) => s.chapterId === 1)).toHaveLength(8);

    expect(await book.reloaded(1)).toBe(whole(0));
  });
});
