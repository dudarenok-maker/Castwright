/* #5154 (owner decision 2026-12-04: claim before awaiting) -- a single drawer design takes the
   book's design claim in the same synchronous block as its busy checks, so a "Design full cast"
   start or an analysis start landing while the route is still awaiting is refused, and every exit
   that starts no job releases the claim.

   #5182 (option b) -- the 'single' kind is ref-counted: this route adds one count and releases
   only that one, so it never clears the flag while another single design is live.

   Deterministic: `findAuthorSeriesForBookId`, awaited by a series book's single start between its
   busy checks and the job registration, is held on a one-shot gate. No sleeps. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

interface HeldGate {
  reached: () => void;
  release: Promise<void>;
}

vi.mock('../workspace/series-cast-scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/series-cast-scan.js')>();
  return {
    ...actual,
    findAuthorSeriesForBookId: async (bookId: string) => {
      const g = globalThis as Record<string, unknown>;
      const held = g.__single_design_claim_race_gate as HeldGate | undefined;
      if (held) {
        delete g.__single_design_claim_race_gate; // one-shot
        held.reached();
        await held.release;
      }
      return actual.findAuthorSeriesForBookId(bookId);
    },
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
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

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const BOOK = 'The Hollow Tide';
const MANUSCRIPT_ID = 'm_single_design_claim_race';
const QWEN_KEY = 'qwen3-tts-0.6b';
const LINE = 'We have to tell the Council before the others wake.';
const DRAWER_RUNNING = 'A voice design is already in progress for this book.';
const BULK_RUNNING_FOR_SINGLE =
  'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before designing a single voice.';
const SINGLE_RUNNING_FOR_BULK =
  'A single voice design is in progress for this book. Wait for it to finish before designing the full cast.';
const SINGLE_RUNNING_FOR_ANALYSIS =
  'A single voice design is in progress for this book. Wait for it to finish before re-analysing.';
const ARIA = {
  id: 'aria',
  name: 'Aria',
  role: 'supporting',
  color: 'lilac',
  voiceId: 'v_aria',
  voiceUuid: 'v_aria',
  voiceStyle: 'a poised, confident teenage girl, clear and warm',
  evidence: [{ quote: LINE }],
};
const CLONED_ARIA = {
  ...ARIA,
  ttsEngine: 'coqui',
  overrideTtsVoices: { coqui: { name: 'aria-clone', libraryUuid: 'C1', provenance: 'cloned' } },
};

let workspaceRoot: string;
let audioDir: string;
let bookDir: string;
let bookId: string;
let app: Express;
let designLock: typeof import('../tts/design-lock.js');
let bookJobKinds: typeof import('../workspace/book-op-lock.js').bookJobKinds;

function seedBook(opts: { language?: string; character?: object } = {}): void {
  /* `seedBook({ language: undefined })` seeds Deliberately NO `language`, for the language_unset exit. */
  const language = 'language' in opts ? opts.language : 'en';
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: BOOK,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: [{ id: 1, slug: '01-x', title: 'Alpha' }],
      ...(language ? { language } : {}),
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.md'), `# Alpha\n\n${LINE}\n`);
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'aria', text: LINE }] }),
  );
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({ characters: [opts.character ?? ARIA] }),
  );
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-single-design-claim-race-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-single-design-claim-race-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new ArrayBuffer(14_400),
      json: async () => ({}),
    })),
  );
  const { analysisRouter } = await import('./analysis.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { makeBookId } = await import('../workspace/paths.js');
  designLock = await import('../tts/design-lock.js');
  bookJobKinds = (await import('../workspace/book-op-lock.js')).bookJobKinds;
  bookId = makeBookId(AUTHOR, SERIES, BOOK);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
  app = express();
  app.use(express.json());
  app.use('/api/manuscripts', analysisRouter);
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', singleDesignRouter);
}, 120_000);

beforeEach(() => seedBook());

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__single_design_claim_race_gate;
  designLock.clearDesignBusy(bookDir); // a failed release test must not poison the next one
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const dir of [workspaceRoot, audioDir]) {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.CASTWRIGHT_VRAM_SAMPLE;
});

const singleStart = (body: Record<string, unknown> = {}, characterId = 'aria') =>
  request(app)
    .post(`/api/books/${bookId}/cast/${characterId}/design-voice/stream`)
    .send({ persona: 'a poised teenage girl', sampleVoiceId: 'v_aria', modelKey: QWEN_KEY, ...body });

/** Send a single start and resolve once it is parked on its series lookup, after the busy checks. */
async function startHeld() {
  let reached!: () => void;
  const isReached = new Promise<void>((r) => (reached = r));
  let open!: () => void;
  let fail!: (e: Error) => void;
  const release = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  (globalThis as Record<string, unknown>).__single_design_claim_race_gate = {
    reached,
    release,
  } satisfies HeldGate;
  const response = singleStart().then((r) => r); // supertest sends on `then`
  response.catch(() => undefined);
  await isReached;
  return { response, open, fail };
}

