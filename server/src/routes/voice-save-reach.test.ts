/* #6609 -- whom the save of a Qwen voice reaches, decided row by row on the server: the save after
   a design, and the character drawer's Save. Each test goes through the real routes and compares
   every row of every book, and what every voice file holds. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* Faults a test sets: a folder that cannot be listed, a cast.json that cannot be written. */
const failing = vi.hoisted(() => ({ list: '', write: '', keep: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readdirSync = (path: string, ...rest: unknown[]) => {
    if (failing.list && path === failing.list) throw Object.assign(new Error('no'), { code: 'EPERM' });
    return (actual.readdirSync as (...a: unknown[]) => unknown)(path, ...rest);
  };
  return { ...actual, readdirSync };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...actual,
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      if (failing.write && args[0] === failing.write) throw new Error('disk full');
      /* Only the write that takes the clone off. */
      if (failing.keep && args[0] === failing.keep && !JSON.stringify(args[1]).includes('"cloned"')) throw new Error('disk full');
      return actual.writeJsonAtomic(...args);
    },
  };
});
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

type Row = Record<string, any>;
const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const modelKey = 'qwen3-tts-0.6b';
const [ONE, TWO, THREE] = ['Book One', 'Book Two', 'Book Three'];
const NEW = 'STAGED-BY-SIDECAR';

let root: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let ptPath: (name: string) => string;
let writeEntry: (e: any) => Promise<unknown>;

const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const file = (t: string, name = 'cast.json') => join(root, 'books', AUTHOR, SERIES, t, '.audiobook', name);
const bytes = (t: string) => readFileSync(file(t), 'utf8');
const readRow = (t: string, id: string): Row => JSON.parse(bytes(t)).characters.find((c: Row) => c.id === id);
const readPt = (name: string) => readFileSync(ptPath(name), 'utf8');
function writePt(name: string, content: string) {
  mkdirSync(dirname(ptPath(name)), { recursive: true });
  writeFileSync(ptPath(name), content);
}

function writeBook(t: string, rows: Row[], state: Row = {}) {
  mkdirSync(dirname(file(t)), { recursive: true });
  writeFileSync(
    file(t, 'state.json'),
    JSON.stringify({
      bookId: bookId(t),
      manuscriptId: `m_${t}`,
      title: t,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: [ONE, TWO, THREE].indexOf(t) + 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...state,
    }),
  );
  writeFileSync(join(dirname(dirname(file(t))), 'manuscript.txt'), 'placeholder');
  writeFileSync(file(t), JSON.stringify({ characters: rows }));
}

const person = (id: string, name: string) => (extra: Row = {}): Row => ({
  id,
  name,
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});
const bob = person('bob', 'Bob');
const wren = person('wren', 'Wren');
const mara = person('mara', 'Mara');
const on = (uuid: string, extra: Row = {}): Row => ({
  voiceUuid: uuid,
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
  ...extra,
});
const onLibrary = (uuid: string): Row => ({
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, libraryUuid: uuid, provenance: 'designed' } },
});
/* The link a "reused" row has: the other character's voice id and `matchedFrom`. */
const follows = (t: string, id: string): Row => ({
  voiceId: id,
  voiceState: 'reused',
  matchedFrom: { bookId: bookId(t), characterId: id, bookTitle: t },
});

/** Every cast.json as it is on disk, and every voice file. */
function world() {
  const casts = Object.fromEntries([ONE, TWO, THREE].filter((t) => existsSync(file(t))).map((t) => [t, bytes(t)]));
  const dir = dirname(ptPath('qwen-x'));
  const voices = existsSync(dir)
    ? Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.pt')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]))
    : {};
  return { casts, voices };
}
/** The Qwen file a row plays. */
const played = (t: string, id: string) => {
  const r = readRow(t, id);
  const qwen = r.overrideTtsVoices?.qwen;
  return readPt(`qwen-${qwen?.libraryUuid ?? r.voiceUuid ?? r.voiceId ?? r.id}`);
};

const post = (t: string, path: string, body: Row) =>
  request(app).post(`/api/books/${bookId(t)}/cast/${path}`).send({ modelKey, ...body });
const PATHS = ['single design', 'full-cast job'] as const;
async function design(t: string, id: string, path: (typeof PATHS)[number] = 'single design') {
  const res =
    path === 'single design'
      ? await post(t, `${id}/design-voice/stream`, { persona: 'a bright voice', sampleVoiceId: id })
      : await post(t, 'design', { characterIds: [id] });
  expect(res.text).toMatch(path === 'single design' ? /"designed"/ : /"character_designed"/);
}
async function preview(t: string, id: string): Promise<string> {
  const staged = await post(t, `${id}/design-voice`, { persona: 'a dark voice', sampleVoiceId: id, preview: true });
  expect(staged.status, JSON.stringify(staged.body)).toBe(200);
  return staged.body.voiceId;
}
/** `replacesClone`: the clone the page shows on the row. */
const promote = (t: string, id: string, previewVoiceId: string, replacesClone?: string) =>
  post(t, `${id}/promote-voice`, { previewVoiceId, sampleVoiceId: id, replacesClone });
