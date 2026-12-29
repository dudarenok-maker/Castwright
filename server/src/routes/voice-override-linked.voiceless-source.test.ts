/* #6604 -- a series write from a book where the character has no voice takes the voice the same
   person has in another book, proved from the rows on disk and never a clone. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { revoiceStates } from '../test-utils/revoice-states.js';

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

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const ONE = 'Book One';
const TWO = 'Book Two';
const THREE = 'Book Three';

type Row = Record<string, any>;

let workspaceRoot: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;
let writeEntry: (e: any) => Promise<unknown>;
const fetchMock = vi.fn();

const bookDir = (t: string, series = SERIES) => join(workspaceRoot, 'books', AUTHOR, series, t);
const bookId = (t: string, series = SERIES) => makeBookId(AUTHOR, series, t);
const castPath = (t: string, series = SERIES) => join(bookDir(t, series), '.audiobook', 'cast.json');
const readRows = (t: string, series = SERIES): Row[] => JSON.parse(readFileSync(castPath(t, series), 'utf8')).characters;
const readRow = (t: string, id = 'wren'): Row => readRows(t).find((c) => c.id === id)!;
const readPt = (name: string) => readFileSync(qwenVoicePtPath(name), 'utf8');
const voiceFiles = () => readdirSync(dirname(qwenVoicePtPath('x'))).sort();

function writeBook(t: string, position: number, rows: Row[], series = SERIES) {
  mkdirSync(join(bookDir(t, series), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t, series), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: bookId(t, series),
      manuscriptId: `m_${position}`,
      title: t,
      author: AUTHOR,
      series,
      seriesPosition: position,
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
  writeFileSync(join(bookDir(t, series), 'manuscript.txt'), 'placeholder');
  writeFileSync(castPath(t, series), JSON.stringify({ characters: rows }));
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

const designed = (uuid: string, extra: Row = {}, id = 'wren'): Row =>
  row(id, {
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
    ...extra,
  });

const mySlot = (provenance = 'designed') => ({
  name: 'qwen-lib-1',
  libraryUuid: 'lib-1',
  provenance,
});

const libraryEntry = (extra: Row = {}) =>
  writeEntry({
    voiceUuid: 'lib-1',
    name: 'Library Voice',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  });

const revoice = (name: string, from = ONE) =>
  request(app)
    .post(`/api/books/${bookId(from)}/cast/wren/voice-override-linked`)
    .send({ override: { engine: 'qwen', name } });

const designInBookOne = () =>
  request(app)
    .post(`/api/books/${bookId(ONE)}/cast/wren/design-voice`)
    .send({ modelKey: 'qwen3-tts-0.6b', sampleVoiceId: 'wren' });

const refusal =
  '"Wren" was not changed: the chosen voice cannot be used for this character here. Design a voice for the character and try once more.';

/** Book One's write was refused, and neither its row nor any voice file changed. */
async function expectRefused(name: string) {
  const before = { one: readRows(ONE), files: voiceFiles() };
  const res = await revoice(name);
  expect(res.body.failed.find((f: Row) => f.bookId === bookId(ONE))?.error).toContain(refusal);
  expect(res.body.updated.filter((u: Row) => u.bookId === bookId(ONE))).toEqual([]);
  expect(readRows(ONE)).toEqual(before.one);
  expect(voiceFiles()).toEqual(before.files);
  return res;
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-voiceless-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = join(workspaceRoot, 'samples');
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', voiceOverrideLinkedRouter);
  app.use('/api/books', qwenVoiceRouter);
});

