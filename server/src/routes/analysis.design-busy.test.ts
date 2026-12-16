/* #5001 (owner decision 2026-12-04) -- while a "Design full cast" run is live for a book, an
   analysis START (main POST, subset POST) is refused with a real 409 `design_in_progress` JSON body
   before any stream opens. After the run has ended re-analysis is allowed. Harness copied from
   analysis.render-busy.test.ts. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import type { Stage1ChapterOutput, Stage2ChapterOutput } from '../handoff/schemas.js';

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

const AUTHOR = 'Design Busy Analysis Author';
const SERIES = 'Standalones';
const LINE = '"The plan is set." Silence followed by rain.';
const MANUSCRIPT = `# Alpha\n\nIt began.\n\n${LINE}\n`;
const SENTENCE =
  'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before re-analysing.';
const SINGLE_SENTENCE =
  'A single voice design is in progress for this book. Wait for it to finish before re-analysing.';
const NOVA = { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] };

let workspaceRoot: string;
const settingsTmpDir = mkdtempSync(join(tmpdir(), 'audiobook-analysis-design-busy-settings-'));
process.env.USER_SETTINGS_FILE = join(settingsTmpDir, 'user-settings.json');
writeFileSync(process.env.USER_SETTINGS_FILE, JSON.stringify({ minorCastMinLines: 1 }));

let designLock: typeof import('../tts/design-lock.js');
const markedDirs: string[] = [];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-analysis-design-busy-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.STRUCTURE_ENGINE = '0';
  await import('./analysis.js');
  designLock = await import('../tts/design-lock.js');
}, 120_000);

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.STRUCTURE_ENGINE;
  rmSync(settingsTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterEach(() => {
  for (const dir of markedDirs.splice(0)) designLock.clearDesignBusy(dir);
  delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase1_selection;
  delete (globalThis as Record<string, unknown>).__analyzer_device_test_phase0_selection;
});

function stubSelection(): AnalyzerSelection {
  const analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      return { characters: [NOVA] } as Stage1ChapterOutput;
    },
    async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
      return { sentences: [{ id: chapterId * 100 + 1, chapterId, characterId: 'nova', confidence: 0.9, text: LINE }] };
    },
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return { analyzer, engine: 'gemini', model: 'phase1-model', fallbackModel: null, fallbackEngine: null };
}

/* An analysed one-chapter book with a cast (cached stage1, so a subset start takes its
   already-analysed branch). */
async function seedBook(tag: string) {
  const title = `Design Busy Analysis ${tag}`;
  const manuscriptId = `m_design_busy_analysis_${tag}_${Date.now()}`;
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const { makeBookId } = await import('../workspace/paths.js');
  const bookId = makeBookId(AUTHOR, SERIES, title);
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT);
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
      chapters: [{ id: 1, slug: '01-x', title: 'Alpha' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [NOVA] }));
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'nova', text: LINE }] }),
  );
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(manuscriptId, {
    version: 2,
    stage1: { characters: [NOVA], chapters: [{ id: 1, title: 'Alpha' }] },
    chapters: {},
  } as never);
  return { manuscriptId, bookDir };
}

async function analysisApp() {
  const { analysisRouter } = await import('./analysis.js');
  const app = express();
  app.use(express.json());
  app.use('/api/manuscripts', analysisRouter);
  return app;
}

function start(app: express.Express, manuscriptId: string, kind: 'main' | 'subset') {
  const g = globalThis as Record<string, unknown>;
  g.__analyzer_device_test_phase0_selection = stubSelection();
  g.__analyzer_device_test_phase1_selection = stubSelection();
  return kind === 'main'
    ? request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({ fresh: true })
    : request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [1] });
}

function markBusy(bookDir: string, kind?: 'bulk' | 'single') {
  designLock.markDesignBusy(bookDir, kind);
  markedDirs.push(bookDir);
}

describe('#5001 — an analysis start while "Design full cast" is running', () => {
  it.each(['main', 'subset'] as const)(
    'refuses a %s start with a plain 409 design_in_progress before any stream opens; cast and state untouched',
    async (kind) => {
      const { manuscriptId, bookDir } = await seedBook(`refused-${kind}`);
      const castPath = join(bookDir, '.audiobook', 'cast.json');
      const statePath = join(bookDir, '.audiobook', 'state.json');
      const castBefore = readFileSync(castPath);
      const stateBefore = readFileSync(statePath);
      markBusy(bookDir);

      const res = await start(await analysisApp(), manuscriptId, kind);

      expect(res.status).toBe(409);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.headers['content-type']).not.toMatch(/text\/event-stream/);
      expect(res.body.code).toBe('design_in_progress');
      expect(res.body.error).toBe(SENTENCE);
      expect(readFileSync(castPath).equals(castBefore)).toBe(true);
      expect(readFileSync(statePath).equals(stateBefore)).toBe(true);
    },
  );

  it.each(['main', 'subset'] as const)(
    'names a single voice design (not "Design full cast") when that is what is live — %s start',
    async (kind) => {
      const { manuscriptId, bookDir } = await seedBook(`single-${kind}`);
      markBusy(bookDir, 'single');

      const res = await start(await analysisApp(), manuscriptId, kind);

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('design_in_progress');
      expect(res.body.error).toBe(SINGLE_SENTENCE);
    },
  );

  it('allows a re-analysis once the design run has ended', async () => {
    const { manuscriptId, bookDir } = await seedBook('ended');
    markBusy(bookDir);
    designLock.clearDesignBusy(bookDir);

    const res = await start(await analysisApp(), manuscriptId, 'main');

    expect({ status: res.status, code: res.body?.code }).not.toEqual({ status: 409, code: 'design_in_progress' });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('design_in_progress');
  });
});