/** Design and compare, then Keep. */
async function keep(t: string, id: string, replacesClone?: string) {
  const kept = await promote(t, id, await preview(t, id), replacesClone);
  expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  return kept.body as { voiceId: string; voiceUuid: string; castVoices: Row[] };
}
/** The request the drawer's Save sends (profile-drawer.test.tsx, "Save names the character"). */
async function save(t: string, id: string, voiceBefore: Row | null, name?: string, status = 204) {
  const row = readRow(t, id);
  const res = await request(app)
    .put(`/api/voices/${row.voiceId ?? id}/override`)
    .send({
      override: { engine: 'qwen', name: name ?? row.overrideTtsVoices.qwen.name },
      scope: 'series',
      bookId: bookId(t),
      characterId: id,
      voiceBefore,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body as { code?: string };
}
const pick = (t: string, id: string, voiceId: string, name = 'af_heart') =>
  request(app)
    .put(`/api/voices/${voiceId}/override`)
    .send({ override: { engine: 'kokoro', name }, bookId: bookId(t), characterId: id });
const libraryEntry = (provenance = 'designed') =>
  writeEntry({
    voiceUuid: 'lib-1',
    name: 'Library Voice',
    provenance,
    tags: [],
    pinned: false,
    engines: {},
    ...(provenance === 'cloned'
      ? {
          consent: {
            personName: 'Ada',
            relationship: 'self',
            permittedUse: 'personal',
            attestedBy: 'user',
            attestedAt: '2026-01-01T00:00:00.000Z',
          },
        }
      : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
const assign = async (t: string, id: string) => {
  const res = await request(app)
    .post('/api/voice-library/lib-1/assign')
    .send({ bookId: bookId(t), characterId: id, modelKey });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  root = mkdtempSync(join(tmpdir(), 'audiobook-save-reach-'));
  process.env.WORKSPACE_DIR = root;
  process.env.VOICE_SAMPLE_AUDIO_DIR = join(root, 'samples');
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
    arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
    json: async () => ({}),
  })));
  const { castDesignRouter } = await import('./cast-design.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voicesRouter } = await import('./voices.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const { bookStateRouter } = await import('./book-state.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  ({ makeBookId, qwenVoicePtPath: ptPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  for (const router of [castDesignRouter, singleDesignRouter, qwenVoiceRouter, bookStateRouter]) app.use('/api/books', router);
  app.use('/api/voices', voicesRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
});
beforeEach(() => {
  Object.assign(failing, { list: '', write: '' });
  for (const dir of ['books', 'voices', 'voice-library'])
    rmSync(join(root, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const key of ['WORKSPACE_DIR', 'VOICE_SAMPLE_AUDIO_DIR', 'USER_SETTINGS_FILE']) delete process.env[key];
});

/* The voice id is Bob's own, and a stranger carries it from an old link. */
describe('a change of Bob leaves a stranger on his voice id alone', () => {
  it.each(PATHS)('his first design, then her redesign: %s', async (path) => {
    writeBook(ONE, [bob()]);
    writeBook(TWO, [wren({ voiceId: 'bob' })]);
    const before = bytes(TWO);
    await design(ONE, 'bob', path);
    expect(bytes(TWO)).toBe(before);

    const bobsFile = `qwen-${readRow(ONE, 'bob').voiceUuid}`;
    writePt(bobsFile, 'BOB-VOICE');
    const bobsBook = bytes(ONE);
    const { voiceId } = await keep(TWO, 'wren');
    await save(TWO, 'wren', null, voiceId);
    expect(readPt(bobsFile)).toBe('BOB-VOICE');
    expect(bytes(ONE)).toBe(bobsBook);
    expect(played(TWO, 'wren')).toBe(NEW);
  });

  it('a Save of the voice he has', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(on('b')), mara({ voiceId: 'bob' })]);
    writeBook(TWO, [wren({ voiceId: 'bob' })]);
    const before = world();
    await save(ONE, 'bob', { voiceUuid: 'b' });
    expect(world()).toEqual(before);
  });

  it('a cloned voice on the stranger does not stop his Save', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(on('b', { ttsEngine: 'kokoro' }))]);
    writeBook(TWO, [
      wren({
        voiceId: 'bob',
        ttsEngine: 'coqui',
        overrideTtsVoices: { coqui: { name: 'c', libraryUuid: 'clone-1', provenance: 'cloned' } },
      }),
    ]);
    const before = bytes(TWO);
    await save(ONE, 'bob', { voiceUuid: 'b' });
    expect(bytes(TWO)).toBe(before);
    expect(readRow(ONE, 'bob').ttsEngine).toBe('qwen');
  });

  it('a cloned voice on the same person still stops it', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(on('b', { ttsEngine: 'kokoro' }))]);
    writeBook(TWO, [
      bob({
        ttsEngine: 'coqui',
        overrideTtsVoices: { coqui: { name: 'c', libraryUuid: 'clone-1', provenance: 'cloned' } },
      }),
    ]);
    const before = world();
    const res = await request(app)
      .put('/api/voices/bob/override')
      .send({ override: { engine: 'qwen', name: 'qwen-b' }, scope: 'series', bookId: bookId(ONE), characterId: 'bob' });
    expect(res.status).toBe(409);
    expect(world()).toEqual(before);
  });
});

