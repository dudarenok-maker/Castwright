/* #6304 — a linked row with no slot takes the earlier book's voice, but never
   over a voice designed for the row itself: while its design runs, while a
   preview is staged, and once its own file exists. Real design, Keep, discard,
   cast-save and override routes; the sidecar is a stub that writes distinct
   bytes per call. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { withCapacityRetry } from '../gpu/capacity-retry.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
const { synthesize } = vi.hoisted(() => ({ synthesize: vi.fn() }));
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize })) };
});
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
const TITLES = ['Book One', 'Book Two'] as const;
type Title = (typeof TITLES)[number];

let workspaceRoot: string;
let audioDir: string;
let app: Express;
const ids = {} as Record<Title, string>;
let counter = 0;
const fetchMock = vi.fn();
/* Awaited once inside the sidecar's design call: the design is running. */
let duringRender: (() => Promise<void>) | null = null;

const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const row = (t: string): Record<string, any> => JSON.parse(readFileSync(castPath(t), 'utf8')).characters[0];
const pt = (k: string) => join(qwenDir(), `${k}.pt`);

function writeBook(t: Title, rows: Array<Record<string, unknown>>) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: ids[t],
      manuscriptId: `m_${ids[t]}`,
      title: t,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: TITLES.indexOf(t) + 1,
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
  writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
}

