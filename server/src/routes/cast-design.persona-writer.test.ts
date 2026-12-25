/* #6222 — "Design full cast" when no model can write voice descriptions. The job still runs:
   described characters are designed, the others fail with the reason. Unlike cast-design.test.ts,
   the persona selection (voice-style.js) and persona-gpu-plan.js are REAL here; only the model
   transports and the sidecar are stubbed, and the settings file is a temporary one. */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* Set before any import: the workspace and settings paths are read when their modules load. */
const { settingsDir, workspaceRoot, previousSettingsFile, previousWorkspaceDir } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const settingsDir = mkdtempSync(join(tmpdir(), 'persona-writer-settings-'));
  const previousSettingsFile = process.env.USER_SETTINGS_FILE;
  process.env.USER_SETTINGS_FILE = join(settingsDir, 'user-settings.json');
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'persona-writer-workspace-'));
  const previousWorkspaceDir = process.env.WORKSPACE_DIR;
  process.env.WORKSPACE_DIR = workspaceRoot;
  return { settingsDir, workspaceRoot, previousSettingsFile, previousWorkspaceDir };
});

/* The sidecar: undici's fetch goes to the stubbed global one, and a design call leaves the staged
   `.pt` the real sidecar writes. */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const { writesStagedPt } = await import('../test-utils/staged-sidecar-fetch.js');
  return {
    ...actual,
    fetch: writesStagedPt((...args: unknown[]) =>
      (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
    ),
  };
});

import { NO_PERSONA_WRITER } from '../analyzer/voice-style.js';
import type { TransportResult } from '../analyzer/runner/transport.js';
import { OllamaTransport } from '../analyzer/transports/ollama-transport.js';
import { OpenAITransport } from '../analyzer/transports/openai-transport.js';
import { GeminiTransport } from '../analyzer/transports/gemini-transport.js';
import {
  _resetUserSettingsCache,
  mutateUserSettings,
  writeGeminiApiKey,
  writeUserSettings,
} from '../workspace/user-settings.js';
import { applyCreate } from '../workspace/analyzer-endpoints.js';

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const BOOK = 'The Hollow Tide';

const fetchMock = vi.fn(async (..._args: unknown[]) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
  arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
  json: async () => ({}),
}));


let audioDir: string;
let bookDir: string;
let bookId: string;
let app: Express;

const characters = [
  {
    id: 'aria',
    name: 'Aria',
    role: 'supporting',
    color: 'lilac',
    voiceId: 'v_aria',
    voiceUuid: 'v_aria',
    voiceStyle: 'a poised, confident teenage girl, clear and warm',
  },
  { id: 'hart', name: 'Hart', role: 'supporting', color: 'amber', voiceUuid: 'hart' },
];

beforeAll(async () => {
  audioDir = mkdtempSync(join(tmpdir(), 'persona-writer-audio-'));
  vi.stubEnv('VOICE_SAMPLE_AUDIO_DIR', audioDir);
  vi.stubEnv('CASTWRIGHT_VRAM_SAMPLE', '0');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('PERSONA_GEN_ENGINE', '');
  vi.stubGlobal('fetch', fetchMock);
  /* Analysis on Gemini with no key, and nothing chosen for personas: no writer. */
  _resetUserSettingsCache();
  await writeUserSettings({ analysisEngine: 'gemini', defaultAnalysisModel: null });

  const [{ castDesignRouter }, { makeBookId }] = await Promise.all([
    import('./cast-design.js'),
    import('../workspace/paths.js'),
  ]);
  bookId = makeBookId(AUTHOR, SERIES, BOOK);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title: BOOK,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: 1,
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
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));

  app = express();
  app.use(express.json());
  app.use('/api/books', castDesignRouter);
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetUserSettingsCache();
  for (const dir of [workspaceRoot, audioDir, settingsDir]) {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  if (previousSettingsFile === undefined) delete process.env.USER_SETTINGS_FILE;
  else process.env.USER_SETTINGS_FILE = previousSettingsFile;
  if (previousWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = previousWorkspaceDir;
});

