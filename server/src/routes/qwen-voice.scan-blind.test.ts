/* #5426 step 7 -- the plain JSON `POST /api/books/:bookId/cast/:characterId/design-voice`
   answers the retryable 409 `{ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' }` when a
   library folder cannot be listed, at each place the route reaches the clone gate or
   the cast fan-out writer:
   - the variant pre-gate (`seriesClonedOnRowsVoice`), which runs outside the route's
     inner `try`, so its rejection surfaces through `registered.done` (the outer catch);
   - the uuid step's series mint walk (`forEachMatchingCastCharacter`), inside the core;
   - `persistEmotionVariant`'s fresh series re-check, after the design rendered.
   The rejection is injected at the `./voices.js` boundary: step 1 already pins that an
   unlistable folder makes these helpers reject; the seam under test is THIS route's
   mapping of that rejection, and that a refusal leaves the route's own state clean.
   Fixtures and mocks follow qwen-voice.design-compare-clone-gate.test.ts. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';
/* Imported in beforeAll, after WORKSPACE_DIR is set: both load `workspace/paths.js`,
   which reads it at load. */
let hasClonedSlotAmongMatches: typeof import('./voices.js').hasClonedSlotAmongMatches;
let forEachMatchingCastCharacter: typeof import('./voices.js').forEachMatchingCastCharacter;
let ScanBlindError: typeof import('../workspace/scan-blind.js').ScanBlindError;
let SCAN_BLIND_MESSAGE: string;

vi.mock('./voices.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./voices.js')>();
  return {
    ...actual,
    hasClonedSlotAmongMatches: vi.fn(actual.hasClonedSlotAmongMatches),
    forEachMatchingCastCharacter: vi.fn(actual.forEachMatchingCastCharacter),
  };
});
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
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
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({ withCapacityRetry: vi.fn() }));

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let bookOneId: string;
let bookTwoId: string;
const fetchMock = vi.fn();

const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const castBytes = (t: string) => readFileSync(castPath(t));
const qwenFiles = () => (existsSync(qwenDir()) ? readdirSync(qwenDir()).sort() : []);
/* The sidecar render calls: a base design posts /qwen/design-voice, a variant /qwen/mint-variant. */
const designCalls = () =>
  fetchMock.mock.calls.filter(([url]) => /\/qwen\/(design-voice|mint-variant)$/.test(String(url)));