const wren = {
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  gender: 'female',
  ageRange: 'adult',
};
/* Book Two's Wren is linked to Book One's designed Wren and has no slot. */
const linked = (extra: Record<string, unknown> = {}) => ({
  ...wren,
  voiceState: 'reused',
  matchedFrom: { bookId: ids['Book One'], characterId: 'wren', bookTitle: 'Book One', confidence: 1 },
  ...extra,
});
function seed(extra: Record<string, unknown> = {}) {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(qwenDir(), { recursive: true });
  writeBook('Book One', [{ ...wren, voiceUuid: 'u1', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-u1' } } }]);
  writeBook('Book Two', [linked(extra)]);
  writeFileSync(pt('qwen-u1'), 'ONE');
}

const two = () => `/api/books/${ids['Book Two']}`;
const design = async (extra: Record<string, unknown> = {}) => {
  const res = await request(app)
    .post(`${two()}/cast/wren/design-voice`)
    .send({ sampleVoiceId: 'v_wren', modelKey: QWEN_KEY, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.voiceId as string;
};
const keep = async (previewVoiceId: string) => {
  const res = await request(app)
    .post(`${two()}/cast/wren/promote-voice`)
    .send({ previewVoiceId, sampleVoiceId: 'v_wren', modelKey: QWEN_KEY });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.voiceId as string;
};
/* The browser's autosave: it sends the row as it loaded it. */
const castSave = async (r: Record<string, unknown> = linked()) => {
  const res = await request(app)
    .put(`${two()}/state`)
    .send({ slice: 'cast', patch: { characters: [r] } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
/* The voice file a render of Book Two resolves Wren to. */
async function plays(): Promise<string> {
  const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
  const { pickVoiceForEngine } = await import('../tts/voice-mapping.js');
  const [r] = await hydrateCastReusedVoices([row('Book Two') as any]);
  return pickVoiceForEngine('qwen', r as any);
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'castwright-linked-keep-'));
  audioDir = mkdtempSync(join(tmpdir(), 'castwright-linked-keep-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  vi.stubGlobal('fetch', fetchMock);
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { voicesRouter } = await import('./voices.js');
  const { makeBookId } = await import('../workspace/paths.js');
  for (const t of TITLES) ids[t] = makeBookId(AUTHOR, SERIES, t);
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/voices', voicesRouter);
});

beforeEach(() => {
  duringRender = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: unknown, init: { body?: string } | undefined) => {
    let voiceId: string | undefined;
    try {
      voiceId = JSON.parse(init?.body ?? '{}').voiceId;
    } catch {
      /* not JSON */
    }
    if (voiceId && String(url).includes('/qwen/') && !String(url).includes('evict')) {
      mkdirSync(qwenDir(), { recursive: true });
      writeFileSync(pt(voiceId), Buffer.from(`DESIGN-${++counter}`));
      const run = duringRender;
      duringRender = null;
      await run?.();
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
  synthesize.mockReset();
  vi.mocked(withCapacityRetry).mockReset();
  vi.mocked(withCapacityRetry).mockImplementation((doPost, opts) => doPost(opts.signal));
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/* The row's own voice: a new uuid, its file written by this design. */
async function expectOwnVoice(key: string) {
  expect(key).not.toBe('qwen-u1');
  expect(existsSync(pt(key))).toBe(true);
  expect(await plays()).toBe(key);
}

describe('#6304 — a voice designed for a linked row is not replaced by the earlier book\'s', () => {
  it('Design & compare, Keep, close without Save: the new voice plays, also after a cast save', async () => {
    seed();
    const kept = await keep(await design({ preview: true }));
    await expectOwnVoice(kept);
    await castSave();
    await expectOwnVoice(kept);
  });

  it('Design & compare, a cast save, then Keep', async () => {
    seed();
    const preview = await design({ preview: true });
    await castSave();
    await expectOwnVoice(await keep(preview));
  });

  it('Design & compare, Keep, another cast save, then Save', async () => {
    seed();
    const kept = await keep(await design({ preview: true }));
    await castSave();
    const override = await request(app)
      .put('/api/voices/v_wren/override')
      .send({ override: { engine: 'qwen', name: kept }, scope: 'series', bookId: ids['Book Two'] });
    expect(override.status, JSON.stringify(override.body)).toBe(204);
    await castSave(linked({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: kept } } }));
    await expectOwnVoice(kept);
  });

  it.each([
    ['a row with no uuid yet', {}],
    ['a row with a uuid and no file', { voiceUuid: 'u_prev' }],
  ])('a cast save while the design is running (%s): it still lands and Keep works', async (_n, extra) => {
    seed(extra);
    duringRender = () => castSave();
    const preview = await design({ preview: true });
    await expectOwnVoice(await keep(preview));
  });

  it('the in-place design (rebaseline dialog), a cast save before the approval: the voice is kept', async () => {
    seed();
    const landed = await design();
    await castSave();
    await expectOwnVoice(landed);
  });

  it.each([
    ['without a cast save', false],
    ['with a cast save between', true],
  ])('Design & compare then Cancel (%s): the earlier book\'s voice plays', async (_n, save) => {
    seed();
    const preview = await design({ preview: true });
    if (save) await castSave();
    const cancel = await request(app)
      .post(`${two()}/cast/wren/discard-voice`)
      .send({ previewVoiceId: preview, sampleVoiceId: 'v_wren', modelKey: QWEN_KEY });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(await plays()).toBe('qwen-u1');
    const left = row('Book Two').voiceUuid;
    await castSave();
    /* Plan 317: a uuid of her own with no file is written as it is; the render still borrows. */
    expect(row('Book Two').voiceUuid).toBe(left);
    expect(row('Book Two').overrideTtsVoices).toBeUndefined();
    expect(await plays()).toBe('qwen-u1');
  });

  it('a leftover uuid with no voice file: the earlier book\'s voice plays, a save keeps the uuid', async () => {
    seed({ voiceUuid: 'u_left' });
    expect(await plays()).toBe('qwen-u1');
    await castSave();
    expect(row('Book Two').voiceUuid).toBe('u_left');
    expect(row('Book Two').overrideTtsVoices).toBeUndefined();
    expect(await plays()).toBe('qwen-u1');
  });

  it('a voices folder that cannot be opened does not cost a row its uuid', async () => {
    seed({ voiceUuid: 'u_left' });
    rmSync(qwenDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await castSave();
    expect(row('Book Two').voiceUuid).toBe('u_left');
  });
});
