/* #5182 (owner option b) -- the REST single voice design (`POST .../design-voice`: Re-baseline,
   emotion-variant designer, A/B compare) counts itself as one live single design for its whole run:
   a "Design full cast" start and a re-analysis start (main or subset) refuse with their 409 while it
   runs; another single design (REST or the drawer stream) is NOT refused and queues behind it on
   `withDesignLock`; and its one count is released on every exit, never another design's.

   The refusal while an analysis runs (owner decision part 3) landed with #5181 (PR #5392) and is
   pinned by qwen-voice.analysis-busy.test.ts; it is not repeated here.

   Harness from qwen-voice.analysis-busy.test.ts, with singleDesignRouter also mounted.
   Deterministic: the sidecar `/qwen/design-voice` fetch waits on a per-call deferred while holding
   is on. No sleeps. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';

vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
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

const AUTHOR = 'Qwen Voice Design Busy Count Author';
const SERIES = 'Standalones';
const QWEN_KEY = 'qwen3-tts-0.6b';
const LINE = '"The plan is set." Silence followed by rain.';
const MANUSCRIPT = `# Alpha\n\nIt began.\n\n${LINE}\n`;
const NOVA = {
  id: 'nova',
  name: 'Nova',
  role: 'character',
  color: '#abc',
  voiceId: 'v_nova',
  voiceUuid: 'v_nova',
  voiceStyle: 'a poised, confident teenage girl, clear and warm',
  evidence: [{ quote: 'The plan is set.' }],
};
const ORION = { ...NOVA, id: 'orion', name: 'Orion', voiceId: 'v_orion', voiceUuid: 'v_orion' };
/* Cloned on qwen: an emotion variant of it is refused with 409 clone_protected. */
const CLONED = {
  ...NOVA,
  id: 'cloned',
  name: 'Cloned',
  voiceId: 'v_cloned',
  voiceUuid: 'v_cloned',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-cloned-lib-uuid', libraryUuid: 'cloned-lib-uuid', provenance: 'cloned' } },
};
const SINGLE_RUNNING_FOR_BULK =
  'A single voice design is in progress for this book. Wait for it to finish before designing the full cast.';
const SINGLE_RUNNING_FOR_ANALYSIS =
  'A single voice design is in progress for this book. Wait for it to finish before re-analysing.';

let workspaceRoot: string;
let audioDir: string;
const settingsTmpDir = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-design-busy-count-settings-'));
process.env.USER_SETTINGS_FILE = join(settingsTmpDir, 'user-settings.json');
writeFileSync(process.env.USER_SETTINGS_FILE, JSON.stringify({ minorCastMinLines: 1 }));

let designLock: typeof import('../tts/design-lock.js');
let bookJobKinds: typeof import('../workspace/book-op-lock.js').bookJobKinds;
let app: express.Express;

const okResponse = () => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
  arrayBuffer: async () => new ArrayBuffer(14_400),
  json: async () => ({}),
});

/* One deferred per held `/qwen/design-voice` call, in arrival order. */
interface HeldCall {
  release: () => void;
  fail: (e: unknown) => void;
}
let holding = false;
const heldCalls: HeldCall[] = [];
/* A one-shot override for the next design call's answer (the exit tests). */
let nextDesignAnswer: (() => Promise<unknown>) | undefined;

const sidecarFetch = vi.fn(async (url: unknown) => {
  if (String(url).includes('/qwen/design-voice')) {
    if (holding) {
      await new Promise<void>((resolve, reject) => heldCalls.push({ release: resolve, fail: reject }));
    }
    const answer = nextDesignAnswer;
    nextDesignAnswer = undefined;
    if (answer) return answer();
  }
  return okResponse();
});

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-design-busy-count-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-qwen-voice-design-busy-count-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.STRUCTURE_ENGINE = '0';
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  vi.stubGlobal('fetch', sidecarFetch);
  const { analysisRouter } = await import('./analysis.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  designLock = await import('../tts/design-lock.js');
  bookJobKinds = (await import('../workspace/book-op-lock.js')).bookJobKinds;
  app = express();
  app.use(express.json());
  app.use('/api/manuscripts', analysisRouter);
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', singleDesignRouter);
  app.use('/api/books', qwenVoiceRouter);
}, 120_000);

