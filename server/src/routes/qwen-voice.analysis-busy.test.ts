/* #5181 -- the REST design-voice route (Re-baseline, emotion-variant designer, A/B compare) and
   promote-voice (A/B Keep) are refused with a plain 409 while an analysis (main or subset) runs for
   the book: both write cast.json. Same refusal as the drawer stream (single-design.analysis-busy.test.ts).
   A script-review run alone refuses nothing.

   Harness from single-design.analysis-busy.test.ts, with qwenVoiceRouter mounted.

   Deterministic: `resolvePreflightDigests`, awaited by both analysis start routes after they take
   the analysing claim, is held on a one-shot gate. No sleeps. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import type { Stage1ChapterOutput, Stage2ChapterOutput } from '../handoff/schemas.js';

interface HeldGate {
  reached: () => void;
  release: Promise<void>;
}

vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/preflight.js')>();
  return {
    ...actual,
    resolvePreflightDigests: async (...args: Parameters<typeof actual.resolvePreflightDigests>) => {
      const g = globalThis as Record<string, unknown>;
      const held = g.__qwen_voice_analysis_busy_gate as HeldGate | undefined;
      if (held) {
        delete g.__qwen_voice_analysis_busy_gate; // one-shot
        held.reached();
        await held.release;
      }
      return actual.resolvePreflightDigests(...args);
    },
  };
});
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: () =>
      (globalThis as Record<string, unknown>).__qwen_voice_analysis_busy_selection,
    isPerPhaseModelSelectionActive: () => false,
  };
});
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const { writesStagedPt } = await import('../test-utils/staged-sidecar-fetch.js');
  return {
    ...actual,
    fetch: writesStagedPt((...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args)),
  };
});
vi.mock('../analyzer/voice-style.js', () => ({
  generateVoiceStylePersona: vi.fn(async () => 'a bright, quick-witted voice'),
  personaSharesGpu: vi.fn().mockReturnValue(false),
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));
vi.mock('../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {},
}));

const AUTHOR = 'Qwen Voice Analysis Busy Author';
const SERIES = 'Standalones';
const LINE = '"The plan is set." Silence followed by rain.';
const MANUSCRIPT = `# Alpha\n\nIt began.\n\n${LINE}\n`;
const NOVA = { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] };
const ANALYSIS_RUNNING_FOR_DESIGN =
  'Analysis is running for this book. Wait for it to finish before designing a voice (re-analysis rewrites the cast).';
const KINDS = ['main', 'subset'] as const;
type Kind = (typeof KINDS)[number];

let workspaceRoot: string;
let audioDir: string;
const settingsTmpDir = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-analysis-busy-settings-'));
process.env.USER_SETTINGS_FILE = join(settingsTmpDir, 'user-settings.json');
writeFileSync(process.env.USER_SETTINGS_FILE, JSON.stringify({ minorCastMinLines: 1 }));

let designLock: typeof import('../tts/design-lock.js');
let bookJobKinds: typeof import('../workspace/book-op-lock.js').bookJobKinds;
let app: express.Express;

const sidecarFetch = vi.fn(async (_url: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
  arrayBuffer: async () => new ArrayBuffer(14_400),
  json: async () => ({}),
}));
const designFetches = () => sidecarFetch.mock.calls.filter(([url]) => String(url).includes('/qwen/'));

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-analysis-busy-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-analysis-busy-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.STRUCTURE_ENGINE = '0';
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  vi.stubGlobal('fetch', sidecarFetch);
  const { analysisRouter } = await import('./analysis.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  designLock = await import('../tts/design-lock.js');
  bookJobKinds = (await import('../workspace/book-op-lock.js')).bookJobKinds;
  app = express();
  app.use(express.json());
  app.use('/api/manuscripts', analysisRouter);
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', qwenVoiceRouter);
}, 120_000);

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  delete g.__qwen_voice_analysis_busy_gate;
  delete g.__qwen_voice_analysis_busy_selection;
  sidecarFetch.mockClear();
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const dir of [workspaceRoot, audioDir, settingsTmpDir]) {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.STRUCTURE_ENGINE;
  delete process.env.CASTWRIGHT_VRAM_SAMPLE;
  delete process.env.USER_SETTINGS_FILE;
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

/* An analysed one-chapter standalone book with a cast (cached stage1, so a subset start takes its
   already-analysed branch). */
