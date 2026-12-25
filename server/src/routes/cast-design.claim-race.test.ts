/* #5154 (owner decision 2026-12-04: claim before awaiting) -- a "Design full cast" START takes the
   book's design claim in the same synchronous block as its busy checks, so an analysis start, a single
   voice design or a second bulk start landing while the route is still awaiting is refused, and every
   exit that starts no job releases the claim. Harness follows book-op.design-jobs.test.ts.

   Deterministic: `findAuthorSeriesForBookId`, awaited by a series book's bulk start between its busy
   checks and the job registration, is held on a one-shot gate. No sleeps. */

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
      const held = g.__cast_design_claim_race_gate as HeldGate | undefined;
      if (held) {
        delete g.__cast_design_claim_race_gate; // one-shot
        held.reached();
        await held.release;
      }
      const g2 = globalThis as Record<string, unknown>;
      const calls = ((g2.__cast_design_claim_race_calls as number) ?? 0) + 1;
      g2.__cast_design_claim_race_calls = calls;
      if (g2.__cast_design_claim_race_throw_second && calls === 2) {
        throw new Error('series scan exploded after flush');
      }
      return actual.findAuthorSeriesForBookId(bookId);
    },
  };
});
vi.mock('../workspace/repaired-series-refusal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/repaired-series-refusal.js')>();
  return {
    ...actual,
    refuseGatedSeriesFanOut: async (...args: Parameters<typeof actual.refuseGatedSeriesFanOut>) => {
      if ((globalThis as Record<string, unknown>).__cast_design_claim_race_gated) {
        args[2].status(409).json({ error: 'gated' });
        return true;
      }
      return actual.refuseGatedSeriesFanOut(...args);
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
const MANUSCRIPT_ID = 'm_cast_design_claim_race';
const QWEN_KEY = 'qwen3-tts-0.6b';
const LINE = 'We have to tell the Council before the others wake.';
const BULK_RUNNING = 'A "Design full cast" run is already in progress for this book.';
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

let workspaceRoot: string;
let audioDir: string;
let bookDir: string;
let bookId: string;
let app: Express;
let designLock: typeof import('../tts/design-lock.js');
let bookJobKinds: typeof import('../workspace/book-op-lock.js').bookJobKinds;

function seedBook(opts: { language?: string } = { language: 'en' }): void {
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
      ...(opts.language ? { language: opts.language } : {}),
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
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [ARIA] }));
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cast-design-claim-race-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-cast-design-claim-race-audio-'));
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
  const g = globalThis as Record<string, unknown>;
  delete g.__cast_design_claim_race_gate;
  delete g.__cast_design_claim_race_gated;
  delete g.__cast_design_claim_race_calls;
  delete g.__cast_design_claim_race_throw_second;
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

const bulkStart = (body: Record<string, unknown> = { characterIds: ['aria'], modelKey: QWEN_KEY }) =>
  request(app).post(`/api/books/${bookId}/cast/design`).send(body);

/** Send a bulk start and resolve once it is parked on its first await after the busy checks. */
async function startHeld() {
  let reached!: () => void;
  const isReached = new Promise<void>((r) => (reached = r));
  let open!: () => void;
  let fail!: (e: Error) => void;
  const release = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  (globalThis as Record<string, unknown>).__cast_design_claim_race_gate = {
    reached,
    release,
  } satisfies HeldGate;
  const response = bulkStart().then((r) => r); // supertest sends on `then`
  response.catch(() => undefined);
  await isReached;
  return { response, open, fail };
}

/** The job registration is released after `fn` settles, which can follow the response's end. */
const jobSettled = () => vi.waitFor(() => expect(bookJobKinds(bookId)).toEqual([]), { timeout: 10_000 });

