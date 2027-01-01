/* #7007 step 2 -- an analysis of a book with the `voicesWaiting` note and no waiting file in
   sight stops rather than write a cast without those voices. "Analyse without the saved
   voices" is the way out for a file that is really gone, and ends the refusal of a design.
   The mock blocks are the ones `__test-helpers__/analysis-job-harness.ts` requires. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import express from 'express';
import request from 'supertest';

/* Before any import binds BOOKS_ROOT: the harness books live in this workspace. */
const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-7007h-ws-'));
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  process.env.VOICE_SAMPLE_AUDIO_DIR = path.join(process.env.WORKSPACE_DIR, 'samples');
  return process.env.WORKSPACE_DIR;
});
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

import {
  cleanupBook,
  mkBook,
  readCast,
  resetHarness,
  runJob,
  setPhase0Hook,
  type HarnessBook,
  type RunOpts,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import { beginRunEpoch } from '../store/analysis-run-epoch.js';
import { qwenVoiceRouter } from './qwen-voice.js';
import { makeBookId, qwenVoicePtPath } from '../workspace/paths.js';

vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});
vi.mock('../store/cast-id-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/cast-id-history.js')>();
  return { ...actual, retireCharacterId: vi.fn(actual.retireCharacterId) };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/select-analyzer.js')>();
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: Parameters<typeof actual.selectAnalyzerForPhase>[0]) =>
      (opts.phase === 'phase1' && (globalThis as Record<string, unknown>).__single_matcher_phase1) ||
      actual.selectAnalyzerForPhase(opts),
    isPerPhaseModelSelectionActive: () => false,
  };
});
/* The voice engine, for the design that has to work afterwards. */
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

const VOICES = [
  { id: 'w2', name: 'Wren', voiceId: 'wren', voiceState: 'locked', voiceUuid: 'wren-uuid',
    ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren-uuid' } } },
];

describe.each(['main', 'subset'] as const)('#7007 - a hidden waiting file and the analysis (%s job)', { timeout: 90_000 }, (kind) => {
  const books: HarnessBook[] = [];
  const origRetries = process.env.STAGE2_COVERAGE_RETRIES;
  const file = (b: HarnessBook, name: string): string => join(b.bookDir, '.audiobook', name);
  const state = (dir: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(dir, '.audiobook', 'state.json'), 'utf8')) as Record<string, unknown>;
  const WAITING = 'cast-reuse-carryover.json';
  /** A book as a Re-parse leaves it, its waiting file out of sight. */
  const hidden = (): HarnessBook => {
    const b = mkBook([]);
    books.push(b);
    rmSync(file(b, 'cast.json'));
    writeFileSync(file(b, `${WAITING}.hidden`), JSON.stringify({ characters: VOICES }));
    writeFileSync(
      file(b, 'state.json'),
      JSON.stringify({ ...state(b.bookDir), castConfirmed: false, voicesWaiting: true }),
    );
    return b;
  };
  const run = (b: HarnessBook, opts: RunOpts = {}): Promise<Sent[]> =>
    runJob(kind)(b, undefined, {
      onJob: (job) => void (job.runEpoch = beginRunEpoch(b.manuscriptId)),
      ...opts,
    });
  const finished = (events: Sent[]): boolean => events.some((e) => e.kind === 'result');

  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
      json: async () => ({}),
    }));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetHarness();
    if (origRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = origRetries;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  it('a run stops, writes no cast, and the next one places the voices once the file is back', async () => {
    const b = hidden();
    const analysed = vi.fn();
    setPhase0Hook(analysed);

    const events = await run(b);

    expect(finished(events)).toBe(false);
    expect(events.filter((e) => e.kind === 'error')).toMatchObject([{ code: 'saved-voices-damaged' }]);
    expect(analysed).not.toHaveBeenCalled();
    expect(existsSync(file(b, 'cast.json'))).toBe(false);
    expect(state(b.bookDir).voicesWaiting).toBe(true);

    setPhase0Hook(undefined);
    renameSync(file(b, `${WAITING}.hidden`), file(b, WAITING));
    expect(finished(await run(b))).toBe(true);
    expect(readCast(b.bookDir).find((c) => c.id === 'w2')).toMatchObject(VOICES[0]!);
    expect(state(b.bookDir)).not.toHaveProperty('voicesWaiting');
  });

  it('a file that is gone: the design is refused until the book is analysed without the saved voices', async () => {
    const b = hidden();
    rmSync(file(b, `${WAITING}.hidden`));
    /* A later book of the series, with a character marked as having her own voice. */
    const s = state(b.bookDir);
    const dir = join(dirname(b.bookDir), 'Book Three');
    const id = makeBookId(s.author as string, s.series as string, 'Book Three');
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'state.json'),
      JSON.stringify({ ...s, bookId: id, title: 'Book Three', castConfirmed: true, voicesWaiting: undefined }),
    );
    writeFileSync(
      join(dir, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: [{ ...VOICES[0], id: 'wren-sparrow', ownVoiceId: 'wren' }] }),
    );
    mkdirSync(dirname(qwenVoicePtPath('qwen-wren-uuid')), { recursive: true });
    writeFileSync(qwenVoicePtPath('qwen-wren-uuid'), 'WREN-VOICE');
    const app = express();
    app.use(express.json());
    app.use('/api/books', qwenVoiceRouter);
    const design = () =>
      request(app)
        .post(`/api/books/${id}/cast/wren-sparrow/design-voice`)
        .send({ modelKey: 'qwen3-tts-0.6b', sampleVoiceId: 'wren-sparrow', persona: 'a bright voice' });

    const refused = await design();
    expect(refused.status, JSON.stringify(refused.body)).toBe(500);
    expect(refused.body.error).toMatch(/"Book Two" could not be read.*analyse it/s);
    expect(readFileSync(qwenVoicePtPath('qwen-wren-uuid'), 'utf8')).toBe('WREN-VOICE');

    expect(finished(await run(b))).toBe(false);
    expect(finished(await run(b, { analyseWithoutSavedVoices: true }))).toBe(true);
    expect(state(b.bookDir)).not.toHaveProperty('voicesWaiting');

    const res = await design();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
