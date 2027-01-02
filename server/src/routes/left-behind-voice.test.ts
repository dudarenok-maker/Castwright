/* Plan 317 -- nobody loses a voice when another character on the same file is designed.
   "Sounds as before" is read from the bytes of the file the row would render. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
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

/* A move records its copy between the plan and the writes of the rows; `afterScan` runs right
   after the next read of the library. */
const forkHook = vi.hoisted(() => ({
  run: undefined as undefined | (() => Promise<void>),
  afterScan: undefined as undefined | (() => void),
  atConfirmed: undefined as undefined | (() => Promise<void>),
  markFails: false,
}));
vi.mock('../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-uuid-fork.js')>();
  return {
    ...actual,
    readBookCastConfirmed: async (dir: string) => {
      const run = forkHook.atConfirmed;
      forkHook.atConfirmed = undefined;
      await run?.();
      return actual.readBookCastConfirmed(dir);
    },
    scanVoiceHolders: async (...args: Parameters<typeof actual.scanVoiceHolders>) => {
      const out = await actual.scanVoiceHolders(...args);
      const run = forkHook.afterScan;
      forkHook.afterScan = undefined;
      run?.();
      return out;
    },
  };
});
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
    markDeclineSeparatedVoice: async (...args: Parameters<typeof actual.markDeclineSeparatedVoice>) => {
      if (forkHook.markFails) throw Object.assign(new Error('EACCES: held open'), { code: 'EACCES', syscall: 'open' });
      return actual.markDeclineSeparatedVoice(...args);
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
let mintVoiceCopy: typeof import('./qwen-voice.js').mintVoiceCopy;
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
    staleLinkKeys: new Map(),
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
  ({ mintVoiceCopy } = await import('./qwen-voice.js'));
  const { singleDesignRouter } = await import('./single-design.js');
  const { voicesRouter } = await import('./voices.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { castRejectOrphanRouter } = await import('./cast-reject-orphan.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  ({ qwenStorageKey } = await import('../tts/voice-mapping.js'));
  ({ materialisePriorAtRunStart: materialise } = await import('../workspace/analysis-cast-io.js'));
  ({ retireCharacterId } = await import('../store/cast-id-history.js'));
  app = express();
  app.use(express.json());
  for (const router of [
    qwenVoiceRouter,
    singleDesignRouter,
    voiceOverrideLinkedRouter,
    castDeclineVoiceLinkRouter,
    castRejectOrphanRouter,
    bookStateRouter,
  ])
    app.use('/api/books', router);
  app.use('/api/voices', voicesRouter);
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
  forkHook.afterScan = undefined;
  forkHook.atConfirmed = undefined;
  forkHook.markFails = false;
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
    expect(res.body.error).toContain('"Book Three" could not be read');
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
        confirmLastVoice: true, override: { engine: 'qwen', name: 'qwen-k' },
      });

      expect(res.status).toBe(200);
      expect(readFileSync(carryPath('Book Three'), 'utf8')).toBe(before);
    });
  });
});

