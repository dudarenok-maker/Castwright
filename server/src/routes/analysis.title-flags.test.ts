/* #3628 review pass 2 — analysis persists must carry the server/user-owned
   title-source flags (titleSynthesized, titleOverridden) from state.json.
   Same real-workspace harness as analysis.title-source.test.ts. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import type { Stage1ChapterOutput, Stage2ChapterOutput } from '../handoff/schemas.js';
import type { AnalysisJob } from './analysis.js';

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
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) => {
      const g = globalThis as Record<string, unknown>;
      if (opts.phase === 'phase1' && g.__analyzer_device_test_phase1_selection) {
        return g.__analyzer_device_test_phase1_selection;
      }
      if (opts.phase === 'phase0' && g.__analyzer_device_test_phase0_selection) {
        return g.__analyzer_device_test_phase0_selection;
      }
      return actual.selectAnalyzerForPhase(
        opts as Parameters<typeof actual.selectAnalyzerForPhase>[0],
      );
    },
    isPerPhaseModelSelectionActive: () => false,
  };
});

const AUTHOR = 'Title Flags Author';
const SERIES = 'Standalones';
/* A distinct evidence sentence per chapter position (>= 24 chars), keeping the shared stage-1 quote. */
const lineFor = (n: number) =>
  `"The plan is set." Silence followed by ${['rain', 'snow', 'wind', 'fog'][n - 1] ?? `weather ${n}`}.`;

let workspaceRoot: string;
const settingsTmpDir = mkdtempSync(join(tmpdir(), 'audiobook-title-flags-settings-'));
process.env.USER_SETTINGS_FILE = join(settingsTmpDir, 'user-settings.json');
writeFileSync(process.env.USER_SETTINGS_FILE, JSON.stringify({ minorCastMinLines: 1 }));

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-title-flags-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.STRUCTURE_ENGINE = '0';
  await import('./analysis.js');
}, 120_000);

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.STRUCTURE_ENGINE;
  rmSync(settingsTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase0_selection;
});

function phase1Selection(): AnalyzerSelection {
  const analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      return {
        characters: [
          { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] },
        ],
      } as Stage1ChapterOutput;
    },
    async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
      return {
        sentences: [{ id: chapterId * 100 + 1, chapterId, characterId: 'nova', confidence: 0.9, text: lineFor(chapterId) }],
      };
    },
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return { analyzer, engine: 'gemini', model: 'phase1-model', fallbackModel: null, fallbackEngine: null };
}

/* Seeds an analysed book whose state.json chapters carry the given fields,
   plus a cached stage1 (so the subset job takes its already-analysed branch). */
async function seedBook(
  tag: string,
  manuscript: string,
  chapters: Array<Record<string, unknown>>,
  /* Saved sentence text(s) for the chapter at state position `i`; defaults to lineFor(i + 1). */
  sentencesFor?: (stateIndex: number) => string | string[],
  /* True: the cache also holds every chapter's Phase 0a cast, as after a finished run, so a
     one-chapter subset runs through to its persist instead of stopping at "cast finalisation deferred". */
  withChapterCast = false,
) {
  const title = `Title Flags ${tag}`;
  const manuscriptId = `m_title_flags_${tag}_${Date.now()}`;
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const { makeBookId } = await import('../workspace/paths.js');
  const bookId = makeBookId(AUTHOR, SERIES, title);
  writeFileSync(join(bookDir, 'manuscript.md'), manuscript);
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
      chapters: chapters.map((c, i) => ({ id: i + 1, slug: `0${i + 1}-x`, ...c })),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const sentences = chapters.flatMap((_, i) =>
    [sentencesFor?.(i) ?? lineFor(i + 1)].flat().map((text, k) => ({ id: k + 1, chapterId: i + 1, characterId: 'nova', text })),
  );
  writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences }));
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(manuscriptId, {
    version: 2, // #4031: an unversioned cache is legacy, which the subset job refuses
    stage1: {
      characters: [
        { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] },
      ],
      chapters: chapters.map((c, i) => ({ id: i + 1, title: String(c.title) })),
    },
    /* As after a finished run, the cached takes are the saved sentences (the subset persist stitches
       every chapter's cached take, so a chapter without one would leave the file). */
    chapters: withChapterCast
      ? Object.fromEntries(
          chapters.map((_, i) => [i + 1, sentences.filter((s) => s.chapterId === i + 1).map((s) => ({ ...s, confidence: 0.9 }))]),
        )
      : {},
    ...(withChapterCast
      ? {
          chapterCast: Object.fromEntries(
            chapters.map((_, i) => [
              i + 1,
              [{ id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] }],
            ]),
          ),
        }
      : {}),
  } as never);
  return { manuscriptId, bookId, bookDir };
}

