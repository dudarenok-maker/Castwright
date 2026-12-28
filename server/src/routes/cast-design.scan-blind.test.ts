/* #5426 step 8 -- the bulk "Design full cast" job fails closed on a library folder it cannot list.

   The clone scans and the persist step in `./voices.js` reject with a `ScanBlindError` when a
   folder cannot be listed (steps 2 and 3 pin that). This job is SSE, so it never answers 409; it
   must fail closed through the events it already has:
     1. the up-front series clone scan rejecting ends the job with an `error` event carrying the
        fixed, path-free `SCAN_BLIND_MESSAGE`, before any GPU work and without touching cast.json;
     2. the persist step rejecting for one character reports that character `character_failed`
        with exactly that message, and the job finishes the other one. The message must not read
        as a sidecar outage (SIDECAR_DOWN_RE, not exported): a match would make the job ride out a
        "sidecar restart" that is not one, so this asserts no ride-out.

     3. the per-character clone gate (a row on a "Don't reuse"-separated uuid walks the series)
        rejecting reports that character `character_failed` the same way and finishes the other,
        writing nothing for it. The gate runs outside the per-character try, so it is guarded
        on its own.

   The rejection is injected at the `./voices.js` boundary; every other call runs the real code. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const { voicesMocks, ensureReadyMock, real } = vi.hoisted(() => ({
  real: {} as { voices?: typeof import('./voices.js') },
  voicesMocks: {
    findClonedVoiceIdsAmongMatches: vi.fn(),
    applyOverrideToCastFiles: vi.fn(),
    hasClonedSlotAmongMatches: vi.fn(),
  },
  ensureReadyMock: vi.fn(),
}));

vi.mock('./voices.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./voices.js')>();
  real.voices = actual;
  return {
    ...actual,
    findClonedVoiceIdsAmongMatches: voicesMocks.findClonedVoiceIdsAmongMatches,
    applyOverrideToCastFiles: voicesMocks.applyOverrideToCastFiles,
    hasClonedSlotAmongMatches: voicesMocks.hasClonedSlotAmongMatches,
  };
});
/* Only the route's sidecar-restart ride-out calls this; a call means the job mistook the error
   for a sidecar outage. */
vi.mock('../tts/ensure-sidecar-loaded.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/ensure-sidecar-loaded.js')>()),
  ensureSidecarEngineReady: ensureReadyMock,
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
  generateVoiceStylePersona: vi.fn().mockResolvedValue('a bright voice'),
  personaSharesGpu: vi.fn().mockReturnValue(false),
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));
vi.mock('../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const TITLE = 'Book One';
const QWEN_KEY = 'qwen3-tts-0.6b';

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let bookId: string;
let ScanBlindError: typeof import('../workspace/scan-blind.js').ScanBlindError;
let SCAN_BLIND_MESSAGE: string;
const fetchMock = vi.fn();

const bookDir = () => join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
const castPath = () => join(bookDir(), '.audiobook', 'cast.json');
/* The sidecar calls a design makes, without the bounded evicts that follow its landing. */
const sidecarDesignCalls = () => fetchMock.mock.calls.filter((c) => !String(c[0]).includes('evict'));

function parseSse(text: string): Array<Record<string, any>> {
  return text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
}

const character = (id: string, name: string) => ({
  id,
  name,
  role: 'supporting',
  color: 'sky',
  voiceId: `v_${id}`,
  voiceUuid: `v_${id}`,
  voiceStyle: 'a bright, steady voice',
  evidence: [{ quote: '"Hello there."' }],
});

function writeBook() {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir(), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      /* Confirmed, in a series: the job runs the up-front series clone scan. */
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir(), 'manuscript.txt'), 'placeholder');
  writeFileSync(
    castPath(),
    JSON.stringify({ characters: [character('aria', 'Aria'), character('brann', 'Brann')] }),
  );
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cast-design-scan-blind-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-cast-design-scan-blind-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);
  ({ ScanBlindError, SCAN_BLIND_MESSAGE } = await import('../workspace/scan-blind.js'));
  const { castDesignRouter } = await import('./cast-design.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  app = express();
  app.use(express.json());
  app.use('/api/books', castDesignRouter);
});

beforeEach(() => {
  writeBook();
  voicesMocks.findClonedVoiceIdsAmongMatches.mockReset();
  voicesMocks.findClonedVoiceIdsAmongMatches.mockImplementation(real.voices!.findClonedVoiceIdsAmongMatches);
  voicesMocks.applyOverrideToCastFiles.mockReset();
  voicesMocks.applyOverrideToCastFiles.mockImplementation(real.voices!.applyOverrideToCastFiles);
  voicesMocks.hasClonedSlotAmongMatches.mockReset();
  voicesMocks.hasClonedSlotAmongMatches.mockImplementation(real.voices!.hasClonedSlotAmongMatches);
  ensureReadyMock.mockReset();
  ensureReadyMock.mockResolvedValue(undefined);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
    arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
    json: async () => ({}),
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.CASTWRIGHT_VRAM_SAMPLE;
});