describe('POST /api/books/:bookId/cast/design with no persona writer', () => {
  it('designs the described character, fails the other with the reason, and sends no model request', async () => {
    const transports = [OllamaTransport, OpenAITransport, GeminiTransport].map((t) =>
      vi.spyOn(t.prototype, 'send'),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['aria', 'hart'], modelKey: 'qwen3-tts-0.6b' });

    expect(res.status).toBe(200);
    const events = res.text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
    expect(events.filter((e) => e.type === 'character_designed').map((e) => e.characterId)).toEqual(['aria']);
    expect(events.find((e) => e.type === 'idle')).toMatchObject({
      done: 1,
      total: 2,
      failures: [{ characterId: 'hart', name: 'Hart', error: NO_PERSONA_WRITER }],
    });

    for (const send of transports) expect(send).not.toHaveBeenCalled();
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.length).toBeGreaterThan(0); // the sidecar was reached
    expect(urls.filter((u) => /\/api\/(chat|generate)|chat\/completions|generativelanguage/.test(u))).toEqual([]);

    const cast = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8')) as {
      characters: Array<{ id: string; voiceStyle?: string }>;
    };
    expect(cast.characters.find((c) => c.id === 'hart')?.voiceStyle).toBeUndefined();
  });
});

describe('POST /api/books/:bookId/cast/design: one writer for the whole job', () => {
  const LAB = { id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'none', contextTokens: 32768 };
  const twoUndescribed = [
    { id: 'hart', name: 'Hart', role: 'supporting', color: 'amber', voiceUuid: 'hart' },
    { id: 'bram', name: 'Bram', role: 'supporting', color: 'lilac', voiceUuid: 'bram' },
  ];
  const reply: TransportResult = { text: 'a low, steady voice for audiobook narration', finish: 'stop', reasoningSeen: false, receivedBytes: 0 };

  afterEach(async () => {
    vi.restoreAllMocks();
    fetchMock.mockClear();
    await writeGeminiApiKey('');
  });

  async function design(): Promise<string> {
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: twoUndescribed }));
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({ characterIds: ['hart', 'bram'], modelKey: 'qwen3-tts-0.6b' });
    expect(res.status).toBe(200);
    return res.text;
  }

  it('keeps the endpoint writer when a Gemini key is saved after the first description', async () => {
    await writeUserSettings({ analysisEngine: 'openai', defaultAnalysisModel: 'openai:lab::qwen3:30b' });
    await mutateUserSettings((s) => applyCreate(s, LAB));
    vi.spyOn(OpenAITransport.prototype, 'prepare').mockResolvedValue();
    const gemini = vi.spyOn(GeminiTransport.prototype, 'send').mockResolvedValue(reply);
    const endpoint = vi.spyOn(OpenAITransport.prototype, 'send').mockImplementation(async () => {
      await writeGeminiApiKey('saved-mid-job');
      return reply;
    });

    const text = await design();

    expect(endpoint).toHaveBeenCalledTimes(2);
    expect(gemini).not.toHaveBeenCalled();
    expect(text).toContain('"done":2');
  });

  it('keeps the local writer when a key is saved in the pre-pass, and writes before any voice design', async () => {
    await writeUserSettings({ analysisEngine: 'local', defaultAnalysisModel: 'chosen:4b' });
    const order: string[] = [];
    const sidecar = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).includes('design-voice')) order.push('design');
      return sidecar(...args);
    });
    vi.spyOn(OllamaTransport.prototype, 'prepare').mockResolvedValue();
    const gemini = vi.spyOn(GeminiTransport.prototype, 'send').mockResolvedValue(reply);
    vi.spyOn(OllamaTransport.prototype, 'send').mockImplementation(async () => {
      order.push('ollama description');
      await writeGeminiApiKey('saved-mid-job');
      return reply;
    });

    try {
      await design();
    } finally {
      fetchMock.mockImplementation(sidecar);
    }

    expect(order).toEqual(['ollama description', 'ollama description', 'design', 'design']);
    expect(gemini).not.toHaveBeenCalled();
  });
});