describe('the same person in other books changes along', () => {
  it.each(PATHS)('a first design of Wren beside a Bob, whose id she carries: %s', async (path) => {
    writeBook(ONE, [bob()]);
    writeBook(TWO, [wren({ voiceId: 'bob' })]);
    writeBook(THREE, [wren({ voiceId: 'bob', ttsEngine: 'kokoro' })]);
    const bobsBook = bytes(ONE);
    await design(TWO, 'wren', path);
    expect(bytes(ONE)).toBe(bobsBook);
    const [here, there] = [readRow(TWO, 'wren'), readRow(THREE, 'wren')];
    expect([there.ttsEngine, there.voiceUuid, there.overrideTtsVoices]).toEqual(['qwen', here.voiceUuid, here.overrideTtsVoices]);
    expect(played(THREE, 'wren')).toBe(NEW);
  });

  /* Finding 2 of the review: `/assign` writes one row, the Save hands the voice on. */
  it.each([
    ['one id in every book', () => wren(), () => wren()],
    ['linked to the first book', () => wren(), () => wren(follows(ONE, 'wren'))],
    ['linked to a character with another name', () => bob(), () => wren(follows(ONE, 'bob'))],
  ])('a My voice picked for a character without a voice: %s', async (_label, first, later) => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, [first(), mara()]);
    writeBook(TWO, [later()]);
    writeBook(THREE, [later()]);
    await assign(TWO, 'wren');
    expect(readRow(THREE, 'wren').overrideTtsVoices).toBeUndefined();
    await save(TWO, 'wren', null);
    for (const [t, id] of [[ONE, first().id], [TWO, 'wren'], [THREE, 'wren']]) {
      expect([t, readRow(t, id).ttsEngine, readRow(t, id).overrideTtsVoices]).toEqual([t, 'qwen', onLibrary('lib-1').overrideTtsVoices]);
      expect(played(t, id)).toBe('LIBRARY-VOICE');
    }
    expect(readRow(ONE, 'mara')).toEqual(mara());
  });

  /* Finding 3: the voice came through the link, so it is one voice in both books. */
  it.each([
    ['the linked row', TWO, 'wren'],
    ['the row she is linked to', ONE, 'wren'],
  ])('a ready-made voice and back to Qwen, from %s', async (_label, t, id) => {
    writePt('qwen-w', 'WREN-VOICE');
    writeBook(ONE, [wren(on('w'))]);
    writeBook(TWO, [wren(on('w', follows(ONE, 'wren')))]);
    writeBook(THREE, [wren(on('w', follows(ONE, 'wren')))]);
    expect((await pick(t, id, 'wren')).status).toBe(200);
    expect([ONE, TWO, THREE].map((b) => readRow(b, 'wren').ttsEngine)).toEqual(['kokoro', 'kokoro', 'kokoro']);
    await save(t, id, { voiceUuid: 'w' });
    expect([ONE, TWO, THREE].map((b) => readRow(b, 'wren').ttsEngine)).toEqual(['qwen', 'qwen', 'qwen']);
    expect(readPt('qwen-w')).toBe('WREN-VOICE');
  });

  it('two characters linked to the same third one', async () => {
    writePt('qwen-w', 'WREN-VOICE');
    writeBook(ONE, [bob(on('w', { ttsEngine: 'kokoro' }))]);
    writeBook(TWO, [wren(on('w', follows(ONE, 'bob')))]);
    writeBook(THREE, [mara(on('w', { ...follows(ONE, 'bob'), ttsEngine: 'kokoro' }))]);
    await design(TWO, 'wren');
    for (const [t, id] of [[ONE, 'bob'], [TWO, 'wren'], [THREE, 'mara']]) {
      expect([id, readRow(t, id).ttsEngine]).toEqual([id, 'qwen']);
      expect(played(t, id)).toBe(NEW);
    }
  });

  it('but not one of them marked "Not the same character"', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(on('b'))]);
    writeBook(TWO, [wren(on('b', { ...follows(ONE, 'bob'), ttsEngine: 'kokoro' }))]);
    writeBook(THREE, [
      mara(follows(ONE, 'bob')),
      person('zed', 'Zed')({ ...follows(ONE, 'bob'), notLinkedTo: [{ bookId: bookId(TWO), characterId: 'wren' }] }),
    ]);
    const zed = readRow(THREE, 'zed');
    await save(TWO, 'wren', { voiceUuid: 'b' });
    expect(readRow(THREE, 'zed')).toEqual(zed);
    expect(readRow(THREE, 'mara').overrideTtsVoices.qwen.name).toBe('qwen-b');
  });

  it('a row that shares the voice id on purpose, and only that one', async () => {
    writeBook(ONE, [bob({ ttsEngine: 'kokoro' })]);
    writeBook(TWO, [wren({ voiceId: 'bob', sharedVoiceId: 'bob' })]);
    writeBook(THREE, [mara({ voiceId: 'bob' }), person('zed', 'Zed')({ voiceId: 'bob', sharedVoiceId: 'bob' })]);
    await design(TWO, 'wren');
    const her = readRow(TWO, 'wren');
    expect([readRow(ONE, 'bob').ttsEngine, readRow(ONE, 'bob').voiceUuid]).toEqual(['qwen', her.voiceUuid]);
    expect(readRow(THREE, 'zed').overrideTtsVoices).toEqual(her.overrideTtsVoices);
    expect(readRow(THREE, 'mara')).toEqual(mara({ voiceId: 'bob' }));
  });

  it('two linked to a third who has another voice: they share one file, so both change', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    writePt('qwen-w', 'WREN-VOICE');
    writeBook(ONE, [bob(on('b', { ttsEngine: 'kokoro' }))]);
    writeBook(TWO, [wren(on('w', follows(ONE, 'bob')))]);
    writeBook(THREE, [mara(on('w', { ...follows(ONE, 'bob'), ttsEngine: 'kokoro' }))]);
    const bobsBook = bytes(ONE);
    await design(TWO, 'wren');
    expect([readRow(THREE, 'mara').ttsEngine, played(THREE, 'mara')]).toEqual(['qwen', NEW]);
    expect(bytes(ONE)).toBe(bobsBook);
  });

  /* A row with a uuid of its own never takes a My voice (#3992), so Bob keeps his. */
  it('a My voice picked over the voice her link lent her: the same Wren in a later book takes it', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(on('b'))]);
    writeBook(TWO, [wren(on('b', follows(ONE, 'bob')))]);
    writeBook(THREE, [wren(follows(ONE, 'bob'))]);
    await assign(TWO, 'wren');
    await save(TWO, 'wren', { voiceUuid: 'b' });
    expect([played(ONE, 'bob'), played(TWO, 'wren'), played(THREE, 'wren')]).toEqual(['BOB-VOICE', 'LIBRARY-VOICE', 'LIBRARY-VOICE']);
  });

  /* A first Keep stamps the uuid in both books and writes no slot. */
  it('a Save in a drawer opened again after a Keep that was not saved', async () => {
    writePt('qwen-n', 'KEPT-VOICE');
    writeBook(ONE, [bob({ voiceUuid: 'n' })]);
    writeBook(TWO, [wren({ voiceUuid: 'n', ...follows(ONE, 'bob') })]);
    await save(TWO, 'wren', { voiceUuid: 'n' }, 'qwen-n');
    for (const [t, id] of [[ONE, 'bob'], [TWO, 'wren']])
      expect([id, readRow(t, id).overrideTtsVoices]).toEqual([id, { qwen: { name: 'qwen-n' } }]);
  });

  it('a Save after a design that moved her and her follower to a new file', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    writePt('qwen-n', 'NEW-VOICE');
    const moved = { voiceUuid: 'n', overrideTtsVoices: { qwen: { name: 'qwen-w' } } };
    writeBook(ONE, [bob(on('b'))]);
    writeBook(TWO, [wren({ ...moved, ...follows(ONE, 'bob') })]);
    writeBook(THREE, [person('later', 'Elder Sister')({ ...moved, ...follows(TWO, 'wren'), voiceId: 'bob' })]);
    const bobsBook = bytes(ONE);
    await save(TWO, 'wren', { voiceUuid: 'w' }, 'qwen-n');
    expect(readRow(THREE, 'later').overrideTtsVoices).toEqual({ qwen: { name: 'qwen-n' } });
    expect(bytes(ONE)).toBe(bobsBook);
  });

  it('not linked: a design also replaces the other voice the same Wren has in a later book, as before', async () => {
    writePt('qwen-w', 'WREN-VOICE');
    writeBook(ONE, [wren(on('w'))]);
    writeBook(TWO, [wren(onLibrary('lib-1'))]);
    await design(ONE, 'wren');
    expect([played(ONE, 'wren'), played(TWO, 'wren')]).toEqual([NEW, NEW]);
  });

  /* A lent My voice is never overwritten: the design gives her a new file, and those who played
     the same My voice go with her. */
  it.each(['design', 'Keep and Save'])('a voice designed over a lent My voice: %s', async (way) => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, [bob(onLibrary('lib-1'))]);
    writeBook(TWO, [wren({ ...onLibrary('lib-1'), ...follows(ONE, 'bob') })]);
    if (way === 'design') await design(TWO, 'wren');
    else await save(TWO, 'wren', { libraryUuid: 'lib-1' }, (await keep(TWO, 'wren')).voiceId);
    expect(played(TWO, 'wren')).toBe(NEW);
    expect(played(ONE, 'bob')).toBe(NEW);
    expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
  });
});

