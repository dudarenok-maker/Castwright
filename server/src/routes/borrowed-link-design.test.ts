/* #6243 -- an old "Assign" left a row holding another character's `voiceId` and no voice.
   A design matches rows by `voiceId ?? id`, so designing that row wrote onto the character
   it was borrowed from. Every design entry point now drops the borrowed link first. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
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
/* #6677 -- the first copy of a source ending so does not see the file. */
const hidden = vi.hoisted(() => ({ copy: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile = async (src: unknown, dest: unknown, mode?: number) => {
    if (hidden.copy && String(src).endsWith(hidden.copy)) {
      hidden.copy = '';
      throw Object.assign(new Error('ENOENT: injected, copyfile'), { code: 'ENOENT' });
    }
    return actual.copyFile(src as string, dest as string, mode);
  };
  return { ...actual, default: { ...actual, copyFile }, copyFile };
});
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
  const { voicesRouter } = await import('./voices.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { castTierRouter } = await import('./cast-tier.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { castCopyVoiceRouter } = await import('./cast-copy-voice.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { castAliasesRouter } = await import('./cast-aliases.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  ({ readRowForDesign } = await import('./qwen-voice.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', castDesignRouter);
  app.use('/api/books', singleDesignRouter);
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', castTierRouter);
  app.use('/api/books', voiceOverrideLinkedRouter);
  app.use('/api/books', castCopyVoiceRouter);
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', castAliasesRouter);
  app.use('/api/voices', voicesRouter);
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

/** Bob's row after an old Assign and a later design of the narrator: a slot with the narrator's
    voice name, no uuid, and the narrator's `voiceId`. It renders from `qwen-narrator`. */
const borrowedSlot = (extra: Row = {}): Row => ({
  voiceId: 'narrator',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${NARRATOR_UUID}` } },
  ...extra,
});
const override = (id: string, value: unknown, scope = 'series') =>
  request(app)
    .put(`/api/voices/${id}/override`)
    .send({ override: value, scope, bookId: bookId('Book One') });
/** A write to one row, by its own id, in its own book. */
const overrideRow = (id: string, value: unknown) => override(id, value, 'book');

describe('an action on the source leaves a borrowing row alone (#6243)', () => {
  it.each(
    (['single design', 'full-cast job'] as const).flatMap((entry) =>
      [true, false].map((slotted) => ({ entry, slotted, label: slotted ? 'with' : 'without' })),
    ),
  )(
    '$entry of a source $label a slot gives no slot to a borrowing row with its voiceUuid',
    async ({ entry, slotted }) => {
      if (slotted) writePt('qwen-u1', 'WREN-VOICE');
      writeBook('Book One', 1, [
        row('wren', {
          voiceUuid: 'u1',
          ...(slotted ? { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-u1' } } } : {}),
        }),
        row('marlow', { voiceId: 'wren', voiceUuid: 'u1' }),
      ]);
      const before = readRow('Book One', 'marlow');

      if (slotted && entry === 'full-cast job') {
        // The job leaves a character that already has a voice.
        const res = await post('Book One', 'design', { characterIds: ['wren'], modelKey: QWEN_KEY });
        expect(res.text).toContain('character_skipped');
      } else {
        await ENTRY_POINTS[entry]('Book One', 'wren');
        expect(readPt('qwen-u1')).toBe('STAGED-BY-SIDECAR');
      }
      expect(readRow('Book One', 'wren').overrideTtsVoices.qwen.name).toBe('qwen-u1');
      expect(readRow('Book One', 'marlow')).toEqual(before);

      writePt('qwen-u1', 'WREN-VOICE'); // every staged file has the same bytes
      await ENTRY_POINTS[entry]('Book One', 'marlow');

      expect(readPt('qwen-u1')).toBe('WREN-VOICE');
      expect(readRow('Book One', 'marlow').voiceUuid).not.toBe('u1');
    },
  );

  it.each(ENTRY_NAMES.flatMap((entry) => [true, false].map((isStandalone) => ({ entry, isStandalone }))))(
    '$entry, standalone $isStandalone: a design of the narrator writes to no borrowing row',
    async ({ entry, isStandalone }) => {
      standalone = isStandalone;
      writeBook('Book One', 1, [
        row('narrator', { voiceId: 'narrator' }),
        row('bob', { voiceId: 'narrator' }),
        row('dan', { voiceId: 'dan' }),
      ]);
      writeBook('Book Two', 2, [row('cal', { voiceId: 'narrator', matchedFrom: { bookTitle: 'Book One' } })]);
      const before = { bob: readRow('Book One', 'bob'), cal: readRow('Book Two', 'cal') };

      await ENTRY_POINTS[entry]('Book One', 'narrator');
      const name = `qwen-${readRow('Book One', 'narrator').voiceUuid}`;
      expect((await override('narrator', { engine: 'qwen', name })).status).toBe(204);

      expect(readRow('Book One', 'narrator').overrideTtsVoices.qwen.name).toBe(name);
      expect(readRow('Book One', 'bob')).toEqual(before.bob);
      expect(readRow('Book Two', 'cal')).toEqual(before.cal);
    },
  );

  it('a uuid minted from the old-format voice is not put on a borrowing row, which keeps that voice', async () => {
    const n = narrator(undefined);
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot({ overrideTtsVoices: { qwen: { name: n.name } } }))]);
    const before = readRow('Book One', 'bob');

    await ENTRY_POINTS['JSON route']('Book One', 'narrator');

    expect(readRow('Book One', 'narrator').voiceUuid).toEqual(expect.any(String));
    expect(readRow('Book One', 'bob')).toEqual(before);
    expect(readPt('qwen-narrator')).toBe('NARRATOR-VOICE');
  });

  it('nor when the shared voiceId is no row id, before and after the source has a uuid', async () => {
    writeBook('Book One', 1, [
      row('narrator', { voiceId: 'v_n', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-v_n' } } }),
      row('bob', { voiceId: 'v_n' }),
      row('dan', { voiceId: 'v_n', overrideTtsVoices: { qwen: { name: `qwen-${NARRATOR_UUID}` } } }),
    ]);
    const bob = readRow('Book One', 'bob');
    await ENTRY_POINTS['JSON route']('Book One', 'narrator');
    expect(readRow('Book One', 'bob')).toEqual(bob);

    const dan = readRow('Book One', 'dan');
    writeBook('Book One', 1, [readRow('Book One', 'narrator'), { ...dan, voiceUuid: undefined }]);
    const before = readRow('Book One', 'dan');
    expect((await override('v_n', { engine: 'kokoro', name: 'af_heart' })).status).toBe(204);
    expect(readRow('Book One', 'dan')).toEqual(before);
    expect(readRow('Book One', 'narrator').ttsEngine).toBe('kokoro');
  });

  it('nor from a book whose cast is not confirmed', async () => {
    const n = narrator(undefined);
    writeBook('Book One', 1, [n.row, row('bob', { voiceId: 'narrator' })]);
    const statePath = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), castConfirmed: false }));
    const before = readRow('Book One', 'bob');
    const { ensureCharacterVoiceUuid } = await import('./qwen-voice.js');

    const uuid = await ensureCharacterVoiceUuid(bookDir('Book One'), 'narrator', { author: AUTHOR, series: SERIES });

    expect(readRow('Book One', 'narrator').voiceUuid).toBe(uuid);
    expect(readRow('Book One', 'bob')).toEqual(before);
  });

  it.each([false, true])("a borrowing row's cloned voice refuses no write to the source, only one to that row (standalone %s)", async (isStandalone) => {
    standalone = isStandalone;
    const n = narrator(NARRATOR_UUID);
    const coqui = { name: 'xtts-c', libraryUuid: 'c', provenance: 'cloned' };
    writeBook('Book One', 1, [n.row, row('bob', { voiceId: 'narrator', overrideTtsVoices: { coqui } })]);
    const before = readRow('Book One', 'bob');
    expect((await override('narrator', null)).status).toBe(204);
    expect((await overrideRow('bob', null)).status).toBe(409);
    expect(readRow('Book One', 'bob')).toEqual(before);
  });

  it('a variant of the narrator is not put on a borrowing row', async () => {
    const n = narrator(undefined);
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot({ overrideTtsVoices: { qwen: { name: n.name } } }))]);
    const before = readRow('Book One', 'bob');
    const { persistEmotionVariant } = await import('./qwen-voice.js');

    expect(
      await persistEmotionVariant(bookDir('Book One'), 'narrator', 'sad', 'qwen-narrator__sad', {
        author: AUTHOR,
        series: SERIES,
      }),
    ).toBe('applied');

    expect(readRow('Book One', 'bob')).toEqual(before);
  });

  it.each([
    ['Auto', null],
    ['a Kokoro pick', { engine: 'kokoro', name: 'af_heart' }],
  ])('%s on the narrator changes no borrowing row', async (_label, value) => {
    const n = narrator(NARRATOR_UUID);
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot())]);
    const before = readRow('Book One', 'bob');
    expect((await override('narrator', value)).status).toBe(204);
    expect(readRow('Book One', 'bob')).toEqual(before);
  });
});

describe('a row under its own id with a title-only matchedFrom (#6243)', () => {
  it.each([{ voiceId: 'mara' }, {}])('still follows the series (%o)', async (link) => {
    writeBook('Book One', 1, [row('mara', { voiceId: 'mara' })]);
    writeBook('Book Two', 2, [row('mara', { ...link, matchedFrom: { bookTitle: 'Book One' } })]);
    expect((await override('mara', { engine: 'kokoro', name: 'af_heart' })).status).toBe(204);
    expect(readRow('Book Two', 'mara').overrideTtsVoices).toEqual({ kokoro: { name: 'af_heart' } });
  });
});

describe("a write that names a borrowing row's own id (#6243)", () => {
  const libraryNarrator = () =>
    row('narrator', {
      voiceId: 'narrator',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' } },
    });

  it.each([true, false])('reaches that row and never the source (standalone %s)', async (isStandalone) => {
    standalone = isStandalone;
    writePt('qwen-narrator', 'OLD-VOICE');
    writeBook('Book One', 1, [libraryNarrator(), row('bob', borrowedSlot())]);
    const before = readRow('Book One', 'narrator');

    expect((await overrideRow('bob', { engine: 'qwen', name: `qwen-${NARRATOR_UUID}` })).status).toBe(200);
    expect(readRow('Book One', 'bob')).toMatchObject(borrowedSlot());

    expect((await overrideRow('bob', { engine: 'kokoro', name: 'af_heart' })).status).toBe(200);
    expect(readRow('Book One', 'bob').ttsEngine).toBe('kokoro');

    expect((await overrideRow('bob', null)).status).toBe(200);
    expect(readRow('Book One', 'bob').overrideTtsVoices).toBeUndefined();
    expect(readRow('Book One', 'narrator')).toEqual(before);
  });

  it('is not refused for a clone on the source, and never names a voice the row cannot render', async () => {
    writeBook('Book One', 1, [
      row('narrator', {
        voiceId: 'narrator',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' } },
      }),
      row('bob', { voiceId: 'narrator' }),
    ]);
    const before = readRow('Book One', 'bob');
    expect((await overrideRow('bob', { engine: 'qwen', name: 'qwen-other' })).status).toBe(404);
    expect(readRow('Book One', 'bob')).toEqual(before);
    expect((await overrideRow('bob', { engine: 'kokoro', name: 'af_heart' })).status).toBe(200);
  });

  /* A character's own id is not unique: every book has a "narrator". */
  describe('with a row of the same id in another book', () => {
    const own = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bm_george' } } };
    const kokoro = { engine: 'kokoro', name: 'af_heart' };
    const lead = () => row('lead', { voiceId: 'lead', overrideTtsVoices: { qwen: { name: 'qwen-lead' } } });
    const writeBoth = (extra: Row = own) => {
      writeBook('Book One', 1, [row('narrator', own)]);
      writeBook('Book Two', 2, [lead(), row('narrator', { voiceId: 'lead', ...extra })]);
      return readRows('Book Two');
    };

    it.each(
      ['workspace', 'series', 'book'].flatMap((scope) => [
        { scope, label: 'Auto', value: null },
        { scope, label: 'a Kokoro pick', value: kokoro },
      ]),
    )('$label with scope $scope passes over the borrowing one', async ({ scope, value }) => {
      const before = writeBoth();
      expect((await override('narrator', value, scope)).status).toBe(scope === 'series' ? 204 : 200);
      expect(readRow('Book One', 'narrator').overrideTtsVoices).toEqual(
        value ? { kokoro: { name: 'af_heart' } } : undefined,
      );
      expect(readRows('Book Two')).toEqual(before);
    });

    it.each(['workspace', 'series', 'book'])('its clone refuses no write with scope %s', async (scope) => {
      const coqui = { name: 'xtts-c', libraryUuid: 'c', provenance: 'cloned' };
      const before = writeBoth({ overrideTtsVoices: { coqui } });
      expect((await override('narrator', kokoro, scope)).status).toBe(scope === 'series' ? 204 : 200);
      expect((await override('narrator', null, scope)).status).toBe(scope === 'series' ? 204 : 200);
      expect(readRows('Book Two')).toEqual(before);
    });

    it('a quality tier pin passes over the borrowing one', async () => {
      const before = writeBoth();
      const res = await post('Book One', 'tier', { voiceId: 'narrator', ttsModelKey: 'qwen3-tts-1.7b' });
      expect(res.body).toEqual({ updated: 1 });
      expect(readRow('Book One', 'narrator').ttsModelKey).toBe('qwen3-tts-1.7b');
      expect(readRows('Book Two')).toEqual(before);
    });

    it.each([
      ['a pick', (id: string) => overrideRow(id, kokoro)],
      ['a tier pin', (id: string) => post('Book One', 'tier', { voiceId: id, ttsModelKey: 'qwen3-tts-1.7b', scope: 'book' })],
    ])('%s for a borrowing row changes that row and nothing else', async (_label, write) => {
      writeBook('Book One', 1, [lead(), row('bob', { voiceId: 'lead' })]);
      writeBook('Book Two', 2, [row('bob', own)]);
      const before = { lead: readRow('Book One', 'lead'), bob: readRow('Book One', 'bob'), two: readRows('Book Two') };

      expect((await write('bob')).ok).toBe(true);

      expect(readRow('Book One', 'bob')).not.toEqual(before.bob);
      expect(readRow('Book One', 'lead')).toEqual(before.lead);
      expect(readRows('Book Two')).toEqual(before.two);
    });

    it('a tier pin of the source leaves the borrowing row alone', async () => {
      writeBook('Book One', 1, [lead(), row('bob', { voiceId: 'lead' })]);
      const before = readRow('Book One', 'bob');
      const res = await post('Book One', 'tier', { voiceId: 'lead', ttsModelKey: 'qwen3-tts-1.7b' });
      expect(res.body).toEqual({ updated: 1 });
      expect(readRow('Book One', 'bob')).toEqual(before);
    });

    it('scope "book" needs a book that exists', async () => {
      writeBoth();
      const put = (body: Row) => request(app).put('/api/voices/narrator/override').send({ override: kokoro, ...body });
      expect((await put({ scope: 'book' })).status).toBe(400);
      expect((await put({ scope: 'book', bookId: 'gone' })).status).toBe(404);
      const unknown = await request(app)
        .put('/api/voices/nobody/override')
        .send({ override: kokoro, scope: 'book', bookId: bookId('Book One') });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error).toBe('Character "nobody" was not found in this book.');
      const res = await request(app)
        .post('/api/books/gone/cast/tier')
        .send({ voiceId: 'narrator', ttsModelKey: null, scope: 'book' });
      expect(res.status).toBe(404);
      expect((await post('Book One', 'tier', { voiceId: 'narrator', ttsModelKey: null, scope: 'x' })).status).toBe(400);
    });
  });

  it.each(['single design', 'JSON route'] as const)(
    '%s of a row with a slot and no uuid never touches the source',
    async (entry) => {
      writePt('qwen-narrator', 'OLD-VOICE');
      writeBook('Book One', 1, [libraryNarrator(), row('bob', borrowedSlot())]);
      const before = readRow('Book One', 'narrator');

      const path = entry === 'single design' ? 'bob/design-voice/stream' : 'bob/design-voice';
      const res = await post('Book One', path, {
        persona: 'a bright voice',
        sampleVoiceId: 'bob',
        modelKey: QWEN_KEY,
      });
      expect(res.status).toBe(200);

      const bob = readRow('Book One', 'bob');
      expect(readRow('Book One', 'narrator')).toEqual(before);
      expect(readPt('qwen-narrator')).toBe('OLD-VOICE');
      expect(bob.voiceId).toBeUndefined();
      expect(bob.overrideTtsVoices.qwen.name).toBe(`qwen-${bob.voiceUuid}`);
      expect(existsSync(qwenVoicePtPath(`qwen-${bob.voiceUuid}`))).toBe(true);
    },
  );
});

describe('a borrowed slot whose voice file is gone (#6243)', () => {
  const served = async () => {
    const res = await request(app).get(`/api/books/${bookId('Book One')}/state`);
    expect(res.status).toBe(200);
    return (res.body.cast.characters as Row[]).find((c) => c.id === 'bob')!;
  };

  it('is not served, so the row reads "Needs voice"', async () => {
    const n = narrator(NARRATOR_UUID);
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot())]);
    expect((await served()).overrideTtsVoices?.qwen).toBeUndefined();
    expect(readRow('Book One', 'bob')).toMatchObject(borrowedSlot());
  });

  it('is served while the file under its voiceId is there', async () => {
    const n = narrator(NARRATOR_UUID);
    writePt('qwen-narrator', 'OLD-VOICE');
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot())]);
    expect((await served()).overrideTtsVoices.qwen.name).toBe(`qwen-${NARRATOR_UUID}`);
  });

  it('is served while the folder of the voices is missing', async () => {
    const n = narrator(NARRATOR_UUID);
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot())]);
    rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect((await served()).overrideTtsVoices?.qwen?.name).toBe(`qwen-${NARRATOR_UUID}`);
  });

  it('full-cast job: the row is designed, its persona written first', async () => {
    /* A persona model on the design's GPU: only the step before the designs may write one. */
    const { personaSharesGpu } = await import('../analyzer/voice-style.js');
    vi.mocked(personaSharesGpu).mockReturnValueOnce(true);
    const n = narrator(NARRATOR_UUID);
    writeBook('Book One', 1, [n.row, row('bob', borrowedSlot({ voiceStyle: undefined }))]);
    const before = readRow('Book One', 'narrator');

    await ENTRY_POINTS['full-cast job']('Book One', 'bob');

    expect(readRow('Book One', 'bob').voiceStyle).toBe('a bright voice');
    expectOwnVoice(readRow('Book One', 'bob'), 'full-cast job');
    expect(readRow('Book One', 'narrator')).toEqual(before);
    expect(readPt(n.name)).toBe('NARRATOR-VOICE');
  });
});

describe('clonedElsewhereInSeries of a borrowing row (#6243)', () => {
  const coqui = { name: 'xtts-c', libraryUuid: 'c', provenance: 'cloned' };
  const flags = async () => {
    const res = await request(app).get(`/api/books/${bookId('Book One')}/state`);
    expect(res.status).toBe(200);
    return Object.fromEntries((res.body.cast.characters as Row[]).map((c) => [c.id, c.clonedElsewhereInSeries]));
  };

  it('is not raised by a clone on the character it borrowed from', async () => {
    writeBook('Book One', 1, [row('narrator', { voiceId: 'narrator' }), row('bob', { voiceId: 'narrator' })]);
    writeBook('Book Two', 2, [row('narrator', { overrideTtsVoices: { coqui } })]);
    expect(await flags()).toEqual({ narrator: true, bob: false });
  });

  it('nor does a cloned borrowing row raise it on that character or on a row with its id', async () => {
    writeBook('Book One', 1, [row('narrator', { voiceId: 'narrator' }), row('bob')]);
    writeBook('Book Two', 2, [row('narrator'), row('bob', { voiceId: 'narrator', overrideTtsVoices: { coqui } })]);
    expect(await flags()).toEqual({ narrator: false, bob: false });
  });
});

describe('readRowForDesign on a slot with no uuid (#6243)', () => {
  it.each([undefined, ''])('leaves a cloned slot with a damaged library id (%s) alone', async (libraryUuid) => {
    writePt('qwen-narrator', 'OLD-VOICE');
    writeBook('Book One', 1, [
      row('narrator', { voiceId: 'narrator' }),
      row('bob', borrowedSlot({ overrideTtsVoices: { qwen: { name: 'qwen-c', provenance: 'cloned', libraryUuid } } })),
    ]);
    const before = readRow('Book One', 'bob');
    expect(await readRowForDesign(bookDir('Book One'), 'bob')).toEqual(before);
    expect(readRow('Book One', 'bob')).toEqual(before);
  });

  it('gives the row a copy of the voice it renders from, variants included', async () => {
    writePt('qwen-narrator', 'OLD-VOICE');
    writePt('qwen-narrator__sad', 'OLD-SAD');
    const qwen = { name: 'qwen-narrator', variants: { sad: { name: 'qwen-narrator__sad' }, angry: { name: 'x' } } };
    writeBook('Book One', 1, [row('narrator', { voiceId: 'narrator' }), row('bob', borrowedSlot({ overrideTtsVoices: { qwen } }))]);

    await readRowForDesign(bookDir('Book One'), 'bob');

    const bob = readRow('Book One', 'bob');
    const key = `qwen-${bob.voiceUuid}`;
    expect(bob.voiceId).toBeUndefined();
    expect(bob.overrideTtsVoices.qwen).toEqual({ name: key, variants: { sad: { name: `${key}__sad` } } });
    expect(readPt(key)).toBe('OLD-VOICE');
    expect(readPt(`${key}__sad`)).toBe('OLD-SAD');
    expect(readPt('qwen-narrator')).toBe('OLD-VOICE');
  });

  it('keeps the slot when the first copy misses the base .pt (#6677)', async () => {
    writePt('qwen-narrator', 'OLD-VOICE');
    writeBook('Book One', 1, [
      row('narrator', { voiceId: 'narrator' }),
      row('bob', borrowedSlot({ overrideTtsVoices: { qwen: { name: 'qwen-narrator' } } })),
    ]);
    hidden.copy = 'qwen-narrator.pt';
    await readRowForDesign(bookDir('Book One'), 'bob');
    expect(hidden.copy).toBe(''); // the fault fired
    const bob = readRow('Book One', 'bob');
    expect(bob.overrideTtsVoices?.qwen?.name).toBe(`qwen-${bob.voiceUuid}`);
    expect(readPt(`qwen-${bob.voiceUuid}`)).toBe('OLD-VOICE');
  });

  it('keeps the voice of a row in the old override format', async () => {
    writePt('qwen-narrator', 'OLD-VOICE');
    writeBook('Book One', 1, [
      row('narrator', { voiceId: 'narrator' }),
      row('bob', { voiceId: 'narrator', overrideTtsVoice: { engine: 'qwen', name: 'qwen-narrator' } }),
    ]);
    await readRowForDesign(bookDir('Book One'), 'bob');
    const bob = readRow('Book One', 'bob');
    expect(bob.overrideTtsVoices.qwen.name).toBe(`qwen-${bob.voiceUuid}`);
    expect(readPt(`qwen-${bob.voiceUuid}`)).toBe('OLD-VOICE');
  });
});

describe('rows a series rebaseline put on one voice (#6283)', () => {
  const KEY = 'qwen-wren-uuid';
  const kokoro = { engine: 'kokoro', name: 'af_heart' };
  /* One person as two rows, and a third row an old Assign left on the same id. */
  const rebaselined = async () => {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, [
      row('wren', {
        name: 'Wren',
        aliases: ['Wren Sparrow'],
        voiceUuid: 'wren-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: KEY } },
      }),
      row('wren-sparrow', { name: 'Wren Sparrow' }),
      row('cal', { voiceId: 'wren' }),
    ]);
    const res = await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
    expect(res.status).toBe(200);
  };
  const both = () => [readRow('Book One', 'wren'), readRow('Book One', 'wren-sparrow')];

  it('a preset pick, Auto and an emotion variant on wren reach both rows, and not an old Assign row', async () => {
    await rebaselined();
    expect(readRow('Book One', 'wren-sparrow')).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
    expect(readRow('Book One', 'wren')).not.toHaveProperty('sharedVoiceId');
    const cal = readRow('Book One', 'cal');

    expect((await override('wren', kokoro)).status).toBe(204);
    for (const r of both()) expect(r.overrideTtsVoices?.kokoro).toEqual({ name: 'af_heart' });
    expect((await override('wren', null)).status).toBe(204);
    for (const r of both()) expect(r.overrideTtsVoices).toBeUndefined();

    const res = await post('Book One', 'wren/design-voice', {
      sampleVoiceId: 'wren',
      modelKey: QWEN_KEY,
      emotion: 'angry',
    });
    expect(res.status).toBe(200);
    for (const r of both()) expect(r.overrideTtsVoices?.qwen?.variants?.angry).toEqual({ name: `${KEY}__angry` });
    expect(readRow('Book One', 'wren-sparrow').sharedVoiceId).toBe('wren');
    expect(readRow('Book One', 'cal')).toEqual(cal);
  });

  it.each([
    ['a preset pick', kokoro],
    ['Auto', null],
  ])('%s on wren-sparrow by its own id changes that row alone for good', async (_label, value) => {
    await rebaselined();
    const wren = readRow('Book One', 'wren');

    expect((await overrideRow('wren-sparrow', value)).status).toBe(200);
    const sparrow = readRow('Book One', 'wren-sparrow');
    expect(sparrow).not.toHaveProperty('sharedVoiceId');
    expect(readRow('Book One', 'wren')).toEqual(wren);

    expect((await override('wren', { engine: 'kokoro', name: 'bm_george' })).status).toBe(204);
    expect(readRow('Book One', 'wren-sparrow')).toEqual(sparrow);
  });

  const george = { engine: 'kokoro', name: 'bm_george' };
  /* Two rows of one person in a later book that has no row with the shared id. */
  const noHolder = async (wrenUuid: string | undefined = 'wren-uuid') => {
    const key = wrenUuid ? `qwen-${wrenUuid}` : 'qwen-wren';
    writePt(key, 'WREN-VOICE');
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook('Book One', 1, [
      row('wren', {
        name: 'Wren',
        aliases: ['Wren Sparrow', 'Wren Ashby'],
        ...(wrenUuid ? { voiceUuid: wrenUuid } : {}),
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: key } },
      }),
      row('bob', { voiceUuid: 'bob-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-bob-uuid' } } }),
    ]);
    writeBook('Book Two', 2, [row('wren-ashby', { name: 'Wren Ashby' }), row('wren-sparrow', { name: 'Wren Sparrow' })]);
    /* With no uuid the route refuses a `qwen-` name; such a row renders from the file under
       `voiceId` whatever its slot is called. */
    const override = { engine: 'qwen', name: wrenUuid ? key : 'Wren voice' };
    const res = await post('Book One', 'wren/voice-override-linked', { override });
    expect(res.status).toBe(200);
    for (const id of ['wren-ashby', 'wren-sparrow'])
      expect(readRow('Book Two', id)).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
  };
  const overrideRowTwo = (value: Row | null) =>
    request(app)
      .put('/api/voices/wren-sparrow/override')
      .send({ override: value, scope: 'book', bookId: bookId('Book Two') });
  const copyBob = () =>
    post('Book Two', 'wren-sparrow/copy-voice', {
      sourceBookId: bookId('Book One'),
      sourceCharacterId: 'bob',
      replace: true,
    });

  it.each([
    ['a preset pick', () => overrideRowTwo(kokoro)],
    ['Auto', () => overrideRowTwo(null)],
    ["a copy of another character's voice", copyBob],
  ])('after %s the row stays as chosen, with no row of the shared id in its book', async (_what, write) => {
    await noHolder();
    expect((await write()).status).toBe(200);
    const sparrow = readRow('Book Two', 'wren-sparrow');

    expect((await override('wren', george)).status).toBe(204);
    expect(readRow('Book Two', 'wren-sparrow')).toEqual(sparrow);
    expect(readRow('Book Two', 'wren-ashby').overrideTtsVoices.kokoro).toEqual({ name: 'bm_george' });
    /* And the other way: a pick on her own id stays with her. */
    const ashby = readRow('Book Two', 'wren-ashby');
    expect((await overrideRowTwo(kokoro)).status).toBe(200);
    expect(readRow('Book Two', 'wren-ashby')).toEqual(ashby);
  });

  it('a copy drops the shared link, so the row has a card of its own', async () => {
    await noHolder();
    expect((await copyBob()).status).toBe(200);
    const sparrow = readRow('Book Two', 'wren-sparrow');
    expect(sparrow).not.toHaveProperty('voiceId');
    expect(sparrow).not.toHaveProperty('sharedVoiceId');
  });

  it('a designed voice with no uuid keeps playing from its file after a preset pick', async () => {
    await noHolder('');
    expect((await overrideRowTwo(kokoro)).status).toBe(200);
    const sparrow = readRow('Book Two', 'wren-sparrow');
    expect(sparrow.voiceUuid).toBeUndefined();
    expect(readPt(`qwen-${sparrow.voiceId}`)).toBe('WREN-VOICE');

    expect((await override('wren', george)).status).toBe(204);
    expect(readRow('Book Two', 'wren-sparrow')).toEqual(sparrow);
  });

  it('a later rebaseline of the character puts the row on the shared voice again', async () => {
    await noHolder();
    expect((await overrideRowTwo(kokoro)).status).toBe(200);
    const res = await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
    expect(res.status).toBe(200);
    const sparrow = readRow('Book Two', 'wren-sparrow');
    expect(sparrow).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
    expect(sparrow).not.toHaveProperty('ownVoiceId');
  });

  /* Book Two's two rows, both linked to Book One's Wren before the rebaseline. */
  const linkedRows = async (holder: boolean) => {
    writePt(KEY, 'WREN-VOICE');
    const from = () => ({
      matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', bookTitle: 'Book One', confidence: 1 },
      voiceState: 'reused',
    });
    writeBook('Book One', 1, [
      row('wren', {
        name: 'Wren',
        aliases: ['Wren Sparrow'],
        voiceUuid: 'wren-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: KEY } },
      }),
    ]);
    writeBook('Book Two', 2, [
      ...(holder ? [row('wren', { name: 'Wren', ...from() })] : []),
      row('wren-sparrow', { name: 'Wren Sparrow', ...from() }),
    ]);
    const res = await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren-sparrow').sharedVoiceId).toBe('wren');
  };

  it.each([
    ['with', true],
    ['without', false],
  ])('after "Don\'t reuse", %s a row of the shared id, a pick on the other book does not reach the row', async (_w, holder) => {
    await linkedRows(holder);
    const res = await post('Book Two', 'wren-sparrow/decline-voice-link', { fromBookId: bookId('Book One') });
    expect(res.status).toBe(200);
    const sparrow = readRow('Book Two', 'wren-sparrow');
    expect(sparrow).not.toHaveProperty('sharedVoiceId');

    const pick = await request(app)
      .put('/api/voices/wren/override')
      .send({ override: george, scope: 'series', bookId: bookId('Book One') });
    expect(pick.status).toBe(204);
    expect(readRow('Book One', 'wren').overrideTtsVoices.kokoro).toEqual({ name: 'bm_george' });
    expect(readRow('Book Two', 'wren-sparrow')).toEqual(sparrow);
  });

  it.each([
    ['removing the alias', 'unlink-alias', {}],
    ['moving the alias to another character', 'repoint-alias', { targetCharacterId: 'cal' }],
  ])('%s that names the second row takes it off the shared voice', async (_what, route, extra) => {
    await rebaselined();
    const before = readRow('Book One', 'wren-sparrow');
    const res = await post('Book One', route, { sourceCharacterId: 'wren', aliasName: 'Wren Sparrow', ...extra });
    expect(res.status).toBe(200);
    const sparrow = readRow('Book One', 'wren-sparrow');
    /* Nothing audible changes: only the share ends. */
    const { sharedVoiceId: _gone, ...rest } = before;
    expect(sparrow).toEqual({ ...rest, ownVoiceId: 'wren' });

    expect((await override('wren', george)).status).toBe(204);
    const again = await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
    expect(again.status).toBe(200);
    expect(readRow('Book One', 'wren-sparrow')).toEqual(sparrow);
  });

  it('moving the alias onto a row on the shared voice that it did not name leaves that row on it', async () => {
    await rebaselined();
    const ashby = row('ashby', { name: 'Ashby', voiceId: 'wren', sharedVoiceId: 'wren' });
    writeBook('Book One', 1, [...readRows('Book One'), ashby]);
    const res = await post('Book One', 'repoint-alias', {
      sourceCharacterId: 'wren',
      aliasName: 'Wren Sparrow',
      targetCharacterId: 'ashby',
    });
    expect(res.status).toBe(200);
    expect(readRow('Book One', 'ashby')).toEqual({ ...ashby, aliases: ['Wren Sparrow'] });
    expect(readRow('Book One', 'wren-sparrow')).toMatchObject({ ownVoiceId: 'wren' });
  });
});