function makeJob(manuscriptId: string, bookDir: string, kind: 'main' | 'subset', ids: number[]) {
  return {
    controller: new AbortController(),
    subscribers: new Set([
      {
        keepAlive: { unref() {} } as unknown as ReturnType<typeof setInterval>,
        res: { end() {} } as never,
        send: (p: unknown) => {
          const e = p as Record<string, unknown>;
          if (e.kind === 'error' || e.kind === 'warning') console.log('EV', JSON.stringify(e));
        },
      },
    ]),
    manuscriptId,
    kind,
    ...(kind === 'subset' ? { subsetChapterIds: ids } : {}),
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
}

async function runAnalysis(manuscriptId: string, kind: 'main' | 'subset'): Promise<void> {
  const { runMainAnalyzerJob, runSubsetAnalyzerJob } = await import('./analysis.js');
  const { getOrHydrateManuscript } = await import('../store/manuscripts.js');
  const record = (await getOrHydrateManuscript(manuscriptId))!;
  (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection = phase1Selection();
  const job = makeJob(manuscriptId, record.bookDir!, kind, record.chapterHints.map((c) => c.id));
  const prior = process.env.STAGE2_COVERAGE_RETRIES;
  process.env.STAGE2_COVERAGE_RETRIES = '0';
  try {
    if (kind === 'main') {
      await runMainAnalyzerJob(job, record as never, phase1Selection(), {
        requestedFresh: false,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      await runSubsetAnalyzerJob(
        job,
        record as never,
        phase1Selection(),
        phase1Selection(),
        record.chapterHints,
        false,
      );
    }
  } finally {
    if (prior === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = prior;
  }
}

function readState(bookDir: string): {
  chapters: Array<Record<string, unknown>>;
  analysisProvenance?: { scope?: string };
} {
  return JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
}

async function restructureApp() {
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  const app = express();
  app.use(express.json());
  app.use('/api/books', chaptersRestructureRouter);
  return app;
}

const FLAGGED_BOOK = [
  { title: 'Chapter 1', titleSynthesized: true },
  { title: 'Prologue' },
  { title: 'Epilogue' },
];
const FLAGGED_MANUSCRIPT = `# Alpha\n\nIt began.\n\n${lineFor(1)}\n\n# Prologue\n\nIt began.\n\n${lineFor(2)}\n\n# Epilogue\n\nIt began.\n\n${lineFor(3)}\n`;

describe.each(['main', 'subset'] as const)(
  '#3628 — a completed %s analysis keeps the title-source flags',
  (kind) => {
    it('keeps titleSynthesized so a later reorder renumbers the app-made title', async () => {
      const { manuscriptId, bookId, bookDir } = await seedBook(`synth-${kind}`, FLAGGED_MANUSCRIPT, FLAGGED_BOOK);
      await runAnalysis(manuscriptId, kind);
      /* The persist must really have run (it stamps the scope), else the flag
         assertions below would pass vacuously. */
      expect(readState(bookDir).analysisProvenance?.scope).toBe(kind === 'main' ? 'book' : 'subset');
      expect(readState(bookDir).chapters[0].titleSynthesized).toBe(true);

      const app = await restructureApp();
      const reorder = () => request(app).post(`/api/books/${bookId}/chapters/reorder`).send({ order: [2, 1, 3] });
      const first = await reorder();
      expect(first.status).toBe(200);
      expect((first.body.chapters as { title: string }[]).map((c) => c.title)).toEqual([
        'Prologue',
        'Chapter 2',
        'Epilogue',
      ]);
      // A second analysis, then the swap back: the flag must have survived both.
      await runAnalysis(manuscriptId, kind);
      const res = await reorder();
      expect(res.status).toBe(200);
      expect((res.body.chapters as { title: string }[]).map((c) => c.title)).toEqual([
        'Chapter 1',
        'Prologue',
        'Epilogue',
      ]);
    }, 60_000);

    it('keeps titleOverridden across the analysis', async () => {
      const { manuscriptId, bookDir } = await seedBook(`over-${kind}`, FLAGGED_MANUSCRIPT, [
        { title: 'Alpha' },
        { title: 'My Own Title', titleOverridden: true },
        { title: 'Epilogue' },
      ]);
      await runAnalysis(manuscriptId, kind);
      expect(readState(bookDir).analysisProvenance?.scope).toBe(kind === 'main' ? 'book' : 'subset');
      const ch = readState(bookDir).chapters;
      expect(ch[1].titleOverridden).toBe(true);
      expect(ch[1].title).toBe('My Own Title');
    }, 60_000);
  },
);

describe('#3628 — merge after an analysis renumbers like a merge without one', () => {
  it('yields the same titles as a merge on a book that was never analysed', async () => {
    const book = [
      { title: 'Prologue' },
      { title: 'Chapter 1', titleSynthesized: true },
      { title: 'Chapter 2', titleSynthesized: true },
      { title: 'Chapter 3', titleSynthesized: true },
    ];
    /* The headings read "Chapter 1".."Chapter 3", so the parse's titles equal state's: a
       merge on a parse-fallback book title-checks them (#3791), and a heading of other
       wording against a synthesized state title is a state no current import produces. */
    const ms = `# Prologue\n\nIt began.\n\n${lineFor(1)}\n\n# Chapter 1\n\nIt began.\n\n${lineFor(2)}\n\n# Chapter 2\n\nIt began.\n\n${lineFor(3)}\n\n# Chapter 3\n\nIt began.\n\n${lineFor(4)}\n`;
    const control = await seedBook('merge-control', ms, book);
    const analysed = await seedBook('merge-analysed', ms, book);
    await runAnalysis(analysed.manuscriptId, 'main');
    const app = await restructureApp();
    const titlesAfterMerge = async (bookId: string) => {
      const res = await request(app).post(`/api/books/${bookId}/chapters/merge`).send({ chapterIds: [2, 3] });
      expect(res.status).toBe(200);
      return (res.body.chapters as { title: string }[]).map((c) => c.title);
    };
    const expected = await titlesAfterMerge(control.bookId);
    expect(await titlesAfterMerge(analysed.bookId)).toEqual(expected);
  }, 60_000);
});

describe('#3628 — a renamed chapter is not excluded as front matter after a restart', () => {
  it('derives the exclusion default from the parse title, not the renamed state title', async () => {
    const { manuscriptId } = await seedBook('rename-intro', FLAGGED_MANUSCRIPT, [
      { title: 'Alpha' },
      { title: 'Introduction', titleOverridden: true },
      { title: 'Epilogue' },
    ]);
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId); // a restart: the next lookup re-parses the manuscript file
    const record = (await getOrHydrateManuscript(manuscriptId))!;
    expect(record.chapterHints[1].title).toBe('Introduction');
    expect(record.chapterHints[1].excluded).toBeFalsy();
  }, 60_000);
});

/* #3837 -- a same-count reorder made before #3703: four headings, state titles in another
   order, and the saved sentences remapped as the reorder left them (state chapter 2 holds
   the parse's fourth piece, 3 the second, 4 the third). */
const REORDERED_MANUSCRIPT = `# Book\n\nIt began.\n\n${lineFor(1)}\n\n# Alpha\n\nIt began.\n\n${lineFor(2)}\n\n# Beta\n\nIt began.\n\n${lineFor(3)}\n\n# Gamma\n\nIt began.\n\n${lineFor(4)}\n`;
const REORDERED_BOOK = [
  { title: 'Chapter 1', titleSynthesized: true },
  { title: 'Gamma' },
  { title: 'Alpha' },
  { title: 'Beta' },
];
const seedReordered = (tag: string) =>
  seedBook(tag, REORDERED_MANUSCRIPT, REORDERED_BOOK, (i) => lineFor([1, 4, 2, 3][i]!));
/* A distinct evidence line (>= 24 chars) for chapter `c`, item `k`. */
const ownLine = (c: number, k: number) =>
  `Line ${'abcdefghijklmnop'[k]} of the ${['lead', 'first', 'second'][c]} chapter sits right here.`;

describe.each(['main', 'subset'] as const)(
  '#3829 — a %s analysis start is refused on a book whose chapter hints are out of sync with state.json',
  (kind) => {
  /* Both phases get the stub analyzer, so a start that is NOT refused never reaches Ollama. */
  const start = (
    app: express.Express,
    manuscriptId: string,
    body: Record<string, unknown> = {},
    chapterIds: number[] = [1],
  ) => {
    const g = globalThis as Record<string, unknown>;
    g.__analyzer_device_test_phase0_selection = phase1Selection();
    g.__analyzer_device_test_phase1_selection = phase1Selection();
    return kind === 'main'
      ? request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send(body)
      : request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds });
  };
  const analysisApp = async () => {
    const { analysisRouter } = await import('./analysis.js');
    const app = express();
    app.use(express.json());
    app.use('/api/manuscripts', analysisRouter);
    return app;
  };

  it('answers 409 hints_out_of_sync and leaves state.json byte-identical', async () => {
    // Chapter 2 is a merge the user titled "Part Two"; the manuscript still has four headings.
    const ms = `# Prologue\n\nIt began.\n\n${lineFor(1)}\n\n# Alpha\n\nIt began.\n\n${lineFor(2)}\n\n# Beta\n\nIt began.\n\n${lineFor(3)}\n\n# Gamma\n\nIt began.\n\n${lineFor(4)}\n`;
    const { manuscriptId, bookDir } = await seedBook(`misaligned-${kind}`, ms, [
      { title: 'Prologue' },
      { title: 'Part Two', titleOverridden: true },
      { title: 'Gamma' },
    ]);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId); // a restart: hints come from a fresh parse of the 4 headings
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = readFileSync(statePath);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
    expect(res.body.error).toMatch(/Re-parse/);
    expect(readFileSync(statePath).equals(before)).toBe(true);
    expect(readState(bookDir).chapters.length).toBe(3);
  }, 60_000);

  it('does not refuse a restructured book whose persisted hints pair with state.json', async () => {
    const { manuscriptId, bookId, bookDir } = await seedBook(`persisted-${kind}`, FLAGGED_MANUSCRIPT, FLAGGED_BOOK);
    // A real merge: state now has 2 chapters, the manuscript still parses to 3, and the merge persists its hints.
    const merge = await request(await restructureApp())
      .post(`/api/books/${bookId}/chapters/merge`)
      .send({ chapterIds: [2, 3] });
    expect(merge.status).toBe(200);
    expect(readState(bookDir).chapters.length).toBe(2);
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId); // a restart: the next lookup re-hydrates from disk
    expect((await getOrHydrateManuscript(manuscriptId))!.hintsSource).toBe('persisted');
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('does not refuse a never-restructured book whose state title is an older parser form', async () => {
    // Same ids and count as the parse; chapter 2's title was written before the parser decoded entities.
    const { manuscriptId } = await seedBook(`drift-${kind}`, FLAGGED_MANUSCRIPT, [
      { title: 'Alpha' },
      { title: 'Prologue&rsquo;' },
      { title: 'Epilogue' },
    ]);
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    expect((await getOrHydrateManuscript(manuscriptId))!.hintsSource).toBe('parse');
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('a same-count reorder from before #3703 is refused on an analysed book', async () => {
    // Same ids and count as the parse, headings in a different order; the saved sentences
    // were remapped as the reorder left them, so state chapter 2 holds what the parse has fourth.
    const { manuscriptId, bookDir } = await seedReordered(`reorder-${kind}`);
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    expect((await getOrHydrateManuscript(manuscriptId))!.hintsSource).toBe('parse');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = readFileSync(statePath);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
    expect(readFileSync(statePath).equals(before)).toBe(true);
    expect(existsSync(join(bookDir, '.audiobook', 'manuscript-hints.json'))).toBe(false);
  }, 60_000);

  it('a reordered book (saved sentences found in ANOTHER chapter) still answers hints_out_of_sync with the re-parse advice', async () => {
    const { manuscriptId } = await seedReordered(`reorder-text-${kind}`);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
    expect(res.body.error).toMatch(/Re-parse it from the book's menu/);
    expect(res.body).not.toHaveProperty('chapterId');
  }, 60_000);

  /* #5145 -- chapter 2's saved sentences are in no chapter of the book (own 0, alt 0). */
  it('a chapter whose saved sentences are in no chapter answers chapter_analysis_mismatch naming it', async () => {
    const { manuscriptId, bookDir } = await seedBook(
      `invented-${kind}`,
      FLAGGED_MANUSCRIPT,
      [{ title: 'Alpha' }, { title: 'Prologue' }, { title: 'Epilogue' }],
      (i) => (i === 1 ? ['An invented sentence the model made up entirely.', 'Another invented sentence found in no chapter.'] : lineFor(i + 1)),
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = readFileSync(statePath);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let res: Awaited<ReturnType<typeof start>>;
    let refused: string[];
    try {
      res = await start(await analysisApp(), manuscriptId);
      refused = log.mock.calls.map((c) => String(c[0])).filter((l) => /\] refused /.test(l));
    } finally {
      log.mockRestore();
    }
    // The refusal log names the code that was answered, not `hints_out_of_sync`.
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain('refused chapter_analysis_mismatch');
    expect(refused[0]).not.toContain('hints_out_of_sync');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('chapter_analysis_mismatch');
    expect(res.body.error).toContain('chapter 2 ("Prologue")');
    // The advice is to re-analyse the named chapter; Start fresh is the heavier alternative, not the only fix.
    expect(res.body.error).toContain('Re-analyse that chapter from the Generate screen to rebuild it');
    expect(res.body.error).toContain('Start fresh also rebuilds it');
    expect(res.body.chapterId).toBe(2);
    expect(res.body.error).not.toMatch(/Re-parse it/);
    expect(readFileSync(statePath).equals(before)).toBe(true);
  }, 60_000);

  /* #5145 owner decision (2026-12-04): re-analysing the mismatched chapter itself replaces the
     invented sentences, so a SUBSET start that covers every mismatched chapter proceeds. */
  const seedInvented = (tag: string, invented: number[]) =>
    seedBook(
      tag,
      FLAGGED_MANUSCRIPT,
      [{ title: 'Alpha' }, { title: 'Prologue' }, { title: 'Epilogue' }],
      (i) => (invented.includes(i + 1) ? [`Invented sentence number ${i + 1} the model made up entirely.`] : lineFor(i + 1)),
      true,
    );
  const editsOf = (bookDir: string) =>
    (JSON.parse(readFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), 'utf8')) as {
      sentences: Array<{ chapterId: number; text: string }>;
    }).sentences;

  it.runIf(kind === 'subset')('re-analysing the invented chapter itself is accepted', async () => {
    const { manuscriptId } = await seedInvented(`invented-own-${kind}`, [2]);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId, {}, [2]);
    expect(res.body?.code).not.toBe('chapter_analysis_mismatch');
    expect(res.status).toBe(200);
  }, 60_000);

  it.runIf(kind === 'subset')('re-analysing a different chapter only is refused, naming the invented one', async () => {
    const { manuscriptId } = await seedInvented(`invented-other-${kind}`, [2]);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    for (const ids of [[1], [3], [1, 3]]) {
      const res = await start(await analysisApp(), manuscriptId, {}, ids);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('chapter_analysis_mismatch');
      expect(res.body.error).toContain('chapter 2 ("Prologue")');
    }
  }, 60_000);

  it.runIf(kind === 'subset')('two invented chapters: a request including either is accepted and each re-analysis repairs only its own chapter', async () => {
    const { manuscriptId, bookDir } = await seedInvented(`invented-two-${kind}`, [2, 3]);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const app = await analysisApp();
    const textsOf = (id: number) => editsOf(bookDir).filter((s) => s.chapterId === id).map((s) => s.text);
    const invented = (n: number) => [`Invented sentence number ${n} the model made up entirely.`];
    // A request including neither is refused, naming the first mismatched chapter.
    const none = await start(app, manuscriptId, {}, [1]);
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('chapter_analysis_mismatch');
    expect(none.body.chapterId).toBe(2);
    expect(none.body.error).toContain('chapter 2 ("Prologue")');
    // One screen sends one chapter: [2] is accepted although chapter 3 is also invented ...
    const first = await start(app, manuscriptId, {}, [2]);
    expect(first.body?.code).not.toBe('chapter_analysis_mismatch');
    expect(first.status).toBe(200);
    // ... it replaced chapter 2's sentences and left chapter 3's exactly as they were.
    expect(textsOf(2)).toEqual([lineFor(2)]);
    expect(textsOf(3)).toEqual(invented(3));
    removeManuscript(manuscriptId);
    // Chapter 3 is still named to a request that includes neither it nor a mismatched chapter.
    for (const ids of [[2], [1]]) {
      const left = await start(app, manuscriptId, {}, ids);
      expect(left.status).toBe(409);
      expect(left.body.chapterId).toBe(3);
      expect(left.body.error).toContain('chapter 3 ("Epilogue")');
    }
    const second = await start(app, manuscriptId, {}, [3]);
    expect(second.body?.code).not.toBe('chapter_analysis_mismatch');
    expect(second.status).toBe(200);
    expect(textsOf(3)).toEqual([lineFor(3)]);
    // The book pairs again.
    removeManuscript(manuscriptId);
    const paired = await start(app, manuscriptId, {}, [1]);
    expect(paired.body?.code).not.toBe('chapter_analysis_mismatch');
    expect(paired.status).toBe(200);
  }, 120_000);

  it.runIf(kind === 'subset')('an invented chapter plus a really shifted one is still hints_out_of_sync when the request covers the invented chapter', async () => {
    const { manuscriptId } = await seedBook(
      `invented-shifted-covered-${kind}`,
      FLAGGED_MANUSCRIPT,
      [{ title: 'Alpha' }, { title: 'Prologue' }, { title: 'Epilogue' }],
      (i) => (i === 0 ? 'An invented sentence the model made up entirely.' : lineFor(i === 1 ? 3 : 2)),
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId, {}, [1, 2, 3]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
  }, 60_000);

  it.runIf(kind === 'subset')('after re-analysing the invented chapter its saved sentences are the new take only and the book pairs again', async () => {
    const { manuscriptId, bookDir } = await seedInvented(`invented-e2e-${kind}`, [2]);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const app = await analysisApp();
    expect(editsOf(bookDir).filter((s) => s.chapterId === 2).map((s) => s.text)).toEqual([
      'Invented sentence number 2 the model made up entirely.',
    ]);
    const first = await start(app, manuscriptId, {}, [2]);
    expect(first.status).toBe(200);
    // The stub's grounded take for chapter 2 replaced the invented sentence; it was not merged with it.
    expect(editsOf(bookDir).filter((s) => s.chapterId === 2).map((s) => s.text)).toEqual([lineFor(2)]);
    expect(editsOf(bookDir).some((s) => s.text.startsWith('Invented'))).toBe(false);
    // The verdict is `paired`: a start that was refused before (another chapter's subset) now runs.
    removeManuscript(manuscriptId);
    const next = await start(app, manuscriptId, {}, [1]);
    expect(next.body?.code).not.toBe('chapter_analysis_mismatch');
    expect(next.status).toBe(200);
  }, 60_000);

  it('an invented chapter before a really shifted one (chapters 2 and 3 swapped) answers hints_out_of_sync (#5145 review)', async () => {
    const { manuscriptId, bookDir } = await seedBook(
      `invented-then-swapped-${kind}`,
      FLAGGED_MANUSCRIPT,
      [{ title: 'Alpha' }, { title: 'Prologue' }, { title: 'Epilogue' }],
      (i) => (i === 0 ? 'An invented sentence the model made up entirely.' : lineFor(i === 1 ? 3 : 2)),
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = readFileSync(statePath);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
    expect(res.body.error).toMatch(/Re-parse it from the book's menu/);
    expect(readFileSync(statePath).equals(before)).toBe(true);
  }, 60_000);

  it.runIf(kind === 'main')('Start fresh on a book with invented saved sentences is not refused (the advice is reachable)', async () => {
    const { manuscriptId } = await seedBook(
      `invented-fresh-${kind}`,
      FLAGGED_MANUSCRIPT,
      [{ title: 'Alpha' }, { title: 'Prologue' }, { title: 'Epilogue' }],
      (i) => (i === 1 ? ['An invented sentence the model made up entirely.'] : lineFor(i + 1)),
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId, { fresh: true });
    expect(res.body?.code).not.toBe('chapter_analysis_mismatch');
    expect(res.status).toBe(200);
  }, 60_000);

  it.runIf(kind === 'main')('Start fresh on the same reordered book is not refused (count/id only)', async () => {
    const { manuscriptId } = await seedReordered(`reorder-fresh-${kind}`);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId, { fresh: true });
    expect(res.body?.code).not.toBe('hints_out_of_sync');
    expect(res.status).toBe(200);
  }, 60_000);

  it('a reordered book whose saved sentences are all under 24 characters still starts (no evidence)', async () => {
    const short = (n: number) => ['Rain fell.', 'Snow fell.', 'Wind blew.', 'Fog came.'][n - 1]!;
    const ms = `# Book\n\nIt began.\n\n${short(1)}\n\n# Alpha\n\nIt began.\n\n${short(2)}\n\n# Beta\n\nIt began.\n\n${short(3)}\n\n# Gamma\n\nIt began.\n\n${short(4)}\n`;
    const { manuscriptId } = await seedBook(`short-${kind}`, ms, REORDERED_BOOK, (i) => short([1, 4, 2, 3][i]!));
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('a paused book (evidence in chapter 1 only) with drifted titles in chapters 2-3 starts', async () => {
    const ms = `# Alpha\n\nIt began.\n\n${lineFor(1)}\n\n# Beta\n\nIt began.\n\n# Gamma\n\nIt began.\n`;
    const { manuscriptId } = await seedBook(
      `paused-${kind}`,
      ms,
      [{ title: 'Alpha' }, { title: 'Old Beta' }, { title: 'Old Gamma' }],
      (i) => (i === 0 ? lineFor(1) : []),
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('the PR #3835 epigraph swap is refused', async () => {
    const epigraph = '"All rivers run to the sea, yet the sea is not full."';
    const ms = `# Epigraph\n\n${epigraph}\n\n# Chapter 1\n\n${ownLine(1, 0)}\n\n${ownLine(1, 1)}\n\n# Chapter 2\n\n${ownLine(2, 0)}\n\n${ownLine(2, 1)}\n`;
    const { manuscriptId } = await seedBook(
      `epigraph-${kind}`,
      ms,
      [{ title: 'Chapter 1' }, { title: 'Epigraph' }, { title: 'Chapter 2' }],
      (i) => [[ownLine(1, 0), ownLine(1, 1)], [epigraph], [ownLine(2, 0), ownLine(2, 1)]][i]!,
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
  }, 60_000);

  it('the lead section swapped with "Chapter 2" is refused', async () => {
    const ms = `# Book\n\n${ownLine(0, 0)}\n\n${ownLine(0, 1)}\n\n# Chapter 1\n\n${ownLine(1, 0)}\n\n${ownLine(1, 1)}\n\n# Chapter 2\n\n${ownLine(2, 0)}\n\n${ownLine(2, 1)}\n`;
    const { manuscriptId } = await seedBook(
      `lead-swap-${kind}`,
      ms,
      [{ title: 'Chapter 2' }, { title: 'Chapter 1' }, { title: 'Chapter 3', titleSynthesized: true }],
      (i) => [2, 1, 0].map((c) => [ownLine(c, 0), ownLine(c, 1)])[i]!,
    );
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    expect((await getOrHydrateManuscript(manuscriptId))!.parseTitles).toEqual([null, 'Chapter 1', 'Chapter 2']);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
  }, 60_000);

  it('a renamed "Chapter N" heading on an evidence chapter starts', async () => {
    const ms = `# Chapter 1\n\n${ownLine(1, 0)}\n\n${ownLine(1, 1)}\n\n# Chapter Two: The Crossing\n\n${ownLine(2, 0)}\n\n${ownLine(2, 1)}\n`;
    const { manuscriptId } = await seedBook(
      `renamed-${kind}`,
      ms,
      [{ title: 'Chapter 1' }, { title: 'Chapter 2' }],
      (i) => [ownLine(i + 1, 0), ownLine(i + 1, 1)],
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('a merge-then-split boundary shift that moved 3 evidence lines into the next chapter is refused', async () => {
    const own1 = Array.from({ length: 12 }, (_, k) => ownLine(1, k));
    const own2 = Array.from({ length: 5 }, (_, k) => ownLine(2, k));
    const moved = [0, 1, 2].map((k) => `A displaced line, number ${['one', 'two', 'three'][k]}, now sits later.`);
    const ms = `# Alpha\n\n${own1.join('\n\n')}\n\n# Beta\n\n${[...moved, ...own2].join('\n\n')}\n`;
    const { manuscriptId } = await seedBook(
      `shift-${kind}`,
      ms,
      [{ title: 'Alpha' }, { title: 'Beta' }],
      (i) => (i === 0 ? [...own1, ...moved] : own2),
    );
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
  }, 60_000);

  it('state ids out of order (a permutation of 1..n) take the count/id rule, not the check', async () => {
    /* Count/id compares sets, so [1, 3, 2] passes it; the sentences keyed by id would be
       refused if the check paired them by index (state position 2 holds id 3). No API path
       makes such a book (archived plan 51 invariant 1), so the seam falls back. */
    const ms = `# Alpha

It began.

${lineFor(1)}

# Beta

It began.

${lineFor(2)}

# Gamma

It began.

${lineFor(3)}
`;
    const { manuscriptId } = await seedBook(`perm-${kind}`, ms, [
      { id: 1, title: 'Alpha' },
      { id: 3, title: 'Gamma' },
      { id: 2, title: 'Beta' },
    ]);
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    expect((await getOrHydrateManuscript(manuscriptId))!.hintsSource).toBe('parse');
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.body?.code).not.toBe('hints_out_of_sync');
    expect(res.status).toBe(200);
  }, 60_000);

  it('a legacy state.json with no bookId is still refused on count/id', async () => {
    // Same count mismatch as the 409 case above (3 state chapters, 4 headings), but the
    // state predates bookId: nothing backfills it, so the record carries no bookId.
    const ms = `# Prologue

It began.

${lineFor(1)}

# Alpha

It began.

${lineFor(2)}

# Beta

It began.

${lineFor(3)}

# Gamma

It began.

${lineFor(4)}
`;
    const { manuscriptId, bookDir } = await seedBook(`legacy-${kind}`, ms, [
      { title: 'Prologue' },
      { title: 'Part Two', titleOverridden: true },
      { title: 'Gamma' },
    ]);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const { bookId: _dropped, ...legacy } = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify(legacy));
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const rec = (await getOrHydrateManuscript(manuscriptId))!;
    expect(rec.bookId).toBeUndefined();
    expect(rec.bookDir).toBe(bookDir);
    const before = readFileSync(statePath);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hints_out_of_sync');
    expect(readFileSync(statePath).equals(before)).toBe(true);
  }, 60_000);

  describe('fails open where main does', () => {
    it("a state.json whose manuscriptId changed after hydrate is not refused", async () => {
      const { manuscriptId, bookDir } = await seedReordered(`foreign-${kind}`);
      const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
      removeManuscript(manuscriptId);
      expect((await getOrHydrateManuscript(manuscriptId))!.hintsSource).toBe('parse');
      const statePath = join(bookDir, '.audiobook', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, manuscriptId: `${manuscriptId}_other` }));
      const res = await start(await analysisApp(), manuscriptId);
      expect(res.body?.code).not.toBe('hints_out_of_sync');
      expect(res.status).toBe(200);
    }, 60_000);

    it('an edits path that is a directory (EISDIR) is not refused', async () => {
      const { manuscriptId, bookDir } = await seedReordered(`eisdir-${kind}`);
      const editsPath = join(bookDir, '.audiobook', 'manuscript-edits.json');
      rmSync(editsPath);
      mkdirSync(editsPath);
      const { removeManuscript } = await import('../store/manuscripts.js');
      removeManuscript(manuscriptId);
      const res = await start(await analysisApp(), manuscriptId);
      expect(res.body?.code).not.toBe('hints_out_of_sync');
      expect(res.status).toBe(200);
    }, 60_000);

    it('a record with a bookId but no bookDir is not refused', async () => {
      const { manuscriptId } = await seedReordered(`no-dir-${kind}`);
      const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
      removeManuscript(manuscriptId);
      const rec = (await getOrHydrateManuscript(manuscriptId))!;
      expect(rec.bookId).toBeTruthy();
      rec.bookDir = undefined;
      const res = await start(await analysisApp(), manuscriptId);
      expect(res.body?.code).not.toBe('hints_out_of_sync');
      expect(res.status).toBe(200);
    }, 60_000);
  });

  it('does not refuse an unflagged (pre-#3628) fresh import with an untitled lead section before "Chapter 1"', async () => {
    const ms = `# Book\n\nIt began.\n\n${lineFor(1)}\n\n# Chapter 1\n\nIt began.\n\n${lineFor(2)}\n\n# Chapter 2\n\nIt began.\n\n${lineFor(3)}\n`;
    const { manuscriptId } = await seedBook(`lead-legacy-${kind}`, ms, [
      { title: 'Chapter 1' },
      { title: 'Chapter 1' },
      { title: 'Chapter 2' },
    ]);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('does not refuse a fresh import whose untitled lead section precedes a bare "Chapter 1"', async () => {
    // Parse and state are both ["Chapter 1" (made up), "Chapter 1", "Chapter 2"].
    const ms = `# Book\n\nIt began.\n\n${lineFor(1)}\n\n# Chapter 1\n\nIt began.\n\n${lineFor(2)}\n\n# Chapter 2\n\nIt began.\n\n${lineFor(3)}\n`;
    const { manuscriptId } = await seedBook(`lead-${kind}`, ms, [
      { title: 'Chapter 1', titleSynthesized: true },
      { title: 'Chapter 1' },
      { title: 'Chapter 2' },
    ]);
    const { removeManuscript, getOrHydrateManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const rec = (await getOrHydrateManuscript(manuscriptId))!;
    expect(rec.hintsSource).toBe('parse');
    expect(rec.parseTitles).toEqual([null, 'Chapter 1', 'Chapter 2']);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);

  it('does not refuse a healthy fresh import', async () => {
    const { manuscriptId } = await seedBook(`healthy-${kind}`, FLAGGED_MANUSCRIPT, FLAGGED_BOOK);
    const { removeManuscript } = await import('../store/manuscripts.js');
    removeManuscript(manuscriptId);
    const res = await start(await analysisApp(), manuscriptId);
    expect(res.status).toBe(200);
  }, 60_000);
  },
);

const TAKE_MANUSCRIPT = `# Alpha Prime\n\nIt began.\n\n${lineFor(1)}\n\n# New Name\n\nIt began.\n\n${lineFor(2)}\n\n# Epilogue\n\nIt began.\n\n${lineFor(3)}\n`;

describe.each(['main', 'subset'] as const)(
  '#4230 — a completed %s analysis keeps a rendered chapter\'s slug when its title changes',
  (kind) => {
    it('keeps the slug (and the take) of a rendered retitled chapter; an unrendered one gets the new slug', async () => {
      const { manuscriptId, bookDir } = await seedBook(`slug-${kind}`, TAKE_MANUSCRIPT, [
        { title: 'Alpha Prime', slug: '01-alpha' },
        { title: 'New Name', slug: '02-old-name' },
        { title: 'Epilogue', slug: '03-epilogue' },
      ]);
      /* Dynamic imports: a static import would load paths.js before beforeAll
         sets WORKSPACE_DIR and freeze the wrong workspace root for the file. */
      const { audioDir } = await import('../workspace/paths.js');
      const { chapterAudioExists } = await import('../workspace/chapter-take.js');
      const audio = audioDir(bookDir);
      mkdirSync(audio, { recursive: true });
      const bytes2 = Buffer.from('take-two-bytes');
      const bytes3 = Buffer.from('take-three-bytes-longer');
      writeFileSync(join(audio, '02-old-name.mp3'), bytes2);
      writeFileSync(join(audio, '03-epilogue.m4a'), bytes3);

      /* The realistic state: a CHAPTER_TITLE_PARSER_VERSION bump ran
         refreshChapterTitles (routes/book-state.ts), which retitles a rendered
         chapter in state.json and keeps its slug. With equal chapter counts the
         next cold hydrate takes hint titles from state.json (hintsFromParse), so
         the hints carry 'New Name' while the audio still sits at '02-old-name'.
         The persist then recomputed the slug from the new title. */
      await runAnalysis(manuscriptId, kind);
      expect(readState(bookDir).analysisProvenance?.scope).toBe(kind === 'main' ? 'book' : 'subset');

      const ch = readState(bookDir).chapters as Array<{ title: string; slug: string }>;
      // Chapter 2: rendered + retitled -> title changes, slug kept, still reads as rendered.
      expect(ch[1].title).toBe('New Name');
      expect(ch[1].slug).toBe('02-old-name');
      expect(chapterAudioExists(audio, ch[1].slug)).toBe(true);
      expect(readFileSync(join(audio, '02-old-name.mp3'))).toEqual(bytes2);
      // Chapter 3: rendered, title unchanged.
      expect(ch[2].slug).toBe('03-epilogue');
      expect(chapterAudioExists(audio, ch[2].slug)).toBe(true);
      expect(readFileSync(join(audio, '03-epilogue.m4a'))).toEqual(bytes3);
      // Chapter 1: NOT rendered, retitled -> recomputed slug.
      expect(ch[0].title).toBe('Alpha Prime');
      expect(ch[0].slug).toBe('01-alpha-prime');
      expect(chapterAudioExists(audio, ch[0].slug)).toBe(false);
      // Slugs unique; nothing moved or created under audio/.
      expect(new Set(ch.map((c) => c.slug)).size).toBe(ch.length);
      expect(readdirSync(audio).sort()).toEqual(['02-old-name.mp3', '03-epilogue.m4a']);
    }, 60_000);
  },
);

/* #4319 step 6 part 3 (#4342) — the analysis persist's two chapter rebuilds
   carry TAKE_STATE_FIELDS (spec §4.3, W16/R6-4/R7-6) for every chapter they
   still match by `id` and `slug`, and clear failure stamps as on `main`. */
const takeFieldsFor = (n: number) => ({
  duration: `0${n}:30`,
  audioModelKey: `model-${n}`,
  audioEngines: { 'engine-a': n },
  audioRenderedAt: `2026-11-1${n}T00:00:00.000Z`,
  audioQa: {
    status: 'ok' as const,
    reasons: [] as string[],
    measuredLufs: -19,
    truePeakDb: -2,
    durationSec: 30 * n,
    expectedSec: null,
    checkedAt: `2026-11-1${n}T00:00:01.000Z`,
  },
  audioTakeId: `abcdefghijklmnop`.slice(0, 15) + String(n),
});
const TAKE_KEYS = ['duration', 'audioModelKey', 'audioEngines', 'audioRenderedAt', 'audioQa', 'audioTakeId'] as const;
const PERSIST_MANUSCRIPT = `# Alpha Prime\n\nIt began.\n\n${lineFor(1)}\n\n# Epilogue\n\nIt began.\n\n${lineFor(2)}\n`;

describe.each(['main', 'subset'] as const)(
  '#4342 — a completed %s analysis carries a rendered chapter\'s take fields',
  (kind) => {
    /* W1 (main) / W2 (subset): titles unchanged, every chapter keeps all members. */
    it(`W${kind === 'main' ? 1 : 2}: keeps every TAKE_STATE_FIELDS member, audioQa and audioTakeId included`, async () => {
      const { manuscriptId, bookDir } = await seedBook(`carry-${kind}`, PERSIST_MANUSCRIPT, [
        { title: 'Alpha Prime', slug: '01-alpha-prime', ...takeFieldsFor(1) },
        { title: 'Epilogue', slug: '02-epilogue', ...takeFieldsFor(2) },
      ]);
      await runAnalysis(manuscriptId, kind);
      expect(readState(bookDir).analysisProvenance?.scope).toBe(kind === 'main' ? 'book' : 'subset');
      const ch = readState(bookDir).chapters;
      [1, 2].forEach((n) => {
        for (const key of TAKE_KEYS) expect(ch[n - 1][key], `chapter ${n} ${key}`).toEqual(takeFieldsFor(n)[key]);
      });
    }, 60_000);

    /* W3: a chapter whose slug the persist changes (no take on disk, so #4230
       does not keep it) matches nothing and loses its members, as today. */
    it('W3: a chapter whose slug the persist changes loses its take members', async () => {
      const { manuscriptId, bookDir } = await seedBook(`carry-slug-${kind}`, PERSIST_MANUSCRIPT, [
        { title: 'Alpha Prime', slug: '01-alpha', ...takeFieldsFor(1) },
        { title: 'Epilogue', slug: '02-epilogue', ...takeFieldsFor(2) },
      ]);
      await runAnalysis(manuscriptId, kind);
      const ch = readState(bookDir).chapters;
      expect(ch[0].slug).toBe('01-alpha-prime');
      for (const key of TAKE_KEYS) {
        if (key === 'duration') continue; // an unmatched chapter keeps its placeholder duration
        expect(ch[0][key], key).toBeUndefined();
      }
      expect(ch[0].duration).not.toBe(takeFieldsFor(1).duration);
      // The untouched sibling still carries.
      expect(ch[1].audioTakeId).toBe(takeFieldsFor(2).audioTakeId);
    }, 60_000);

    /* W4: a failure stamp is dropped by a re-analysis, as on main. */
    it('W4: a chapter stamped generationState failed has no failure stamp afterwards', async () => {
      const { manuscriptId, bookDir } = await seedBook(`carry-fail-${kind}`, PERSIST_MANUSCRIPT, [
        {
          title: 'Alpha Prime',
          slug: '01-alpha-prime',
          ...takeFieldsFor(1),
          generationState: 'failed',
          generationError: 'boom',
          generationErrorCode: 'E_BOOM',
        },
        { title: 'Epilogue', slug: '02-epilogue', ...takeFieldsFor(2) },
      ]);
      await runAnalysis(manuscriptId, kind);
      const c0 = readState(bookDir).chapters[0];
      expect(c0.generationState).toBeUndefined();
      expect(c0.generationError).toBeUndefined();
      expect(c0.generationErrorCode).toBeUndefined();
      // ...while its take members still carried.
      expect(c0.audioTakeId).toBe(takeFieldsFor(1).audioTakeId);
    }, 60_000);

    /* W5: #4230 keeps the disk slug of a rendered retitled chapter, and because
       the slug then matches, its take fields carry. Both asserted together. */
    it('W5: a rendered chapter whose title changes keeps its disk slug and its take fields', async () => {
      const { manuscriptId, bookDir } = await seedBook(`carry-keep-${kind}`, PERSIST_MANUSCRIPT, [
        { title: 'Alpha Prime', slug: '01-alpha', ...takeFieldsFor(1) },
        { title: 'Epilogue', slug: '02-epilogue', ...takeFieldsFor(2) },
      ]);
      const { audioDir } = await import('../workspace/paths.js');
      const audio = audioDir(bookDir);
      mkdirSync(audio, { recursive: true });
      writeFileSync(join(audio, '01-alpha.mp3'), Buffer.from('take-one-bytes'));
      await runAnalysis(manuscriptId, kind);
      const ch = readState(bookDir).chapters;
      expect(ch[0].title).toBe('Alpha Prime');
      expect(ch[0].slug).toBe('01-alpha');
      for (const key of TAKE_KEYS) expect(ch[0][key], key).toEqual(takeFieldsFor(1)[key]);
    }, 60_000);
  },
);
