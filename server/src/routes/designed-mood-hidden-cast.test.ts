/* #6715 items 12, 13 -- a designed mood, or a new voice id, must reach the character though the
   book's own cast.json is hidden for a moment, and a design that reached nobody must not answer
   as a success. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* `file` (a path suffix) is missing for `looks` looks, counting only those made under `from`,
   when set. `lockOf` holds the looks back until that function has taken the file's cast lock,
   and `onLook` runs once, before the first counted look, instead of hiding. */
const hide = vi.hoisted(() => {
  const stackHas = (name: string) => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const stack = new Error().stack!;
    Error.stackTraceLimit = limit;
    return stack.includes(name);
  };
  const h = {
    file: '',
    from: '',
    lockOf: '',
    looks: 0,
    onLook: null as null | (() => void),
    stackHas,
    now(path: unknown): boolean {
      if (!h.file || h.lockOf || !String(path).endsWith(h.file)) return false;
      if (h.from && !stackHas(h.from)) return false;
      if (h.onLook) {
        const run = h.onLook;
        h.onLook = null;
        run();
        return false;
      }
      if (h.looks <= 0) return false;
      h.looks--;
      return true;
    },
  };
  return h;
});
const absent = () => Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });

vi.mock('../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/cast-lock.js')>();
  const withCastLock = <T>(dir: string, fn: () => Promise<T>): Promise<T> => {
    const armed = !!hide.lockOf && hide.file.startsWith(dir.split(/[\\/]/).pop()!) && hide.stackHas(hide.lockOf);
    return actual.withCastLock(dir, () => {
      if (armed) hide.lockOf = '';
      return fn();
    });
  };
  return { ...actual, withCastLock };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) => !hide.now(path) && actual.existsSync(path);
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (hide.now(args[0])) throw absent();
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, existsSync, readFileSync }, existsSync, readFileSync };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (...args: Parameters<typeof actual.stat>) => {
    if (hide.now(args[0])) throw absent();
    return actual.stat(...args);
  };
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (hide.now(args[0])) throw absent();
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, default: { ...actual, stat, readFile }, stat, readFile };
});

/* The voice engine is a stub. */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize: vi.fn() })) };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {},
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({
  withCapacityRetry: (doPost: (signal?: AbortSignal) => unknown, opts: { signal?: AbortSignal }) => doPost(opts.signal),
}));

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';

let app: Express;
let audioDir: string;
let paths: typeof import('../workspace/paths.js');
/* Set by a test: runs when the engine is asked for a mood, with the base voice's key. */
let onMint: (baseVoiceId: string) => void = () => {};

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  audioDir = fs.mkdtempSync(join(tmpdir(), 'castwright-hidden-mood-audio-'));
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  paths = await import('../workspace/paths.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { castDesignRouter } = await import('./cast-design.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', castDesignRouter);
});