describe('a linked character with a voice of her own', () => {
  /* Bob in One, Wren in Two linked to him, Mara in Three linked to him too. */
  const start = (bobs: Row, maras: Row = {}) => {
    writePt('qwen-w', 'WREN-VOICE');
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(bobs)]);
    writeBook(TWO, [wren(on('w', follows(ONE, 'bob')))]);
    writeBook(THREE, [mara({ ...follows(ONE, 'bob'), ...maras })]);
  };
  const ways: Array<[string, () => Promise<unknown>]> = [
    ['design', () => design(TWO, 'wren')],
    ['Keep and Save', async () => save(TWO, 'wren', { voiceUuid: 'w' }, (await keep(TWO, 'wren')).voiceId)],
    ['Save alone', () => save(TWO, 'wren', { voiceUuid: 'w' })],
  ];
  const states: Array<[string, () => void]> = [
    ['he has a designed voice', () => start(on('b'))],
    ['he has a voice stored without a uuid', () => start({ overrideTtsVoices: { qwen: { name: 'qwen-bob' } } })],
    ['he has a My voice', () => start(onLibrary('lib-1'))],
    ['he has no voice', () => start({})],
    ['his follower has a My voice', () => start(on('b'), onLibrary('lib-1'))],
  ];
  it.each(states.flatMap(([state, set]) => ways.map(([way, run]) => ({ state, set, way, run }))))(
    '$way leaves the one she is linked to and his follower alone: $state',
    async ({ set, run, way }) => {
      await libraryEntry();
      writePt('qwen-lib-1', 'LIBRARY-VOICE');
      set();
      const before = world();
      await run();
      const after = world();
      expect([after.casts[ONE], after.casts[THREE]]).toEqual([before.casts[ONE], before.casts[THREE]]);
      expect([after.voices['qwen-b.pt'], after.voices['qwen-lib-1.pt']]).toEqual(['BOB-VOICE', 'LIBRARY-VOICE']);
      expect(played(TWO, 'wren')).toBe(way === 'Save alone' ? 'WREN-VOICE' : NEW);
    },
  );

  it("a voice her link lent her: another follower's My voice stays", async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writePt('qwen-b', 'BOB-VOICE');
    writeBook(ONE, [bob(on('b'))]);
    writeBook(TWO, [wren(on('b', follows(ONE, 'bob')))]);
    writeBook(THREE, [mara({ ...onLibrary('lib-1'), ...follows(ONE, 'bob') })]);
    const maras = bytes(THREE);
    await design(TWO, 'wren');
    expect([played(ONE, 'bob'), played(TWO, 'wren')]).toEqual([NEW, NEW]);
    expect(bytes(THREE)).toBe(maras);
  });

  /* Her row can still hold the uuid of the voice she had before the My voice. */
  it.each([
    ['stored without a uuid', {}, { overrideTtsVoices: { qwen: { name: 'qwen-bob' } } }],
    ['the one she once had from him', { voiceUuid: 'b' }, on('b')],
  ])('a Save of her My voice leaves his voice alone, and a character who plays it through a link: %s', async (_label, uuid, bobs) => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, [bob(bobs)]);
    writeBook(TWO, [wren({ ...onLibrary('lib-1'), ...uuid, ...follows(ONE, 'bob') })]);
    writeBook(THREE, [mara(follows(ONE, 'bob'))]);
    const before = world().casts;
    await save(TWO, 'wren', { ...uuid, libraryUuid: 'lib-1' });
    expect([bytes(ONE), bytes(THREE)]).toEqual([before[ONE], before[THREE]]);
  });

  it.each([
    ['her own follower', person('later', 'Elder Sister'), () => ({ ...follows(TWO, 'wren'), voiceId: 'bob' })],
    ['the same Wren in another book', wren, () => ({ voiceId: 'bob' })],
  ])('%s has no voice: the design reaches it', async (_label, who, link) => {
    start({});
    const other = who(link());
    writeBook(THREE, [other, mara({ voiceId: 'bob' })]);
    const bobsBook = bytes(ONE);
    await design(TWO, 'wren');
    expect(bytes(ONE)).toBe(bobsBook);
    expect(readRow(THREE, other.id).overrideTtsVoices).toEqual({ qwen: { name: 'qwen-w' } });
    expect(played(THREE, other.id)).toBe(NEW);
    expect(readRow(THREE, 'mara')).toEqual(mara({ voiceId: 'bob' }));
  });

  it('the same Wren who plays the voice of Bob through her link keeps it', async () => {
    start(on('b'));
    writeBook(THREE, [wren(follows(ONE, 'bob'))]);
    const before = world().casts;
    await design(TWO, 'wren');
    expect([bytes(ONE), bytes(THREE)]).toEqual([before[ONE], before[THREE]]);
  });
});

/* The drawer names the voice the others are still on, also when it was closed since
   (profile-drawer.test.tsx, "the voice the series is still on"). */
describe('a Save that finishes what an earlier one did not', () => {
  const faults: Array<[string, () => unknown, number]> = [
    [
      "another author's folder that cannot be listed",
      () => mkdirSync((failing.list = join(root, 'books', 'Zora Hale')), { recursive: true }),
      409,
    ],
    ['a book that cannot be read', () => writeFileSync(file(ONE), '{ broken'), 500],
    ['a write that stops halfway', () => (failing.write = file(THREE)), 500],
  ];
  const repair = (books: Record<string, string>) => {
    Object.assign(failing, { list: '', write: '' });
    if (bytes(ONE) === '{ broken') writeFileSync(file(ONE), books[ONE]);
  };
  /** Save writes the open book's own row whatever the series write answers. */
  const ownRow = (voice: Row) => {
    const { characters } = JSON.parse(bytes(TWO)) as { characters: Row[] };
    writeFileSync(file(TWO), JSON.stringify({ characters: characters.map((c) => ({ ...c, ...voice })) }));
  };

  it.each(
    faults.flatMap(([fault, set, status]) =>
      ['each row has the slot', 'the voice comes through the link'].map((slots) => ({ fault, set, status, slots })),
    ),
  )('Keep over a My voice three linked characters share: $fault, $slots', async ({ set, status, slots }) => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    const theirs = slots === 'each row has the slot' ? onLibrary('lib-1') : {};
    writeBook(ONE, [bob(onLibrary('lib-1')), person('zed', 'Zed')({ voiceId: 'bob' })]);
    writeBook(TWO, [wren({ ...theirs, ...follows(ONE, 'bob') })]);
    writeBook(THREE, [mara({ ...theirs, ...follows(ONE, 'bob') })]);
    const zed = readRow(ONE, 'zed');
    const kept = await keep(TWO, 'wren');
    const { casts } = world();
    set();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const answer = await save(TWO, 'wren', { libraryUuid: 'lib-1' }, kept.voiceId, status);
    quiet.mockRestore();
    if (status === 409) expect(answer.code).toBe('scan_blind');
    repair(casts);
    expect(readRow(THREE, 'mara')).toEqual(JSON.parse(casts[THREE]).characters[0]);
    ownRow({ voiceUuid: kept.voiceUuid, overrideTtsVoices: { qwen: { name: kept.voiceId } } });

    await save(TWO, 'wren', { libraryUuid: 'lib-1' });
    expect([played(ONE, 'bob'), played(TWO, 'wren'), played(THREE, 'mara')]).toEqual([NEW, NEW, NEW]);
    expect([readRow(ONE, 'bob'), readRow(THREE, 'mara')].map((r) => r.overrideTtsVoices.qwen.name)).toEqual([kept.voiceId, kept.voiceId]);
    expect(readRow(ONE, 'zed')).toEqual(zed);
    expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
  });

  it.each([['the drawer was closed', undefined, 0], ...faults])(
    'a My voice assigned to a linked character: %s',
    async (_label, set, status) => {
      await libraryEntry();
      writePt('qwen-lib-1', 'LIBRARY-VOICE');
      writePt('qwen-b', 'BOB-VOICE');
      for (const [source, before, bobs] of [
        [bob(on('b')), { voiceUuid: 'b' }, 'BOB-VOICE'],
        [bob(), null, 'LIBRARY-VOICE'],
      ] as const) {
        writeBook(ONE, [source]);
        writeBook(TWO, [wren(follows(ONE, 'bob'))]);
        writeBook(THREE, [wren(follows(ONE, 'bob'))]);
        await assign(TWO, 'wren');
        if (set) {
          const { casts } = world();
          set();
          const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
          await save(TWO, 'wren', before, undefined, status);
          quiet.mockRestore();
          repair(casts);
        }
        await save(TWO, 'wren', before);
        expect([played(ONE, 'bob'), played(TWO, 'wren'), played(THREE, 'wren')]).toEqual([bobs, 'LIBRARY-VOICE', 'LIBRARY-VOICE']);
      }
    },
  );
});