afterEach(() => {
  holding = false;
  for (const call of heldCalls.splice(0)) call.release(); // a failed test must not strand a design
  nextDesignAnswer = undefined;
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

/* An analysed one-chapter standalone book with a cast (cached stage1, so a subset start reaches
   its design-busy check). */
async function seedBook(tag: string) {
  const title = `Qwen Voice Design Busy Count ${tag}`;
  const manuscriptId = `m_qwen_voice_design_busy_count_${tag}_${Date.now()}`;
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
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [NOVA, ORION, CLONED] }));
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'nova', text: LINE }] }),
  );
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(manuscriptId, {
    version: 2,
    stage1: { characters: [NOVA, ORION, CLONED], chapters: [{ id: 1, title: 'Alpha' }] },
    chapters: {},
  } as never);
  return { manuscriptId, bookId, bookDir };
}

/** Send a request now (supertest sends on `then`) and keep its eventual response. */
function send(pending: request.Test) {
  const response = pending.then((r) => r);
  response.catch(() => undefined);
  return response;
}

const restDesign = (bookId: string, characterId = 'nova', body: Record<string, unknown> = {}) =>
  request(app)
    .post(`/api/books/${bookId}/cast/${characterId}/design-voice`)
    .send({ persona: 'a poised teenage girl', sampleVoiceId: `v_${characterId}`, modelKey: QWEN_KEY, ...body });

const drawerDesign = (bookId: string) =>
  request(app)
    .post(`/api/books/${bookId}/cast/nova/design-voice/stream`)
    .send({ persona: 'a poised teenage girl', sampleVoiceId: 'v_nova', modelKey: QWEN_KEY });

/** Resolve once `n` design calls are parked on their sidecar gate. */
const heldCount = (n: number) =>
  vi.waitFor(() => expect(heldCalls.length).toBe(n), { timeout: 10_000 });

/** A job's own release can follow the response's end. */
const settled = (bookId: string) =>
  vi.waitFor(() => expect(bookJobKinds(bookId)).toEqual([]), { timeout: 10_000 });

/** A refused start answers 409 at once; one that is NOT refused would stream on behind the held
    design, so its 409 is awaited with a bound instead of hanging the test. */
async function refusal(pending: request.Test): Promise<request.Response> {
  let got: request.Response | undefined;
  void send(pending).then((r) => (got = r));
  await vi.waitFor(() => expect(got?.status).toBe(409), { timeout: 5_000 });
  return got!;
}