beforeEach(() => {
  for (const dir of [paths.BOOKS_ROOT, dirname(paths.qwenVoicePtPath('x')), dirname(paths.separatedVoicePath('x'))]) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  vi.stubGlobal('fetch', async (url: unknown, init?: { body?: string }) => {
    const sent = JSON.parse(init?.body ?? '{}') as { voiceId?: string; variantVoiceId?: string; baseVoiceId?: string };
    if (String(url).includes('mint-variant')) onMint(sent.baseVoiceId!);
    const id = sent.variantVoiceId ?? sent.voiceId;
    if (id && !String(url).includes('evict')) voice(id);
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
});
afterEach(() => {
  onMint = () => {};
  Object.assign(hide, { file: '', from: '', lockOf: '', looks: 0, onLook: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => {
  fs.rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface Row {
  id: string;
  voiceUuid?: string;
  overrideTtsVoices?: { qwen?: { name?: string; variants?: Record<string, unknown> } };
  [more: string]: unknown;
}

const designed = (id: string, more: Partial<Row> = {}): Row => ({
  id,
  name: id,
  voiceId: `v_${id}`,
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  gender: 'female',
  ageRange: 'adult',
  overrideTtsVoices: { qwen: { name: `qwen-v_${id}` } },
  ...more,
});

function book(title: string, characters: Row[], confirmed = true) {
  const bookDir = join(paths.BOOKS_ROOT, AUTHOR, SERIES, title);
  const bookId = paths.makeBookId(AUTHOR, SERIES, title);
  fs.mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const state = {
    bookId,
    manuscriptId: `m_${bookId}`,
    title,
    author: AUTHOR,
    series: SERIES,
    seriesPosition: null,
    isStandalone: false,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: confirmed,
    chapters: [],
    language: 'en',
    coverGradient: ['#000', '#fff'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(join(bookDir, '.audiobook', 'state.json'), JSON.stringify(state));
  fs.writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  const cast = paths.castJsonPath(bookDir);
  fs.writeFileSync(cast, JSON.stringify({ characters }));
  return {
    bookId,
    cast,
    /* The end of the path that names this book's cast and no other's. */
    castFile: join(title, '.audiobook', 'cast.json'),
    rows: (): Row[] => (JSON.parse(fs.readFileSync(cast, 'utf8')) as { characters: Row[] }).characters,
  };
}

function voice(key: string) {
  fs.mkdirSync(dirname(paths.qwenVoicePtPath(key)), { recursive: true });
  fs.writeFileSync(paths.qwenVoicePtPath(key), key);
  fs.writeFileSync(paths.qwenVoiceSidecarPath(key), JSON.stringify({ voiceId: key }));
}

const voiceFiles = () => fs.readdirSync(dirname(paths.qwenVoicePtPath('x'))).sort();
const design = (bookId: string, more: Record<string, unknown> = {}) =>
  request(app)
    .post(`/api/books/${bookId}/cast/wren/design-voice`)
    .send({ sampleVoiceId: 'v_wren', modelKey: 'qwen3-tts-0.6b', ...more });
const angry = (r: Row) => r.overrideTtsVoices?.qwen?.variants?.angry;

/* Book One holds a row on the same link as Book Two's. */
function seedMood(confirmed: boolean) {
  const one = book('One', [designed('wren')]);
  const two = book('Two', [designed('wren')], confirmed);
  voice('qwen-v_wren');
  return { one, two };
}

/* Item 12. A confirmed book writes the mood across the series, an unconfirmed one to itself. */
describe('a designed mood, the book’s own cast hidden (#6715)', () => {
  for (const confirmed of [true, false]) {
    it(`lands though the cast is hidden for one look at the first read (confirmed ${confirmed})`, async () => {
      const { two } = seedMood(confirmed);
      Object.assign(hide, { file: two.castFile, from: 'writeEmotionVariant', looks: 1 });
      const res = await design(two.bookId, { emotion: 'angry' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(hide.looks).toBe(0);
      expect(angry(two.rows()[0])).toBeDefined();
    });
  }

  it('lands though the cast is hidden for one look at the read inside the cast lock', async () => {
    const { two } = seedMood(false);
    Object.assign(hide, { file: two.castFile, lockOf: 'writeEmotionVariant', looks: 1 });
    const res = await design(two.bookId, { emotion: 'angry' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([hide.lockOf, hide.looks]).toEqual(['', 0]);
    expect(angry(two.rows()[0])).toBeDefined();
  });

  const gone = [
    { when: 'from the first read on', confirmed: true, arm: { from: 'writeEmotionVariant' } },
    { when: 'from inside the cast lock on', confirmed: false, arm: { lockOf: 'writeEmotionVariant' } },
  ];
  for (const { when, confirmed, arm } of gone) {
    it(`is refused, and nothing is written, when the cast is hidden ${when}`, async () => {
      const { one, two } = seedMood(confirmed);
      const before = one.rows();
      Object.assign(hide, { file: two.castFile, looks: Infinity, ...arm });
      const res = await design(two.bookId, { emotion: 'angry' });
      hide.file = '';
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.error).toContain('The mood was designed but not added:');
      expect(one.rows()).toEqual(before);
      /* An unconfirmed book's own row moved to its own voice before the mood: only no mood. */
      expect(angry(two.rows()[0])).toBeUndefined();
    });
  }

  for (const confirmed of [true, false]) {
    it(`is not reported as a success when the character has left the cast (confirmed ${confirmed})`, async () => {
      const { one, two } = seedMood(confirmed);
      const before = one.rows();
      Object.assign(hide, {
        file: two.castFile,
        from: 'writeEmotionVariant',
        onLook: () => fs.writeFileSync(two.cast, JSON.stringify({ characters: [] })),
      });
      const res = await design(two.bookId, { emotion: 'angry' });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain('The mood was designed but not added:');
      /* The series write matches by link, so a confirmed book's sibling still takes it. */
      if (!confirmed) expect(one.rows()).toEqual(before);
    });
  }
});

describe('the bulk job, one character’s mood put on nobody (#6715)', () => {
  const run = (bookId: string) =>
    request(app)
      .post(`/api/books/${bookId}/cast/design`)
      .send({
        modelKey: 'qwen3-tts-0.6b',
        scope: 'variants',
        characterIds: [],
        variantTasks: ['wren', 'marlow'].map((characterId) => ({ characterId, emotions: ['angry'] })),
      });
  const events = (text: string) =>
    text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as { type: string; characterId?: string; errorReason?: string; done?: number });

  function seed() {
    const b = book('Two', [designed('wren'), designed('marlow')], false);
    voice('qwen-v_wren');
    voice('qwen-v_marlow');
    return b;
  }

  function expectOnlyWrenReported(text: string, b: ReturnType<typeof book>) {
    const all = events(text);
    const failed = all.filter((e) => e.type === 'character_failed');
    expect(failed.map((e) => e.characterId), text).toEqual(['wren']);
    expect(failed[0].errorReason).toContain('The mood was designed but not added:');
    expect(all.filter((e) => e.type === 'variant_designed').map((e) => e.characterId)).toEqual(['marlow']);
    expect(all.find((e) => e.type === 'idle')?.done).toBe(1);
    expect(angry(b.rows().find((r) => r.id === 'marlow')!)).toBeDefined();
  }

  it('reports the one whose cast stays hidden and designs the other', async () => {
    const b = seed();
    onMint = (base) =>
      Object.assign(hide, { file: b.castFile, from: 'writeEmotionVariant', looks: base === 'qwen-v_wren' ? Infinity : 0 });
    const res = await run(b.bookId);
    hide.file = '';
    expectOnlyWrenReported(res.text, b);
  });

  it('reports the one who has left the cast and designs the other', async () => {
    const b = seed();
    onMint = (base) => {
      if (base !== 'qwen-v_wren') return;
      Object.assign(hide, {
        file: b.castFile,
        from: 'writeEmotionVariant',
        onLook: () => fs.writeFileSync(b.cast, JSON.stringify({ characters: b.rows().filter((r) => r.id !== 'wren') })),
      });
    };
    expectOnlyWrenReported((await run(b.bookId)).text, b);
  });
});

/* Item 13. Nobody has designed Wren's voice, so the mint stamps the designing row only. */
describe('a new voice id, the book’s own cast hidden (#6715)', () => {
  function seed() {
    const one = book('One', [designed('wren')]);
    const two = book('Two', [designed('wren')]);
    return { one, two };
  }

  it('lands though the cast is hidden for one look', async () => {
    const { two } = seed();
    Object.assign(hide, { file: two.castFile, lockOf: 'stampOwnRow', looks: 1 });
    const res = await design(two.bookId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([hide.lockOf, hide.looks]).toEqual(['', 0]);
    expect(two.rows()[0].voiceUuid).toBeTruthy();
    expect(res.body.voiceUuid).toBe(two.rows()[0].voiceUuid);
  });

  it('is refused, and nothing is written, when the cast stays hidden', async () => {
    const { one, two } = seed();
    const before = [one.rows(), two.rows()];
    Object.assign(hide, { file: two.castFile, lockOf: 'stampOwnRow', looks: Infinity });
    const res = await design(two.bookId);
    hide.file = '';
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toContain('try again');
    expect([one.rows(), two.rows()]).toEqual(before);
    expect(fs.existsSync(dirname(paths.qwenVoicePtPath('x'))) ? voiceFiles() : []).toEqual([]);
  });
});