function writeBook(t: string, position: number, id: string, row: Record<string, unknown>) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_${id}`,
      title: t,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: position,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir(t), 'manuscript.txt'), 'placeholder');
  writeFileSync(castPath(t), JSON.stringify({ characters: [row] }));
}

const wren = (extra: Record<string, unknown> = {}) => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});

/* Two confirmed books in one series sharing Wren's voice. `uuid` set: the design skips
   the mint (a variant never mints anyway). Unset with a designed legacy key on disk:
   a base design runs the series mint walk. */
function seedSeries(uuid?: string) {
  const extra = uuid ? { voiceUuid: uuid } : {};
  writeBook('Book One', 1, bookOneId, wren(extra));
  writeBook('Book Two', 2, bookTwoId, wren(extra));
}
function seedLegacyKey() {
  mkdirSync(qwenDir(), { recursive: true });
  writeFileSync(join(qwenDir(), 'qwen-v_wren.pt'), Buffer.from('PT'));
  writeFileSync(join(qwenDir(), 'qwen-v_wren.json'), JSON.stringify({ instruct: 'persona' }));
}

const design = (extra: Record<string, unknown> = {}) =>
  request(app)
    .post(`/api/books/${bookTwoId}/cast/wren/design-voice`)
    .send({ persona: 'a warm voice', sampleVoiceId: 'v_wren', modelKey: QWEN_KEY, ...extra });

const blind = () => new ScanBlindError('cannot list <test folder>');

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-design-scan-blind-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-design-scan-blind-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);

  ({ hasClonedSlotAmongMatches, forEachMatchingCastCharacter } = await import('./voices.js'));
  ({ ScanBlindError, SCAN_BLIND_MESSAGE } = await import('../workspace/scan-blind.js'));
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookOneId = makeBookId(AUTHOR, SERIES, 'Book One');
  bookTwoId = makeBookId(AUTHOR, SERIES, 'Book Two');
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
});

beforeEach(() => {
  vi.mocked(hasClonedSlotAmongMatches).mockClear();
  vi.mocked(forEachMatchingCastCharacter).mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: unknown, init: { body?: string } | undefined) => {
    let voiceId: string | undefined;
    try {
      const b = JSON.parse(init?.body ?? '{}');
      voiceId = b.variantVoiceId ?? b.voiceId;
    } catch {
      /* not a design call */
    }
    if (voiceId && !String(url).includes('evict')) {
      mkdirSync(qwenDir(), { recursive: true });
      writeFileSync(join(qwenDir(), `${voiceId}.pt`), Buffer.from('PT'));
      writeFileSync(join(qwenDir(), `${voiceId}.json`), JSON.stringify({ instruct: 'persona' }));
    }
    const bytes = new Uint8Array(24_000 * 2 * 0.3);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => bytes.buffer,
      json: async () => ({}),
    };
  });
  vi.mocked(withCapacityRetry).mockReset();
  vi.mocked(withCapacityRetry).mockImplementation((doPost, opts) => doPost(opts.signal));
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

describe('design-voice: a library folder that cannot be listed answers the retryable 409 (#5426)', () => {
  it('variant pre-gate: refused before the sidecar is asked, nothing written', async () => {
    seedSeries('u_wren');
    const before = { one: castBytes('Book One'), two: castBytes('Book Two'), files: qwenFiles() };
    vi.mocked(hasClonedSlotAmongMatches).mockRejectedValueOnce(blind());

    const res = await design({ emotion: 'angry' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(designCalls()).toHaveLength(0);
    expect(castBytes('Book One').equals(before.one)).toBe(true);
    expect(castBytes('Book Two').equals(before.two)).toBe(true);
    expect(qwenFiles()).toEqual(before.files);
  });

  it('uuid step: the series mint walk refuses, nothing lands and the design lock is released', async () => {
    seedSeries();
    seedLegacyKey();
    const before = { one: castBytes('Book One'), two: castBytes('Book Two'), files: qwenFiles() };
    vi.mocked(forEachMatchingCastCharacter).mockRejectedValueOnce(blind());

    const res = await design();

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(vi.mocked(forEachMatchingCastCharacter)).toHaveBeenCalled();
    expect(castBytes('Book One').equals(before.one)).toBe(true);
    expect(castBytes('Book Two').equals(before.two)).toBe(true);
    /* No file the refused design (or its mint's copy) would have landed. */
    expect(qwenFiles()).toEqual(before.files);

    /* The design busy flag is cleared: a retry is not refused as "in progress". */
    const retry = await design();
    expect(retry.status).toBe(200);
  });

  it('persistEmotionVariant: the fresh series re-check refuses, no variant slot written', async () => {
    seedSeries('u_wren');
    const before = { one: castBytes('Book One'), two: castBytes('Book Two') };
    const actual = (await vi.importActual<typeof import('./voices.js')>('./voices.js')).hasClonedSlotAmongMatches;
    /* First call: the route's pre-gate passes. Second: persistEmotionVariant's re-check. */
    vi.mocked(hasClonedSlotAmongMatches).mockImplementationOnce(actual).mockRejectedValueOnce(blind());

    const res = await design({ emotion: 'angry' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(vi.mocked(hasClonedSlotAmongMatches)).toHaveBeenCalledTimes(2);
    expect(designCalls().length).toBeGreaterThan(0);
    expect(castBytes('Book One').equals(before.one)).toBe(true);
    expect(castBytes('Book Two').equals(before.two)).toBe(true);
  });

  it('control: the same variant request with nothing injected answers 200 and records the variant', async () => {
    seedSeries('u_wren');

    const res = await design({ emotion: 'angry' });

    expect(res.status).toBe(200);
    const row = JSON.parse(readFileSync(castPath('Book Two'), 'utf8')).characters[0];
    expect(JSON.stringify(row)).toContain('angry');
  });
});