/** The job registration is released after `fn` settles, which can follow the response's end. */
const jobSettled = () => vi.waitFor(() => expect(bookJobKinds(bookId)).toEqual([]), { timeout: 10_000 });

describe('#5154 -- the design claim is held from the single start busy checks', () => {
  it('refuses a bulk start, an analysis start and a second drawer design, and releases once it ends', async () => {
    const held = await startHeld();
    try {
      expect(designLock.designBusyKind(bookDir)).toBe('single');

      const bulk = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['aria'], modelKey: QWEN_KEY });
      expect(bulk.status).toBe(409);
      expect(bulk.body).toEqual({ error: SINGLE_RUNNING_FOR_BULK });

      const analysis = await request(app)
        .post(`/api/manuscripts/${MANUSCRIPT_ID}/analysis`)
        .send({ fresh: true });
      expect(analysis.status).toBe(409);
      expect(analysis.headers['content-type']).toMatch(/application\/json/);
      expect(analysis.headers['content-type']).not.toMatch(/text\/event-stream/);
      expect(analysis.body).toEqual({ error: SINGLE_RUNNING_FOR_ANALYSIS, code: 'design_in_progress' });

      const second = await singleStart();
      expect(second.status).toBe(409);
      expect(second.body).toEqual({ error: DRAWER_RUNNING });
      /* The refused requests must not have released the held claim. */
      expect(designLock.designBusyKind(bookDir)).toBe('single');
    } finally {
      held.open();
      await held.response; // a failed assertion must not leave the run live for the next test
      await jobSettled();
    }
    const res = await held.response;
    expect(res.status).toBe(200);
    expect(res.text).toContain('"type":"designed"');
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });
});

describe('#5154 -- a single start that begins no job releases its claim and its drawer slot', () => {
  /** The next drawer design must run: neither the flag nor the drawer slot leaked. */
  async function expectReleasedAndStartable(): Promise<void> {
    await jobSettled();
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
    seedBook();
    const next = await singleStart();
    expect(next.status).toBe(200);
    expect(next.text).toContain('"type":"designed"');
    await jobSettled();
  }

  it('after the persona-missing 400', async () => {
    const res = await singleStart({ persona: '' });
    expect(res.status).toBe(400);
    await expectReleasedAndStartable();
  });

  it('after the sampleVoiceId 400', async () => {
    const res = await singleStart({ sampleVoiceId: '' });
    expect(res.status).toBe(400);
    await expectReleasedAndStartable();
  });

  it('after the modelKey 400', async () => {
    const res = await singleStart({ modelKey: 'nope' });
    expect(res.status).toBe(400);
    await expectReleasedAndStartable();
  });

  it('after the character-not-found 404', async () => {
    const res = await singleStart({}, 'nobody');
    expect(res.status).toBe(404);
    await expectReleasedAndStartable();
  });

  it('after the clone_protected 409', async () => {
    seedBook({ character: CLONED_ARIA });
    const res = await singleStart();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('clone_protected');
    await expectReleasedAndStartable();
  });

  it('after the language_unset exit', async () => {
    seedBook({ language: undefined });
    const res = await singleStart();
    expect(res.text).toContain('"code":"language_unset"');
    await expectReleasedAndStartable();
  });

  it('after a throw between the claim and the job', async () => {
    const held = await startHeld();
    held.fail(new Error('series scan exploded'));
    expect((await held.response).status).toBe(500);
    await expectReleasedAndStartable();
  });
});

describe('#5182 -- a drawer design adds and releases only its own single count', () => {
  it('is not refused alongside another single design, and leaves that one marked', async () => {
    designLock.markDesignBusy(bookDir, 'single'); // stand-in for a REST single design (#5182)
    const res = await singleStart();
    expect(res.status).toBe(200);
    expect(res.text).toContain('"type":"designed"');
    await jobSettled();
    expect(designLock.designBusyKind(bookDir)).toBe('single'); // still 'single' after it ends
    designLock.clearDesignBusy(bookDir, 'single');
    expect(designLock.designBusyKind(bookDir)).toBeUndefined();
  });

  it('an early exit leaves the other single design marked', async () => {
    designLock.markDesignBusy(bookDir, 'single');
    expect((await singleStart({ persona: '' })).status).toBe(400);
    await jobSettled();
    expect(designLock._singleDesignCountForTests(bookDir)).toBe(1);
  });

  it('is refused with the bulk sentence while a bulk run is marked', async () => {
    designLock.markDesignBusy(bookDir, 'bulk');
    const res = await singleStart();
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: BULK_RUNNING_FOR_SINGLE });
    expect(designLock.designBusyKind(bookDir)).toBe('bulk');
  });
});