/* #6886 -- what the drawer sends after a Keep over a My voice (profile-drawer.test.tsx, "a voice
   chosen with Keep"): its cast save. A clone gives way in the Keep itself. */
describe('Keep over a My voice', () => {
  /** The autosave: the rows as the page got them, with one changed. */
  async function castSave(t: string, id: string, kept: { voiceId: string; voiceUuid?: string }) {
    const read = await request(app).get(`/api/books/${bookId(t)}/state`);
    const characters = (read.body.cast.characters as Row[]).map((c) => {
      if (c.id !== id) return c;
      const borrowedVoice = c.borrowedVoice && { ...c.borrowedVoice, overrideTtsVoices: {} };
      return { ...c, borrowedVoice, voiceUuid: kept.voiceUuid ?? c.voiceUuid, overrideTtsVoices: { ...c.overrideTtsVoices, qwen: { name: kept.voiceId } } };
    });
    return request(app).put(`/api/books/${bookId(t)}/state`).send({ slice: 'cast', patch: { characters } });
  }
  const shown = async (t: string, id: string) => {
    const read = await request(app).get(`/api/books/${bookId(t)}/state`);
    return (read.body.cast.characters as Row[]).find((c) => c.id === id)!.overrideTtsVoices.qwen;
  };
  const start = async (provenance: 'designed' | 'cloned', wrens: Row) => {
    await libraryEntry(provenance);
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, [bob(onLibrary('lib-1'))]);
    writeBook(TWO, [wren(wrens)]);
  };
  const cases = [
    ['her own', () => onLibrary('lib-1')],
    ['her own, linked', () => ({ ...onLibrary('lib-1'), ...follows(ONE, 'bob') })],
    ['lent by the link', () => follows(ONE, 'bob')],
  ] as const;

  it.each(cases)('counts without a Save: %s', async (_label, row) => {
    await start('designed', row());
    const kept = await keep(TWO, 'wren');
    expect((await castSave(TWO, 'wren', kept)).status).toBe(200);
    expect(played(TWO, 'wren')).toBe(NEW);
    expect(await shown(TWO, 'wren')).toEqual({ name: kept.voiceId });
    expect(played(ONE, 'bob')).toBe('LIBRARY-VOICE');
    expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
  });

  it.each(cases.slice(1))('a Save after it still reaches the others: %s', async (_label, row) => {
    await start('designed', row());
    const kept = await keep(TWO, 'wren');
    await castSave(TWO, 'wren', kept);
    await save(TWO, 'wren', { libraryUuid: 'lib-1' }, kept.voiceId);
    expect((await castSave(TWO, 'wren', kept)).status).toBe(200);
    expect([played(ONE, 'bob'), played(TWO, 'wren')]).toEqual([NEW, NEW]);
  });

  describe('a clone of her own', () => {
    const clone = (engine: string | undefined = 'qwen', extra: Row = {}): Row => ({
      ttsEngine: engine,
      overrideTtsVoices: {
        qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' },
        coqui: { name: 'xtts-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' },
      },
      ...extra,
    });
    const page = async (t: string) =>
      (await request(app).get(`/api/books/${bookId(t)}/state`)).body.cast.characters as Row[];
    const autosave = (t: string, characters: Row[]) =>
      request(app).put(`/api/books/${bookId(t)}/state`).send({ slice: 'cast', patch: { characters } });

    it('gives way in the Keep, and the saves after it work', async () => {
      await start('cloned', clone());
      const before = await page(TWO);
      const kept = await keep(TWO, 'wren', 'lib-1');
      const row = { ttsEngine: 'qwen', voiceUuid: kept.voiceUuid, overrideTtsVoices: { qwen: { name: kept.voiceId } } };
      expect(readRow(TWO, 'wren')).toMatchObject(row);
      expect(readRow(TWO, 'wren').overrideTtsVoices).toEqual(row.overrideTtsVoices);
      expect(kept.castVoices.find((c) => c.id === 'wren')).toMatchObject(row);
      expect(played(TWO, 'wren')).toBe(NEW);

      /* A second tab still shows the clone: its save is refused, as before. */
      expect((await autosave(TWO, before)).status).toBe(409);
      expect((await autosave(TWO, await page(TWO))).status).toBe(200);
      await save(TWO, 'wren', { libraryUuid: 'lib-1' });
      expect(readRow(TWO, 'wren').overrideTtsVoices).toEqual(row.overrideTtsVoices);
      expect(played(TWO, 'wren')).toBe(NEW);
      expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
      expect((await request(app).get('/api/voice-library')).body.voices.map((v: Row) => v.voiceUuid)).toContain('lib-1');
    });

    /* Without the Coqui slot she would fall to a ready-made voice there. */
    it.each([
      ['coqui', 'qwen'],
      [undefined, 'qwen'],
      ['kokoro', 'kokoro'],
    ])('on engine %s: she is on %s afterwards', async (engine, after) => {
      await start('cloned', { ...clone(), ttsEngine: engine });
      const kept = await keep(TWO, 'wren', 'lib-1');
      expect(readRow(TWO, 'wren')).toMatchObject({ ttsEngine: after, overrideTtsVoices: { qwen: { name: kept.voiceId } } });
      expect(readRow(TWO, 'wren').overrideTtsVoices.coqui).toBeUndefined();
    });

    it('another voice of hers on Coqui stays', async () => {
      const coqui = { name: 'xtts-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' };
      const own = clone();
      await start('cloned', { ...own, ttsEngine: 'coqui', overrideTtsVoices: { ...own.overrideTtsVoices, coqui } });
      const kept = await keep(TWO, 'wren', 'lib-1');
      expect(readRow(TWO, 'wren')).toMatchObject({ ttsEngine: 'coqui', overrideTtsVoices: { qwen: { name: kept.voiceId }, coqui } });
    });

    it.each([
      ['the page shows no clone', clone(), undefined],
      ['the page shows another one', clone(), 'lib-9'],
      ['it was taken off meanwhile', {}, 'lib-1'],
      ['a designed voice took its place meanwhile', on('u-old'), 'lib-1'],
    ])('is refused before anything is written when %s', async (_label, row, named) => {
      await start('cloned', row);
      writePt('qwen-u-old', 'OLD-DESIGN');
      const staged = await preview(TWO, 'wren');
      const before = world();
      const kept = await promote(TWO, 'wren', staged, named);
      expect(kept.status).toBe(409);
      expect(kept.body.error).toMatch(/"Wren" was changed elsewhere.*Reload/);
      expect(world()).toEqual(before);
    });

    it('is refused when the row changes while the Keep waits for the book', async () => {
      await start('cloned', clone('qwen', { voiceUuid: 'u-old' }));
      writePt('qwen-u-old', 'OLD-DESIGN');
      const staged = await preview(TWO, 'wren');
      const { withBookOp } = await import('../workspace/book-op-lock.js');
      let kept!: Promise<{ status: number }>;
      let before!: ReturnType<typeof world>;
      await withBookOp(bookId(TWO), async () => {
        kept = promote(TWO, 'wren', staged, 'lib-1').then((res) => res);
        /* Long enough to get past the first look at the row; the write waits for the book. */
        await new Promise((done) => setTimeout(done, 1500));
        const qwen = { name: 'qwen-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' };
        writeFileSync(file(TWO), JSON.stringify({ characters: [{ ...readRow(TWO, 'wren'), overrideTtsVoices: { qwen } }] }));
        before = world();
      });
      expect((await kept).status).toBe(409);
      expect(world()).toEqual(before);
    });

    it.each([
      ['an older design', { voiceUuid: 'u-old' }],
      ['no voice id of her own yet', {}],
    ])('in an unconfirmed book a refused Keep changes nothing on her row: %s', async (_label, extra) => {
      await start('cloned', clone('qwen', extra));
      writeBook(TWO, [wren(clone('qwen', extra))], { castConfirmed: false });
      writePt('qwen-u-old', 'OLD-DESIGN');
      const staged = await preview(TWO, 'wren');
      const before = world();
      expect((await promote(TWO, 'wren', staged)).status).toBe(409);
      expect(world()).toEqual(before);
      expect((await promote(TWO, 'wren', staged, 'lib-1')).status).toBe(200);
      expect(played(TWO, 'wren')).toBe(NEW);
      expect(readRow(TWO, 'wren').overrideTtsVoices.qwen).toEqual({ name: `qwen-${readRow(TWO, 'wren').voiceUuid}` });
    });

    it.each([
      ['no older design', {}],
      ['an older design', { voiceUuid: 'u-old' }],
    ])('keeps playing when the cast cannot be written, and the next Keep works: %s', async (_label, extra) => {
      await start('cloned', clone('qwen', extra));
      if ('voiceUuid' in extra) writePt('qwen-u-old', 'OLD-DESIGN');
      const staged = await preview(TWO, 'wren');
      const cast = bytes(TWO);
      failing.write = file(TWO);
      const kept = await promote(TWO, 'wren', staged, 'lib-1');
      failing.write = '';
      expect(kept.status).toBe(500);
      expect(kept.body.error).toMatch(/could not be saved/);
      expect(JSON.stringify(kept.body)).not.toContain('disk full');
      expect(bytes(TWO)).toBe(cast);
      expect(played(TWO, 'wren')).toBe('LIBRARY-VOICE');
      expect((await promote(TWO, 'wren', staged, 'lib-1')).status).toBe(200);
      expect(played(TWO, 'wren')).toBe(NEW);
    });

    /* The Keep gives her a voice id of her own first, so the page holds the preview's old id. */
    describe.each([
      ['with the json of the design', true],
      ['without it', false],
    ])('the next Keep works after a failed write that moved the preview, %s', (_json, json) => {
      it.each([
        ['an unconfirmed book', { castConfirmed: false }, () => ({ voiceUuid: 'u-old' })],
        /* Unconfirmed: in a confirmed book a Keep separates nothing, so the preview stays. */
        ["Don't reuse", { castConfirmed: false }, () => ({ voiceUuid: 'u-old', declinedVoiceFrom: [bookId(ONE)] })],
        ['an old borrowed link', {}, () => ({ voiceId: 'bob', voiceUuid: 'u-old', matchedFrom: { bookTitle: ONE } })],
      ])('%s', async (_label, state, extra) => {
        await start('cloned', {});
        writeBook(ONE, [bob(on('u-old'))]);
        writeBook(TWO, [wren(clone('qwen', extra()))], state);
        writePt('qwen-u-old', 'OLD-DESIGN');
        const staged = await preview(TWO, 'wren');
        if (json) writeFileSync(ptPath(staged).replace(/\.pt$/, '.json'), JSON.stringify({ voiceId: staged, instruct: 'a dark voice' }));
        failing.keep = file(TWO);
        const kept = await promote(TWO, 'wren', staged, 'lib-1');
        failing.keep = '';
        expect(kept.status, JSON.stringify(kept.body)).toBe(500);
        expect(played(TWO, 'wren')).toBe('LIBRARY-VOICE');
        expect(existsSync(ptPath(staged)), 'the preview moved').toBe(false);
        const again = await promote(TWO, 'wren', staged, 'lib-1');
        expect(again.status, JSON.stringify(again.body)).toBe(200);
        expect(played(TWO, 'wren')).toBe(NEW);
      });
    });

    it("a row that carries the clone's id as its own uuid: the file of the clone is not written", async () => {
      await start('cloned', clone('qwen', { voiceUuid: 'lib-1' }));
      await keep(TWO, 'wren', 'lib-1');
      expect(played(TWO, 'wren')).toBe(NEW);
      expect(readRow(TWO, 'wren').voiceUuid).not.toBe('lib-1');
      expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
    });

    it('others on the clone keep it, and the Save of the series is refused for them', async () => {
      await start('cloned', clone());
      writeBook(TWO, [wren(clone()), mara(clone())]);
      writeBook(THREE, [wren(clone())]);
      const others = [readRow(TWO, 'mara'), bytes(THREE)];
      const kept = await keep(TWO, 'wren', 'lib-1');
      await save(TWO, 'wren', { libraryUuid: 'lib-1' }, kept.voiceId, 409);
      expect([readRow(TWO, 'mara'), bytes(THREE)]).toEqual(others);
      expect(played(TWO, 'wren')).toBe(NEW);
    });

    it('a linked row still on the design she had before the clone keeps that, also after the Save (#6597)', async () => {
      await start('cloned', {});
      writePt('qwen-u-old', 'OLD-DESIGN');
      writeBook(TWO, [wren(clone('qwen', { voiceUuid: 'u-old' }))]);
      writeBook(THREE, [wren({ ...on('u-old'), ...follows(TWO, 'wren') })]);
      const kept = await keep(TWO, 'wren', 'lib-1');
      expect([played(TWO, 'wren'), played(THREE, 'wren')]).toEqual([NEW, 'OLD-DESIGN']);
      await save(TWO, 'wren', { voiceUuid: 'u-old', libraryUuid: 'lib-1' }, kept.voiceId);
      expect([played(TWO, 'wren'), played(THREE, 'wren')]).toEqual([NEW, 'OLD-DESIGN']);
    });
  });
});

