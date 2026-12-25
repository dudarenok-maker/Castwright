/* #6243 -- an old "Assign" left a row holding another character's `voiceId` and no voice.
   A design matches rows by `voiceId ?? id`, so designing that row wrote onto the character
   it was borrowed from. Every design entry point now drops the borrowed link first. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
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
/* Lets one test time out the next cast lock, with the real error class. */
const lockFault = vi.hoisted(() => ({ armed: false }));
vi.mock('../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/cast-lock.js')>();
  const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
  return {
    ...actual,
    withCastLock: <T>(bookDir: string, fn: () => Promise<T>): Promise<T> => {
      if (!lockFault.armed) return actual.withCastLock(bookDir, fn);
      lockFault.armed = false;
      return Promise.reject(new LockAcquisitionTimeoutError(join(bookDir, '.audiobook', 'cast.json'), 10_000));
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';
const NARRATOR_UUID = 'narrator-uuid';

type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;
let readRowForDesign: (bookDir: string, characterId: string) => Promise<unknown>;
const fetchMock = vi.fn();

let standalone = false;
const seriesName = () => (standalone ? 'Standalones' : SERIES);
const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, seriesName(), t);
const bookId = (t: string) => makeBookId(AUTHOR, seriesName(), t);
const readRows = (t: string): Row[] =>
  JSON.parse(readFileSync(join(bookDir(t), '.audiobook', 'cast.json'), 'utf8')).characters;
const readRow = (t: string, id: string): Row => readRows(t).find((c) => c.id === id)!;
const readPt = (name: string) => readFileSync(qwenVoicePtPath(name), 'utf8');

function writeBook(t: string, position: number, rows: Row[]) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: bookId(t),
      manuscriptId: `m_${position}`,
      title: t,
      author: AUTHOR,
      series: seriesName(),
      seriesPosition: position,
      isStandalone: standalone,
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
  writeFileSync(join(bookDir(t), '.audiobook', 'cast.json'), JSON.stringify({ characters: rows }));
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

/** A designed narrator, with its voice file on disk. */
function narrator(uuid: string | undefined): { row: Row; name: string } {
  const name = `qwen-${uuid ?? 'narrator'}`;
  writePt(name, 'NARRATOR-VOICE');
  return {
    name,
    row: row('narrator', {
      voiceId: 'narrator',
      ...(uuid ? { voiceUuid: uuid } : {}),
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name } },
    }),
  };
}

const post = (t: string, path: string, body: Row) =>
  request(app).post(`/api/books/${bookId(t)}/cast/${path}`).send(body);