describe('#5154 -- the design claim is held from the bulk start busy checks', () => {
  it('refuses an analysis start, a single design and a second bulk start, and releases once the run ends', async () => {
    const held = await startHeld();
    try {
      expect(designLock.designBusyKind(bookDir)).toBe('bulk');

      const analysis = await request(app)
        .post(`/api/manuscripts/${MANUSCRIPT_ID}/analysis`)
        .send({ fresh: true });
      expect(analysis.status).toBe(409);
      expect(analysis.headers['content-type']).toMatch(/application\/json/);
      expect(analysis.headers['content-type']).not.toMatch(/text\/event-stream/);
      expect(analysis.body.code).toBe('design_in_progress');

      const single = await request(app)
        .post(`/api/books/${bookId}/cast/aria/design-voice/stream`)
        .send({ persona: 'a poised teenage girl', sampleVoiceId: 'v_aria', modelKey: QWEN_KEY });
      expect(single.status).toBe(409);

      const second = await bulkStart();
      expect(second.status).toBe(409);
      expect(second.body).toEqual({ error: BULK_RUNNING });
      /* The refused requests must not have released the held claim. */
      expect(designLock.designBusyKind(bookDir)).toBe('bulk');
    } finally {
      held.open();
      await held.response; // a failed assertion must not leave the run live for the next test
      await jobSettled();
    }
    const res = await held.response;
    expect(res.status).toBe(200);
    expect(res.text).toContain('"type":"character_designed"');
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });
});

describe('#5154 -- a bulk start that begins no job releases its claim', () => {
  it('after the modelKey 400', async () => {
    const res = await bulkStart({ characterIds: ['aria'], modelKey: 'nope' });
    expect(res.status).toBe(400);
    await jobSettled();
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });

  it('after the language_unset exit', async () => {
    seedBook({});
    const res = await bulkStart();
    expect(res.text).toContain('"code":"language_unset"');
    await jobSettled();
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });

  it('after the gated-series refusal', async () => {
    (globalThis as Record<string, unknown>).__cast_design_claim_race_gated = true;
    const res = await bulkStart();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('gated');
    await jobSettled();
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });

  it('after a throw between the claim and the job', async () => {
    const held = await startHeld();
    held.fail(new Error('series scan exploded'));
    expect((await held.response).status).toBe(500);
    await jobSettled();
    expect(designLock.isDesignBusy(bookDir)).toBe(false);
  });
});

describe('#5154 -- a bulk release takes back only the bulk claim', () => {
  it('leaves an independently marked single design counted when the start releases its claim', async () => {
    const held = await startHeld();
    designLock.markDesignBusy(bookDir, 'single'); // unreachable via the routes; set directly
    held.fail(new Error('series scan exploded'));
    expect((await held.response).status).toBe(500);
    await jobSettled();
    expect(designLock._singleDesignCountForTests(bookDir)).toBe(1);
    expect(designLock.designBusyKind(bookDir)).toBe('single');
  });

  it('leaves an independently marked single design counted when the run ends', async () => {
    const held = await startHeld();
    designLock.markDesignBusy(bookDir, 'single');
    held.open();
    expect((await held.response).status).toBe(200);
    await jobSettled();
    expect(designLock._singleDesignCountForTests(bookDir)).toBe(1);
    expect(designLock.designBusyKind(bookDir)).toBe('single');
  });
});

describe('#5154 -- a bulk start that throws after its SSE headers are flushed', () => {
  it('ends the stream with a terminal error frame and clears the keep-alive timer', async () => {
    const g = globalThis as Record<string, unknown>;
    g.__cast_design_claim_race_throw_second = true; // the 2nd series read is the post-flush one
    const intervals: unknown[] = [];
    const realSetInterval = globalThis.setInterval;
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...a: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...a);
      if (a[1] === 15_000) intervals.push(handle);
      return handle;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      const res = await bulkStart().timeout({ response: 60_000, deadline: 8_000 });
      expect(res.text).toContain('"type":"error"');
      expect(intervals).toHaveLength(1);
      expect(clearSpy).toHaveBeenCalledWith(intervals[0]);
      await jobSettled();
      expect(designLock.isDesignBusy(bookDir)).toBe(false);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
