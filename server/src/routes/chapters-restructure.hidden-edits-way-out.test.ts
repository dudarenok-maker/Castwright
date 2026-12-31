/* #6912 -- the way out the refusal names for a book whose manuscript view shows no lines, also after a reload:
 * Re-analyse on every chapter in the Generate view, twice over. Real routes; stub analyzer. */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const nova = { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'first' }] };
  const analyzer = {
    runStage1Chapter: async () => ({ characters: [nova] }),
    runStage2Chapter: async (_m: string, chapterId: number) => ({
      sentences: [{ id: 1, chapterId, characterId: 'nova', confidence: 0.9, text: LINES[chapterId - 1] }],
    }),
    runAttributionEscalation: async () => null,
  };
  return {
    ...(await importOriginal<typeof import('../analyzer/select-analyzer.js')>()),
    selectAnalyzerForPhase: () => ({
      analyzer,
      engine: 'gemini',
      model: 'gemini-3.6-flash',
      fallbackModel: null,
      fallbackEngine: null,
    }),
    isPerPhaseModelSelectionActive: () => false,
  };
});

const LINES = ['Alpha is the first line.', 'Beta is the first line.', 'Gamma is the first line.'];
const TITLES = ['Chapter One', 'Chapter Two', 'Chapter Three'];
let workspaceRoot: string;
let app: Express;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-hidden-edits-way-out-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  writeFileSync(process.env.USER_SETTINGS_FILE, '{}');
  process.env.STRUCTURE_ENGINE = '0';
  process.env.GEMINI_API_KEY = 'test-key-not-used';
  const { analysisRouter } = await import('./analysis.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { chaptersRestructureRouter } = await import('./chapters-restructure.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', chaptersRestructureRouter);
  app.use('/api/manuscripts', analysisRouter);
}, 120_000);

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('a confirmed book with a cast and no lines (#6912)', () => {
  it.each([
    ['analysis stopped after cast detection', true],
    ['no analysis cache', false],
  ] as const)('%s: every chapter offers Re-analyse, and two passes let a change work', async (name, withCache) => {
    const slug = withCache ? 'stopped' : 'nocache';
    const title = `Way Out ${slug}`;
    const manuscriptId = `m_way_out_${slug}`;
    const { makeBookId } = await import('../workspace/paths.js');
    const bookId = makeBookId('Author', 'Standalones', title);
    const dir = join(workspaceRoot, 'books', 'Author', 'Standalones', title);
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, 'manuscript.md'), TITLES.map((t, i) => `# ${t}\n\n${LINES[i]}\n`).join('\n'));
    writeFileSync(
      join(dir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId,
        manuscriptId,
        title,
        author: 'Author',
        series: 'Standalones',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.md',
        castConfirmed: true,
        language: 'en',
        chapters: TITLES.map((t, i) => ({ id: i + 1, title: t, slug: `0${i + 1}-c` })),
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [] }));
    if (withCache) {
      const { saveAnalysisCache } = await import('../store/analysis-cache.js');
      await saveAnalysisCache(manuscriptId, {
        version: 2,
        stage1: { characters: [], chapters: TITLES.map((t, i) => ({ id: i + 1, title: t })) },
        chapters: {},
      } as never);
    }
    const reorder = () => request(app).post(`/api/books/${bookId}/chapters/reorder`).send({ order: [3, 1, 2] });

    /* The Generate view puts a Re-analyse control on every chapter listed here. */
    const view = await request(app).get(`/api/books/${bookId}/state`);
    expect(view.body.analysis.unattributedChapterIds, name).toEqual([1, 2, 3]);
    expect((await reorder()).body.code).toBe('sentences_unreadable');

    /* One pass is not enough: a run attributes nothing until every chapter has had its cast
       detected. The sentence asks for two. */
    const { bookJobKinds } = await import('../workspace/book-jobs.js');
    for (const id of [1, 2, 3, 1, 2, 3]) {
      await request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [id] });
      /* The response ends before the run lets go of the book. */
      await vi.waitFor(() => expect(bookJobKinds(bookId)).toEqual([]), { timeout: 30_000 });
    }
    const editsPath = join(dir, '.audiobook', 'manuscript-edits.json');

    expect((await reorder()).status).toBe(200);
    const { sentences } = JSON.parse(readFileSync(editsPath, 'utf8')) as {
      sentences: Array<{ chapterId: number; text: string }>;
    };
    expect([...sentences].sort((a, b) => a.chapterId - b.chapterId).map((s) => s.text)).toEqual([
      LINES[2],
      LINES[0],
      LINES[1],
    ]);
  }, 60_000);
});
