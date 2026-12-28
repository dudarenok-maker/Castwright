/* Plan 317 -- nobody loses a voice when another character on the same file is designed.
   "Sounds as before" is read from the bytes of the file the row would render. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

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

/* A move records its copy between the plan and the writes of the rows. */
const forkHook = vi.hoisted(() => ({ run: undefined as undefined | (() => Promise<void>) }));
vi.mock('../workspace/separated-voices.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/separated-voices.js')>();
  return {
    ...actual,
    recordSeparatedVoice: async (...args: Parameters<typeof actual.recordSeparatedVoice>) => {
      await actual.recordSeparatedVoice(...args);
      const run = forkHook.run;
      forkHook.run = undefined;
      await run?.();
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;
let qwenStorageKey: typeof import('../tts/voice-mapping.js').qwenStorageKey;
let materialise: typeof import('../workspace/analysis-cast-io.js').materialisePriorAtRunStart;
let retireCharacterId: typeof import('../store/cast-id-history.js').retireCharacterId;
const fetchMock = vi.fn();

const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const carryPath = (t: string) => join(bookDir(t), '.audiobook', 'cast-reuse-carryover.json');
const rowsIn = (path: string): Row[] => JSON.parse(readFileSync(path, 'utf8')).characters;
const readRow = (t: string, id: string): Row => rowsIn(castPath(t)).find((c) => c.id === id)!;
const waitingRow = (t: string, id: string): Row => rowsIn(carryPath(t)).find((c) => c.id === id)!;
const readPt = (name: string) => readFileSync(qwenVoicePtPath(name), 'utf8');
/** The bytes of the file this row would render. */
const sound = (row: Row) => readPt(qwenStorageKey(row as never, row.id));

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
  writeFileSync(join(bookDir(t), 'manuscript.txt'), 'Chapter 1\n\n"Hello there," said Wren.\n');
  writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
}

function writePt(name: string, bytes: string) {
  mkdirSync(dirname(qwenVoicePtPath(name)), { recursive: true });
  writeFileSync(qwenVoicePtPath(name), bytes);
}

const row = (id: string, extra: Row = {}): Row => ({
  id,
  name: id,
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});

const designed = (id: string, uuid: string, extra: Row = {}): Row =>
  row(id, {
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
    ...extra,
  });

/** Wren with a voice of her own on the file K. */
const keptWren = (extra: Row = {}): Row =>
  designed('wren', 'k', { name: 'Wren', voiceId: 'wren', ownVoiceId: 'wren', ...extra });

const post = (t: string, path: string, body: Row = {}) =>
  request(app).post(`/api/books/${bookId(t)}/${path}`).send(body);

const reparse = async (t: string) => {
  const res = await post(t, 'reparse');
  expect(res.status).toBe(200);
  expect(existsSync(castPath(t))).toBe(false);
  expect(existsSync(carryPath(t))).toBe(true);
};

const design = (t: string, id: string) =>
  post(t, `cast/${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id });

const analyse = (t: string) =>
  materialise({
    bookDir: bookDir(t),
    bookId: bookId(t),
    staleLinkKeys: new Set(),
    runOwnedIds: new Set(),
    ledger: {},
  });

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-left-behind-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-left-behind-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { bookStateRouter } = await import('./book-state.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  ({ qwenStorageKey } = await import('../tts/voice-mapping.js'));
  ({ materialisePriorAtRunStart: materialise } = await import('../workspace/analysis-cast-io.js'));
  ({ retireCharacterId } = await import('../store/cast-id-history.js'));
  app = express();
  app.use(express.json());
  for (const router of [qwenVoiceRouter, voiceOverrideLinkedRouter, castDeclineVoiceLinkRouter, bookStateRouter])
    app.use('/api/books', router);
});

const okAudio = () => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
  arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
  json: async () => ({}),
});

beforeEach(() => {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  forkHook.run = undefined;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okAudio());
  writePt('qwen-k', 'K-VOICE');
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe('a row that waits for a new analysis (#6597)', () => {
  const zedAndWaitingWren = async () => {
    writeBook('Book One', 1, [designed('zed', 'k', { name: 'Zed' })]);
    writeBook('Book Three', 3, [keptWren()]);
    await reparse('Book Three');
  };
  const expectZedHasTheNewVoice = () => expect(sound(readRow('Book One', 'zed'))).not.toBe('K-VOICE');

  it('#6597: keeps her voice when another character on the file is designed', async () => {
    await zedAndWaitingWren();

    expect((await design('Book One', 'zed')).status).toBe(200);

    expect(sound(waitingRow('Book Three', 'wren'))).toBe('K-VOICE');
    expectZedHasTheNewVoice();
    expect(existsSync(castPath('Book Three'))).toBe(false);
  });

  it('an analysis afterwards finds the moved voice', async () => {
    await zedAndWaitingWren();
    expect((await design('Book One', 'zed')).status).toBe(200);

    await analyse('Book Three');

    expect(sound(readRow('Book Three', 'wren'))).toBe('K-VOICE');
    expectZedHasTheNewVoice();
  });

  it('an analysis that starts between the plan and the move does not lose the voice', async () => {
    await zedAndWaitingWren();
    let ran = false;
    forkHook.run = async () => {
      ran = true;
      await analyse('Book Three');
    };

    expect((await design('Book One', 'zed')).status).toBe(200);

    expect(ran).toBe(true);
    expect(sound(readRow('Book Three', 'wren'))).toBe('K-VOICE');
    expectZedHasTheNewVoice();
  });

  it('a waiting follower moves to the same copy as the row she follows', async () => {
    writeBook('Book One', 1, [designed('zed', 'k', { name: 'Zed' })]);
    writeBook('Book Two', 2, [keptWren()]);
    writeBook('Book Three', 3, [
      designed('wren', 'k', {
        name: 'Wren',
        voiceId: 'wren',
        matchedFrom: { bookId: bookId('Book Two'), characterId: 'wren' },
      }),
    ]);
    await reparse('Book Three');

    expect((await design('Book One', 'zed')).status).toBe(200);

    const two = readRow('Book Two', 'wren');
    const three = waitingRow('Book Three', 'wren');
    expect(sound(two)).toBe('K-VOICE');
    expect(sound(three)).toBe('K-VOICE');
    expect(three.voiceUuid).toBe(two.voiceUuid);
  });

  it('a waiting row that is followed by a retired id is redesigned with her follower', async () => {
    writeBook('Book One', 1, [designed('zed', 'k', { name: 'Zed' })]);
    writeBook('Book Two', 2, [
      designed('wren', 'k', {
        name: 'Wren',
        voiceId: 'wren',
        matchedFrom: { bookId: bookId('Book Three'), characterId: 'wren-before' },
      }),
    ]);
    writeBook('Book Three', 3, [keptWren()]);
    await retireCharacterId(bookDir('Book Three'), 'wren-before', 'wren');
    await reparse('Book Three');

    expect((await design('Book Two', 'wren')).status).toBe(200);

    const two = readRow('Book Two', 'wren');
    const three = waitingRow('Book Three', 'wren');
    expect(sound(two)).not.toBe('K-VOICE');
    expect(three.voiceUuid).toBe(two.voiceUuid);
    expect(sound(readRow('Book One', 'zed'))).toBe('K-VOICE');
  });

  it('refuses the design while the waiting rows cannot be read', async () => {
    await zedAndWaitingWren();
    writeFileSync(carryPath('Book Three'), '{ torn');

    const res = await design('Book One', 'zed');

    expect(res.status).not.toBe(200);
    expect(res.body.error).toContain('"Book Three" in this series could not be read');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(readPt('qwen-k')).toBe('K-VOICE');
  });

  it('refuses the design while the waiting book has no bookId', async () => {
    writeBook('Book One', 1, [designed('zed', 'k', { name: 'Zed' })]);
    writeBook('Book Three', 3, [keptWren()], { bookId: undefined });
    writeFileSync(carryPath('Book Three'), readFileSync(castPath('Book Three')));
    rmSync(castPath('Book Three'));

    const res = await design('Book One', 'zed');

    expect(res.status).not.toBe(200);
    expect(res.body.error).toContain('"Book Three" has no book id');
    expect(readPt('qwen-k')).toBe('K-VOICE');
  });

  describe('writes that leave a waiting book alone', () => {
    const world = async (zed: Row = {}, state: Row = {}) => {
      writePt('qwen-k', 'K-VOICE');
      writeBook('Book Zero', 0, [designed('old', 'k', { name: 'Zed' })]);
      writeBook('Book One', 1, [designed('zed', 'k', { name: 'Zed', ...zed })], state);
      writeBook('Book Three', 3, [keptWren()]);
      await reparse('Book Three');
      return readFileSync(carryPath('Book Three'), 'utf8');
    };
    const linked = () => ({
      matchedFrom: { bookId: bookId('Book Zero'), characterId: 'old', bookTitle: 'Book Zero' },
      voiceState: 'reused',
    });

    it('"Don\'t reuse"', async () => {
      const before = await world(linked());

      const res = await post('Book One', 'cast/zed/decline-voice-link', { fromBookId: bookId('Book Zero') });

      expect(res.status).toBe(200);
      expect(readFileSync(carryPath('Book Three'), 'utf8')).toBe(before);
    });

    it('a separation in an unconfirmed book', async () => {
      const before = await world({}, { castConfirmed: false });

      expect((await design('Book One', 'zed')).status).toBe(200);

      expect(readRow('Book One', 'zed').voiceUuid).not.toBe('k');
      expect(readFileSync(carryPath('Book Three'), 'utf8')).toBe(before);
    });

    it('a series rebaseline', async () => {
      const before = await world(linked());

      const res = await post('Book One', 'cast/zed/voice-override-linked', {
        override: { engine: 'qwen', name: 'qwen-k' },
      });

      expect(res.status).toBe(200);
      expect(readFileSync(carryPath('Book Three'), 'utf8')).toBe(before);
    });
  });
});