describe('the edges of the write', () => {
  it('two characters on one file with no link and no name in common: only the one is written', async () => {
    writePt('qwen-c', 'CHOIR-VOICE');
    const choir = on('c', { voiceId: 'choir', ttsEngine: 'kokoro' });
    writeBook(ONE, [bob(choir)]);
    writeBook(TWO, [wren(choir), mara(choir)]);
    const bobsBook = bytes(ONE);
    await save(TWO, 'wren', { voiceUuid: 'c' });
    expect(readRow(TWO, 'wren').ttsEngine).toBe('qwen');
    expect(readRow(TWO, 'mara')).toEqual(mara(choir));
    expect(bytes(ONE)).toBe(bobsBook);
  });

  it('an unconfirmed book of the series is not written, and one writes only itself', async () => {
    writeBook(ONE, [wren({ ttsEngine: 'kokoro' })], { castConfirmed: false });
    writeBook(TWO, [wren()]);
    const unconfirmed = bytes(ONE);
    await design(TWO, 'wren');
    expect(bytes(ONE)).toBe(unconfirmed);
    const confirmed = bytes(TWO);
    await design(ONE, 'wren');
    expect(bytes(TWO)).toBe(confirmed);
    expect(readRow(ONE, 'wren').ttsEngine).toBe('qwen');
  });

  it('in an unconfirmed book a stranger on the voice id is left alone', async () => {
    writeBook(TWO, [bob(), wren({ voiceId: 'bob' })], { castConfirmed: false });
    await design(TWO, 'bob');
    expect(readRow(TWO, 'wren')).toEqual(wren({ voiceId: 'bob' }));
  });

  it('in an unconfirmed book a clone on a stranger does not stop the Save, and an unchanged book is not rewritten', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    const cloned = on('w', {
      voiceId: 'choir',
      ttsEngine: 'coqui',
      overrideTtsVoices: { qwen: { name: 'qwen-w' }, coqui: { name: 'c', libraryUuid: 'clone-1', provenance: 'cloned' } },
    });
    writeBook(TWO, [bob(on('b', { voiceId: 'choir' })), wren(cloned)], { castConfirmed: false });
    const before = world();
    await save(TWO, 'bob', { voiceUuid: 'b' });
    expect(world()).toEqual(before);
  });

  /* Finding 5: `mintBookVoiceUuid` gives its uuid to the same person only. */
  it('a confirmed standalone: Wren keeps her file when Mara, on the same voice id, is designed', async () => {
    const alone = { isStandalone: true };
    writeBook(ONE, [wren({ voiceId: 'bob' })], alone);
    writeBook(TWO, [wren({ voiceId: 'bob' }), mara({ voiceId: 'bob' })], alone);
    const other = bytes(ONE);
    await design(TWO, 'wren');
    expect(readRow(TWO, 'mara')).toEqual(mara({ voiceId: 'bob' }));
    const wrens = `qwen-${readRow(TWO, 'wren').voiceUuid}`;
    writePt(wrens, 'WREN-VOICE');
    await design(TWO, 'mara');
    expect(readPt(wrens)).toBe('WREN-VOICE');
    expect([played(TWO, 'wren'), played(TWO, 'mara')]).toEqual(['WREN-VOICE', NEW]);
    expect(bytes(ONE)).toBe(other);
  });

  it('a book of the series that cannot be read fails the Save, and writes nothing to it', async () => {
    writePt('qwen-w', 'WREN-VOICE');
    writeBook(ONE, [wren(on('w'))]);
    writeBook(TWO, [wren(on('w'))]);
    writeFileSync(file(ONE), '{ broken');
    const res = await request(app)
      .put('/api/voices/wren/override')
      .send({ override: { engine: 'qwen', name: 'qwen-w' }, scope: 'series', bookId: bookId(TWO), characterId: 'wren' });
    expect(res.status).toBe(500);
    expect(bytes(ONE)).toBe('{ broken');
    expect(readRow(TWO, 'wren')).toEqual(wren(on('w')));
  });

  it('a request that does not say who was changed goes by voice id, as before', async () => {
    writePt('qwen-c', 'CHOIR-VOICE');
    const choir = on('c', { voiceId: 'choir', ttsEngine: 'kokoro' });
    writeBook(ONE, [bob(choir)]);
    writeBook(TWO, [wren(choir)]);
    const res = await request(app)
      .put('/api/voices/choir/override')
      .send({ override: { engine: 'qwen', name: 'qwen-c' }, scope: 'series', bookId: bookId(TWO) });
    expect(res.status).toBe(204);
    expect([readRow(ONE, 'bob').ttsEngine, readRow(TWO, 'wren').ttsEngine]).toEqual(['qwen', 'qwen']);
  });

  /* Plan 317 task 7 (#6391) decides this one. */
  it('a ready-made voice still goes by voice id', async () => {
    writeBook(ONE, [bob()]);
    writeBook(TWO, [wren({ voiceId: 'bob' })]);
    expect((await pick(ONE, 'bob', 'bob')).status).toBe(200);
    expect(readRow(TWO, 'wren').overrideTtsVoices.kokoro.name).toBe('af_heart');
  });
});