beforeEach(() => {
  for (const dir of ['books', 'voices']) {
    rmSync(join(workspaceRoot, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
    arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
    json: async () => ({}),
  });
  writePt('qwen-two-uuid', 'TWO-VOICE');
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

const emotionSlot = {
  overrideTtsVoices: {
    qwen: { name: 'qwen-two-uuid', variants: { angry: { name: 'qwen-two-uuid__angry' } } },
  },
};

describe('a series write from a book where the character has no voice (#6604)', () => {
  it('1: gives both books the voice of the other book, adding no file', async () => {
    writePt('qwen-two-uuid__angry', 'TWO-ANGRY');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [designed('two-uuid', emotionSlot)]);
    const files = voiceFiles();

    const res = await revoice('qwen-two-uuid');

    expect(res.status).toBe(200);
    for (const t of [ONE, TWO]) {
      expect(readRow(t).voiceUuid).toBe('two-uuid');
      expect(readRow(t).overrideTtsVoices.qwen.name).toBe('qwen-two-uuid');
      expect(readRow(t).ttsEngine).toBe('qwen');
    }
    expect(res.body.updated.map((u: Row) => u.saved.voiceUuid)).toEqual(['two-uuid', 'two-uuid']);
    expect(readRow(TWO).overrideTtsVoices.qwen.variants).toEqual(emotionSlot.overrideTtsVoices.qwen.variants);
    expect(voiceFiles()).toEqual(files);
    expect(readPt('qwen-two-uuid')).toBe('TWO-VOICE');
    expect(readPt('qwen-two-uuid__angry')).toBe('TWO-ANGRY');

    expect((await designInBookOne()).status).toBe(200);
    for (const t of [ONE, TWO]) expect(readRow(t).voiceUuid).toBe('two-uuid');
    expect(readPt('qwen-two-uuid')).not.toBe('TWO-VOICE');
  });

  it('2: moves both onto one copy when somebody outside the group plays the file', async () => {
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [designed('two-uuid'), designed('two-uuid', { name: 'Marlow' }, 'marlow')]);
    const marlow = readRow(TWO, 'marlow');

    const res = await revoice('qwen-two-uuid');

    expect(res.status).toBe(200);
    const uuid = readRow(ONE).voiceUuid;
    expect(uuid).toBeTruthy();
    expect(uuid).not.toBe('two-uuid');
    expect(readRow(TWO).voiceUuid).toBe(uuid);
    for (const t of [ONE, TWO]) expect(readRow(t).overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
    expect(readPt(`qwen-${uuid}`)).toBe('TWO-VOICE');
    expect(readRow(TWO, 'marlow')).toEqual(marlow);
    expect(readPt('qwen-two-uuid')).toBe('TWO-VOICE');
  });

  it('3: treats a source with an old uuid and no slot as voiceless', async () => {
    writeBook(ONE, 1, [row('wren', { voiceUuid: 'old-uuid' })]);
    writeBook(TWO, 2, [designed('two-uuid')]);
    const files = voiceFiles();

    const res = await revoice('qwen-two-uuid');

    expect(res.status).toBe(200);
    for (const t of [ONE, TWO]) {
      expect(readRow(t).voiceUuid).toBe('two-uuid');
      expect(readRow(t).overrideTtsVoices.qwen.name).toBe('qwen-two-uuid');
    }
    expect(voiceFiles()).toEqual(files);
  });

  it('4: copies the voice of a holder that has no uuid', async () => {
    writePt('qwen-wren-old', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [
      row('wren-b', {
        voiceId: 'wren-old',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren-old' } },
      }),
    ]);

    const res = await revoice('qwen-wren-old');

    expect(res.status).toBe(200);
    const uuid = readRow(ONE).voiceUuid;
    expect(uuid).toBeTruthy();
    expect(readRow(TWO, 'wren-b').voiceUuid).toBe(uuid);
    expect(readRow(ONE).overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
    expect(readRow(TWO, 'wren-b').overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
    expect(readPt(`qwen-${uuid}`)).toBe('OLD-VOICE');
    expect(existsSync(qwenVoicePtPath('qwen-wren-old'))).toBe(true);
  });

  it('5: hands on the whole slot of a designed My voice, never its uuid', async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot() } })]);
    writeBook(THREE, 3, [
      designed('three-uuid', {
        overrideTtsVoices: {
          qwen: { name: 'qwen-three-uuid', variants: { angry: { name: 'qwen-three-uuid__angry' } } },
        },
      }),
    ]);

    const res = await revoice('qwen-lib-1');

    expect(res.status).toBe(200);
    for (const t of [ONE, TWO, THREE]) {
      expect(readRow(t).overrideTtsVoices.qwen).toEqual(mySlot());
      expect(readRow(t).voiceUuid).not.toBe('lib-1');
    }
    expect(readRow(THREE).voiceUuid).toBe('three-uuid');
    expect(res.body.updated.map((u: Row) => u.saved.qwen)).toEqual([mySlot(), mySlot(), mySlot()]);

    expect((await designInBookOne()).status).toBe(200);
    expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
  });

  it('6: never hands on a clone named by the slot', async () => {
    writePt('qwen-lib-1', 'CLONED-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [
      row('wren', { voiceId: 'wren', ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot('cloned') } }),
    ]);
    const two = readRows(TWO);

    await expectRefused('qwen-lib-1');

    expect(readRows(TWO)).toEqual(two);
  });

  it('6: never hands on a My voices clone behind a slot that says designed', async () => {
    await libraryEntry({
      provenance: 'cloned',
      consent: {
        personName: 'Sam',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: '2026-01-01T00:00:00.000Z',
        attestedBy: 'Sam',
      },
    });
    writePt('qwen-lib-1', 'CLONED-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [
      row('wren', { voiceId: 'wren', ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot() } }),
    ]);
    const two = readRows(TWO);

    await expectRefused('qwen-lib-1');

    expect(readRows(TWO)).toEqual(two);
  });

  it.each([
    ['a stranger', () => writeBook(TWO, 2, [designed('two-uuid', { name: 'Marlow' }, 'marlow')]), SERIES, TWO],
    [
      'a row kept apart by "Don\'t reuse"',
      () => writeBook(TWO, 2, [designed('two-uuid', { declinedVoiceFrom: [bookId(ONE)] })]),
      SERIES,
      TWO,
    ],
    [
      'a row of another series',
      () => writeBook(TWO, 2, [designed('two-uuid')], 'Another Series'),
      'Another Series',
      TWO,
    ],
  ])('7: refuses a voice that only %s has', async (_who, arrange, series, title) => {
    writeBook(ONE, 1, [row('wren')]);
    arrange();
    const other = readRows(title, series);

    const res = await expectRefused('qwen-two-uuid');

    expect(res.body.updated).toEqual([]);
    expect(readRows(title, series)).toEqual(other);
  });

  it('8: takes the named voice when two books have different ones', async () => {
    writePt('qwen-three-uuid', 'THREE-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [designed('two-uuid')]);
    writeBook(THREE, 3, [designed('three-uuid')]);

    const res = await revoice('qwen-three-uuid');

    expect(res.status).toBe(200);
    for (const t of [ONE, TWO, THREE]) {
      expect(readRow(t).voiceUuid).toBe('three-uuid');
      expect(readRow(t).overrideTtsVoices.qwen.name).toBe('qwen-three-uuid');
    }
  });

  it('9: refuses another book\'s voice for a source that has its own', async () => {
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writeBook(ONE, 1, [designed('one-uuid')]);
    writeBook(TWO, 2, [designed('two-uuid')]);

    await expectRefused('qwen-two-uuid');
  });

  it('10: writes the readable books and names the one it cannot read', async () => {
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [designed('two-uuid')]);
    writeBook(THREE, 3, [row('wren')]);
    writeFileSync(castPath(THREE), '{ not json');

    const res = await revoice('qwen-two-uuid');

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual([THREE]);
    expect(res.body.failed).toEqual([]);
    /* The unread book may hold the file, so both move onto a copy of it (#6585). */
    const uuid = readRow(ONE).voiceUuid;
    expect(uuid).toBeTruthy();
    expect(uuid).not.toBe('two-uuid');
    expect(readRow(TWO).voiceUuid).toBe(uuid);
    expect(readPt(`qwen-${uuid}`)).toBe('TWO-VOICE');
  });
});

