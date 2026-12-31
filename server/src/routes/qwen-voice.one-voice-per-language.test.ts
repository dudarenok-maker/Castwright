/* #7011 (owner decision) -- one voice per language: a designed voice has one language in its file, so
   a design is shared only with the books of the series in the same language. Rows of two languages
   that are on one file from before are parted when one of them is designed again, and nobody loses
   the voice she has. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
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
vi.mock('../tts/mp3.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/mp3.js')>()),
  encodePcmToAudio: async () => Buffer.from('an audition'),
}));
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

/* Makes the look for an unfinished id fail (#6901): the mint then goes on without one. */
const lookup = vi.hoisted(() => ({ fails: false }));
vi.mock('../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-uuid-fork.js')>();
  return {
    ...actual,
    voiceUuidHolderBooks: async (...args: Parameters<typeof actual.voiceUuidHolderBooks>) => {
      if (lookup.fails) throw new Error('the series could not be read');
      return actual.voiceUuidHolderBooks(...args);
    },
  };
});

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
  return { ...actual, default: { ...actual, readFile }, readFile };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const ONE = 'Book One';
const TWO = 'Book Two';
const THREE = 'Book Three';
const FOUR = 'Book Four';
const RU = { language: 'ru' };
const OLD = 'unfinished';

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
  const { castAsRendered } = await import('../tts/cast-as-rendered.js');
  const { qwenStorageKey } = await import('../tts/voice-mapping.js');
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
    .send({ override: { engine, name }, scope: 'series', bookId: bookId(t), characterId: id });
