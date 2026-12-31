/* #6712 -- Re-parse and Start fresh keep a character's voice and moods and take the confirmation
   away. A mood designed for her before Confirm leaves the others, also when her voice once left a
   copy behind for a broken book. Driven through the real design, approve and re-parse routes and
   the real analysis job; the `qwen-voice.revoice-window*.test.ts` files cover the cases around it. */
import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import express from 'express';
import request from 'supertest';

const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-6712-moods-ws-'));
  process.env.VOICE_SAMPLE_AUDIO_DIR = path.join(process.env.WORKSPACE_DIR, 'samples');
  process.env.USER_SETTINGS_FILE = path.join(process.env.WORKSPACE_DIR, 'user-settings.json');
  return process.env.WORKSPACE_DIR;
});

import {
  FRESH_ID,
  NARR,
  PHASE1_GLOBAL,
  cleanupBook,
  mkBook,
  mkJob,
  phase0,
  phase1,
  readCast,
  readJson,
  resetHarness,
  roster,
  sel,
  type HarnessBook,
} from './__test-helpers__/analysis-job-harness.js';
import { runMainAnalyzerJob } from './analysis.js';
import { bookStateRouter } from './book-state.js';
import { qwenVoiceRouter } from './qwen-voice.js';
import { voiceOverrideLinkedRouter } from './voice-override-linked.js';
import { getManuscript } from '../store/manuscripts.js';
import { makeBookId, qwenVoicePtPath } from '../workspace/paths.js';
import { readSplitFromSync, recordSeparatedVoice } from '../workspace/separated-voices.js';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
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
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>('../analyzer/select-analyzer.js');
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: { phase: 'phase0' | 'phase1' }) =>
      (opts.phase === 'phase1' && (globalThis as Record<string, unknown>).__single_matcher_phase1) ||
      actual.selectAnalyzerForPhase(opts as Parameters<typeof actual.selectAnalyzerForPhase>[0]),
    isPerPhaseModelSelectionActive: () => false,
  };
});

const app = express();
app.use(express.json());
for (const router of [bookStateRouter, qwenVoiceRouter, voiceOverrideLinkedRouter]) app.use('/api/books', router);

const voicePt = (key: string): string => readFileSync(qwenVoicePtPath(key), 'utf8');
/* The stand-in engine: every voice and every mood it makes has bytes of its own. */
let made = 0;
function save(key: string, words: string): void {
  mkdirSync(dirname(qwenVoicePtPath(key)), { recursive: true });
  writeFileSync(qwenVoicePtPath(key), words);
  writeFileSync(qwenVoicePtPath(key).replace(/\.pt$/, '.json'), JSON.stringify({ voiceId: key, instruct: words }));
}