describe('#5182 -- a REST single design marks the book design-busy while it runs', () => {
  it('(a) refuses a bulk start and an analysis main or subset start, and releases once it ends', async () => {
    const { manuscriptId, bookId, bookDir } = await seedBook('a');
    holding = true;
    const design = send(restDesign(bookId));
    try {
      await heldCount(1);

      const bulk = await refusal(
        request(app).post(`/api/books/${bookId}/cast/design`).send({ characterIds: ['nova'], modelKey: QWEN_KEY }),
      );
      expect(bulk.body).toEqual({ error: SINGLE_RUNNING_FOR_BULK });

      const main = await refusal(request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({ fresh: true }));
      expect(main.headers['content-type']).toMatch(/application\/json/);
      expect(main.body).toEqual({ error: SINGLE_RUNNING_FOR_ANALYSIS, code: 'design_in_progress' });

      const subset = await refusal(
        request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [1] }),
      );
      expect(subset.headers['content-type']).toMatch(/application\/json/);
      expect(subset.body).toEqual({ error: SINGLE_RUNNING_FOR_ANALYSIS, code: 'design_in_progress' });

      /* The held design is the live single kind, and the refused starts did not release it. */
      expect(designLock.designBusyKind(bookDir)).toBe('single');
    } finally {
      holding = false;
      heldCalls.splice(0).forEach((c) => c.release());
      await design;
      await settled(bookId);
    }
    expect((await design).status).toBe(200);
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });

  it('(b) two concurrent single designs both succeed; the flag holds until both end', async () => {
    const { bookId, bookDir } = await seedBook('b');
    holding = true;
    const a = send(restDesign(bookId, 'nova'));
    await heldCount(1);
    const b = send(restDesign(bookId, 'orion'));
    let bDone: request.Response | undefined;
    void b.then((r) => (bDone = r));
    try {
      /* B is NOT refused: it takes its own count and queues behind A on withDesignLock. */
      await vi.waitFor(
        () => {
          expect(bDone?.body).toBeUndefined(); // B has not answered (a refusal would have)
          expect(designLock._singleDesignCountForTests(bookDir)).toBe(2);
        },
        { timeout: 5_000 },
      );
      const bulk = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['nova'], modelKey: QWEN_KEY });
      expect(bulk.status).toBe(409);
      expect(bulk.body).toEqual({ error: SINGLE_RUNNING_FOR_BULK });

      heldCalls.shift()!.release(); // release A only
      expect((await a).status).toBe(200);
      expect(designLock.designBusyKind(bookDir)).toBe('single'); // B is still live
      await heldCount(1); // B reached its own sidecar call
      expect(designLock.designBusyKind(bookDir)).toBe('single');
    } finally {
      holding = false;
      heldCalls.splice(0).forEach((c) => c.release());
      await a;
      await b;
      await settled(bookId);
    }
    expect((await b).status).toBe(200);
    expect(designLock.designBusyKind(bookDir)).toBeUndefined();
  });

  it('(c) a REST design is not refused while a drawer design runs; both succeed', async () => {
    const { bookId, bookDir } = await seedBook('c');
    holding = true;
    const drawer = send(drawerDesign(bookId));
    await heldCount(1);
    expect(designLock.designBusyKind(bookDir)).toBe('single');
    const rest = send(restDesign(bookId, 'orion'));
    let restDone: request.Response | undefined;
    void rest.then((r) => (restDone = r));
    try {
      await vi.waitFor(
        () => {
          expect(restDone?.body).toBeUndefined(); // not refused
          expect(designLock._singleDesignCountForTests(bookDir)).toBe(2);
        },
        { timeout: 5_000 },
      );
      heldCalls.shift()!.release(); // the drawer design
      const drawerRes = await drawer;
      expect(drawerRes.status).toBe(200);
      expect(drawerRes.text).toContain('"type":"designed"');
      await heldCount(1); // the REST design reached its sidecar call
    } finally {
      holding = false;
      heldCalls.splice(0).forEach((c) => c.release());
      await drawer;
      await rest;
      await settled(bookId);
    }
    expect((await rest).status).toBe(200);
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });

  const EXITS = [
    [
      'a sidecar error (500)',
      (bookId: string) => {
        nextDesignAnswer = async () => ({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({ detail: 'CUDA exploded' }),
          text: async () => JSON.stringify({ detail: 'CUDA exploded' }),
          arrayBuffer: async () => new ArrayBuffer(0),
        });
        return restDesign(bookId);
      },
      (status: number) => expect(status).toBeGreaterThanOrEqual(500),
    ],
    [
      'an abort',
      (bookId: string) => {
        nextDesignAnswer = () => Promise.reject(new DOMException('aborted', 'AbortError'));
        return restDesign(bookId);
      },
      (status: number) => expect(status).toBeGreaterThanOrEqual(400),
    ],
    [
      'a sampleVoiceId 400',
      (bookId: string) => restDesign(bookId, 'nova', { sampleVoiceId: '' }),
      (status: number) => expect(status).toBe(400),
    ],
    [
      'a character 404',
      (bookId: string) => restDesign(bookId, 'nobody'),
      (status: number) => expect(status).toBe(404),
    ],
    [
      'a clone_protected 409',
      (bookId: string) => restDesign(bookId, 'cloned', { emotion: 'angry' }),
      (status: number) => expect(status).toBe(409),
    ],
  ] as const;

  it.each(EXITS.flatMap(([name, start, check]) => [false, true].map((other) => [name, other, start, check] as const)))(
    '(d) after %s (another single design live: %s) only its own count is released',
    async (name, other, start, check) => {
      const { bookId, bookDir } = await seedBook(`d-${name.replace(/\W/g, '')}-${other}`);
      if (other) designLock.markDesignBusy(bookDir, 'single'); // stand-in for another live single design
      try {
        const res = await start(bookId);
        check(res.status);
        if (name === 'a clone_protected 409') expect(res.body.code).toBe('clone_protected');
        await settled(bookId);
        if (other) {
          expect(designLock._singleDesignCountForTests(bookDir)).toBe(1);
          expect(designLock.designBusyKind(bookDir)).toBe('single');
          designLock.clearDesignBusy(bookDir, 'single');
          expect(designLock.designBusyKind(bookDir)).toBeUndefined();
        }
        expect(designLock.isDesignBusy(bookDir)).toBe(false);
      } finally {
        designLock.clearDesignBusy(bookDir);
      }
    },
  );
});