describe('a holder without a uuid, on the source\'s own key (#6604)', () => {
  const old = (key: string, extra: Row = {}) =>
    row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: key } }, ...extra });

  it.each([
    ['the same id', 'qwen-wren', {}],
    ['a shared voiceId', 'qwen-v_wren', { voiceId: 'v_wren' }],
  ])('gives both books one copy with a uuid: %s', async (_what, key, link) => {
    writePt(key, 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', link)]);
    writeBook(TWO, 2, [old(key, link)]);

    const res = await revoice(key);

    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    const uuid = readRow(ONE).voiceUuid;
    expect(uuid).toBeTruthy();
    for (const t of [ONE, TWO]) {
      expect(readRow(t).voiceUuid).toBe(uuid);
      expect(readRow(t).overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
    }
    expect(readPt(`qwen-${uuid}`)).toBe('OLD-VOICE');
  });

  it.each([
    ['only its slot', {}],
    ['its uuid too', { voiceUuid: 'one-uuid' }],
  ])('keeps the uuid of a source whose own new design it names; the other row has %s', async (_what, uuid) => {
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceUuid: 'one-uuid' })]);
    writeBook(TWO, 2, [old('qwen-one-uuid', uuid)]);

    const res = await revoice('qwen-one-uuid');

    expect(res.status).toBe(200);
    for (const t of [ONE, TWO]) {
      expect(readRow(t).voiceUuid).toBe('one-uuid');
      expect(readRow(t).overrideTtsVoices.qwen.name).toBe('qwen-one-uuid');
    }
  });

  it('still refuses it when only a character marked different plays it', async () => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [old('qwen-wren', { notLinkedTo: [{ bookId: bookId(ONE), characterId: 'wren' }] })]);
    const two = readRows(TWO);

    await expectRefused('qwen-wren');

    expect(readRows(TWO)).toEqual(two);
  });
});