/* Plan 317 step 24b -- characters linked before the mark existed. One that has the voice of the
   character she is linked to goes along; one that has another keeps it. */
describe('old linked characters with no mark', () => {
  const kokoro = (name = 'af_heart'): Row => ({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name } } });
  const onPreset = () => kokoro();
  const onMine = () => onLibrary('lib-1');
  const SHAPES = [
    ['the same id in every book', 'bob'],
    ['ids of their own and a shared voice id', 'bobby'],
  ] as const;

  /* Bob, and a chain of two linked to him. Beside them two that play another voice. */
  async function series(voice: () => Row, id: string) {
    writePt('qwen-lib-1', 'LIB');
    writePt('qwen-lib-2', 'OTHER-LIB');
    await libraryEntry();
    const linked = (rowId: string, from: string, fromId: string, extra: Row): Row =>
      bob({ id: rowId, ...follows(from, fromId), voiceId: 'bob', ...extra });
    writeBook(ONE, [bob({ voiceId: 'bob', ...voice() })]);
    writeBook(TWO, [
      linked(id, ONE, 'bob', voice()),
      linked('preset', ONE, 'bob', kokoro('am_adam')),
      linked('mine', ONE, 'bob', onLibrary('lib-2')),
    ]);
    writeBook(THREE, [linked(id, TWO, id, voice())]);
  }
  const others = () => ['preset', 'mine'].map((id) => JSON.stringify(readRow(TWO, id)));
  const followers = (id: string) => [[TWO, id], [THREE, id]] as const;

  const pickByVoiceId = async (override: Row | null) => {
    const res = await request(app)
      .put('/api/voices/bob/override')
      .send({ override, bookId: bookId(ONE), characterId: 'bob' });
    expect([200, 204], JSON.stringify(res.body)).toContain(res.status);
  };
  const castSaveOfEveryBook = async () => {
    for (const t of [ONE, TWO, THREE]) {
      const characters = JSON.parse(bytes(t)).characters;
      const res = await request(app)
        .put(`/api/books/${bookId(t)}/state`)
        .send({ slice: 'cast', patch: { characters } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
  };

  it.each(SHAPES)('a pick on the first book reaches all on one ready-made voice: %s', async (_name, id) => {
    await series(onPreset, id);
    const before = others();

    await pickByVoiceId({ engine: 'kokoro', name: 'bm_george' });

    for (const [t, rowId] of [[ONE, 'bob'], ...followers(id)]) {
      expect(readRow(t, rowId).overrideTtsVoices.kokoro.name).toBe('bm_george');
    }
    expect(others()).toEqual(before);
  });

  it.each(SHAPES)('the same after a cast save of every book: %s', async (_name, id) => {
    await series(() => ({ ...kokoro(), ttsEngine: undefined, voiceStyle: undefined }), id);
    await castSaveOfEveryBook();

    await pickByVoiceId({ engine: 'kokoro', name: 'bm_george' });

    for (const [t, rowId] of followers(id)) {
      expect(readRow(t, rowId).overrideTtsVoices.kokoro.name).toBe('bm_george');
    }
    expect(readRow(TWO, 'preset').overrideTtsVoices.kokoro.name).toBe('am_adam');
  });

  it.each(SHAPES)('an Auto on the first book reaches them: %s', async (_name, id) => {
    await series(onPreset, id);
    const before = others();

    await pickByVoiceId(null);

    for (const [t, rowId] of followers(id)) expect(readRow(t, rowId).overrideTtsVoices?.kokoro).toBeUndefined();
    expect(others()).toEqual(before);
  });

  const SOUNDS = [
    ['one ready-made voice', onPreset, { voiceUuid: undefined } as Row | null],
    ['one My voice', onMine, { libraryUuid: 'lib-1' } as Row | null],
  ] as const;

  describe.each(SOUNDS)('all on %s', (_sound, voice, voiceBefore) => {
    const before_ = voiceBefore?.libraryUuid ? voiceBefore : null;
    const check = (id: string, before: string[]) => {
      for (const [t, rowId] of [[ONE, 'bob'], ...followers(id)]) {
        expect(readRow(t, rowId).ttsEngine, `${t}/${rowId}`).toBe('qwen');
        expect(played(t, rowId), `${t}/${rowId}`).toBe(NEW);
      }
      expect(others()).toEqual(before);
    };

    it.each(SHAPES)('a design and its Save reach all: %s', async (_name, id) => {
      await series(voice, id);
      const before = others();

      await design(ONE, 'bob');
      await save(ONE, 'bob', before_);

      check(id, before);
    });

    it.each(SHAPES)('Keep and Save reach all: %s', async (_name, id) => {
      await series(voice, id);
      const before = others();

      const { voiceId } = await keep(ONE, 'bob');
      await save(ONE, 'bob', before_, voiceId);

      check(id, before);
    });
  });

  it('a middle one on another voice stays, and the one who plays the same as she does stays with her', async () => {
    writeBook(ONE, [bob({ voiceId: 'bob', ...kokoro() })]);
    writeBook(TWO, [bob({ ...follows(ONE, 'bob'), ...kokoro('am_adam') })]);
    writeBook(THREE, [bob({ ...follows(TWO, 'bob'), ...kokoro('am_adam') })]);
    const before = [bytes(TWO), bytes(THREE)];

    await pickByVoiceId({ engine: 'kokoro', name: 'bm_george' });

    expect([bytes(TWO), bytes(THREE)]).toEqual(before);
    expect(readRow(ONE, 'bob').overrideTtsVoices.kokoro.name).toBe('bm_george');
  });

  const FIRST_DESIGNS = ['single design', 'full-cast job', 'Keep'] as const;
  it.each(FIRST_DESIGNS)('a first design gives nothing to one on another ready-made voice: %s', async (path) => {
    writeBook(ONE, [bob(kokoro())]);
    writeBook(TWO, [bob({ ...follows(ONE, 'bob'), ...kokoro('am_adam') })]);

    if (path === 'Keep') {
      const { voiceId } = await keep(ONE, 'bob');
      await save(ONE, 'bob', null, voiceId);
    } else {
      await design(ONE, 'bob', path);
      await save(ONE, 'bob', null);
    }

    const hers = readRow(TWO, 'bob');
    expect(hers.voiceUuid).toBeUndefined();
    expect(hers.overrideTtsVoices).toEqual(kokoro('am_adam').overrideTtsVoices);

    const his = [bytes(ONE), readPt(`qwen-${readRow(ONE, 'bob').voiceUuid}`)];
    const uuid = readRow(ONE, 'bob').voiceUuid;
    await design(TWO, 'bob');
    expect([bytes(ONE), readPt(`qwen-${uuid}`)]).toEqual(his);
    expect(readRow(TWO, 'bob').voiceUuid).not.toBe(uuid);
  });

  it('a design on one who plays a ready-made voice over his designed one leaves him alone', async () => {
    writePt('qwen-b', 'BOB-VOICE');
    const both = { kokoro: { name: 'af_heart' }, qwen: { name: 'qwen-b' } };
    writeBook(ONE, [bob(on('b', { ttsEngine: 'kokoro', overrideTtsVoices: both }))]);
    writeBook(TWO, [
      bob({
        ...follows(ONE, 'bob'),
        ...on('b', { ttsEngine: 'kokoro', overrideTtsVoices: { ...both, kokoro: { name: 'am_adam' } } }),
      }),
    ]);
    const his = bytes(ONE);

    await design(TWO, 'bob');

    expect(bytes(ONE)).toBe(his);
    expect(readPt('qwen-b')).toBe('BOB-VOICE');
    expect(played(TWO, 'bob')).toBe(NEW);
  });
});