async function seedBook(tag: string) {
  const title = `Qwen Voice Analysis Busy ${tag}`;
  const manuscriptId = `m_qwen_voice_analysis_busy_${tag}_${Date.now()}`;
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
  const castPath = join(bookDir, '.audiobook', 'cast.json');
  writeFileSync(castPath, JSON.stringify({ characters: [NOVA] }));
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
  return { manuscriptId, bookId, bookDir, castPath };
}

/** Send an analysis start and resolve once it is parked on the gate, holding its analysing claim. */
async function startHeldAnalysis(manuscriptId: string, kind: Kind) {
  const g = globalThis as Record<string, unknown>;
  g.__qwen_voice_analysis_busy_selection = stubSelection();
  let reached!: () => void;
  const isReached = new Promise<void>((r) => (reached = r));
  let open!: () => void;
  const release = new Promise<void>((r) => (open = r));
  g.__qwen_voice_analysis_busy_gate = { reached, release } satisfies HeldGate;
  const pending =
    kind === 'main'
      ? request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({ fresh: true })
      : request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [1] });
  const response = pending.then((r) => r); // supertest sends on `then`
  response.catch(() => undefined);
  await isReached;
  return { response, open };
}

const designStart = (bookId: string, preview: boolean) =>
  request(app)
    .post(`/api/books/${bookId}/cast/nova/design-voice`)
    .send({ persona: 'a poised teenage girl', sampleVoiceId: 'v_nova', modelKey: 'qwen3-tts-0.6b', preview });

/* A previewVoiceId the route would reject with a 400 once past the analysis check. */
const promoteStart = (bookId: string) =>
  request(app)
    .post(`/api/books/${bookId}/cast/nova/promote-voice`)
    .send({ previewVoiceId: 'not-the-preview', sampleVoiceId: 'v_nova', modelKey: 'qwen3-tts-0.6b' });

/** A job's own release can follow the response's end. */
const settled = (bookId: string, bookDir: string) =>
  vi.waitFor(
    () => {
      expect(designLock.isAnalysisBusy(bookDir)).toBe(false);
      expect(bookJobKinds(bookId)).toEqual([]);
    },
    { timeout: 10_000 },
  );

const ROUTES = [
  ['design-voice', (bookId: string) => designStart(bookId, false)],
  ['design-voice (preview)', (bookId: string) => designStart(bookId, true)],
  ['promote-voice', promoteStart],
] as const;

describe('#5181 -- design-voice and promote-voice are refused while an analysis runs', () => {
  it.each(KINDS.flatMap((kind) => ROUTES.map(([name, start]) => [kind, name, start] as const)))(
    'during a %s run, %s answers a plain 409 and writes nothing, then runs once it ends',
    async (kind, name, start) => {
      const { manuscriptId, bookId, bookDir, castPath } = await seedBook(`held-${kind}-${name.replace(/\W/g, '')}`);
      const held = await startHeldAnalysis(manuscriptId, kind);
      try {
        expect(designLock.isAnalysisBusy(bookDir)).toBe(true);
        const before = readFileSync(castPath);
        sidecarFetch.mockClear();

        const res = await start(bookId);
        expect(res.status).toBe(409);
        expect(res.headers['content-type']).toMatch(/application\/json/);
        expect(res.body).toEqual({ error: ANALYSIS_RUNNING_FOR_DESIGN });
        expect(designFetches()).toEqual([]);
        expect(readFileSync(castPath).equals(before)).toBe(true);
        expect(designLock.isDesignBusy(bookDir)).toBe(false);
      } finally {
        held.open();
        await held.response; // a failed assertion must not leave the run live for the next test
        await settled(bookId, bookDir);
      }
      expect((await held.response).status).toBe(200);
      expect(designLock.isAnalysisBusy(bookDir)).toBe(false);
      const after = await start(bookId);
      expect(after.body).not.toEqual({ error: ANALYSIS_RUNNING_FOR_DESIGN });
      if (name === 'promote-voice') expect(after.status).toBe(400);
      else {
        expect(after.status).toBe(200);
        expect(designFetches().length).toBeGreaterThan(0);
      }
      await settled(bookId, bookDir);
    },
  );

  it('is not refused by a script-review run alone', async () => {
    const { bookId, bookDir } = await seedBook('review');
    designLock.markReviewBusy(bookDir);
    try {
      const res = await designStart(bookId, false);
      expect(res.status).toBe(200);
      expect((await promoteStart(bookId)).status).toBe(400);
      await settled(bookId, bookDir);
    } finally {
      designLock.clearReviewBusy(bookDir);
    }
  });
});