describe('a mood designed after the book was analysed again, before Confirm (#6712)', () => {
  let book: HarnessBook;
  const wren = (): any => readCast(book.bookDir).find((c) => c.id === FRESH_ID);
  const cast = (path: string, body: object) => request(app).post(`/api/books/${book.bookId}/cast/${FRESH_ID}/${path}`).send(body);
  const design = async (extra: object) => {
    const res = await cast('design-voice', { modelKey: 'qwen3-tts-0.6b', sampleVoiceId: FRESH_ID, ...extra });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    return res;
  };
  const analyse = async (requestedFresh: boolean) => {
    const { job, events } = mkJob(book.manuscriptId, book.bookDir, 'main');
    (globalThis as Record<string, unknown>)[PHASE1_GLOBAL] = sel(phase1(FRESH_ID), 'phase1-model');
    await runMainAnalyzerJob(job, getManuscript(book.manuscriptId) as never, sel(phase0(roster), 'phase0-model'), {
      requestedFresh,
      allowStage1Shrink: true,
      requestedModel: undefined,
    } as never);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
  };

  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    made = 0;
    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}');
      if (/design-voice/.test(String(url))) save(body.voiceId, `DESIGN-${++made}`);
      if (/mint-variant/.test(String(url))) save(body.variantVoiceId, `MOOD-${++made}`);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
        arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
        json: async () => ({}),
      };
    });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    resetHarness();
    delete process.env.STAGE2_COVERAGE_RETRIES;
    await cleanupBook(book);
  });
  afterAll(() => {
    rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const name of ['WORKSPACE_DIR', 'VOICE_SAMPLE_AUDIO_DIR', 'USER_SETTINGS_FILE', 'CASTWRIGHT_VRAM_SAMPLE']) delete process.env[name];
  });

  it.each([
    [
      'Re-parse',
      async () => {
        const res = await request(app).post(`/api/books/${book.bookId}/reparse`).send({});
        expect([res.status, res.body.error]).toEqual([200, undefined]);
        await analyse(false);
      },
    ],
    ['Start fresh', () => analyse(true)],
  ])('%s: her other moods stay, and the next series re-voice after Confirm leaves her voice', async (_label, again) => {
    save('qwen-u1', 'WREN-VOICE');
    await recordSeparatedVoice('u1');
    const row = { ...roster[1], ttsEngine: 'qwen', voiceStyle: 'a bright voice', voiceUuid: 'u1', overrideTtsVoices: { qwen: { name: 'qwen-u1' } } };
    book = mkBook([{ ...NARR }, row]);

    /* Another book of the series, with a voice of its own, is broken during one re-voice. */
    const later = join(dirname(book.bookDir), 'Book Three', '.audiobook');
    mkdirSync(later, { recursive: true });
    const state = readJson(book.bookDir, 'state.json');
    const laterId = makeBookId('Author', String(state.series), 'Book Three');
    writeFileSync(
      join(later, 'state.json'),
      JSON.stringify({ ...state, bookId: laterId, manuscriptId: `later-${book.manuscriptId}`, title: 'Book Three', seriesPosition: 3 }),
    );
    writeFileSync(join(later, '..', 'manuscript.md'), 'x');
    save('qwen-u-later', 'LATER-VOICE');
    writeFileSync(join(later, 'cast.json'), '{ not json');
    const { body } = await design({ moveOffUnreadable: true });
    expect((await cast('voice-override-linked', { override: { engine: 'qwen', name: body.voiceId } })).body.failed).toEqual([]);
    const theirs = { ...row, voiceUuid: 'u-later', overrideTtsVoices: { qwen: { name: 'qwen-u-later' } } };
    writeFileSync(join(later, 'cast.json'), JSON.stringify({ characters: [theirs] }));

    const { voiceUuid } = wren();
    expect(readSplitFromSync(voiceUuid)).not.toEqual([]);
    for (const emotion of ['angry', 'sad']) await design({ emotion });
    await again();
    expect(readJson(book.bookDir, 'state.json').castConfirmed).toBe(false);
    await design({ emotion: 'whisper' });

    const hers = () => {
      const { voiceUuid: now, overrideTtsVoices } = wren();
      const moods = Object.keys(overrideTtsVoices.qwen.variants ?? {});
      return [now, voicePt(`qwen-${now}`), Object.fromEntries(moods.map((e) => [e, voicePt(`qwen-${now}__${e}`)]))];
    };
    const kept = [voiceUuid, 'DESIGN-1', { angry: 'MOOD-2', sad: 'MOOD-3', whisper: 'MOOD-4' }];
    expect(hers()).toEqual(kept);

    /* Confirm, then a re-voice from the other book. */
    writeFileSync(
      join(book.bookDir, '.audiobook', 'state.json'),
      JSON.stringify({ ...readJson(book.bookDir, 'state.json'), castConfirmed: true }),
    );
    const res = await request(app)
      .post(`/api/books/${laterId}/cast/${FRESH_ID}/voice-override-linked`)
      .send({ override: { engine: 'qwen', name: 'qwen-u-later' } });
    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect(hers()).toEqual(kept);
  });
});