/* Plan 317 step 3 -- a follower whose source moved to another voice. */
describe('a linked row whose source has another voice (#6597)', () => {
  const linkTo = (t: string, characterId = 'wren'): Row => ({
    matchedFrom: { bookId: bookId(t), characterId },
  });
  const wrenOn = (uuid: string, from?: string, extra: Row = {}): Row =>
    designed('wren', uuid, { name: 'Wren', voiceId: 'wren', ...(from ? linkTo(from) : {}), ...extra });
  const bare = (from: string): Row => row('wren', { name: 'Wren', voiceId: 'wren', ...linkTo(from) });
  const zed = (extra: Row = {}): Row => designed('zed', 'k', { name: 'Zed', ...extra });
  const zedBook = () => writeBook('Book Zed', 0, [zed()]);
  const onMyVoice = (from?: string): Row =>
    wrenOn('k', from, {
      overrideTtsVoices: {
        qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' },
      },
    });
  /* X as she is once she has another voice. */
  const MOVED: Record<string, () => Row> = {
    'another file': () => wrenOn('a'),
    'a My voice': () => onMyVoice(),
  };
  const designOk = async (t: string, id: string, body: Row = {}) => {
    const res = await post(t, `cast/${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      ...body,
    });
    expect(res.status).toBe(200);
  };
  const wren = (t: string) => readRow(t, 'wren');
  const keepOk = async (t: string, id: string) => {
    const preview = await post(t, `cast/${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      preview: true,
    });
    expect(preview.status).toBe(200);
    const kept = await post(t, `cast/${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
    expect(kept.status).toBe(200);
  };
  const ANGRY = () => ({
    overrideTtsVoices: {
      qwen: { name: 'qwen-k', variants: { angry: { name: 'qwen-k__angry' } } },
    },
  });
  const angryOf = (r: Row) => readPt(r.overrideTtsVoices.qwen.variants.angry.name);
  const zedSounds = () => sound(readRow('Book Zed', 'zed'));
  const WRITES: Record<string, (t: string) => Promise<void>> = {
    'a design': (t) => designOk(t, 'wren'),
    'Keep of a preview': (t) => keepOk(t, 'wren'),
  };
  const voiceFileCount = () => readdirSync(dirname(qwenVoicePtPath('k'))).filter((f) => f.endsWith('.pt')).length;

  beforeEach(() => {
    writePt('qwen-a', 'A-VOICE');
    writePt('qwen-b', 'B-VOICE');
    writePt('qwen-lib-1', 'MY-VOICE');
  });

  describe.each(Object.keys(MOVED))('X is on %s', (where) => {
    const x = () => writeBook('Book One', 1, [MOVED[where]()]);

    it('Y alone keeps her voice and her link', async () => {
      zedBook();
      x();
      writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Two'))).toBe('K-VOICE');
      expect(sound(readRow('Book Zed', 'zed'))).not.toBe('K-VOICE');
      expect(wren('Book Two')).toMatchObject({ voiceId: 'wren', ...linkTo('Book One') });
    });

    it('Y and Y2 end on one copy', async () => {
      zedBook();
      x();
      writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
      writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Two'))).toBe('K-VOICE');
      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(wren('Book Three').voiceUuid).toBe(wren('Book Two').voiceUuid);
      expect(wren('Book Three')).toMatchObject({ voiceId: 'wren', ...linkTo('Book Two') });
    });

    it('Y2 behind a Y with nothing stored keeps her voice', async () => {
      zedBook();
      x();
      writeBook('Book Two', 2, [bare('Book One')]);
      writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
    });

    describe.each(Object.keys(WRITES))('row 39: %s of Y', (how) => {
      it('Y alone takes the new voice, and Z and X are unchanged', async () => {
        zedBook();
        x();
        writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
        const xBefore = sound(wren('Book One'));

        await WRITES[how]('Book Two');

        expect(sound(wren('Book Two'))).toBe('STAGED-BY-SIDECAR');
        expect(zedSounds()).toBe('K-VOICE');
        expect(sound(wren('Book One'))).toBe(xBefore);
        expect(wren('Book Two')).toMatchObject({ voiceId: 'wren', ...linkTo('Book One') });
      });

      it('Y2 changes with Y', async () => {
        zedBook();
        x();
        writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
        writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);

        await WRITES[how]('Book Two');

        expect(sound(wren('Book Two'))).toBe('STAGED-BY-SIDECAR');
        expect(sound(wren('Book Three'))).toBe('STAGED-BY-SIDECAR');
        expect(zedSounds()).toBe('K-VOICE');
      });
    });

    it('an emotion version of Y leaves the one of Z as it was', async () => {
      writePt('qwen-k__angry', 'K-ANGRY');
      writeBook('Book Zed', 0, [zed(ANGRY())]);
      x();
      writeBook('Book Two', 2, [wrenOn('k', 'Book One', ANGRY())]);

      await designOk('Book Two', 'wren', { emotion: 'angry' });

      expect(angryOf(wren('Book Two'))).not.toBe('K-ANGRY');
      expect(angryOf(readRow('Book Zed', 'zed'))).toBe('K-ANGRY');
      expect(zedSounds()).toBe('K-VOICE');
      expect(sound(wren('Book Two'))).toBe('K-VOICE');
    });

    it('Y in a book that is not confirmed keeps her voice', async () => {
      zedBook();
      x();
      writeBook('Book Two', 2, [wrenOn('k', 'Book One')], { castConfirmed: false });

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Two'))).toBe('K-VOICE');
    });
  });

  it('Y2 behind a Y with nothing stored changes with an X that is still on the file', async () => {
    writeBook('Book One', 1, [wrenOn('k')]);
    writeBook('Book Two', 2, [bare('Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    const files = voiceFileCount();

    await designOk('Book One', 'wren');

    expect(wren('Book Three').voiceUuid).toBe('k');
    expect(sound(wren('Book Three'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  it('row 42: Y2 keeps the voice when X and Y moved on', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('a', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);

    await designOk('Book Zed', 'zed');

    expect(sound(wren('Book Three'))).toBe('K-VOICE');
    expect(sound(wren('Book Two'))).toBe('A-VOICE');
  });

  it('row 44: a move that stopped half way is finished on the same copy', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    const copy = await mintVoiceCopy('qwen-k', true, true, `${bookId('Book One')}|wren`);
    writeFileSync(
      castPath('Book Three'),
      JSON.stringify({
        characters: [
          wrenOn(copy.voiceUuid, 'Book Two'),
        ],
      }),
    );

    await designOk('Book Zed', 'zed');

    expect(wren('Book Two').voiceUuid).toBe(copy.voiceUuid);
    expect(wren('Book Three').voiceUuid).toBe(copy.voiceUuid);
    expect(sound(wren('Book Two'))).toBe('K-VOICE');
  });

  it('row 60: a book in the middle that waits is walked through', async () => {
    writeBook('Book One', 1, [wrenOn('k')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    await reparse('Book Two');
    const files = voiceFileCount();

    await designOk('Book One', 'wren');

    expect(wren('Book Three').voiceUuid).toBe('k');
    expect(sound(wren('Book Three'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  /* Read from cast.json alone, the waiting book breaks the chain: Y2 would count as left behind
     and keep K while X moved to a copy. */
  it('row 60: a marked X reaches the follower behind a book that waits', async () => {
    writeBook('Book One', 1, [wrenOn('k', undefined, { ownVoiceId: 'wren' })]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    await reparse('Book Two');
    const files = voiceFileCount();

    await designOk('Book One', 'wren');

    expect(wren('Book Three').voiceUuid).toBe('k');
    expect(sound(wren('Book Three'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  it('a source that waits on another file has left her behind', async () => {
    zedBook();
    writeBook('Book Two', 2, [wrenOn('a')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    await reparse('Book Two');

    await designOk('Book Zed', 'zed');

    expect(sound(wren('Book Three'))).toBe('K-VOICE');
  });

  it('row 63: equal names do not matter once the source is on another file', async () => {
    writeBook('Book One', 1, [wrenOn('k')]);
    writeBook('Book Two', 2, [wrenOn('a', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);

    await designOk('Book One', 'wren');

    expect(sound(wren('Book Three'))).toBe('K-VOICE');
    expect(sound(wren('Book One'))).not.toBe('K-VOICE');
  });

  it('row 40b: refuses the design while the left-behind book has no bookId', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')], { bookId: undefined });

    const res = await design('Book Zed', 'zed');

    expect(res.status).not.toBe(200);
    expect(res.body.error).toContain('"Book Two" has no book id');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(readPt('qwen-k')).toBe('K-VOICE');
  });

  it('row 47: an unreadable series book lets X change and refuses a design of Z', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('k')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeFileSync(castPath('Book Two'), '{ torn');

    const change = await request(app)
      .put('/api/voices/wren/override')
      .send({
        confirmLastVoice: true, override: { engine: 'kokoro', name: 'af_heart' },
        scope: 'book',
        bookId: bookId('Book One'),
      });
    const res = await design('Book Zed', 'zed');

    expect(change.status).toBe(200);
    expect(res.status).not.toBe(200);
    expect(res.body.error).toContain('"Book Two" could not be read');
    expect(readPt('qwen-k')).toBe('K-VOICE');
  });

  it('row 40c: a normal chain with Z at the top takes the new voice without a copy', async () => {
    writeBook('Book Zed', 0, [zed()]);
    writeBook('Book One', 1, [wrenOn('k', undefined, linkTo('Book Zed', 'zed'))]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    const files = voiceFileCount();

    await designOk('Book Zed', 'zed');

    for (const t of ['Book One', 'Book Two']) {
      expect(wren(t).voiceUuid).toBe('k');
      expect(sound(wren(t))).not.toBe('K-VOICE');
    }
    expect(voiceFileCount()).toBe(files);
  });

  it('row 31: X designed in place reaches a Y that is not confirmed', async () => {
    writeBook('Book One', 1, [wrenOn('k')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')], { castConfirmed: false });
    const files = voiceFileCount();

    await designOk('Book One', 'wren');

    expect(wren('Book Two').voiceUuid).toBe('k');
    expect(sound(wren('Book Two'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  it('a design of Y changes an X that is still on the file, without a copy', async () => {
    writeBook('Book One', 1, [wrenOn('k')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    const files = voiceFileCount();

    await designOk('Book Two', 'wren');

    expect(wren('Book One').voiceUuid).toBe('k');
    expect(sound(wren('Book One'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  it('two rows of one departed character end on one copy', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book One')]);

    await designOk('Book Zed', 'zed');

    expect(sound(wren('Book Two'))).toBe('K-VOICE');
    expect(sound(wren('Book Three'))).toBe('K-VOICE');
    expect(wren('Book Three').voiceUuid).toBe(wren('Book Two').voiceUuid);
  });

  it('a design of one of two left-behind rows leaves Z as he was', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book One')]);

    await designOk('Book Two', 'wren');

    expect(sound(readRow('Book Zed', 'zed'))).toBe('K-VOICE');
    expect(sound(wren('Book Two'))).not.toBe('K-VOICE');
    expect(sound(wren('Book Three'))).toBe(sound(wren('Book Two')));
  });

  it('an emotion version of Z leaves the emotion version of Y as it was', async () => {
    const angry = {
      overrideTtsVoices: {
        qwen: { name: 'qwen-k', variants: { angry: { name: 'qwen-k__angry' } } },
      },
    };
    writePt('qwen-k__angry', 'K-ANGRY');
    writeBook('Book Zed', 0, [zed(angry)]);
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One', angry)]);

    await designOk('Book Zed', 'zed', { emotion: 'angry' });

    const y = wren('Book Two');
    expect(readPt(y.overrideTtsVoices.qwen.variants.angry.name)).toBe('K-ANGRY');
    expect(readPt('qwen-k__angry')).not.toBe('K-ANGRY');
  });

  it('X, Y and Y2 re-voiced together keep the voice after X leaves', async () => {
    const together = { sharedVoiceId: 'wren' };
    zedBook();
    writeBook('Book One', 1, [wrenOn('a', undefined, together)]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One', together)]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two', together)]);

    await designOk('Book Zed', 'zed');

    expect(sound(wren('Book Two'))).toBe('K-VOICE');
    expect(sound(wren('Book Three'))).toBe('K-VOICE');
  });

  it('a row whose shared character is no longer on the file keeps her voice', async () => {
    const shared = { id: 'wren-later', sharedVoiceId: 'wren' };
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One', shared)]);

    await designOk('Book Zed', 'zed');

    expect(sound(readRow('Book Two', 'wren-later'))).toBe('K-VOICE');
  });

  it('a copy whose "Don\'t reuse" record cannot be written is removed', async () => {
    const { markDeclineSeparatedVoice } = await import('../workspace/separated-voices.js');
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    await markDeclineSeparatedVoice('k');
    const files = voiceFileCount();
    forkHook.markFails = true;

    const res = await design('Book Zed', 'zed');

    expect(res.status).toBe(500);
    expect(voiceFileCount()).toBe(files);
    expect(zedSounds()).toBe('K-VOICE');
    forkHook.markFails = false;
    expect((await design('Book Zed', 'zed')).status).toBe(200);
    expect(sound(wren('Book Two'))).toBe('K-VOICE');
  });

  it('a row that shares with Z on purpose changes with Z', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [
      wrenOn('k', 'Book One', { voiceId: 'zed', sharedVoiceId: 'zed' }),
    ]);
    const files = voiceFileCount();

    await designOk('Book Zed', 'zed');

    expect(wren('Book Two').voiceUuid).toBe('k');
    expect(sound(wren('Book Two'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  it('a row with a cloned slot is left alone', async () => {
    const cloned = {
      overrideTtsVoices: { qwen: { name: 'qwen-k', provenance: 'cloned' } },
    };
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One', cloned)]);
    const before = readFileSync(castPath('Book Two'), 'utf8');

    await designOk('Book Zed', 'zed');

    expect(readFileSync(castPath('Book Two'), 'utf8')).toBe(before);
  });

  it('#6597: a left-behind row that waits keeps her voice, and an analysis finds it', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book One')]);
    await reparse('Book Three');

    await designOk('Book Zed', 'zed');
    expect(sound(waitingRow('Book Three', 'wren'))).toBe('K-VOICE');
    await analyse('Book Three');

    expect(sound(wren('Book Three'))).toBe('K-VOICE');
    expect(sound(readRow('Book Zed', 'zed'))).not.toBe('K-VOICE');
  });

  /* Plan 317 step 4 -- the character she follows does not exist any more. */
  const writeCast = (t: string, rows: Row[]) =>
    writeFileSync(castPath(t), JSON.stringify({ characters: rows }));
  const moss = (): Row => row('moss', { name: 'Moss' });

  interface Loss {
    /* X's row and the id Y's link names, when they are not Wren's own. */
    x?: () => Row;
    linkId?: string;
    before?: () => Promise<unknown>;
    lose: () => Promise<unknown>;
    /** X stays on K, so Y still follows her and a design of Y changes both (decision 5). */
    xStays?: true;
  }
  const LOSSES: Record<string, Loss> = {
    'row 32: X is deleted with her book': {
      lose: async () => {
        const res = await request(app).delete(`/api/books/${bookId('Book One')}`);
        expect(res.status).toBeLessThan(300);
        expect(existsSync(castPath('Book One'))).toBe(false);
      },
    },
    'row 33: X is reparsed and analysed without her (analysis written by hand)': {
      lose: async () => {
        await reparse('Book One');
        writeCast('Book One', [moss()]);
        rmSync(carryPath('Book One'));
      },
    },
    'row 34: an analysis clears the stale link of X': {
      xStays: true,
      x: () => wrenOn('k', undefined, { ...linkTo('Book Before', 'old'), voiceState: 'reused' }),
      lose: async () => {
        const { staleReuseLinkKeys } = await import('../workspace/series-reuse-link.js');
        await materialise({
          bookDir: bookDir('Book One'),
          bookId: bookId('Book One'),
          staleLinkKeys: await staleReuseLinkKeys(bookId('Book One'), [wren('Book One') as never]),
          runOwnedIds: new Set(),
          ledger: {},
        });
        expect(wren('Book One').matchedFrom).toBeUndefined();
        /* Plan 317: a removed link takes no voice; she keeps K as her own. */
        expect(wren('Book One').overrideTtsVoices.qwen.name).toBe('qwen-k');
        expect(wren('Book One').ownVoiceId).toBe('wren');
      },
    },
    'row 35: an analysis folds X into another row (files written by hand)': {
      lose: async () => {
        writeCast('Book One', [moss()]);
        await retireCharacterId(bookDir('Book One'), 'wren', 'moss');
      },
    },
    'row 36: cast-reject-orphan ends the alias the link used': {
      x: () => designed('robin', 'k', { name: 'Robin' }),
      linkId: 'wren-before',
      before: () => retireCharacterId(bookDir('Book One'), 'wren-before', 'robin'),
      lose: async () => {
        const res = await post('Book One', 'cast/robin/reject-orphan-match', {
          orphanedId: 'wren-before',
        });
        expect(res.status).toBe(200);
      },
    },
    'row 37: a bundle overwrites her book with another cast (files written by hand)': {
      lose: async () => writeCast('Book One', [designed('moss', 'a', { name: 'Moss' })]),
    },
  };

  describe.each(Object.keys(LOSSES))('%s', (name) => {
    const loss = LOSSES[name];
    const follower = () => wrenOn('k', undefined, linkTo('Book One', loss.linkId ?? 'wren'));
    const lose = async () => {
      writeBook('Book One', 1, [(loss.x ?? (() => wrenOn('k')))()]);
      await loss.before?.();
      await loss.lose();
    };

    it('Y keeps her voice and her link', async () => {
      zedBook();
      writeBook('Book Two', 2, [follower()]);
      await lose();

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Two'))).toBe('K-VOICE');
      expect(sound(readRow('Book Zed', 'zed'))).not.toBe('K-VOICE');
      expect(wren('Book Two').matchedFrom).toEqual(follower().matchedFrom);
    });

    /* What X sounds like, when a row of hers is still there with a voice. */
    const xSounds = () =>
      existsSync(castPath('Book One'))
        ? rowsIn(castPath('Book One'))
            .filter((r) => r.overrideTtsVoices?.qwen)
            .map(sound)
        : [];

    describe.each(Object.keys(WRITES))('row 39: %s of Y', (how) => {
      it('Y alone takes the new voice, and Z and X are unchanged', async () => {
        zedBook();
        writeBook('Book Two', 2, [follower()]);
        await lose();
        const xBefore = xSounds();

        await WRITES[how]('Book Two');

        expect(sound(wren('Book Two'))).toBe('STAGED-BY-SIDECAR');
        expect(zedSounds()).toBe('K-VOICE');
        expect(xSounds()).toEqual(loss.xStays ? ['STAGED-BY-SIDECAR'] : xBefore);
      });

      it('Y2, who follows Y, changes with her', async () => {
        zedBook();
        writeBook('Book Two', 2, [follower()]);
        writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
        await lose();

        await WRITES[how]('Book Two');

        expect(sound(wren('Book Two'))).toBe('STAGED-BY-SIDECAR');
        expect(sound(wren('Book Three'))).toBe('STAGED-BY-SIDECAR');
        expect(zedSounds()).toBe('K-VOICE');
      });
    });

    it('an emotion version of Y leaves the one of Z as it was', async () => {
      writePt('qwen-k__angry', 'K-ANGRY');
      writeBook('Book Zed', 0, [zed(ANGRY())]);
      writeBook('Book Two', 2, [{ ...follower(), ...ANGRY() }]);
      await lose();

      await designOk('Book Two', 'wren', { emotion: 'angry' });

      expect(angryOf(wren('Book Two'))).not.toBe('K-ANGRY');
      expect(angryOf(readRow('Book Zed', 'zed'))).toBe('K-ANGRY');
      expect(zedSounds()).toBe('K-VOICE');
    });

    it('Y and Y2 end on one copy', async () => {
      zedBook();
      writeBook('Book Two', 2, [follower()]);
      writeBook('Book Three', 3, [follower()]);
      await lose();

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Two'))).toBe('K-VOICE');
      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(wren('Book Three').voiceUuid).toBe(wren('Book Two').voiceUuid);
    });

    it('an emotion version of Z leaves the one of Y as it was', async () => {
      const angry = {
        overrideTtsVoices: {
          qwen: { name: 'qwen-k', variants: { angry: { name: 'qwen-k__angry' } } },
        },
      };
      writePt('qwen-k__angry', 'K-ANGRY');
      writeBook('Book Zed', 0, [zed(angry)]);
      writeBook('Book Two', 2, [{ ...follower(), ...angry }]);
      await lose();

      await designOk('Book Zed', 'zed', { emotion: 'angry' });

      const y = wren('Book Two');
      expect(readPt(y.overrideTtsVoices.qwen.variants.angry.name)).toBe('K-ANGRY');
      expect(sound(y)).toBe('K-VOICE');
      expect(readPt('qwen-k__angry')).not.toBe('K-ANGRY');
    });

    it('Y in a book that is not confirmed keeps her voice', async () => {
      zedBook();
      writeBook('Book Two', 2, [follower()], { castConfirmed: false });
      await lose();

      await designOk('Book Zed', 'zed');

      expect(sound(wren('Book Two'))).toBe('K-VOICE');
    });
  });

  /* Book Two is never written: she is deleted, and Three still links to her. */
  describe('a book in the middle is deleted', () => {
    const three = () => writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    const bobBook = () => writeBook('Book Bob', 4, [designed('bob', 'k', { name: 'Bob' })]);
    const expectTogether = async (designIn: string) => {
      const files = voiceFileCount();
      await designOk(designIn, 'wren');
      for (const t of ['Book One', 'Book Three']) {
        expect(wren(t).voiceUuid).toBe('k');
        expect(sound(wren(t))).not.toBe('K-VOICE');
      }
      expect(voiceFileCount()).toBe(files);
    };

    it('row 59: a design of One gives Three the new voice, without a copy', async () => {
      writeBook('Book One', 1, [wrenOn('k')]);
      three();
      await expectTogether('Book One');
    });

    it('row 61: a design of Three changes One with her', async () => {
      writeBook('Book One', 1, [wrenOn('k')]);
      three();
      await expectTogether('Book Three');
    });

    it('row 62: with One on another file, a design of Bob leaves Three on her voice', async () => {
      bobBook();
      writeBook('Book One', 1, [wrenOn('a')]);
      three();

      await designOk('Book Bob', 'bob');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(sound(readRow('Book Bob', 'bob'))).not.toBe('K-VOICE');
    });

    it('row 64: One has no common name, so a design of One leaves Three on her voice', async () => {
      writeBook('Book One', 1, [designed('sparrow', 'k', { name: 'Sparrow' })]);
      three();

      await designOk('Book One', 'sparrow');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(sound(readRow('Book One', 'sparrow'))).not.toBe('K-VOICE');
    });

    it('row 64: One alone has the own-voice mark, and her design leaves Three as she was', async () => {
      writeBook('Book One', 1, [wrenOn('k', undefined, { ownVoiceId: 'wren' })]);
      three();

      await designOk('Book One', 'wren');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(sound(wren('Book One'))).toBe('STAGED-BY-SIDECAR');
    });

    it('row 64: One has the own-voice mark, so a design of One leaves Three on her voice', async () => {
      writeBook('Book Zero', 0, [wrenOn('k', 'Book One')]);
      writeBook('Book One', 1, [wrenOn('k', undefined, { ownVoiceId: 'wren' })]);
      three();

      await designOk('Book One', 'wren');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(sound(wren('Book One'))).not.toBe('K-VOICE');
      expect(sound(wren('Book Zero'))).toBe(sound(wren('Book One')));
    });

    it('a One with the own-voice mark does not speak for Three when Bob is designed', async () => {
      bobBook();
      writeBook('Book One', 1, [wrenOn('k', undefined, { ownVoiceId: 'wren' })]);
      three();

      await designOk('Book Bob', 'bob');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(sound(wren('Book One'))).toBe('K-VOICE');
    });

    it('a One in another series does not speak for Three', async () => {
      bobBook();
      const dir = join(workspaceRoot, 'books', AUTHOR, 'Another Series', 'Book Far');
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      writeFileSync(
        join(dir, '.audiobook', 'state.json'),
        JSON.stringify({
          bookId: makeBookId(AUTHOR, 'Another Series', 'Book Far'),
          title: 'Book Far',
          author: AUTHOR,
          series: 'Another Series',
          isStandalone: false,
          castConfirmed: true,
          language: 'en',
          chapters: [],
        }),
      );
      writeFileSync(
        join(dir, '.audiobook', 'cast.json'),
        JSON.stringify({ characters: [wrenOn('k')] }),
      );
      three();

      await designOk('Book Bob', 'bob');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
    });

    it('two rows of one departed character, both named Wren, do not speak for each other', async () => {
      bobBook();
      three();
      writeBook('Book Four', 5, [wrenOn('k', 'Book Two')]);

      await designOk('Book Bob', 'bob');

      expect(sound(wren('Book Three'))).toBe('K-VOICE');
      expect(sound(wren('Book Four'))).toBe('K-VOICE');
      expect(wren('Book Four').voiceUuid).toBe(wren('Book Three').voiceUuid);
    });

    it('a copy of her that is not left behind speaks for both of them', async () => {
      writeBook('Book One', 1, [wrenOn('k')]);
      three();
      writeBook('Book Four', 5, [wrenOn('k', 'Book Two')]);
      const files = voiceFileCount();

      await designOk('Book One', 'wren');

      expect(wren('Book Three').voiceUuid).toBe('k');
      expect(wren('Book Four').voiceUuid).toBe('k');
      expect(voiceFileCount()).toBe(files);
    });
  });

  /* Plan 317 step 5 -- a kept row is alone in her group. */
  describe('a kept row whose own-voice mark names her own id', () => {
    const kept = (extra: Row = {}) => wrenOn('k', undefined, { ownVoiceId: 'wren', ...extra });

    it.each([
      ['a mark that names another id', () => kept({ voiceId: 'bob', ownVoiceId: 'bob' })],
      [
        'no voiceUuid',
        () => kept({ voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }),
      ],
    ])('a group of one with %s is still given up', async (_what, make) => {
      const { planVoiceGroups } = await import('../workspace/voice-uuid-fork.js');
      writeBook('Book One', 1, [make()]);

      const plan = await planVoiceGroups(bookDir('Book One'), 'wren', [], async () => ({ from: [] }));

      expect(plan).toEqual({ holders: [] });
    });

    it.each(Object.keys(WRITES))('%s leaves the other row on her file as it was', async (how) => {
      zedBook();
      writeBook('Book One', 1, [kept()]);

      await WRITES[how]('Book One');

      expect(sound(wren('Book One'))).toBe('STAGED-BY-SIDECAR');
      expect(zedSounds()).toBe('K-VOICE');
    });

    it('an emotion version of hers leaves the one of the other row as it was', async () => {
      writePt('qwen-k__angry', 'K-ANGRY');
      writeBook('Book Zed', 0, [zed(ANGRY())]);
      writeBook('Book One', 1, [kept(ANGRY())]);

      await designOk('Book One', 'wren', { emotion: 'angry' });

      expect(angryOf(wren('Book One'))).not.toBe('K-ANGRY');
      expect(angryOf(readRow('Book Zed', 'zed'))).toBe('K-ANGRY');
    });

    it.each(Object.keys(WRITES))('with nobody else on the file, %s makes no copy', async (how) => {
      writeBook('Book One', 1, [kept()]);
      const files = voiceFileCount();

      await WRITES[how]('Book One');

      expect(wren('Book One').voiceUuid).toBe('k');
      expect(sound(wren('Book One'))).toBe('STAGED-BY-SIDECAR');
      expect(voiceFileCount()).toBe(files);
    });
  });

  it.each([
    ['without a slot but with the old uuid', { voiceUuid: 'k' }],
    ['without anything', {}],
  ])('Y keeps her voice when X is %s', async (_what, extra) => {
    zedBook();
    writeBook('Book One', 1, [row('wren', { name: 'Wren', voiceId: 'wren', ...extra })]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);

    await designOk('Book Zed', 'zed');

    expect(sound(wren('Book Two'))).toBe('K-VOICE');
    expect(sound(readRow('Book Zed', 'zed'))).not.toBe('K-VOICE');
  });

  it('two rows that link to each other end on one copy', async () => {
    zedBook();
    writeBook('Book One', 1, [wrenOn('k', 'Book Two')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);

    await designOk('Book Zed', 'zed');

    expect(sound(wren('Book One'))).toBe('K-VOICE');
    expect(sound(wren('Book Two'))).toBe('K-VOICE');
    expect(wren('Book Two').voiceUuid).toBe(wren('Book One').voiceUuid);
  });

  it('a row behind a row with nothing stored follows an X of another name', async () => {
    writeBook('Book One', 1, [designed('sparrow', 'k', { name: 'Sparrow' })]);
    writeBook('Book Two', 2, [
      row('wren', { name: 'Wren', voiceId: 'wren', ...linkTo('Book One', 'sparrow') }),
    ]);
    writeBook('Book Three', 3, [wrenOn('k', 'Book Two')]);
    const files = voiceFileCount();

    await designOk('Book One', 'sparrow');

    expect(wren('Book Three').voiceUuid).toBe('k');
    expect(sound(wren('Book Three'))).not.toBe('K-VOICE');
    expect(voiceFileCount()).toBe(files);
  });

  it('a linked book that cannot be read is not taken for a gone one', async () => {
    writeBook('Book Zed', 0, [zed()], { isStandalone: true });
    writeBook('Book One', 1, [wrenOn('a')]);
    writeBook('Book Two', 2, [wrenOn('k', 'Book One')]);
    writeFileSync(castPath('Book One'), '{ torn');
    const files = voiceFileCount();

    await designOk('Book Zed', 'zed');

    expect(wren('Book Two').voiceUuid).toBe('k');
    expect(voiceFileCount()).toBe(files);
  });

  /* Plan 317 step 6 -- an old voice with no `voiceUuid`: the file is named after the link id, and
     the design mints a uuid and stamps it on every row with that link id. */
  describe('rows without a voiceUuid', () => {
    const old = (id: string, extra: Row = {}): Row =>
      row(id, {
        voiceId: 'wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
        ...extra,
      });
    const x = () => writeBook('Book One', 1, [wrenOn('a')]);
    const y = (extra: Row = {}) => old('wren', { name: 'Wren', ...linkTo('Book One'), ...extra });
    const marked = () => old('wren', { name: 'Wren', ownVoiceId: 'wren' });
    const zedOld = () => writeBook('Book Zed', 0, [old('wren', { name: 'Zed' })]);
    const HOW: Record<string, (t: string, id: string) => Promise<void>> = {
      'a design': (t, id) => designOk(t, id),
      'Keep of a preview': keepOk,
    };
    interface Shape {
      write: () => void;
      z: [string, string];
      y: [string, string];
    }
    const ROW_40A: Record<string, Shape> = {
      'X left, and Y has the id of Z': {
        write: () => {
          zedOld();
          x();
          writeBook('Book Two', 2, [y()]);
        },
        z: ['Book Zed', 'wren'],
        y: ['Book Two', 'wren'],
      },
      'Y has the own-voice mark and no link': {
        write: () => {
          zedOld();
          writeBook('Book Two', 2, [marked()]);
        },
        z: ['Book Zed', 'wren'],
        y: ['Book Two', 'wren'],
      },
      'Y and Z are in one book': {
        write: () => {
          x();
          writeBook('Book Two', 2, [
            y({ id: 'wren-y' }),
            old('wren', { name: 'Zed' }),
          ]);
        },
        z: ['Book Two', 'wren'],
        y: ['Book Two', 'wren-y'],
      },
    };

    beforeEach(() => writePt('qwen-wren', 'K-VOICE'));

    describe.each(Object.keys(ROW_40A))('row 40a: %s', (shape) => {
      it.each(Object.keys(HOW))('%s of Z leaves Y with the sound of K', async (how) => {
        const s = ROW_40A[shape];
        s.write();

        await HOW[how](...s.z);

        expect(sound(readRow(...s.y))).toBe('K-VOICE');
        expect(sound(readRow(...s.z))).toBe('STAGED-BY-SIDECAR');
      });
    });

    describe.each([
      ['left behind', () => y()],
      ['marked', marked],
    ])('a design of Y herself, %s', (_what, make) => {
      it.each(Object.keys(HOW))('%s leaves Z with the sound of K', async (how) => {
        zedOld();
        x();
        writeBook('Book Two', 2, [make()]);

        await HOW[how]('Book Two', 'wren');

        expect(sound(wren('Book Two'))).toBe('STAGED-BY-SIDECAR');
        expect(zedSounds()).toBe('K-VOICE');
      });
    });

    const zedSounds = () => sound(readRow('Book Zed', 'wren'));

    const twoAtOnce = async () => {
      const results = await Promise.all([design('Book Two', 'wren'), design('Book Three', 'wren')]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(wren('Book Two').voiceUuid).toBeTruthy();
      expect(wren('Book Three').voiceUuid).toBe(wren('Book Two').voiceUuid);
    };

    it('#4072: two books nobody protects, designed at once, end on one uuid', async () => {
      writeBook('Book Two', 2, [old('wren')]);
      writeBook('Book Three', 3, [old('wren')]);

      await twoAtOnce();
    });

    it('#4072: two left-behind rows alone on the file, designed at once, end on one uuid', async () => {
      x();
      writeBook('Book Two', 2, [y()]);
      writeBook('Book Three', 3, [y()]);

      await twoAtOnce();

      /* The mint gave the uuid: a group move would have recorded its copy as separated. */
      const { isSeparatedVoice } = await import('../workspace/separated-voices.js');
      expect(await isSeparatedVoice(wren('Book Two').voiceUuid)).toBe(false);
    });

    /* #4072 -- the order the two tests above reach only by timing: the other book's design mints,
       stamps this row and lands while this row's design is still rendering. */
    it.each([
      ['nobody protects', () => old('wren')],
      ['left behind', () => y()],
    ])('#4072: a whole design of the link during the render, rows %s, ends on one uuid', async (_what, make) => {
      x();
      writeBook('Book Two', 2, [make()]);
      writeBook('Book Three', 3, [make()]);
      let other: number | undefined;
      fetchMock.mockImplementationOnce(async () => {
        other = (await design('Book Three', 'wren')).status;
        return okAudio();
      });

      const res = await design('Book Two', 'wren');

      expect([res.status, other], JSON.stringify(res.body)).toEqual([200, 200]);
      expect(wren('Book Two').voiceUuid).toBeTruthy();
      expect(wren('Book Three').voiceUuid).toBe(wren('Book Two').voiceUuid);
    });

    /* #4072 -- the other book's whole design after this one has read its row back and before it
       reads it again for the landing: the row is now on the uuid that design minted. */
    it.each([
      ['nobody protects', () => old('wren')],
      ['left behind', () => y()],
    ])('#4072: a whole design of the link after the render is read back, rows %s', async (_what, make) => {
      x();
      writeBook('Book Two', 2, [make()]);
      writeBook('Book Three', 3, [make()]);
      let other: number | undefined;
      fetchMock.mockImplementationOnce(async () => {
        forkHook.atConfirmed = async () => {
          other = (await design('Book Three', 'wren')).status;
        };
        return okAudio();
      });

      const res = await design('Book Two', 'wren');

      expect([res.status, other], JSON.stringify(res.body)).toEqual([200, 200]);
      expect(wren('Book Two').voiceUuid).toBeTruthy();
      expect(wren('Book Three').voiceUuid).toBe(wren('Book Two').voiceUuid);
    });

    it('a series book that turns unreadable during the render does not refuse the landing', async () => {
      zedOld();
      x();
      writeBook('Book Two', 2, [y()]);
      /* Unconfirmed: the mint's walk passes over it, so only the landing could be refused by it. */
      writeBook('Book Four', 4, [row('other')], { castConfirmed: false });
      fetchMock.mockImplementationOnce(async () => {
        writeFileSync(castPath('Book Four'), '{ torn');
        return okAudio();
      });

      const res = await design('Book Zed', 'wren');

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(readFileSync(castPath('Book Four'), 'utf8')).toBe('{ torn');
      expect(sound(wren('Book Two'))).toBe('K-VOICE');
      expect(zedSounds()).toBe('STAGED-BY-SIDECAR');
    });
  });
});

/* Plan 317 step 7 -- the plan is asked again under the lock that writes the file. */
describe('a row that appears between the scan and the landing (#6597)', () => {
  /* Every voice file and every cast, by its bytes. */
  const disk = (): Record<string, string> => {
    const voices = dirname(qwenVoicePtPath('k'));
    const out: Record<string, string> = {};
    for (const f of readdirSync(voices).filter((f) => f.endsWith('.pt') && !f.startsWith('qwen-staging-')))
      out[f] = readFileSync(join(voices, f), 'utf8');
    for (const t of readdirSync(join(workspaceRoot, 'books', AUTHOR, SERIES)))
      out[t] = readFileSync(castPath(t), 'utf8');
    return out;
  };
  /* Right after the first read of the library, `write` lands; answers the disk as it left it. */
  const landsAfterTheScan = (write: () => void, scan = 1) => {
    const seen: { before?: Record<string, string> } = {};
    const land = () => {
      write();
      seen.before = disk();
    };
    const arm = (left: number): void => {
      forkHook.afterScan = left === 1 ? land : () => arm(left - 1);
    };
    arm(scan);
    return seen;
  };
  /* A link to a source that is on another file: she is left behind on K. */
  const link = () => {
    writeBook('Book One', 1, [designed('wren', 'a', { name: 'Wren', voiceId: 'wren' })]);
    writeBook('Book Two', 2, [
      designed('wren', 'k', {
        name: 'Wren',
        voiceId: 'wren',
        matchedFrom: { bookId: bookId('Book One'), characterId: 'wren' },
      }),
    ]);
  };
  const zedBook = () => {
    writePt('qwen-a', 'A-VOICE');
    writeBook('Book Zed', 0, [designed('zed', 'k', { name: 'Zed' })]);
  };
  const expectRetryable = (res: request.Response, message: string) => {
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(message);
    expect(res.body.error).not.toContain(workspaceRoot);
  };
  const CHANGED = "This character's voice changed while it was being designed";

  it('refuses the design, writes nothing, and the same design then goes through', async () => {
    zedBook();
    /* The first read asks for a group of his own, the second for the ones to move off. */
    const seen = landsAfterTheScan(link, 2);

    expectRetryable(await design('Book Zed', 'zed'), CHANGED);

    expect(seen.before).toBeDefined();
    expect(disk()).toEqual(seen.before);
    expect(sound(readRow('Book Two', 'wren'))).toBe('K-VOICE');

    expect((await design('Book Zed', 'zed')).status).toBe(200);
    expect(sound(readRow('Book Two', 'wren'))).toBe('K-VOICE');
    expect(sound(readRow('Book Zed', 'zed'))).toBe('STAGED-BY-SIDECAR');
  });

  it('refuses Keep, keeps the preview, and the same Keep then goes through', async () => {
    zedBook();
    const preview = await post('Book Zed', 'cast/zed/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'zed',
      preview: true,
    });
    expect(preview.status).toBe(200);
    const keep = () =>
      post('Book Zed', 'cast/zed/promote-voice', {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: 'zed',
        modelKey: QWEN_KEY,
      });
    /* Two reads ask for a group of his own, the third for the ones to move off. */
    const seen = landsAfterTheScan(link, 3);

    expectRetryable(await keep(), CHANGED);

    expect(seen.before).toBeDefined();
    expect(disk()).toEqual(seen.before);
    expect(readPt(preview.body.voiceId)).toBe('STAGED-BY-SIDECAR');
    expect(sound(readRow('Book Two', 'wren'))).toBe('K-VOICE');

    expect((await keep()).status).toBe(200);
    expect(sound(readRow('Book Two', 'wren'))).toBe('K-VOICE');
    expect(sound(readRow('Book Zed', 'zed'))).toBe('STAGED-BY-SIDECAR');
  });

  it('refuses the design of a kept row when somebody else arrives on her file', async () => {
    writeBook('Book One', 1, [keptWren()]);
    const seen = landsAfterTheScan(() =>
      writeBook('Book Zed', 0, [designed('zed', 'k', { name: 'Zed' })]),
    );

    expectRetryable(await design('Book One', 'wren'), CHANGED);

    expect(seen.before).toBeDefined();
    expect(disk()).toEqual(seen.before);
    expect((await design('Book One', 'wren')).status).toBe(200);
    expect(sound(readRow('Book Zed', 'zed'))).toBe('K-VOICE');
    expect(sound(readRow('Book One', 'wren'))).toBe('STAGED-BY-SIDECAR');
  });

  it('a cast file damaged during the render is answered without the parser\'s own sentence', async () => {
    zedBook();
    fetchMock.mockImplementationOnce(async () => {
      writeFileSync(castPath('Book Zed'), '{ torn');
      return okAudio();
    });

    const res = await design('Book Zed', 'zed');

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.body.error).toBe('Voice design failed.');
  });

  it('lands at the first try, with no copy, when nobody else is on the file', async () => {
    zedBook();
    const files = Object.keys(disk()).length;

    expect((await design('Book Zed', 'zed')).status).toBe(200);

    expect(sound(readRow('Book Zed', 'zed'))).toBe('STAGED-BY-SIDECAR');
    expect(readRow('Book Zed', 'zed').voiceUuid).toBe('k');
    expect(Object.keys(disk()).length).toBe(files);
  });
});

/* PR #6799 review pass 1 -- who changes with a designed row, and who keeps the file. */
describe('rows that share a file (#6597)', () => {
  const link = (t: string, characterId: string): Row => ({
    matchedFrom: { bookId: bookId(t), characterId },
  });
  const on = (id: string, uuid: string, extra: Row = {}): Row =>
    designed(id, uuid, { name: id === 'wren' ? 'Wren' : id === 'zed' ? 'Zed' : 'Wrenna', ...extra });
  const unconfirmed = { castConfirmed: false };
  const file = (t: string, id: string) => qwenStorageKey(readRow(t, id) as never, id);
  const ask = (t: string, id: string, body: Row = {}) =>
    post(t, `cast/${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
  type Way = (t: string, id: string) => Promise<{ status: number; body: Row }>;
  const WAYS: Record<string, Way> = {
    'a design': (t, id) => ask(t, id),
    'the re-voice window': (t, id) => ask(t, id, { moveOffUnreadable: true }),
    'an emotion version': (t, id) => ask(t, id, { emotion: 'angry' }),
    Keep: async (t, id) => {
      const preview = await ask(t, id, { preview: true });
      expect(preview.status).toBe(200);
      return post(t, `cast/${id}/promote-voice`, {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: id,
        modelKey: QWEN_KEY,
      });
    },
    'the drawer': async (t, id) => {
      const res = await post(t, `cast/${id}/design-voice/stream`, {
        persona: 'a bright voice',
        modelKey: QWEN_KEY,
        sampleVoiceId: id,
      });
      const failed = /"type":"error".*?"message":"([^"]*)"/.exec(res.text);
      const done = res.text.includes('"type":"designed"');
      return { status: failed || !done ? 500 : res.status, body: { error: failed?.[1] } };
    },
  };
  const revoice = async (t: string, id: string) => {
    const first = await ask(t, id, { moveOffUnreadable: true });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const res = await post(t, `cast/${id}/voice-override-linked`, {
      confirmLastVoice: true, override: { engine: 'qwen', name: first.body.voiceId },
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  };
  const setState = (t: string, state: Row) => {
    const path = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...state }));
  };
  const voiceFiles = () =>
    readdirSync(dirname(qwenVoicePtPath('k')))
      .filter((f) => f.endsWith('.pt') && !f.endsWith('__angry.pt'))
      .sort();
  /* She has the new voice (for an emotion version: the new version). */
  const expectNew = (t: string, id: string, way: string) => {
    if (way !== 'an emotion version') return expect(sound(readRow(t, id))).toBe('STAGED-BY-SIDECAR');
    expect(readPt(`${file(t, id)}__angry`)).toBe('STAGED-BY-SIDECAR');
    return expect(sound(readRow(t, id))).toBe('K-VOICE');
  };

  beforeEach(() => {
    writePt('qwen-a', 'A-VOICE');
    writePt('qwen-k__angry', 'K-ANGRY');
  });

  describe('a design in a book that is not confirmed', () => {
    interface Shape {
      make: () => void | Promise<void>;
      at: [string, string];
      /* Rows that keep the file K, and rows that change with her. */
      keep: Array<[string, string]>;
      along?: Array<[string, string]>;
    }
    const oneBook = (extra: Row[] = []) => writeBook('Book One', 1, [on('wren', 'k', { voiceId: 'wren' }), ...extra]);
    const SHAPES: Record<string, Shape> = {
      'Zed on her voice id, she is designed': {
        make: () => {
          oneBook([on('zed', 'k', { voiceId: 'wren' })]);
          writeBook(
            'Book Two',
            2,
            [
              on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }),
              on('zed', 'k', { voiceId: 'wren', ...link('Book One', 'zed') }),
            ],
            unconfirmed,
          );
        },
        at: ['Book Two', 'wren'],
        keep: [['Book Two', 'zed'], ['Book One', 'wren'], ['Book One', 'zed']],
      },
      'Zed on her voice id, he is designed': {
        make: () => SHAPES['Zed on her voice id, she is designed'].make(),
        at: ['Book Two', 'zed'],
        keep: [['Book Two', 'wren'], ['Book One', 'wren'], ['Book One', 'zed']],
      },
      'a second row of hers has only the voiceUuid': {
        make: () => {
          oneBook();
          writeBook(
            'Book Two',
            2,
            [
              on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }),
              row('wrenna', { name: 'Wrenna', voiceId: 'wren', voiceUuid: 'k', ...link('Book One', 'wren') }),
            ],
            unconfirmed,
          );
        },
        at: ['Book Two', 'wren'],
        keep: [['Book One', 'wren']],
        along: [['Book Two', 'wrenna']],
      },
      'her source is on another file, Zed on her file': {
        make: () => {
          writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
          writeBook(
            'Book Two',
            2,
            [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }), on('zed', 'k')],
            unconfirmed,
          );
        },
        at: ['Book Two', 'wren'],
        keep: [['Book Two', 'zed']],
      },
      'her source is gone, Zed on her voice id': {
        make: () =>
          writeBook(
            'Book Two',
            2,
            [
              on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }),
              on('zed', 'k', { voiceId: 'wren' }),
            ],
            unconfirmed,
          ),
        at: ['Book Two', 'wren'],
        keep: [['Book Two', 'zed']],
      },
      'she has a voice of her own, Zed on her voice id': {
        make: () =>
          writeBook('Book Two', 2, [keptWren(), on('zed', 'k', { voiceId: 'wren' })], unconfirmed),
        at: ['Book Two', 'wren'],
        keep: [['Book Two', 'zed']],
      },
      'Zed is designed, she has a voice of her own on his voice id': {
        make: () =>
          writeBook('Book Two', 2, [keptWren(), on('zed', 'k', { voiceId: 'wren' })], unconfirmed),
        at: ['Book Two', 'zed'],
        keep: [['Book Two', 'wren']],
      },
      'she has a voice of her own, a second row is linked to the same source, a third shares hers': {
        make: () => {
          oneBook();
          writeBook(
            'Book Two',
            2,
            [
              on('wrenna', 'k', { voiceId: 'wrenna', ownVoiceId: 'wrenna', ...link('Book One', 'wren') }),
              on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }),
              on('zed', 'k', { voiceId: 'wrenna', sharedVoiceId: 'wrenna' }),
            ],
            unconfirmed,
          );
        },
        at: ['Book Two', 'wrenna'],
        keep: [['Book Two', 'wren'], ['Book One', 'wren']],
        along: [['Book Two', 'zed']],
      },
      'a row of her name follows somebody with a voice of her own': {
        make: () => {
          writeBook('Book One', 1, [on('zed', 'k', { voiceId: 'zed', ownVoiceId: 'zed' })]);
          writeBook(
            'Book Two',
            2,
            [on('wren', 'k', { voiceId: 'wren' }), on('w2', 'k', { name: 'Wren', ...link('Book One', 'zed') })],
            unconfirmed,
          );
        },
        at: ['Book Two', 'wren'],
        keep: [['Book Two', 'w2'], ['Book One', 'zed']],
      },
    };
    const names = Object.keys(SHAPES).flatMap((s) => Object.keys(WAYS).map((w) => [s, w] as const));

    it.each(names)('%s, by %s: lands at once, twice', async (shape, way) => {
      const { make, at, keep, along = [] } = SHAPES[shape];
      await make();
      const before = voiceFiles();

      for (const round of [1, 2]) {
        const res = await WAYS[way](...at);

        expect(res.status, `${round}: ${JSON.stringify(res.body)}`).toBe(200);
        expectNew(...at, way);
        for (const r of keep) {
          expect(file(...r)).toBe('qwen-k');
          expect(sound(readRow(...r))).toBe('K-VOICE');
        }
        for (const r of along) expect(file(...r)).toBe(file(...at));
      }
      expect(readPt('qwen-k__angry')).toBe('K-ANGRY');
      /* Hers, and nobody else's. */
      expect(voiceFiles()).toEqual([...before, `${file(...at)}.pt`].sort());
    });

    it.each(Object.keys(WAYS))('re-voiced from One, then Two is not confirmed: %s in Two lands', async (way) => {
      oneBook();
      writeBook('Book Two', 2, [
        on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }),
        on('wrenna', 'k', { voiceId: 'wren', ...link('Book One', 'wren') }),
      ]);
      await revoice('Book One', 'wren');
      setState('Book Two', unconfirmed);
      const shared = file('Book One', 'wren');
      writePt(shared, 'K-VOICE');

      for (let round = 0; round < 2; round++) {
        const res = await WAYS[way]('Book Two', 'wren');

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expectNew('Book Two', 'wren', way);
        expect(file('Book Two', 'wrenna')).toBe(file('Book Two', 'wren'));
        expect(sound(readRow('Book One', 'wren'))).toBe('K-VOICE');
      }
      /* Book One's voice stayed behind, so what they play is no longer lent by it. */
      const { lentOf } = await import('../workspace/linked-voice.js');
      for (const id of ['wren', 'wrenna']) {
        expect(lentOf(readRow('Book Two', id) as Parameters<typeof lentOf>[0]).slots, id).not.toContain('qwen');
      }
    });

    it.each(Object.keys(WAYS))('her voice is her own, another row has it from Book One: %s leaves that row on it', async (way) => {
      oneBook();
      const from = { bookId: makeBookId('Della Renwick', 'The Hollow Tide', 'Book One'), characterId: 'wren' };
      writeBook(
        'Book Two',
        2,
        [
          on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren'), linkedVoice: { from } }),
          on('wrenna', 'k', {
            voiceId: 'wren',
            ...link('Book One', 'wren'),
            linkedVoice: { from, voiceUuid: 'k', slots: { qwen: { name: 'qwen-k' } } },
          }),
        ],
        unconfirmed,
      );

      const res = await WAYS[way]('Book Two', 'wren');

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expectNew('Book Two', 'wren', way);
      expect(file('Book Two', 'wrenna')).toBe('qwen-k');
      expect(sound(readRow('Book Two', 'wrenna'))).toBe('K-VOICE');
    });

    it('somebody of her book who arrives on her new file refuses the landing, and the next one lands', async () => {
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren' })], unconfirmed);
      /* The landing asks again whether the book is confirmed, after the isolation. */
      forkHook.atConfirmed = async () => {
        forkHook.atConfirmed = async () =>
          writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren' }), on('zed', 'k')], unconfirmed);
      };

      const res = await ask('Book Two', 'wren');

      expect(res.status).toBe(500);
      expect(sound(readRow('Book Two', 'zed'))).toBe('K-VOICE');
      expect((await ask('Book Two', 'wren')).status).toBe(200);
      expect(sound(readRow('Book Two', 'zed'))).toBe('K-VOICE');
    });
  });

  describe('a row that shares with somebody left behind', () => {
    const together = async () => {
      writeBook('Book One', 1, [on('wren', 'k', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      writeBook('Book Three', 3, [on('wrenna', 'k', { voiceId: 'wren', ...link('Book Two', 'wren') })]);
      await revoice('Book One', 'wren');
      expect(readRow('Book Three', 'wrenna').sharedVoiceId).toBe('wren');
      const shared = file('Book One', 'wren');
      writePt(shared, 'K-VOICE');
      writePt(`${shared}__angry`, 'K-ANGRY');
    };
    const leaves = () =>
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);

    it.each(Object.keys(WAYS))('changes with her, by %s from either row', async (way) => {
      await together();
      leaves();

      for (const [t, id] of [
        ['Book Two', 'wren'],
        ['Book Three', 'wrenna'],
      ]) {
        writePt(file(t, id), 'K-VOICE');
        const res = await WAYS[way](t, id);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expectNew(t, id, way);
        expect(file('Book Three', 'wrenna')).toBe(file('Book Two', 'wren'));
      }
      expect(sound(readRow('Book One', 'wren'))).toBe('A-VOICE');
    });

    it('changes with her when the source never moved: One not confirmed, re-voiced from Two', async () => {
      writeBook('Book One', 1, [on('wren', 'k', { voiceId: 'wren' })], unconfirmed);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      writeBook('Book Three', 3, [on('wrenna', 'k', { voiceId: 'wren', ...link('Book Two', 'wren') })]);
      await revoice('Book Two', 'wren');
      expect(file('Book One', 'wren')).toBe('qwen-k');
      expect(file('Book Two', 'wren')).not.toBe('qwen-k');
      expect(file('Book Three', 'wrenna')).toBe(file('Book Two', 'wren'));

      expect((await ask('Book Two', 'wren')).status).toBe(200);
      expect(file('Book Three', 'wrenna')).toBe(file('Book Two', 'wren'));
      expect((await ask('Book Three', 'wrenna')).status).toBe(200);
      expect(file('Book Three', 'wrenna')).toBe(file('Book Two', 'wren'));
    });

    it.each([
      ['linked to her', () => link('Book Two', 'wren')],
      ['linked to the source', () => link('Book One', 'wren')],
      ['with no link', () => ({})],
    ])("%s: a stranger's design lands at once, and both keep one copy", async (_what, linked) => {
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' }), on('zed', 'k')]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      writeBook('Book Three', 3, [on('wrenna', 'k', { voiceId: 'wren', sharedVoiceId: 'wren', ...linked() })]);

      const res = await ask('Book One', 'zed');

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(sound(readRow('Book One', 'zed'))).toBe('STAGED-BY-SIDECAR');
      expect(sound(readRow('Book Two', 'wren'))).toBe('K-VOICE');
      expect(file('Book Three', 'wrenna')).toBe(file('Book Two', 'wren'));
      expect(readRow('Book Three', 'wrenna').sharedVoiceId).toBe('wren');
    });

    it('of two rows with the shared id and no link to either, the one nobody left counts', async () => {
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      /* "Three" is read before "Two". */
      writeBook('Book Three', 2, [on('wren', 'k', { name: 'Miss Lark', voiceId: 'lark', ...link('Book One', 'wren') })]);
      writeBook('Book Two', 3, [on('wren', 'k', { name: 'Old Wren', voiceId: 'wren' })]);
      writeBook('Book Four', 4, [on('wrenna', 'k', { voiceId: 'wren', sharedVoiceId: 'wren' })]);
      writeBook('Book Zed', 5, [on('zed', 'k')]);

      expect((await ask('Book Zed', 'zed')).status).toBe(200);

      expect(sound(readRow('Book Four', 'wrenna'))).toBe('STAGED-BY-SIDECAR');
      expect(sound(readRow('Book Three', 'wren'))).toBe('K-VOICE');
    });

    it('a mark that names her own id is no share: she was left behind', async () => {
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' }), on('zed', 'k')]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', sharedVoiceId: 'wren', ...link('Book One', 'wren') })]);

      expect((await ask('Book One', 'zed')).status).toBe(200);

      expect(sound(readRow('Book Two', 'wren'))).toBe('K-VOICE');
    });

    it('a Wren who left the share with a voice of her own does not count', async () => {
      writeBook('Book Zed', 0, [on('zed', 'k')]);
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ownVoiceId: 'wren' })]);
      writeBook('Book Three', 3, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      writeBook('Book Four', 4, [on('wrenna', 'k', { voiceId: 'wren', sharedVoiceId: 'wren', ...link('Book One', 'wren') })]);

      expect((await ask('Book Zed', 'zed')).status).toBe(200);

      expect(sound(readRow('Book Four', 'wrenna'))).toBe('K-VOICE');
      expect(file('Book Four', 'wrenna')).toBe(file('Book Three', 'wren'));
    });

    describe('and has a tie of her own', () => {
      /* Zed in Three shares with Wren there, who was left behind. */
      const sharing = (extra: Row) => {
        writeBook('Book Two', 2, [on('wren', 'a', { voiceId: 'wren' })]);
        writeBook('Book Three', 3, [
          on('wren', 'k', { voiceId: 'wren', ...link('Book Two', 'wren') }),
          on('zed', 'k', { voiceId: 'wren', sharedVoiceId: 'wren', ...extra }),
        ]);
      };

      it.each([
        ['her link names a row on the file', () => link('Book One', 'z1')],
        ['a row on the file is the same person', () => ({})],
      ])('%s: the three change together', async (_what, extra) => {
        const linked = 'matchedFrom' in extra();
        const id = linked ? 'z1' : 'zed';
        writeBook('Book One', 1, [on(id, 'k', linked ? { name: 'Old Moss' } : {})]);
        sharing(extra());

        expect((await ask('Book One', id)).status).toBe(200);

        for (const at of ['wren', 'zed']) expect(file('Book Three', at)).toBe(file('Book One', id));
      });

      it('Wren left her own first voice: Zed still changes with himself, and Wren in One with neither', async () => {
        writeBook('Book One', 1, [on('wren', 'k', { voiceId: 'wren' })]);
        sharing({});
        writeBook('Book Two', 2, [on('wren', 'a', { voiceId: 'wren', ...link('Book One', 'wren') })]);
        writeBook('Book Four', 4, [on('zed', 'k')]);

        expect((await ask('Book Four', 'zed')).status).toBe(200);

        for (const at of ['wren', 'zed']) expect(file('Book Three', at)).toBe(file('Book Four', 'zed'));
        expect(sound(readRow('Book One', 'wren'))).toBe('K-VOICE');
      });

      it('a second Wren who shares with the first is no tie to the voice she left', async () => {
        writeBook('Book One', 1, [on('wren', 'k', { voiceId: 'wren' })]);
        writeBook('Book Two', 2, [on('wren', 'a', { voiceId: 'wren', ...link('Book One', 'wren') })]);
        writeBook('Book Three', 3, [on('wren', 'k', { voiceId: 'wren', ...link('Book Two', 'wren') })]);
        writeBook('Book Four', 4, [on('w4', 'k', { name: 'Wren', voiceId: 'wren', sharedVoiceId: 'wren', ...link('Book Three', 'wren') })]);

        expect((await ask('Book One', 'wren')).status).toBe(200);

        for (const [t, id] of [['Book Three', 'wren'], ['Book Four', 'w4']]) expect(sound(readRow(t, id))).toBe('K-VOICE');
      });

      it.each([
        ['', 'Book One'],
        [', through a row with no voice', 'Book Four'],
      ])('her link names somebody with a voice of her own%s: she stays with that one', async (_what, to) => {
        writeBook('Book One', 1, [on('zed', 'k', { voiceId: 'zed', ownVoiceId: 'zed' })]);
        writeBook('Book Four', 4, [row('zed', { name: 'Zed', ...link('Book One', 'zed') })]);
        sharing(link(to, 'zed'));

        expect((await ask('Book Three', 'wren')).status).toBe(200);

        expect(file('Book Three', 'zed')).toBe(file('Book One', 'zed'));
        expect(sound(readRow('Book Three', 'zed'))).toBe('K-VOICE');
        expect(sound(readRow('Book Three', 'wren'))).toBe('STAGED-BY-SIDECAR');
      });
    });

    it('two rows that name each other as shared, on one file, change together', async () => {
      writeBook('Book One', 1, [on('zed', 'k', { voiceId: 'wren', sharedVoiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'zed', sharedVoiceId: 'zed' })]);

      expect((await ask('Book One', 'zed')).status).toBe(200);

      expect(file('Book One', 'zed')).toBe('qwen-k');
      expect(file('Book Two', 'wren')).toBe('qwen-k');
    });

    it('of two rows with the shared id, the one her link leads to counts', async () => {
      /* Wren in Two was left behind; another Wren, in Four, is on the file by herself. */
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { name: 'Miss Lark', voiceId: 'lark', ...link('Book One', 'wren') })]);
      writeBook('Book Three', 3, [on('wrenna', 'k', { voiceId: 'wren', sharedVoiceId: 'wren', ...link('Book Two', 'wren') })]);
      writeBook('Book Four', 4, [on('wren', 'k', { name: 'Old Wren', voiceId: 'wren' })]);

      expect((await ask('Book Four', 'wren')).status).toBe(200);

      expect(sound(readRow('Book Four', 'wren'))).toBe('STAGED-BY-SIDECAR');
      expect(sound(readRow('Book Three', 'wrenna'))).toBe('K-VOICE');
      expect(file('Book Three', 'wrenna')).toBe(file('Book Two', 'wren'));
    });
  });

  describe('a row linked through one with no voice to somebody with a voice of her own', () => {
    it.each([
      ['Book One', 'zed', ['Book One', 'Book Three']],
      ['Book Three', 'zed', ['Book One', 'Book Three']],
      ['Book Four', 'wren', ['Book Four']],
    ])('a design in %s of %s lands at once, and the two stay one', async (t, id, changed) => {
      writeBook('Book One', 1, [on('zed', 'k', { voiceId: 'zed', ownVoiceId: 'zed' })]);
      writeBook('Book Two', 2, [row('zed', { name: 'Zed', ...link('Book One', 'zed') })]);
      writeBook('Book Three', 3, [on('zed', 'k', link('Book Two', 'zed'))]);
      writeBook('Book Four', 4, [on('wren', 'k')]);

      const res = await ask(t, id);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const now = [['Book One', 'zed'], ['Book Three', 'zed'], ['Book Four', 'wren']].filter(
        ([b, c]) => sound(readRow(b, c)) === 'STAGED-BY-SIDECAR',
      );
      expect(now.map(([b]) => b)).toEqual(changed);
      expect(file('Book Three', 'zed')).toBe(file('Book One', 'zed'));
    });
  });

  it('and no file is copied for the two when nobody else is on theirs', async () => {
    writeBook('Book One', 1, [on('zed', 'k', { voiceId: 'zed', ownVoiceId: 'zed' })]);
    writeBook('Book Two', 2, [row('zed', { name: 'Zed', ...link('Book One', 'zed') })]);
    writeBook('Book Three', 3, [on('zed', 'k', link('Book Two', 'zed'))]);
    const files = voiceFiles();

    expect((await ask('Book Three', 'zed')).status).toBe(200);

    expect(voiceFiles()).toEqual(files);
    expect(sound(readRow('Book One', 'zed'))).toBe('STAGED-BY-SIDECAR');
  });

  describe('who is in the group of a left-behind row', () => {
    const books = (cast: Record<string, Row>) =>
      Object.entries(cast).forEach(([t, r], i) => writeBook(t, i, [r]));
    const voiceId = 'wren';

    it('two who were left by one character change together, also when one of them was joined by a third', async () => {
      books({
        'Book A': on('anna', 'a', { name: 'Anna' }),
        'Book B': on('bella', 'a', { name: 'Bella' }),
        'Book One': on('wren', 'k', { voiceId, ...link('Book A', 'anna') }),
        'Book Two': on('wren', 'k', { voiceId, ...link('Book B', 'bella') }),
        'Book Three': on('gwen', 'k', { name: 'Gwen', ...link('Book B', 'bella') }),
        'Book Zed': on('zed', 'k'),
      });

      expect((await ask('Book Two', 'wren')).status).toBe(200);

      expect(sound(readRow('Book Three', 'gwen'))).toBe('STAGED-BY-SIDECAR');
      expect(file('Book Three', 'gwen')).toBe(file('Book One', 'wren'));
      expect(sound(readRow('Book Zed', 'zed'))).toBe('K-VOICE');
    });

    it('one who follows the same person by link comes along under another name', async () => {
      books({
        'Book A': on('wren', 'a', { voiceId }),
        'Book One': on('wren', 'k', { voiceId }),
        'Book Two': on('gwen', 'k', { name: 'Gwen', ...link('Book One', 'wren') }),
        'Book Three': on('wren', 'k', { voiceId, ...link('Book A', 'wren') }),
        'Book Zed': on('zed', 'k'),
      });

      expect((await ask('Book Three', 'wren')).status).toBe(200);

      expect(sound(readRow('Book Two', 'gwen'))).toBe('STAGED-BY-SIDECAR');
      expect(file('Book Two', 'gwen')).toBe(file('Book One', 'wren'));
      expect(sound(readRow('Book Zed', 'zed'))).toBe('K-VOICE');
    });

    it('a source who is linked back to the row she left did not leave the file herself', async () => {
      books({
        'Book One': on('wren', 'a', { voiceId, ...link('Book Two', 'wren') }),
        'Book Two': on('wren', 'k', { voiceId, ...link('Book One', 'wren') }),
        'Book Three': on('wren', 'k', { voiceId }),
      });

      expect((await ask('Book Two', 'wren')).status).toBe(200);

      expect(sound(readRow('Book Three', 'wren'))).toBe('STAGED-BY-SIDECAR');
      expect(file('Book Three', 'wren')).toBe(file('Book Two', 'wren'));
    });

    it.each([
      ['name', {}],
      ['id and link id', { name: 'Miss Lark' }],
    ])('with her source gone, nobody is left behind while a row of the same %s is on the file', async (_what, extra) => {
      books({
        'Book One': on('wren', 'k', { voiceId, ...extra }),
        'Book Two': on('wren', 'k', { voiceId, ...link('Book Gone', 'wren') }),
        'Book Zed': on('zed', 'k'),
      });

      expect((await ask('Book Zed', 'zed')).status).toBe(200);

      for (const t of ['Book One', 'Book Two']) expect(file(t, 'wren')).toBe('qwen-k');
      expect(file('Book Zed', 'zed')).toBe('qwen-k');
    });

    /* Puts the row on a copy of K that was made for the group left by `root`. */
    const putOnCopy = async (t: string, id: string, root: string) => {
      const copy = await mintVoiceCopy('qwen-k', true, true, root);
      const { characters } = JSON.parse(readFileSync(castPath(t), 'utf8'));
      const at = characters.find((c: Row) => c.id === id);
      at.voiceUuid = copy.voiceUuid;
      at.overrideTtsVoices = { qwen: { name: copy.key } };
      writeFileSync(castPath(t), JSON.stringify({ characters }));
      return copy.key;
    };

    it('a move that stopped half way, and then the source was deleted: they end on the one copy', async () => {
      books({
        'Book Two': on('wren', 'k', { voiceId, ...link('Book One', 'wren') }),
        'Book Three': on('wren', 'k', { voiceId }),
        'Book Zed': on('zed', 'k'),
      });
      const copy = await putOnCopy('Book Three', 'wren', `${bookId('Book One')}|wren`);

      expect((await ask('Book Zed', 'zed')).status).toBe(200);

      for (const t of ['Book Two', 'Book Three']) expect(file(t, 'wren')).toBe(copy);
    });

    it('a copy that was made for another group is a voice of its own', async () => {
      books({
        'Book One': on('wren', 'a', { voiceId }),
        'Book Two': on('wren', 'k', { voiceId, ...link('Book One', 'wren') }),
        'Book Three': on('wren', 'k', { voiceId }),
        'Book Zed': on('zed', 'k'),
      });
      const copy = await putOnCopy('Book Three', 'wren', `${bookId('Book Other')}|wren`);

      expect((await ask('Book Two', 'wren')).status).toBe(200);

      expect(sound(readRow('Book Two', 'wren'))).toBe('STAGED-BY-SIDECAR');
      expect(file('Book Three', 'wren')).toBe(copy);
      expect(sound(readRow('Book Three', 'wren'))).toBe('K-VOICE');
    });
  });

  describe('row 72: the same person with no link, on the file of a left-behind row', () => {
    const three = (extra: Row = {}) => writeBook('Book Three', 3, [on('wren', 'k', { voiceId: 'wren', ...extra })]);
    const revoiced = async () => {
      writeBook('Book One', 1, [on('wren', 'k', { voiceId: 'wren' })], unconfirmed);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      three();
    };
    const expectOne = async (way: string) => {
      const from = file('Book Two', 'wren');
      expect(from).not.toBe('qwen-k');
      for (const t of ['Book Two', 'Book Three']) {
        writePt(file(t, 'wren'), 'K-VOICE');
        const res = await WAYS[way](t, 'wren');
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expectNew(t, 'wren', way);
        expect(file('Book Two', 'wren')).toBe(from);
        expect(file('Book Three', 'wren')).toBe(from);
      }
      expect(file('Book One', 'wren')).toBe('qwen-k');
    };

    it.each(Object.keys(WAYS))('One not confirmed, re-voiced from Two: Two and Three stay one, by %s', async (way) => {
      await revoiced();
      await revoice('Book Two', 'wren');

      await expectOne(way);
    });

    it('also once One is confirmed', async () => {
      await revoiced();
      await revoice('Book Two', 'wren');
      setState('Book One', { castConfirmed: true });

      await expectOne('a design');
    });

    it('also when One could not be read during the re-voice, and is repaired', async () => {
      await revoiced();
      setState('Book One', { castConfirmed: true });
      const whole = readFileSync(castPath('Book One'));
      writeFileSync(castPath('Book One'), '{ torn');
      await revoice('Book Two', 'wren');
      writeFileSync(castPath('Book One'), whole);

      await expectOne('a design');
    });

    it.each([
      ['Book Two', 'wren'],
      ['Book Three', 'wren'],
      ['Book Zed', 'zed'],
    ])('with Zed on the file, a design in %s leaves the others whole', async (t, id) => {
      writeBook('Book Zed', 0, [on('zed', 'k')]);
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      three();

      expect((await ask(t, id)).status).toBe(200);

      expect(sound(readRow(t, id))).toBe('STAGED-BY-SIDECAR');
      expect(file('Book Three', 'wren')).toBe(file('Book Two', 'wren'));
      expect(file('Book Zed', 'zed')).not.toBe(file('Book Two', 'wren'));
      expect(sound(readRow(id === 'zed' ? 'Book Two' : 'Book Zed', id === 'zed' ? 'wren' : 'zed'))).toBe('K-VOICE');
    });

    it.each(['Book Two', 'Book Three'])('a move that stopped after %s ends on one copy', async (moved) => {
      writeBook('Book Zed', 0, [on('zed', 'k')]);
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      three();
      const copy = await mintVoiceCopy('qwen-k', true, true, `${bookId('Book One')}|wren`);
      const { characters } = JSON.parse(readFileSync(castPath(moved), 'utf8'));
      characters[0].voiceUuid = copy.voiceUuid;
      characters[0].overrideTtsVoices = { qwen: { name: copy.key } };
      writeFileSync(castPath(moved), JSON.stringify({ characters }));

      expect((await ask('Book Zed', 'zed')).status).toBe(200);

      for (const t of ['Book Two', 'Book Three']) expect(file(t, 'wren')).toBe(copy.key);
      expect(readPt(copy.key)).toBe('K-VOICE');
    });

    it('a row whose source is gone changes with both', async () => {
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      three();
      writeBook('Book Four', 4, [on('wren', 'k', { voiceId: 'wren', ...link('Book Gone', 'wren') })]);

      expect((await ask('Book Three', 'wren')).status).toBe(200);

      expect(new Set(['Book Two', 'Book Three', 'Book Four'].map((t) => file(t, 'wren'))).size).toBe(1);
    });

    it.each([
      ['has a voice of her own', () => ({ ownVoiceId: 'wren' })],
      ['is marked "Not the same character"', () => ({ notLinkedTo: [{ bookId: bookId('Book Two'), characterId: 'wren' }] })],
      ['has another name and id', () => ({ id: 'moss', name: 'Moss', voiceId: 'moss' })],
    ])('not when she %s', async (_what, extra) => {
      writeBook('Book One', 1, [on('wren', 'a', { voiceId: 'wren' })]);
      writeBook('Book Two', 2, [on('wren', 'k', { voiceId: 'wren', ...link('Book One', 'wren') })]);
      three(extra());

      expect((await ask('Book Two', 'wren')).status).toBe(200);

      expect(sound(readRow('Book Three', (extra() as Row).id ?? 'wren'))).toBe('K-VOICE');
    });
  });
});