const linkedSave = (t: string, name: string, engine = 'qwen') =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/wren/voice-override-linked`)
    .send({ override: { engine, name } });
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

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-one-voice-per-language-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = join(workspaceRoot, 'samples');
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { voicesRouter } = await import('./voices.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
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
  await (await import('../workspace/voice-library.js')).removeEntryDir(OLD);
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

/** Two books of one language on one voice id. */
function expectShared(a: string, b: string) {
  expect(readRow(a).voiceUuid, a).toBeTruthy();
  expect(readRow(b).voiceUuid, b).toBe(readRow(a).voiceUuid);
}

describe('a voice is shared only within its language (#7011)', () => {
  describe.each(routes)('through %s', (_name, run) => {
    it('gives a first design to the books of its language alone', async () => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      writeBook(THREE, 3, [row('wren')], RU);
      writeBook(FOUR, 4, [row('wren')]);
      const before = readRows(TWO);

      await run(ONE);
      expectShared(ONE, FOUR);
      expect(readRows(TWO)).toEqual(before);
      expect(await heard(FOUR)).toBe('DESIGN-1');

      await run(TWO);
      expectShared(TWO, THREE);
      expect(await Promise.all([ONE, TWO, THREE, FOUR].map((t) => heard(t)))).toEqual([
        'DESIGN-1',
        'DESIGN-2',
        'DESIGN-2',
        'DESIGN-1',
      ]);
    });

    it.each([
      ['English', ONE, FOUR, TWO, THREE],
      ['Russian', TWO, THREE, ONE, FOUR],
    ])('parts one file of two languages when the %s row is designed again', async (_l, mine, mate, other, otherMate) => {
      /* The full-cast job passes over a row with a voice. */
      if (_name !== 'the design route') return;
      sharedFile();
      await run(mine);
      expect(await heard(mine)).toBe('DESIGN-1');
      expect(await heard(mate)).toBe('DESIGN-1');
      expect(await heard(other)).toBe('OLD-VOICE');
      expect(await heard(otherMate)).toBe('OLD-VOICE');
      expect(await heard(other, 'angry')).toBe('OLD-ANGRY');
      expectShared(mine, mate);
      expectShared(other, otherMate);
      expect(readRow(other).voiceUuid).not.toBe(readRow(mine).voiceUuid);

      await run(other);
      expect(await heard(mine)).toBe('DESIGN-1');
      expect(await heard(otherMate)).toBe('DESIGN-2');
      expectShared(other, otherMate);
    });
  });

  it.each([
    ['no language', {}],
    ['a null language', { language: null }],
    ['a blank language', { language: ' ' }],
    ['the same language in capitals', { language: 'EN' }],
    ['the same language with a region', { language: 'en-US' }],
  ])('shares as before with a book of %s', async (what, state) => {
    const other = what === 'no language' ? { language: undefined } : state;
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], other);
    await designed(ONE);
    expectShared(ONE, TWO);
    await designed(ONE);
    expectShared(ONE, TWO);
    expect(await heard(TWO)).toBe('DESIGN-2');
  });

  it.each([
    ['', false],
    [' when no unfinished id can be looked for', true],
  ])('gives designs at once one voice for each language%s', async (_what, fails) => {
    lookup.fails = fails;
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    writeBook(THREE, 3, [row('wren')], RU);
    writeBook(FOUR, 4, [row('wren')]);
    const all = await Promise.all([ONE, TWO, FOUR, THREE].map((t) => design(t)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expectShared(ONE, FOUR);
    expectShared(TWO, THREE);
    expect(readRow(ONE).voiceUuid).not.toBe(readRow(TWO).voiceUuid);
    expect(voiceFiles()).toHaveLength(2);
  });

  it('gives a design the voice id of one of its language that still lands, whatever language came between', async () => {
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    lookup.fails = true;
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    writeBook(FOUR, 4, [row('wren')]);
    const held: Array<() => void> = (save.held = []);
    const designs: Array<Promise<request.Response>> = [];
    for (const t of [ONE, TWO, FOUR]) {
      designs.push(design(t).then((r) => r));
      await vi.waitFor(() => expect(held).toHaveLength(designs.length), 8000);
    }
    /* A first design lands under the book-op of every book it may share with, so each one waits
       here with the id it took on its row. */
    await withBookOp(bookId(FOUR), async () => {
      for (const [i, t] of [ONE, TWO, FOUR].entries()) {
        held[i]();
        await vi.waitFor(() => expect(readRow(t).voiceUuid).toBeTruthy(), 3000);
      }
    });
    expect((await Promise.all(designs)).map((r) => r.status)).toEqual([200, 200, 200]);
    expectShared(ONE, FOUR);
    expect(voiceFiles()).toHaveLength(2);
  });

  describe('an id whose first design left no file', () => {
    it('is not taken by a book of another language', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: OLD })]);
      writeBook(TWO, 2, [row('wren')], RU);
      await designed(TWO);
      expect(readRow(TWO).voiceUuid).not.toBe(OLD);
      expect(readRow(ONE).voiceUuid).toBe(OLD);
    });

    it('is taken within its language, whatever voice another language has', async () => {
      writePt('qwen-done', 'DONE-VOICE');
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'done', ...slot('done') })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: OLD })], RU);
      writeBook(THREE, 3, [row('wren')], RU);
      await designed(THREE);
      expect(readRow(THREE).voiceUuid).toBe(OLD);
      expect(await heard(ONE)).toBe('DONE-VOICE');
    });

    it('is not taken while a row of another language is on it too', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: OLD })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: OLD })], RU);
      writeBook(THREE, 3, [row('wren')], RU);
      await designed(THREE);
      expect(readRow(THREE).voiceUuid).not.toBe(OLD);
    });

    it('is left to the language that designs on it', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: OLD })]);
      writeBook(TWO, 2, [row('wren', { voiceUuid: OLD })], RU);
      await designed(ONE);
      await designed(TWO);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('DESIGN-2');
    });
  });

  it('copies a voice from before ids for the rows of its language alone', async () => {
    writePt('qwen-wren', 'LEGACY-VOICE');
    writeBook(ONE, 1, [row('wren', slot('wren'))]);
    writeBook(TWO, 2, [row('wren', slot('wren'))], RU);
    writeBook(THREE, 3, [row('wren', slot('wren'))], RU);
    writeBook(FOUR, 4, [row('wren', slot('wren'))]);
    const before = readRows(TWO);

    await designed(ONE);
    expect(readRows(TWO)).toEqual(before);
    expect(await heard(TWO)).toBe('LEGACY-VOICE');
    expect(await heard(FOUR)).toBe('DESIGN-1');

    await designed(TWO);
    expect(await heard(ONE)).toBe('DESIGN-1');
    expect(await heard(THREE)).toBe('DESIGN-2');
  });

  it('parts the languages when a preview is kept', async () => {
    sharedFile();
    const preview = await design(ONE, { preview: true });
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(readRow(TWO).voiceUuid).toBe('shared');
    const kept = await keep(ONE, preview.body.voiceId);
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await heard(FOUR)).toBe('DESIGN-1');
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expectShared(TWO, THREE);
  });

  it('shares a kept first design within its language alone', async () => {
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    writeBook(FOUR, 4, [row('wren')]);
    const preview = await design(ONE, { preview: true });
    expect((await keep(ONE, preview.body.voiceId)).status).toBe(200);
    expectShared(ONE, FOUR);
    expect(readRow(TWO).voiceUuid).toBeUndefined();
  });

  describe('the save after a design', () => {
    it("of the drawer changes no other language's row, with a voice or without", async () => {
      writePt('qwen-ru', 'RU-VOICE');
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      writeBook(THREE, 3, [row('wren', { voiceUuid: 'shared', ttsEngine: 'kokoro' })], RU);
      writeBook(FOUR, 4, [row('wren')]);
      const before = [readRows(TWO), readRows(THREE)];
      const name = await designed(ONE);
      expect((await drawerSave(ONE, name)).status).toBeLessThan(300);
      expect([readRows(TWO), readRows(THREE)]).toEqual(before);
      expect(readRow(FOUR).overrideTtsVoices.qwen.name).toBe(name);
    });

    it('for the series changes no row of another language', async () => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      writeBook(FOUR, 4, [row('wren')]);
      const before = readRows(TWO);
      const name = await designed(ONE);
      const res = await linkedSave(ONE, name);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.updated.map((u: Row) => u.bookId).sort()).toEqual([bookId(FOUR), bookId(ONE)]);
      expect(readRows(TWO)).toEqual(before);
      expect(await heard(FOUR)).toBe('DESIGN-1');
    });

    it.each(['drawer', 'series'])('of a ready-made voice still reaches both languages (%s)', async (by) => {
      writeBook(ONE, 1, [row('wren')]);
      writeBook(TWO, 2, [row('wren')], RU);
      const save = by === 'drawer' ? drawerSave : linkedSave;
      expect((await save(ONE, 'af_heart', 'kokoro')).status).toBeLessThan(300);
      expect(readRow(TWO).overrideTtsVoices.kokoro.name).toBe('af_heart');
    });

    it.each([
      ['drawer', {}],
      ['series', {}],
      ['series', { voiceUuid: OLD }],
    ])('of a My voices voice still reaches both languages (%s, %o)', async (by, uuid) => {
      const { writeEntry } = await import('../workspace/voice-library.js');
      await writeEntry({
        voiceUuid: OLD,
        name: 'Library Voice',
        provenance: 'designed',
        tags: [],
        pinned: false,
        engines: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      writePt(`qwen-${OLD}`, 'LIBRARY-VOICE');
      const mine = { overrideTtsVoices: { qwen: { name: `qwen-${OLD}`, libraryUuid: OLD, provenance: 'designed' } } };
      writeBook(ONE, 1, [row('wren', { ...mine, ...uuid })]);
      writeBook(TWO, 2, [row('wren')], RU);
      const save = by === 'drawer' ? drawerSave : linkedSave;
      expect((await save(ONE, `qwen-${OLD}`)).status).toBeLessThan(300);
      expect(readRow(TWO).overrideTtsVoices.qwen.libraryUuid).toBe(OLD);
    });
  });

  describe('a mood', () => {
    it('is added to the rows of its language alone, and the others keep theirs', async () => {
      sharedFile();
      const res = await design(ONE, { emotion: 'angry' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await heard(ONE, 'angry')).toBe('DESIGN-1');
      expect(await heard(FOUR, 'angry')).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
      expect(await heard(TWO, 'angry')).toBe('OLD-ANGRY');
      expect(await heard(THREE, 'angry')).toBe('OLD-ANGRY');
      expectShared(TWO, THREE);
    });

    it('is written to no row of another language that came onto the file since', async () => {
      const { persistEmotionVariant } = await import('./qwen-voice.js');
      sharedFile();
      writePt('qwen-shared__sad', 'NEW-SAD');
      const before = readRows(TWO);
      const series = { author: AUTHOR, series: SERIES };
      expect(await persistEmotionVariant(bookDir(ONE), 'wren', 'sad', 'qwen-shared__sad', series)).toBe('applied');
      expect(readRow(FOUR).overrideTtsVoices.qwen.variants.sad).toBeTruthy();
      expect(readRows(TWO)).toEqual(before);
    });
  });

  describe('a character linked by hand to one of another language', () => {
    const linkTo = (t: string): Row => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren' } });
    const mood = { variants: { angry: { name: 'qwen-shared__angry' } } };
    beforeEach(() => {
      writePt('qwen-shared', 'OLD-VOICE');
      writePt('qwen-shared__angry', 'OLD-ANGRY');
    });
    /* [her own row, before her link gave her a voice] */
    const kinds: Array<[string, () => Row]> = [
      ['with a slot of her own', () => row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })],
      ['with no slot', () => row('wren')],
      ['with no slot and the id of the voice', () => row('wren', { voiceUuid: 'shared' })],
      ['with no slot, under another name', () => row('ren', { name: 'Рен' })],
    ];

    it.each(kinds)('%s keeps her voice when the other is designed again', async (_what, hers) => {
      const { id } = hers();
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...hers(), ...linkTo(ONE) }], RU);
      expect(await heard(TWO, undefined, id)).toBe('OLD-VOICE');
      await designed(ONE);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO, undefined, id)).toBe('OLD-VOICE');
      expect(await heard(TWO, 'angry', id)).toBe('OLD-ANGRY');
      expect(readRow(TWO, id).matchedFrom).toEqual(linkTo(ONE).matchedFrom);
    });

    it.each(kinds)('%s is designed without a change to the other', async (_what, hers) => {
      const { id } = hers();
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...hers(), ...linkTo(ONE) }], RU);
      await designed(TWO, id);
      expect(await heard(TWO, undefined, id)).toBe('DESIGN-1');
      expect(await heard(ONE)).toBe('OLD-VOICE');
      expect(await heard(ONE, 'angry')).toBe('OLD-ANGRY');
    });

    it('keeps her voice when a mood of the other is designed', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      expect((await design(ONE, { emotion: 'angry' })).status).toBe(200);
      expect(await heard(TWO, 'angry')).toBe('OLD-ANGRY');
    });

    it('keeps her voice when a preview of the other is kept', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      const preview = await design(ONE, { preview: true });
      expect((await keep(ONE, preview.body.voiceId)).status).toBe(200);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
    });

    it('does not part a row of one language from the voice she follows through her', async () => {
      /* No Save: it writes a slot on her row. */
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...row('wren'), ...linkTo(TWO) }]);
      expect((await design(ONE)).status).toBe(200);
      expect(await heard(FOUR)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
    });

    it.each([
      ['no voice of its own', {}],
      ['a voice of its own', { voiceId: 'v_old', ownVoiceId: 'v_old' }],
      ['a voice of its own under its own id', { voiceId: 'wren', ownVoiceId: 'wren' }],
    ])('keeps one voice for a language linked through the other, on a voice with %s', async (_what, mark) => {
      const wren = () => row('wren', { voiceUuid: 'shared', ...slot('shared', mood) });
      const link = 'voiceId' in mark ? { voiceId: mark.voiceId } : {};
      writeBook(ONE, 1, [{ ...wren(), ...mark }]);
      writeBook(TWO, 2, [{ ...wren(), ...link, ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...wren(), ...link, ...linkTo(TWO) }]);
      await designed(ONE);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-1', 'OLD-VOICE', 'DESIGN-1']);
      await designed(TWO);
      const english = readRow(ONE).voiceUuid;
      await designed(FOUR);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-3', 'DESIGN-2', 'DESIGN-3']);
      await designed(ONE);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-4', 'DESIGN-2', 'DESIGN-4']);
      /* One voice all along: nobody was moved to a copy. */
      expect([readRow(ONE).voiceUuid, readRow(FOUR).voiceUuid]).toEqual([english, english]);
    });

    it.each([
      ['the row with the voice', ONE],
      ['the row linked through her', FOUR],
    ])('keeps one voice for a language linked through one already on a file of her own, by a design of %s', async (_what, first) => {
      const wren = (uuid: string) => row('wren', { voiceUuid: uuid, voiceId: 'wren', ...slot(uuid) });
      writePt('qwen-russian', 'RUSSIAN-VOICE');
      writeBook(ONE, 1, [{ ...wren('shared'), ownVoiceId: 'wren' }]);
      writeBook(TWO, 2, [{ ...wren('russian'), ...linkTo(ONE) }], RU);
      writeBook(FOUR, 4, [{ ...wren('shared'), ...linkTo(TWO) }]);
      expect((await design(first)).status).toBe(200);
      expect(await Promise.all([ONE, TWO, FOUR].map((t) => heard(t)))).toEqual(['DESIGN-1', 'RUSSIAN-VOICE', 'DESIGN-1']);
      /* Nobody else is on the file, so nobody moves to a copy. */
      expect([ONE, FOUR].map((t) => readRow(t).voiceUuid)).toEqual(['shared', 'shared']);
    });

    it('keeps the voice of a row that speaks through her, when hers is designed', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }], RU);
      writeBook(THREE, 3, [{ ...row('wren'), ...linkTo(TWO) }], RU);
      writeBook(FOUR, 4, [{ ...row('wren'), ...linkTo(TWO) }]);
      await designed(TWO);
      expect(await Promise.all([ONE, TWO, THREE, FOUR].map((t) => heard(t)))).toEqual([
        'OLD-VOICE',
        'DESIGN-1',
        'DESIGN-1',
        'OLD-VOICE',
      ]);
    });

    it('leaves a row of the same language with no slot as it is', async () => {
      writeBook(ONE, 1, [row('wren', { voiceUuid: 'shared', ...slot('shared', mood) })]);
      writeBook(TWO, 2, [{ ...row('wren'), ...linkTo(ONE) }]);
      const before = readRows(TWO);
      expect((await design(ONE)).status).toBe(200);
      expect(readRows(TWO)).toEqual(before);
      expect(await heard(TWO)).toBe('DESIGN-1');
    });

    it('keeps the voice of a group whose books have two languages apart by language', async () => {
      const marked = { voiceUuid: 'shared', voiceId: 'v_old', ownVoiceId: 'v_old', ...slot('shared', mood) };
      const follower = { voiceUuid: 'shared', voiceId: 'v_old', ...slot('shared', mood) };
      const books = () => {
        writeBook(ONE, 1, [row('wren', marked)]);
        writeBook(TWO, 2, [{ ...row('wren', follower), ...linkTo(ONE) }], RU);
        writeBook(THREE, 3, [{ ...row('wren', follower), ...linkTo(TWO) }], RU);
      };
      books();
      await designed(ONE);
      expect(await Promise.all([ONE, TWO, THREE].map((t) => heard(t)))).toEqual([
        'DESIGN-1',
        'OLD-VOICE',
        'OLD-VOICE',
      ]);
      books();
      writePt('qwen-shared', 'OLD-VOICE');
      await designed(TWO);
      expect(await Promise.all([ONE, TWO, THREE].map((t) => heard(t)))).toEqual([
        'OLD-VOICE',
        'DESIGN-2',
        'DESIGN-2',
      ]);
    });

    it.each([false, true])('is not overwritten by one that only gives up a borrowed link (while it renders: %s)', async (late) => {
      /* Somebody else on the voice puts the link off until the design lands; she is gone by then. */
      if (late) {
        const zed = (extra: Row) => writeBook(THREE, 3, [row('zed', { name: 'Zed', ...extra })]);
        zed({ voiceUuid: 'shared', ...slot('shared') });
        save.meanwhile = () => zed({});
      }
      writeBook(ONE, 1, [
        row('wren', { voiceUuid: 'shared', voiceId: 'bob', ...slot('shared', mood) }),
        row('bob', { name: 'Bob', voiceUuid: 'bobs', ...slot('bobs') }),
      ]);
      writeBook(TWO, 2, [{ ...row('wren', { voiceUuid: 'shared', ...slot('shared', mood) }), ...linkTo(ONE) }], RU);
      await designed(ONE);
      expect(await heard(ONE)).toBe('DESIGN-1');
      expect(await heard(TWO)).toBe('OLD-VOICE');
    });
  });

  it('keeps the other language off a copy that a re-voice makes because of a broken book', async () => {
    sharedFile();
    writeFileSync(castPath(FOUR), '{ not json');
    writeBook(TWO, 2, [
      row('wren', {
        voiceUuid: 'shared',
        ...slot('shared'),
        matchedFrom: { bookId: bookId(ONE), characterId: 'wren' },
      }),
    ], RU);
    const res = await design(ONE, { moveOffUnreadable: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await heard(ONE)).toBe('DESIGN-1');
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(readPt('qwen-shared')).toBe('OLD-VOICE');
  });

  it('finishes a move that stopped half way on the copy it had made', async () => {
    sharedFile();
    const { mintVoiceCopy } = await import('./qwen-voice.js');
    const copy = await mintVoiceCopy('qwen-shared', true, true, 'language ru');
    writeBook(THREE, 3, [row('wren', { voiceUuid: copy.voiceUuid, ...slot(copy.voiceUuid) })], RU);
    await designed(ONE);
    expect(readRow(TWO).voiceUuid).toBe(copy.voiceUuid);
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(voiceFiles().filter((f) => !f.includes('__'))).toHaveLength(2);
    /* And the record is closed: nothing is left to finish. */
    await designed(ONE);
    expect(await heard(THREE)).toBe('OLD-VOICE');
  });

  it('gives the other language a copy of a "Don\'t reuse" voice that stays one and names no voice it left', async () => {
    const { isDeclineSeparatedVoiceSync, markDeclineSeparatedVoice, readSplitFromSync } = await import(
      '../workspace/separated-voices.js'
    );
    sharedFile();
    await markDeclineSeparatedVoice('shared', undefined);
    await designed(ONE);
    const { voiceUuid } = readRow(TWO);
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expect(isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
    expect(readSplitFromSync(voiceUuid)).toEqual([]);
  });

  it('refuses rather than overwrite a voice in a book of another language with no id', async () => {
    sharedFile();
    writeBook(TWO, 2, readRows(TWO), { ...RU, bookId: undefined, series: 'Another Series' });
    const res = await design(ONE);
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('has no book id');
    expect(readPt('qwen-shared')).toBe('OLD-VOICE');
  });

  it('sees the language of a book whose state is hidden for one look', async () => {
    sharedFile();
    hidden.dir = join(bookDir(TWO), '.audiobook');
    await designed(ONE);
    hidden.dir = '';
    expect(hidden.looks).toBeGreaterThan(1);
    expect(await heard(ONE)).toBe('DESIGN-1');
    expect(await heard(TWO)).toBe('OLD-VOICE');
    expectShared(TWO, THREE);
  });

  it('gives a first design to no book of another language whose state is hidden for one look', async () => {
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')], RU);
    hidden.dir = join(bookDir(TWO), '.audiobook');
    await designed(ONE);
    hidden.dir = '';
    expect(hidden.looks).toBeGreaterThan(0);
    expect(readRow(TWO).voiceUuid).toBeUndefined();
  });

  it('takes a book whose state.json does not read for one of another language, unless its own is unknown', async () => {
    const { otherLanguageThan } = await import('../workspace/series-voice-group.js');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [row('wren')], { language: undefined });
    rmSync(join(bookDir(TWO), '.audiobook', 'state.json'));
    expect((await otherLanguageThan(bookDir(ONE)))({}, bookDir(TWO))).toBe(true);
    expect((await otherLanguageThan(bookDir(ONE)))({}, bookDir(THREE))).toBe(false);
    expect((await otherLanguageThan(bookDir(THREE)))({}, bookDir(TWO))).toBe(false);
    await expect(otherLanguageThan(bookDir(TWO))).rejects.toThrow('could not be read right now');
  });
});
