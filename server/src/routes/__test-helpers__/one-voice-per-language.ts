/* Shared mocks and fixtures of the #7011 tests (qwen-voice.one-voice-per-language*.test.ts). Every
   vi.mock of those tests lives here and only here; a test file imports this one and calls
   setupOneVoicePerLanguageApp() at its top level. */
import { expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* The sidecar writes the staged .pt it was given, each design other bytes. */
const save = vi.hoisted(() => ({
  renders: 0,
  /* Runs once, while the next design renders. */
  meanwhile: null as null | (() => void),
  /* While set, each render waits until its release is called. */
  held: null as null | Array<() => void>,
  ptPath: null as null | ((n: string) => string),
}));
vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: async (url: unknown, init?: { body?: string }) => {
    if (/design-voice|mint-variant/.test(String(url))) {
      const { writeFileSync: write, mkdirSync: mkdir } = await import('node:fs');
      const body = JSON.parse(init?.body ?? '{}');
      const pt = save.ptPath!(body.variantVoiceId ?? body.voiceId);
      mkdir(dirname(pt), { recursive: true });
      write(pt, `DESIGN-${++save.renders}`);
      if (save.held) await new Promise<void>((go) => save.held!.push(go));
      save.meanwhile?.();
      save.meanwhile = null;
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
      json: async () => ({}),
    };
  },
}));
/* No test here listens to an audition, and each one would start ffmpeg. */
vi.mock('../../tts/mp3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tts/mp3.js')>()),
  encodePcmToAudio: async () => Buffer.from('an audition'),
}));
vi.mock('../../analyzer/voice-style.js', () => ({
  generateVoiceStylePersona: vi.fn().mockResolvedValue('a bright voice'),
  personaSharesGpu: vi.fn().mockReturnValue(false),
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));
vi.mock('../../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));
vi.mock('../../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));

/* Makes the look for an unfinished id fail (#6901): the mint then goes on without one. */
const lookup = vi.hoisted(() => ({ fails: false }));
vi.mock('../../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/voice-uuid-fork.js')>();
  return {
    ...actual,
    voiceUuidHolderBooks: async (...args: Parameters<typeof actual.voiceUuidHolderBooks>) => {
      if (lookup.fails) throw new Error('the series could not be read');
      return actual.voiceUuidHolderBooks(...args);
    },
  };
});

/* While set, no rename lands on this file, so its write fails. */
const broken = vi.hoisted(() => ({ file: '' }));
/* While armed, a state.json is hidden at the first look of the group plan, and back at the second. */
const hidden = vi.hoisted(() => ({ dir: '', looks: 0, last: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const path = String(args[0]);
    if (hidden.dir && path.startsWith(hidden.dir) && path.endsWith('state.json')) {
      const stack = new Error().stack ?? '';
      if (stack.includes('voice-uuid-fork') && Date.now() - hidden.last > 25) {
        hidden.last = Date.now();
        hidden.looks++;
        throw Object.assign(new Error('ENOENT: hidden'), { code: 'ENOENT' });
      }
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  const rename: typeof actual.rename = async (from, to) => {
    if (broken.file && String(to) === broken.file) throw Object.assign(new Error('EIO: broken'), { code: 'EIO' });
    return actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, readFile, rename }, readFile, rename };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const ONE = 'Book One';
const TWO = 'Book Two';
const THREE = 'Book Three';
const FOUR = 'Book Four';
const FIVE = 'Book Five';
const SIX = 'Book Six';
const RU = { language: 'ru' };
const OLD = 'unfinished';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test fixture type
type Row = Record<string, any>;

let workspaceRoot: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;

const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const readRows = (t: string): Row[] => JSON.parse(readFileSync(castPath(t), 'utf8')).characters;
const readRow = (t: string, id = 'wren'): Row => readRows(t).find((c) => c.id === id)!;
const readPt = (name: string) => readFileSync(qwenVoicePtPath(name), 'utf8');
const voiceFiles = () =>
  existsSync(dirname(qwenVoicePtPath('x')))
    ? readdirSync(dirname(qwenVoicePtPath('x')))
        .filter((f) => f.endsWith('.pt'))
        .sort()
    : [];

function writeBook(t: string, position: number, rows: Row[], state: Row = {}) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: bookId(t),
      manuscriptId: `m_${position}`,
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
      ...state,
    }),
  );
  writeFileSync(join(bookDir(t), 'manuscript.txt'), 'placeholder');
  writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
}

function writePt(name: string, bytes: string) {
  mkdirSync(dirname(qwenVoicePtPath(name)), { recursive: true });
  writeFileSync(qwenVoicePtPath(name), bytes);
}

const row = (id: string, extra: Row = {}): Row => ({
  id,
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});
const slot = (uuid: string, extra: Row = {}): Row => ({
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, ...extra } },
});

/* A library from before: books One and Four are English, Two and Three Russian, all on one file. */
function sharedFile() {
  writePt('qwen-shared', 'OLD-VOICE');
  writePt('qwen-shared__angry', 'OLD-ANGRY');
  const wren = () =>
    row('wren', {
      voiceUuid: 'shared',
      ...slot('shared', { variants: { angry: { name: 'qwen-shared__angry' } } }),
    });
  writeBook(ONE, 1, [wren()]);
  writeBook(TWO, 2, [wren()], RU);
  writeBook(THREE, 3, [wren()], RU);
  writeBook(FOUR, 4, [wren()]);
}