/* The window's own table is in src/modals/rebaseline-modal.test.tsx, over the same states. */
describe('what the re-voice window offers, sent for real (#6604)', () => {
  const states = () => revoiceStates({ one: bookId(ONE), two: bookId(TWO) });
  const titles = { one: ONE, two: TWO };
  /* The states are made again in each test: a book id is only known once the server modules are. */
  const all = revoiceStates({ one: '1', two: '2' });
  const offering = all.filter((s) => s.rows.some((r) => r.voice)).map((s) => s.name);
  const twoPeople = all.filter((s) => !s.same && !s.reachesOther).map((s) => s.name);
  const send = (book: 'one' | 'two', id: string, name: string) =>
    request(app)
      .post(`/api/books/${bookId(titles[book])}/cast/${encodeURIComponent(id)}/voice-override-linked`)
      .send({ override: { engine: 'qwen', name } });
  const setUp = (name: string) => {
    const state = states().find((s) => s.name === name)!;
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writePt('qwen-lib-1', 'CLONED-VOICE');
    const marlow = designed('marlow-uuid', { name: 'Marlow' }, 'marlow');
    writeBook(ONE, 1, [row('wren', state.one), marlow]);
    writeBook(TWO, 2, [row('wren', state.two), marlow]);
    return { state, before: { one: readRows(ONE), two: readRows(TWO) } };
  };
  const unchanged = (book: 'one' | 'two', before: { one: Row[]; two: Row[] }) =>
    expect(readRows(titles[book])).toEqual(before[book]);

  it.each(offering)('writes the offered voice to every row the window counts, and to no other: %s', async (name) => {
    const { state, before } = setUp(name);
    const { book, voice, writes } = state.rows.find((r) => r.voice)!;

    const res = await send(book, state[book].id, voice!);

    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.updated.map((u: Row) => [u.bookId, u.characterId])).toEqual(
      writes!.map((b) => [bookId(titles[b]), state[b].id]),
    );
    for (const b of ['one', 'two'] as const) {
      if (!writes!.includes(b)) {
        unchanged(b, before);
        continue;
      }
      const now = readRow(titles[b], state[b].id);
      expect(now.overrideTtsVoices.qwen.name).toBe(voice);
      expect(now.ttsEngine).toBe('qwen');
      expect(readRow(titles[b], 'marlow')).toEqual(before[b].find((c) => c.id === 'marlow'));
    }
  });

  it.each(twoPeople)('leaves the other person alone: %s', async (name) => {
    const { state, before } = setUp(name);
    const voiceOf = (r: Row): string | undefined => r.overrideTtsVoices?.qwen?.name;

    if (voiceOf(state.two)) {
      const res = await send('one', state.one.id, voiceOf(state.two)!);
      expect(res.body.updated).toEqual([]);
      expect(res.body.failed.map((f: Row) => f.bookId)).toEqual([bookId(ONE)]);
      unchanged('one', before);
    }
    const res = await send('one', state.one.id, voiceOf(state.one) ?? 'A plain label');
    expect(res.body.updated.map((u: Row) => [u.bookId, u.characterId])).toEqual([[bookId(ONE), state.one.id]]);
    unchanged('two', before);
  });
});