const ENTRY_POINTS = {
  'full-cast job': async (t: string, id: string) => {
    const res = await post(t, 'design', { characterIds: [id], modelKey: QWEN_KEY });
    expect(res.text).toContain('character_designed');
  },
  'single design': async (t: string, id: string) => {
    const res = await post(t, `${id}/design-voice/stream`, {
      persona: 'a bright voice',
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
    expect(res.text).toContain('"type":"designed"');
  },
  'JSON route': async (t: string, id: string) => {
    const res = await post(t, `${id}/design-voice`, { sampleVoiceId: id, modelKey: QWEN_KEY });
    expect(res.status).toBe(200);
  },
};
type EntryPoint = keyof typeof ENTRY_POINTS;
const ENTRY_NAMES = Object.keys(ENTRY_POINTS) as EntryPoint[];

/** Bob has a voice of his own: his own uuid and its file, and no link. The jobs also write the
    slot; the JSON route leaves that to the drawer's Save. */
function expectOwnVoice(bob: Row, entry: EntryPoint) {
  expect(bob.voiceId).toBeUndefined();
  expect(bob.matchedFrom).toBeUndefined();
  expect(bob.voiceUuid).toEqual(expect.any(String));
  expect(bob.voiceUuid).not.toBe(NARRATOR_UUID);
  expect(bob.overrideTtsVoices?.qwen?.name).toBe(
    entry === 'JSON route' ? undefined : `qwen-${bob.voiceUuid}`,
  );
  expect(readPt(`qwen-${bob.voiceUuid}`)).toBe('STAGED-BY-SIDECAR');
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-borrowed-link-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-borrowed-link-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { castDesignRouter } = await import('./cast-design.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  ({ readRowForDesign } = await import('../workspace/borrowed-voice-link.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', singleDesignRouter);
  app.use('/api/books', qwenVoiceRouter);
});

beforeEach(() => {
  standalone = false;
  lockFault.armed = false;
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  delete process.env.USER_SETTINGS_FILE;
});

const SHAPES = [
  { label: 'standalone, same book', isStandalone: true, otherBook: false },
  { label: 'series, same book', isStandalone: false, otherBook: false },
  { label: 'series, another book', isStandalone: false, otherBook: true },
];
const MATRIX = ENTRY_NAMES.flatMap((entry) =>
  SHAPES.flatMap((shape) =>
    [NARRATOR_UUID, undefined].map((uuid) => ({
      entry,
      ...shape,
      uuid,
      uuidLabel: uuid ? 'with a voiceUuid' : 'without a voiceUuid',
    })),
  ),
);

describe('designing a row with a borrowed voice link (#6243)', () => {
  it.each(MATRIX)(
    '$entry, $label, narrator $uuidLabel: only Bob changes',
    async ({ entry, isStandalone, otherBook, uuid }) => {
      standalone = isStandalone;
      const n = narrator(uuid);
      const link = { voiceId: 'narrator', ...(otherBook ? { matchedFrom: { bookTitle: 'Book One' } } : {}) };
      const borrowers = [row('bob', link), row('cal', link)];
      const target = otherBook ? 'Book Two' : 'Book One';
      if (otherBook) {
        writeBook('Book One', 1, [n.row]);
        writeBook('Book Two', 2, borrowers);
      } else {
        writeBook('Book One', 1, [n.row, ...borrowers]);
      }
      const narratorBefore = readRow('Book One', 'narrator');
      const calBefore = readRow(target, 'cal');

      await ENTRY_POINTS[entry](target, 'bob');

      expect(readRow('Book One', 'narrator')).toEqual(narratorBefore);
      expect(readPt(n.name)).toBe('NARRATOR-VOICE');
      expect(readRow(target, 'cal')).toEqual(calBefore);
      expectOwnVoice(readRow(target, 'bob'), entry);
    },
  );

  it.each(ENTRY_NAMES)('%s: a uuid stamped from the narrator is replaced', async (entry) => {
    const n = narrator(NARRATOR_UUID);
    writeBook('Book One', 1, [n.row, row('bob', { voiceId: 'narrator', voiceUuid: NARRATOR_UUID })]);

    await ENTRY_POINTS[entry]('Book One', 'bob');

    expect(readPt(n.name)).toBe('NARRATOR-VOICE');
    expectOwnVoice(readRow('Book One', 'bob'), entry);
  });

  it.each(['single design', 'JSON route'] as const)(
    '%s: Bob with his own slot and uuid keeps his uuid',
    async (entry) => {
      writePt('qwen-bob-uuid', 'BOB-VOICE');
      writeBook('Book One', 1, [
        row('narrator', { voiceId: 'narrator' }),
        row('bob', {
          voiceId: 'narrator',
          voiceUuid: 'bob-uuid',
          matchedFrom: { bookTitle: 'Book One' },
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' } },
        }),
      ]);
      const narratorBefore = readRow('Book One', 'narrator');

      await ENTRY_POINTS[entry]('Book One', 'bob');

      const bob = readRow('Book One', 'bob');
      expect(bob.voiceId).toBeUndefined();
      expect(bob.voiceUuid).toBe('bob-uuid');
      expect(readRow('Book One', 'narrator')).toEqual(narratorBefore);
    },
  );

  it('the narrator is designed while Cal, linked by voiceId, keeps his own uuid', async () => {
    standalone = true;
    writeBook('Book One', 1, [
      row('narrator', { voiceId: 'narrator' }),
      row('cal', { voiceId: 'narrator', voiceUuid: 'cal-uuid' }),
    ]);

    await ENTRY_POINTS['JSON route']('Book One', 'narrator');

    expect(readRow('Book One', 'narrator').voiceUuid).toEqual(expect.any(String));
    expect(readRow('Book One', 'cal').voiceUuid).toBe('cal-uuid');
  });

  it('full-cast job: a lock timeout fails that row only, with no path in the reason', async () => {
    const n = narrator(NARRATOR_UUID);
    writeBook('Book One', 1, [n.row, row('bob', { voiceId: 'narrator' }), row('cal', { voiceId: 'narrator' })]);
    const bobBefore = readRow('Book One', 'bob');
    lockFault.armed = true;

    const res = await post('Book One', 'design', { characterIds: ['bob', 'cal'], modelKey: QWEN_KEY });

    const events: Row[] = res.text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice('data: '.length)));
    const failed = events.filter((e) => e.type === 'character_failed');
    expect(failed.map((e) => e.characterId)).toEqual(['bob']);
    expect(failed[0].errorReason).not.toContain('cast.json');
    expect(failed[0].errorReason).not.toContain('audiobook-borrowed-link');
    expect(events.filter((e) => e.type === 'character_skipped')).toEqual([]);
    expect(events.filter((e) => e.type === 'character_designed').map((e) => e.characterId)).toEqual(['cal']);
    expect(readRow('Book One', 'bob')).toEqual(bobBefore);
  });
});

describe('readRowForDesign (#6243)', () => {
  it.each([
    ['a full link', { voiceId: 'narrator', matchedFrom: { bookId: 'b1', characterId: 'narrator' } }],
    ['its own voiceId', { voiceId: 'bob' }],
  ])('changes nothing on a row with %s', async (_label, extra) => {
    writeBook('Book One', 1, [row('narrator', { voiceId: 'narrator' }), row('bob', extra)]);
    const before = readRows('Book One');

    expect(await readRowForDesign(bookDir('Book One'), 'bob')).toEqual(before[1]);
    expect(readRows('Book One')).toEqual(before);
  });

  it('keeps the uuid of a row that holds only an old-format Qwen override', async () => {
    writeBook('Book One', 1, [
      row('narrator', { voiceId: 'narrator' }),
      row('bob', {
        voiceId: 'narrator',
        voiceUuid: 'bob-uuid',
        overrideTtsVoice: { engine: 'qwen', name: 'qwen-bob-uuid' },
      }),
    ]);

    await readRowForDesign(bookDir('Book One'), 'bob');

    const bob = readRow('Book One', 'bob');
    expect(bob.voiceId).toBeUndefined();
    expect(bob.voiceUuid).toBe('bob-uuid');
  });
});