/** What a render plays for the row: the bytes of its voice file, or of a mood's. Null: no voice. */
async function heard(t: string, emotion?: string, id = 'wren'): Promise<string | null> {
  const { castAsRendered } = await import('../../tts/cast-as-rendered.js');
  const { qwenStorageKey } = await import('../../tts/voice-mapping.js');
  const shown = (await castAsRendered(readRows(t) as never)) as Row[];
  const c = shown.find((r) => r.id === id)!;
  const qwen = c.overrideTtsVoices?.qwen;
  if (!qwen || (emotion && !qwen.variants?.[emotion])) return null;
  return readPt(qwenStorageKey(c, id) + (emotion ? `__${emotion}` : ''));
}

const design = (t: string, extra: Row = {}, id = 'wren') =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/${id}/design-voice`)
    .send({ modelKey: 'qwen3-tts-0.6b', sampleVoiceId: id, ...extra });
const keep = (t: string, previewVoiceId: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/wren/promote-voice`)
    .send({ previewVoiceId, modelKey: 'qwen3-tts-0.6b', sampleVoiceId: 'wren' });
const drawerSave = (t: string, name: string, engine = 'qwen', id = 'wren') =>
  request(app)
    .put(`/api/voices/${readRow(t, id).voiceId ?? id}/override`)
    .send({ confirmLastVoice: true, override: { engine, name }, scope: 'series', bookId: bookId(t), characterId: id });
const linkedSave = (t: string, name: string, engine = 'qwen') =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/wren/voice-override-linked`)
    .send({ confirmLastVoice: true, override: { engine, name } });
/** A design and the drawer's Save after it. Answers the voice's name. */
async function designed(t: string, id = 'wren'): Promise<string> {
  const res = await design(t, {}, id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const saved = await drawerSave(t, res.body.voiceId, 'qwen', id);
  expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
  return res.body.voiceId;
}
const designJob = (t: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/design`)
    .send({ characterIds: ['wren'], modelKey: 'qwen3-tts-0.6b' });

const moodJob = (t: string, id: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/design`)
    .send({
      characterIds: [],
      modelKey: 'qwen3-tts-0.6b',
      scope: 'variants',
      variantTasks: [{ characterId: id, emotions: ['angry'] }],
    });
/* A mood by itself, and by the full-cast job. */
const moods: Array<[string, (t: string, id?: string) => Promise<void>]> = [
  ['by itself', async (t, id = 'wren') => void expect((await design(t, { emotion: 'angry' }, id)).status).toBe(200)],
  [
    'by the full-cast job',
    async (t, id = 'wren') => void expect((await moodJob(t, id)).text).not.toContain('character_failed'),
  ],
];

const routes: Array<[string, (t: string) => Promise<void>]> = [
  [
    'the design route',
    async (t) => void (await designed(t)),
  ],
  [
    'the full-cast design',
    async (t) => {
      const res = await designJob(t);
      expect(res.text).not.toContain('character_failed');
      /* Designed, or skipped because the job had already given this row the series voice. */
      expect(readRow(t).overrideTtsVoices?.qwen?.name).toBe(`qwen-${readRow(t).voiceUuid}`);
    },
  ],
];

function setupOneVoicePerLanguageApp() {
  beforeAll(async () => {
    process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
    workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-one-voice-per-language-'));
    process.env.WORKSPACE_DIR = workspaceRoot;
    process.env.VOICE_SAMPLE_AUDIO_DIR = join(workspaceRoot, 'samples');
    process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
    const { qwenVoiceRouter } = await import('../qwen-voice.js');
    const { castDesignRouter } = await import('../cast-design.js');
    const { voiceOverrideLinkedRouter } = await import('../voice-override-linked.js');
    const { voicesRouter } = await import('../voices.js');
    ({ makeBookId, qwenVoicePtPath } = await import('../../workspace/paths.js'));
    save.ptPath = qwenVoicePtPath;
    app = express();
    app.use(express.json());
    app.use('/api/books', castDesignRouter);
    app.use('/api/books', qwenVoiceRouter);
    app.use('/api/books', voiceOverrideLinkedRouter);
    app.use('/api/voices', voicesRouter);
  });

  beforeEach(async () => {
    /* The My voices entry one test makes; it does not live in the folders below. */
    await (await import('../../workspace/voice-library.js')).removeEntryDir(OLD);
    for (const dir of ['books', 'voices']) {
      rmSync(join(workspaceRoot, dir), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
    save.renders = 0;
    save.meanwhile = null;
    save.held = null;
    lookup.fails = false;
    Object.assign(hidden, { dir: '', looks: 0, last: 0 });
    broken.file = '';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env.WORKSPACE_DIR;
    delete process.env.VOICE_SAMPLE_AUDIO_DIR;
    delete process.env.USER_SETTINGS_FILE;
  });
}

/** Two books of one language on one voice id. */
function expectShared(a: string, b: string) {
  expect(readRow(a).voiceUuid, a).toBeTruthy();
  expect(readRow(b).voiceUuid, b).toBe(readRow(a).voiceUuid);
}

export {
  save,
  lookup,
  hidden,
  broken,
  AUTHOR,
  SERIES,
  ONE,
  TWO,
  THREE,
  FOUR,
  FIVE,
  SIX,
  RU,
  OLD,
  workspaceRoot,
  bookDir,
  bookId,
  castPath,
  readRows,
  readRow,
  readPt,
  voiceFiles,
  writeBook,
  writePt,
  row,
  slot,
  sharedFile,
  heard,
  design,
  keep,
  drawerSave,
  linkedSave,
  designed,
  moods,
  routes,
  setupOneVoicePerLanguageApp,
  expectShared,
  type Row,
};