describe('bulk design job, a library folder that cannot be listed (#5426 step 8)', () => {
  it('the up-front clone scan failing ends the job with the path-free message, before any design or write', async () => {
    voicesMocks.findClonedVoiceIdsAmongMatches.mockRejectedValue(
      new ScanBlindError(`cannot list ${join(workspaceRoot, 'books', AUTHOR, SERIES)}`),
    );
    const castBefore = readFileSync(castPath());

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(voicesMocks.findClonedVoiceIdsAmongMatches).toHaveBeenCalledTimes(1);
    const last = events.at(-1);
    expect(last).toMatchObject({ type: 'error', message: SCAN_BLIND_MESSAGE });
    expect(typeof last?.code).toBe('string');
    expect(res.text).not.toContain(workspaceRoot.replace(/\\/g, '\\\\'));
    expect(events.some((e) => e.type === 'character_designed')).toBe(false);
    expect(sidecarDesignCalls()).toHaveLength(0);
    expect(voicesMocks.applyOverrideToCastFiles).not.toHaveBeenCalled();
    expect(readFileSync(castPath()).equals(castBefore)).toBe(true);

    const status = await request(app).get(`/api/books/${bookId}/cast/design/status`);
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ active: false });
  });

  it('the persist step failing fails that character with the path-free message and finishes the other, no ride-out', async () => {
    voicesMocks.applyOverrideToCastFiles.mockRejectedValueOnce(
      new ScanBlindError(`cannot list ${join(workspaceRoot, 'books', AUTHOR, SERIES)}`),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();

    /* The first character's persist rejected: it is reported failed, with the fixed message only. */
    const failed = events.filter((e) => e.type === 'character_failed');
    expect(failed).toEqual([
      { type: 'character_failed', characterId: 'aria', name: 'Aria', errorReason: SCAN_BLIND_MESSAGE },
    ]);
    expect(res.text).not.toContain(workspaceRoot.replace(/\\/g, '\\\\'));

    /* Not mistaken for a sidecar outage: no ride-out wait, no retry of that character. */
    expect(ensureReadyMock).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'heartbeat' && e.characterId === 'aria')).toBe(false);
    expect(sidecarDesignCalls()).toHaveLength(2);

    /* The job carried on to the other character and ended normally. */
    expect(events.filter((e) => e.type === 'character_designed').map((e) => e.characterId)).toEqual(['brann']);
    const idle = events.at(-1);
    expect(idle).toMatchObject({ type: 'idle', done: 1, total: 2 });
    expect(idle?.failures).toEqual([{ characterId: 'aria', name: 'Aria', error: SCAN_BLIND_MESSAGE }]);

    const status = await request(app).get(`/api/books/${bookId}/cast/design/status`);
    expect(status.body).toEqual({ active: false });
  });

  it('the per-character clone gate failing fails that character only, writes nothing for it, and finishes the other', async () => {
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('v_aria');
    voicesMocks.hasClonedSlotAmongMatches.mockRejectedValueOnce(
      new ScanBlindError(`cannot list ${join(workspaceRoot, 'books', AUTHOR, SERIES)}`),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'brann'], modelKey: QWEN_KEY });

    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(events.filter((e) => e.type === 'character_failed')).toEqual([
      { type: 'character_failed', characterId: 'aria', name: 'Aria', errorReason: SCAN_BLIND_MESSAGE },
    ]);
    expect(res.text).not.toContain(workspaceRoot.replace(/\\/g, '\\\\'));
    expect(ensureReadyMock).not.toHaveBeenCalled();
    /* Nothing was designed or written for the blind character; the other one was. */
    expect(sidecarDesignCalls()).toHaveLength(1);
    expect(events.filter((e) => e.type === 'character_designed').map((e) => e.characterId)).toEqual(['brann']);
    expect(voicesMocks.applyOverrideToCastFiles).toHaveBeenCalledTimes(1);
    const idle = events.at(-1);
    expect(idle).toMatchObject({ type: 'idle', done: 1, total: 2 });
    expect(idle?.failures).toEqual([{ characterId: 'aria', name: 'Aria', error: SCAN_BLIND_MESSAGE }]);
    const cast = JSON.parse(readFileSync(castPath(), 'utf8'));
    expect(cast.characters.find((c: { id: string }) => c.id === 'aria').overrideTtsVoices).toBeUndefined();
  });
});
