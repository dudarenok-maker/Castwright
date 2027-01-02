/* #6604 -- a series write from a book where the character has no voice takes the voice the same
   person has in another book, proved from the rows on disk and never a clone. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { approved, approveStates, languageStates, linkedToSharedWithEnglish, sharedWithEnglish, type ApproveState } from '../test-utils/language-states.js';
import { linkedSeries, revoiceStates, sharedFileStates, type RevoiceRow, type RevoiceState } from '../test-utils/revoice-states.js';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const { writesStagedPt } = await import('../test-utils/staged-sidecar-fetch.js');
  return {
    ...actual,
    fetch: writesStagedPt((...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args)),
  };
});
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

/* #6897 -- run once at the design's own "is her uuid a My voices one" question: after its group
   step has read the row, before readRowForDesign reads it. It waits for the group step's own such
   question (leavesItsKey), so that a rename there fails the test rather than moving the hook. */
const atEntryCheck = vi.hoisted(() => ({ run: null as null | (() => Promise<void>), grouped: false }));
vi.mock('../workspace/voice-library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-library.js')>();
  const isLibraryVoiceUuidOnRecheck: typeof actual.isLibraryVoiceUuidOnRecheck = async (uuid) => {
    const stack = new Error().stack ?? '';
    if (atEntryCheck.run && /leavesItsKey/.test(stack)) atEntryCheck.grouped = true;
    else if (atEntryCheck.run && atEntryCheck.grouped && !/readRowForDesign|at read /.test(stack)) {
      const run = atEntryCheck.run;
      atEntryCheck.run = null;
      atEntryCheck.grouped = false;
      await run();
    }
    return actual.isLibraryVoiceUuidOnRecheck(uuid);
  };
  return { ...actual, isLibraryVoiceUuidOnRecheck };
});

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
let removeEntryDir: (uuid: string) => Promise<void>;
let entryDir: (uuid: string) => string;
let applyToBook: typeof import('./voice-override-linked.js').applyToBook;
let castAsRendered: typeof import('../tts/cast-as-rendered.js').castAsRendered;
let pickVoiceForEngine: typeof import('../tts/voice-mapping.js').pickVoiceForEngine;
let previewVoiceIdFor: typeof import('../tts/preview-voice-id.js').previewVoiceIdFor;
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

const cloned = {
  provenance: 'cloned',
  consent: {
    personName: 'Sam',
    relationship: 'self',
    permittedUse: 'personal',
    attestedAt: '2026-01-01T00:00:00.000Z',
    attestedBy: 'Sam',
  },
};

const revoice = (name: string, from = ONE) =>
  request(app)
    .post(`/api/books/${bookId(from)}/cast/wren/voice-override-linked`)
    .send({ confirmLastVoice: true, override: { engine: 'qwen', name } });

/* The file the render reads for a row, and what is in it; '' for a row with no Qwen voice. */
function keyPlayed(r: Row): string {
  const slot = r.overrideTtsVoices?.qwen;
  if (slot?.libraryUuid) return `qwen-${slot.libraryUuid}`;
  return slot?.name ? `qwen-${r.voiceUuid ?? r.voiceId ?? r.id}` : '';
}
const heard = (t: string, id = 'wren'): string => {
  const key = keyPlayed(readRow(t, id));
  return key && existsSync(qwenVoicePtPath(key)) ? readPt(key) : '';
};
/** What the render plays for the row once it speaks Qwen again, its link followed. */
const onQwen = async (t: string, id = 'wren'): Promise<string> => {
  const shown = (await castAsRendered(readRows(t) as never[])).find((c: Row) => c.id === id);
  const key = pickVoiceForEngine('qwen', shown as never);
  return key && existsSync(qwenVoicePtPath(key)) ? readPt(key) : '';
};
const lookUp = (t: string, id: string) => ({ row: readRow(t, id), heard: heard(t, id) });

/** Each design writes other bytes, as the real engine does. */
function designsDiffer() {
  let renders = 0;
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
    if (/design-voice/.test(String(url))) writePt(JSON.parse(init?.body ?? '{}').voiceId, `DESIGN-${++renders}`);
    return answer(url, init);
  });
}
/** The design the window sends. */
const windowDesign = (t: string, id: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/${encodeURIComponent(id)}/design-voice`)
    .send({ modelKey: 'qwen3-tts-0.6b', sampleVoiceId: id, moveOffUnreadable: true });
const windowApprove = (t: string, id: string, name: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/${encodeURIComponent(id)}/voice-override-linked`)
    .send({ confirmLastVoice: true, override: { engine: 'qwen', name } });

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
  const { voiceOverrideLinkedRouter, ...linked } = await import('./voice-override-linked.js');
  applyToBook = linked.applyToBook;
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voicesRouter } = await import('./voices.js');
  ({ castAsRendered } = await import('../tts/cast-as-rendered.js'));
  ({ pickVoiceForEngine } = await import('../tts/voice-mapping.js'));
  ({ previewVoiceIdFor } = await import('../tts/preview-voice-id.js'));
  ({ writeEntry, removeEntryDir, entryDir } = await import('../workspace/voice-library.js'));
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', voiceOverrideLinkedRouter);
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/voices', voicesRouter);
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
    await libraryEntry(cloned);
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
  const twoPeople = all.filter((s) => !s.same).map((s) => s.name);
  const send = (book: 'one' | 'two', id: string, name: string) =>
    request(app)
      .post(`/api/books/${bookId(titles[book])}/cast/${encodeURIComponent(id)}/voice-override-linked`)
      .send({ confirmLastVoice: true, override: { engine: 'qwen', name } });
  const setUp = (name: string) => {
    const state = states().find((s) => s.name === name)!;
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writePt('qwen-lib-1', 'CLONED-VOICE');
    /* The old voices, with no uuid: one file for every row on its link id. */
    for (const r of [state.one, state.two]) {
      const name = (r as Row).overrideTtsVoices?.qwen?.name;
      if (name && !existsSync(qwenVoicePtPath(name))) writePt(name, `VOICE-OF-${name}`);
    }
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
    const bytes = readPt(voice!);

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
      /* A voice with no uuid gets one on the way. */
      if (/-uuid$/.test(voice!)) expect(now.overrideTtsVoices.qwen.name).toBe(voice);
      expect(heard(titles[b], state[b].id)).toBe(bytes);
      expect(now.ttsEngine).toBe('qwen');
      expect(readRow(titles[b], 'marlow')).toEqual(before[b].find((c) => c.id === 'marlow'));
    }
  });

  it.each(twoPeople)('leaves the other person alone: %s', async (name) => {
    const { state, before } = setUp(name);
    const voiceOf = (r: Row): string | undefined => r.overrideTtsVoices?.qwen?.name;
    const ownOld = !!voiceOf(state.one) && !state.one.voiceUuid;
    /* She takes a copy of her own old voice, which others may play too (#6792). */
    const sound = ownOld && heard(ONE, state.one.id);

    /* One name for both is each one's own old voice (#6792). */
    if (voiceOf(state.two) && voiceOf(state.two) !== voiceOf(state.one)) {
      const res = await send('one', state.one.id, voiceOf(state.two)!);
      expect(res.body.updated).toEqual([]);
      expect(res.body.failed.map((f: Row) => f.bookId)).toEqual([bookId(ONE)]);
      unchanged('one', before);
    }
    const res = await send('one', state.one.id, voiceOf(state.one) ?? 'A plain label');
    expect(res.body.updated.map((u: Row) => [u.bookId, u.characterId])).toEqual([[bookId(ONE), state.one.id]]);
    if (ownOld) {
      expect(heard(ONE, state.one.id)).toBe(sound);
      expect(readRow(ONE, state.one.id).voiceUuid).toBeTruthy();
    }
    unchanged('two', before);
  });

  /* Everybody but the characters of `row`, as they are and as they sound. */
  const theRest = (state: RevoiceState, row: RevoiceRow) =>
    (['one', 'two'] as const).flatMap((b) => [
      lookUp(titles[b], 'marlow'),
      ...(state.same || b === row.book ? [] : [lookUp(titles[b], state[b].id)]),
    ]);
  const quiet = () => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  };

  /* The rows Propose designs nothing for, by their Re-design: neither that nor the approve after it. */
  const redesigned = all.flatMap((s) =>
    s.rows.filter((r) => r.shown !== 'designed').map((r) => [s.name, r.book] as const),
  );
  it.each(redesigned)('changes nobody else when a row Propose designs nothing for is re-designed: %s, book %s', async (name, book) => {
    quiet();
    const { state } = setUp(name);
    const row = state.rows.find((r) => r.book === book)!;
    const before = theRest(state, row);

    const res = await windowDesign(titles[book], state[book].id);
    expect(theRest(state, row)).toEqual(before);

    expect(res.status).toBe(200);
    await windowApprove(titles[book], state[book].id, res.body.voiceId);
    expect(theRest(state, row)).toEqual(before);
    /* An approve never replaces a clone. */
    const cloned = book === 'two' && name.endsWith('a clone');
    expect(heard(titles[book], state[book].id)).toBe(cloned ? 'CLONED-VOICE' : 'DESIGN-1');
  });

  it.each(all.filter((s) => s.rows.some((r) => r.ticked)).map((s) => s.name))(
    'gives each ticked row its own voice and changes no other row, all in one go: %s',
    async (name) => {
      quiet();
      const { state } = setUp(name);
      const unticked = state.rows.filter((r) => !r.ticked);
      const look = () => unticked.map((r) => lookUp(titles[r.book], state[r.book].id));
      const before = look();
      const voices = new Map<RevoiceRow, string>();
      for (const r of state.rows) {
        if (r.shown === 'designed') voices.set(r, (await windowDesign(titles[r.book], state[r.book].id)).body.voiceId);
      }
      expect(look()).toEqual(before);

      const ticked = state.rows.filter((r) => r.ticked);
      const bytes = ticked.map((r) => readPt(voices.get(r) ?? r.voice!));
      for (const r of ticked) await windowApprove(titles[r.book], state[r.book].id, voices.get(r) ?? r.voice!);

      expect(look()).toEqual(before);
      expect(ticked.map((r) => heard(titles[r.book], state[r.book].id))).toEqual(bytes);
      expect(new Set(bytes).size).toBe(bytes.length);
    },
  );
});

/* PR #6738 review pass 3 (owner decision): two characters linked to the same third one are one
   person. The window's half is in src/lib/merge-series-cast.test.ts. */
describe('characters linked to one and the same other character, sent for real (#6604)', () => {
  const titles = [ONE, TWO, THREE, 'Book Four'];
  const cases = linkedSeries(['1', '2', '3', '4']).flatMap((s) =>
    s.opened.flatMap((rows, i) => rows.map((r) => [s.name, titles[i], r.members[0], r] as const)),
  );
  const sounds = async (casts: Row[][]) => {
    const { castAsRendered } = await import('../tts/cast-as-rendered.js');
    const out: Record<string, string> = {};
    for (const i of casts.keys()) {
      for (const r of (await castAsRendered(readRows(titles[i]) as never)) as Row[]) {
        const key = keyPlayed(r);
        out[`${i + 1}:${r.id}`] = key && existsSync(qwenVoicePtPath(key)) ? readPt(key) : '';
      }
    }
    return out;
  };

  it.each(cases)('%s, opened on %s: the design of %s reaches its row and whom it names, nobody else', async (name, _opened, own, { members, also = [] }) => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { casts } = linkedSeries(titles.map((t) => bookId(t))).find((s) => s.name === name)!;
    casts.forEach((rows, i) => writeBook(titles[i], i + 1, rows.map((r) => row(r.id, r))));
    const [book, id] = own.split(':');
    const title = titles[Number(book) - 1];

    const res = await windowDesign(title, id);
    expect(res.status).toBe(200);
    expect((await windowApprove(title, id, res.body.voiceId)).status).toBe(200);

    const after = await sounds(casts);
    expect(Object.keys(after).filter((k) => after[k] === 'DESIGN-1').sort()).toEqual([...members, ...also].sort());
    expect(Object.values(after).filter((v) => v && v !== 'DESIGN-1')).toEqual([]);
  });
});

describe('others on the file of a row that does not play it, sent for real (#6597)', () => {
  const titles = [ONE, TWO, THREE];

  it.each(sharedFileStates(['1', '2', '3']).map((s) => [s.name, s.changes] as const))('%s: the design changes %j', async (name, changes) => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { casts } = sharedFileStates(titles.map((t) => bookId(t))).find((s) => s.name === name)!;
    casts.forEach((rows, i) => writeBook(titles[i], i + 1, rows.map((r) => row(r.id, r))));
    writePt('qwen-k', 'K-VOICE');
    writePt('qwen-a', 'A-VOICE');
    const [{ id }] = casts[2];
    expect(heard(THREE, id)).toBe('K-VOICE');

    expect((await windowDesign(TWO, 'wren')).status).toBe(200);

    expect(heard(THREE, id)).toBe(changes.length ? 'DESIGN-1' : 'K-VOICE');
  });
});

/* PR #6738 review pass 2: the design itself, which Propose sends before anything is approved. */
describe('Propose leaves everybody alone whom the window does not name (#6604)', () => {
  const old = (key: string): Row => ({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: `qwen-${key}` } } });
  const mark = (t: string, characterId = 'wren'): Row => ({ notLinkedTo: [{ bookId: bookId(t), characterId }] });
  const proposeAndApprove = async (stays: () => unknown) => {
    const before = stays();
    const res = await windowDesign(ONE, 'wren');
    expect(res.status).toBe(200);
    expect(stays()).toEqual(before);
    expect((await windowApprove(ONE, 'wren', res.body.voiceId)).status).toBe(200);
    expect(stays()).toEqual(before);
    expect(heard(ONE)).toBe('DESIGN-1');
  };
  beforeEach(() => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it.each(['this book', 'the other book'])('A: "Not the same character", marked in %s, on one old voice', async (where) => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', { ...old('wren'), ...(where === 'this book' ? mark(TWO) : {}) })]);
    writeBook(TWO, 2, [row('wren', { ...old('wren'), ...(where === 'this book' ? {} : mark(ONE)) })]);
    await proposeAndApprove(() => lookUp(TWO, 'wren'));
    expect(heard(TWO)).toBe('OLD-VOICE');
  });

  it.each(['this book', 'the other book'])('C: "Not the same character", marked in %s, before anybody has a voice', async (where) => {
    writeBook(ONE, 1, [row('wren', where === 'this book' ? mark(TWO) : {})]);
    writeBook(TWO, 2, [row('wren', where === 'this book' ? {} : mark(ONE))]);
    writeBook(THREE, 3, [row('wren')]);
    await proposeAndApprove(() => lookUp(TWO, 'wren'));
    /* The same person in a book nobody marked still gets it. */
    expect(heard(THREE)).toBe('DESIGN-1');
  });

  /* Decision 7 of plan 317: an equal link id alone does not make two characters one person. */
  it('B: a character tied only by its link id keeps its voice at the design and at the approve', async () => {
    writePt('qwen-bob', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceId: 'bob', ...old('bob') })]);
    writeBook(TWO, 2, [row('bob', { name: 'Bob', ...old('bob') })]);
    await proposeAndApprove(() => lookUp(TWO, 'bob'));
    expect(heard(TWO, 'bob')).toBe('OLD-VOICE');
  });

  it.each(['with an old voice', 'without a voice'])('gives a second design of an unmarked row the voice of the first, made at the same time, %s', async (voice) => {
    const has = voice === 'with an old voice';
    if (has) writePt('qwen-wren', 'OLD-VOICE');
    for (const [i, t] of [ONE, TWO].entries()) writeBook(t, i + 1, [row('wren', has ? old('wren') : {})]);
    const both = await Promise.all([windowDesign(ONE, 'wren'), windowDesign(TWO, 'wren')]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(readRow(ONE).voiceUuid).toBe(readRow(TWO).voiceUuid);
  });

  /* #6897 -- the two orders the test above reaches only by timing, both on rows without a voice,
     where the first design gives the other book its uuid only when it lands. */
  const oneVoice = () => {
    const uuid = readRow(ONE).voiceUuid;
    expect(uuid).toBeTruthy();
    expect(readRow(TWO).voiceUuid).toBe(uuid);
    expect(voiceFiles().filter((f) => f.endsWith('.pt') && !f.includes('two-uuid'))).toEqual([`qwen-${uuid}.pt`]);
  };
  const voiceless = () => {
    for (const [i, t] of [ONE, TWO].entries()) writeBook(t, i + 1, [row('wren')]);
  };

  /* The second design (of `id` in Book Two) takes its uuid after the first has minted and before
     the first has shared it. */
  const secondMintsBeforeTheShare = async (id: string) => {
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((r) => (open = r)), open };
    };
    const renders: ReturnType<typeof gate>[] = [];
    const landing = gate();
    /* A failure below must not leave the book held, or a design waiting, for the later tests. */
    const pending: Promise<unknown>[] = [];
    let released = false;
    onTestFinished(async () => {
      released = true;
      renders.forEach((r) => r.open());
      landing.open();
      await Promise.allSettled(pending);
    });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
      if (/design-voice/.test(String(url)) && !released) {
        const held = gate();
        renders.push(held);
        await held.opened;
      }
      return answer(url, init);
    });
    const first = windowDesign(ONE, 'wren').then((r) => r);
    pending.push(first);
    await vi.waitFor(() => expect(renders).toHaveLength(1));
    const second = windowDesign(TWO, id).then((r) => r);
    pending.push(second);
    await vi.waitFor(() => expect(renders).toHaveLength(2));
    /* The first design's landing needs Book Two's book-op to share: hold it there, its uuid
       stamped, until the second has taken one. */
    const locked = gate();
    const holding = withBookOp(bookId(TWO), async () => {
      locked.open();
      await landing.opened;
    });
    pending.push(holding);
    await locked.opened;
    renders[0].open();
    await vi.waitFor(() => expect(readRow(ONE).voiceUuid).toBeTruthy());
    renders[1].open();
    await vi.waitFor(() => expect(readRow(TWO, id).voiceUuid).toBeTruthy());
    landing.open();
    await holding;

    expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([200, 200]);
  };

  it('#6897: a second design that takes its uuid before the first has shared it takes the first\'s', async () => {
    voiceless();
    await secondMintsBeforeTheShare('wren');
    oneVoice();
  });

  it('#6897: a first design shared just before the second reads its row again does not refuse it', async () => {
    for (const [i, t] of [ONE, TWO].entries()) writeBook(t, i + 1, [row('wren', { voiceId: 'v_wren' })]);
    const answer = fetchMock.getMockImplementation()!;
    let first: number | undefined;
    fetchMock.mockImplementationOnce(async (url: unknown, init?: { body?: string }) => {
      atEntryCheck.grouped = false;
      atEntryCheck.run = async () => {
        first = (await windowDesign(ONE, 'wren')).status;
      };
      return answer(url, init);
    });

    const second = await windowDesign(TWO, 'wren');

    expect([first, second.status], JSON.stringify(second.body)).toEqual([200, 200]);
    oneVoice();
  });

  it('#6897: somebody else on the link id does not take the uuid of a first design that is still landing', async () => {
    writeBook(ONE, 1, [row('wren', { voiceId: 'bob' })]);
    writeBook(TWO, 2, [row('bob', { name: 'Bob' })]);
    await secondMintsBeforeTheShare('bob');
    expect(readRow(TWO, 'bob').voiceUuid).not.toBe(readRow(ONE).voiceUuid);
  });

  it('#6897: a whole first design during the second one\'s render does not refuse the second', async () => {
    voiceless();
    const answer = fetchMock.getMockImplementation()!;
    let first: number | undefined;
    fetchMock.mockImplementationOnce(async (url: unknown, init?: { body?: string }) => {
      first = (await windowDesign(ONE, 'wren')).status;
      return answer(url, init);
    });

    const second = await windowDesign(TWO, 'wren');

    expect([first, second.status], JSON.stringify(second.body)).toEqual([200, 200]);
    oneVoice();
  });

  it.each(['with an old voice', 'without a voice'])('leaves a row marked different alone when a second design takes the voice of the first, %s', async (voice) => {
    const has = voice === 'with an old voice';
    if (has) writePt('qwen-wren', 'OLD-VOICE');
    const slot = has ? old('wren') : {};
    const sparrow = { voiceId: 'wren', sharedVoiceId: 'wren', notLinkedTo: [...mark(ONE).notLinkedTo, ...mark(TWO).notLinkedTo] };
    /* In both books: either design can be the second. */
    for (const [i, t] of [ONE, TWO].entries())
      writeBook(t, i + 1, [row('wren', slot), row('sparrow', { ...slot, ...sparrow })]);
    await Promise.all([windowDesign(TWO, 'wren'), windowDesign(ONE, 'wren')]);
    expect(readRow(ONE).voiceUuid).toBe(readRow(TWO).voiceUuid);
    for (const t of [ONE, TWO]) {
      expect(readRow(t, 'sparrow').voiceUuid).toBeUndefined();
      if (has) expect(heard(t, 'sparrow')).toBe('OLD-VOICE');
    }
  });

  it('stamps no row marked different when the row takes its new uuid on its own', async () => {
    const { ensureCharacterVoiceUuid } = await import('./qwen-voice.js');
    const mint = (t: string) => ensureCharacterVoiceUuid(bookDir(t), 'wren', { author: AUTHOR, series: SERIES });
    const marks = { voiceId: 'wren', sharedVoiceId: 'wren', notLinkedTo: [ONE, TWO].flatMap((t) => mark(t).notLinkedTo) };
    const rows = [row('wren'), row('sparrow', marks), row('crow', { voiceId: 'wren', sharedVoiceId: 'wren' })];
    /* The second of two mints takes the uuid of the first, with the rows on its link id. */
    writeBook(ONE, 1, rows);
    writeBook(TWO, 2, rows);
    const [one, two] = await Promise.all([mint(ONE), mint(TWO)]);
    expect(two).toBe(one);
    expect([ONE, TWO].filter((t) => readRow(t, 'crow').voiceUuid === one)).toHaveLength(1);
    for (const t of [ONE, TWO]) expect(readRow(t, 'sparrow').voiceUuid).toBeUndefined();
  });

  /* #6597 -- decision 7 of plan 317, at each place a row takes a first uuid on its own. */
  it('keeps a voiceless row that has only the link id in common off a voice designed in two books at once', async () => {
    const { ensureCharacterVoiceUuid } = await import('./qwen-voice.js');
    const mint = (t: string) => ensureCharacterVoiceUuid(bookDir(t), 'wren', { author: AUTHOR, series: SERIES });
    /* In both books: either mint can be the second, which takes the uuid of the first. */
    for (const [i, t] of [ONE, TWO].entries())
      writeBook(t, i + 1, [row('wren', { voiceId: 'bob' }), row('bob', { name: 'Bob' })]);
    const [one, two] = await Promise.all([mint(ONE), mint(TWO)]);
    expect(two).toBe(one);
    for (const t of [ONE, TWO]) expect(readRow(t, 'bob').voiceUuid).toBeUndefined();
    expect((await windowDesign(ONE, 'wren')).status).toBe(200);
    const hers = readPt(`qwen-${readRow(ONE).voiceUuid}`);
    for (const t of [ONE, TWO]) expect((await windowDesign(t, 'bob')).status).toBe(200);
    expect(readPt(`qwen-${readRow(ONE).voiceUuid}`)).toBe(hers);
  });

  it.each(['with an old voice', 'without a voice'])('gives two who have only the link id in common a uuid each when both take one at once, %s', async (voice) => {
    const { ensureCharacterVoiceUuid } = await import('./qwen-voice.js');
    const mint = (t: string, id: string) => ensureCharacterVoiceUuid(bookDir(t), id, { author: AUTHOR, series: SERIES });
    const slot = voice === 'with an old voice' ? old('bob') : {};
    if (voice === 'with an old voice') writePt('qwen-bob', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceId: 'bob', ...slot })]);
    writeBook(TWO, 2, [row('bob', { name: 'Bob', ...slot })]);
    const [hers, his] = await Promise.all([mint(ONE, 'wren'), mint(TWO, 'bob')]);
    expect(hers).toBeTruthy();
    expect(his).toBeTruthy();
    expect(his).not.toBe(hers);
    expect([readRow(ONE).voiceUuid, readRow(TWO, 'bob').voiceUuid]).toEqual([hers, his]);
  });

  it('gives a row with only the link id in common no uuid in a book the walk over the series skips', async () => {
    const { ensureCharacterVoiceUuid } = await import('./qwen-voice.js');
    writePt('qwen-bob', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceId: 'bob', ...old('bob') }), row('bob', { name: 'Bob', ...old('bob') })]);
    const state = join(bookDir(ONE), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    const uuid = await ensureCharacterVoiceUuid(bookDir(ONE), 'wren', { author: AUTHOR, series: SERIES });
    expect(readRow(ONE).voiceUuid).toBe(uuid);
    expect(uuid).toBeTruthy();
    expect(readRow(ONE, 'bob').voiceUuid).toBeUndefined();
  });

  it('leaves a row marked different on the old voice when the design separates a "Don\'t reuse" row', async () => {
    writePt('qwen-shared', 'OLD-VOICE');
    const on = (id: string, over: Row) => row(id, { voiceId: 'shared', sharedVoiceId: 'shared', ...old('shared'), ...over });
    writeBook(ONE, 1, [
      on('wren', { declinedVoiceFrom: [bookId(TWO)] }),
      on('sparrow', mark(ONE)),
      on('crow', {}),
    ]);
    writeBook(TWO, 2, [on('wren', {})]);
    await proposeAndApprove(() => [lookUp(ONE, 'sparrow'), lookUp(TWO, 'wren')]);
    expect(heard(ONE, 'sparrow')).toBe('OLD-VOICE');
    /* A row nobody marked goes along, as before. */
    expect(heard(ONE, 'crow')).toBe('DESIGN-1');
  });

  it.each(['with an old voice', 'without a voice'])('leaves a row of the same book alone that is marked different, %s', async (voice) => {
    const has = voice === 'with an old voice';
    if (has) writePt('qwen-shared', 'OLD-VOICE');
    const on = (id: string, other: string) =>
      row(id, { voiceId: 'shared', sharedVoiceId: 'shared', ...(has ? old('shared') : {}), ...mark(ONE, other) });
    /* A book on its own takes the other way to a uuid than a book of a series. */
    writeBook(ONE, 1, [on('wren', 'sparrow'), on('sparrow', 'wren')]);
    const statePath = join(bookDir(ONE), '.audiobook', 'state.json');
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), isStandalone: true }));
    await proposeAndApprove(() => lookUp(ONE, 'sparrow'));
  });

  it('hands a design the server saves itself to no row marked different', async () => {
    const on = (id: string, other: string) => row(id, { voiceUuid: 'shared', ...mark(ONE, other) });
    writeBook(ONE, 1, [on('wren', 'sparrow'), on('sparrow', 'wren'), row('crow', { voiceUuid: 'shared' })]);
    const { designQwenVoiceForCharacter } = await import('./qwen-voice.js');
    await designQwenVoiceForCharacter({
      bookDir: bookDir(ONE),
      bookId: bookId(ONE),
      characterId: 'wren',
      persona: 'a bright voice',
      language: 'en',
      sampleVoiceId: 'wren',
      modelKey: 'qwen3-tts-0.6b',
      character: { id: 'wren', name: 'Wren' },
      persistSlot: true,
    });
    expect(readRow(ONE, 'sparrow').overrideTtsVoices).toBeUndefined();
    /* A row nobody marked takes it, as before. */
    expect(heard(ONE, 'crow')).toBe('DESIGN-1');
  });

  it('gives two characters marked different their own voices when both are designed at once', async () => {
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook(ONE, 1, [row('wren', { ...old('wren'), ...mark(TWO) })]);
    writeBook(TWO, 2, [row('wren', old('wren'))]);
    const made = await Promise.all([windowDesign(ONE, 'wren'), windowDesign(TWO, 'wren')]);
    expect(made.map((r) => r.status)).toEqual([200, 200]);
    expect(readRow(ONE).voiceUuid).not.toBe(readRow(TWO).voiceUuid);
    expect(new Set([heard(ONE), heard(TWO)])).toEqual(new Set(['DESIGN-1', 'DESIGN-2']));
  });
});

/* #6792 -- a voice from before voice ids is the file `qwen-<link id>`, and that name is not one
   character's: a namesake of another series plays the same file. */
describe('a character\'s own old voice, approved for the series (#6792)', () => {
  const old = (key = 'wren', extra: Row = {}): Row => ({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${key}` } },
    ...extra,
  });
  const FOUR = 'Book Four';
  const unconfirm = (t: string) => {
    const path = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), castConfirmed: false }));
  };
  const group = [ONE, TWO, THREE];
  const onMyVoice = (): Row => ({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot() } });
  /** Book One has the old voice, Book Two has none, Book Three a designed one. */
  const setUp = () => {
    writePt('qwen-wren', 'OLD-VOICE');
    writePt('qwen-wren__angry', 'OLD-ANGRY');
    writePt('qwen-three-uuid', 'THREE-VOICE');
    writeBook(ONE, 1, [
      row('wren', {
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-wren', variants: { angry: { name: 'qwen-wren__angry' } } } },
      }),
    ]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [designed('three-uuid')]);
  };
  beforeEach(() => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  const outsiders: Array<[string, () => void, () => unknown]> = [
    ['nobody else', () => {}, () => null],
    [
      'the Wren of another series',
      () => writeBook(FOUR, 1, [row('wren', old())], 'Another Series'),
      () => readRows(FOUR, 'Another Series'),
    ],
    [
      'another character of the same book, on the file by an old Assign,',
      () => writeBook(TWO, 2, [row('wren'), row('crow', { name: 'Crow', voiceId: 'wren', matchedFrom: { bookTitle: ONE }, ...old() })]),
      () => lookUp(TWO, 'crow'),
    ],
    [
      'somebody else of another book who only has the link id',
      () => writeBook(FOUR, 4, [row('crow', { name: 'Crow', voiceId: 'wren', ...old() })]),
      () => lookUp(FOUR, 'crow'),
    ],
    [
      'a row marked different',
      () =>
        writeBook(FOUR, 4, [
          row('wren', old('wren', { notLinkedTo: group.map((t) => ({ bookId: bookId(t), characterId: 'wren' })) })),
        ]),
      () => lookUp(FOUR, 'wren'),
    ],
    [
      'a "Don\'t reuse" row',
      () => writeBook(FOUR, 4, [row('wren', old('wren', { declinedVoiceFrom: group.map((t) => bookId(t)) }))]),
      () => lookUp(FOUR, 'wren'),
    ],
    [
      'a row on an "Only this book" voice',
      () => {
        writePt('qwen-four-uuid', 'FOUR-VOICE');
        writeBook(FOUR, 4, [designed('four-uuid', { declinedVoiceFrom: group.map((t) => bookId(t)) })]);
      },
      () => lookUp(FOUR, 'wren'),
    ],
    [
      'a book whose cast is not confirmed',
      () => {
        writeBook(FOUR, 4, [row('wren', old())]);
        unconfirm(FOUR);
      },
      () => lookUp(FOUR, 'wren'),
    ],
  ];
  const cases = outsiders.flatMap(([who, arrange, look]) => [ONE, TWO].map((from) => [who, from, arrange, look] as const));

  it.each(cases)('every book of the group plays it, and %s keeps the voice it has; approved from %s', async (_who, from, arrange, look) => {
    setUp();
    arrange();
    const before = look();

    const res = await windowApprove(from, 'wren', 'qwen-wren');

    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.updated.map((u: Row) => u.bookId).sort()).toEqual(group.map((t) => bookId(t)).sort());
    expect(group.map((t) => heard(t))).toEqual(['OLD-VOICE', 'OLD-VOICE', 'OLD-VOICE']);
    const { voiceUuid } = readRow(ONE);
    expect(readPt(`${readRow(ONE).overrideTtsVoices.qwen.variants.angry.name}`)).toBe('OLD-ANGRY');
    expect(readRow(ONE).overrideTtsVoices.qwen.variants.angry.name).toBe(`qwen-${voiceUuid}__angry`);
    expect(look()).toEqual(before);

    for (const [i, t] of group.entries()) {
      expect((await windowDesign(t, 'wren')).status).toBe(200);
      expect(group.map((b) => heard(b))).toEqual(group.map(() => `DESIGN-${i + 1}`));
      expect(look()).toEqual(before);
      expect(readPt('qwen-wren')).toBe('OLD-VOICE');
    }
    expect(readPt('qwen-three-uuid')).toBe('THREE-VOICE');
  });

  it.each([ONE, TWO])('leaves a book it cannot read its voice, and names it; approved from %s', async (from) => {
    setUp();
    writeBook(FOUR, 4, [row('wren', old())]);
    const good = readFileSync(castPath(FOUR), 'utf8');
    writeFileSync(castPath(FOUR), '{ not json');

    const res = await windowApprove(from, 'wren', 'qwen-wren');

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual([FOUR]);
    expect(res.body.failed).toEqual([]);
    expect(group.map((t) => heard(t))).toEqual(['OLD-VOICE', 'OLD-VOICE', 'OLD-VOICE']);
    writeFileSync(castPath(FOUR), good);
    expect((await windowDesign(ONE, 'wren')).status).toBe(200);
    expect(heard(FOUR)).toBe('OLD-VOICE');
  });

  it('takes the same approve twice', async () => {
    setUp();
    await windowApprove(ONE, 'wren', 'qwen-wren');
    const files = voiceFiles();
    const res = await windowApprove(ONE, 'wren', 'qwen-wren');
    expect(res.body.failed).toEqual([]);
    expect(group.map((t) => heard(t))).toEqual(['OLD-VOICE', 'OLD-VOICE', 'OLD-VOICE']);
    expect(voiceFiles()).toEqual(files);
  });

  it('leaves a cloned voice of another book as it is', async () => {
    setUp();
    await libraryEntry(cloned);
    writePt('qwen-lib-1', 'CLONED-VOICE');
    writeBook(THREE, 3, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot('cloned') } })]);
    const res = await windowApprove(ONE, 'wren', 'qwen-wren');
    expect(res.body.failed.map((f: Row) => [f.bookId, f.reason])).toEqual([[bookId(THREE), 'clone_protected']]);
    expect(group.map((t) => heard(t))).toEqual(['OLD-VOICE', 'OLD-VOICE', 'CLONED-VOICE']);
  });

  it('copies nothing for a name that is not that of the old voice', async () => {
    setUp();
    const files = voiceFiles();
    await windowApprove(ONE, 'wren', 'A plain label');
    expect(readRow(ONE).voiceUuid).toBeUndefined();
    expect(heard(ONE)).toBe('OLD-VOICE');
    expect(voiceFiles()).toEqual(files);
  });

  /* Approve writes nothing, in any book, and makes no file. */
  const refusedWhole = async (from: string, name: string) => {
    const look = () => [...group.map((t) => readRows(t)), voiceFiles()];
    const before = look();
    const res = await windowApprove(from, 'wren', name);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed.map((f: Row) => f.bookId).sort()).toEqual(group.map((t) => bookId(t)).sort());
    expect(look()).toEqual(before);
    return res;
  };

  it.each([ONE, TWO])('is refused when its file is gone, so nobody loses a voice for it; approved from %s', async (from) => {
    setUp();
    rmSync(qwenVoicePtPath('qwen-wren'));
    rmSync(qwenVoicePtPath('qwen-wren__angry'));
    const res = await refusedWhole(from, 'qwen-wren');
    expect(res.body.failed[0].error).toBe(refusal);
    expect(heard(THREE)).toBe('THREE-VOICE');
  });

  it('is not taken for a voice with an id whose file is gone', async () => {
    setUp();
    rmSync(qwenVoicePtPath('qwen-three-uuid'));
    await refusedWhole(TWO, 'qwen-three-uuid');
    expect(heard(ONE)).toBe('OLD-VOICE');
  });

  /* The opened book's row has a voice id, and that id's file is gone. */
  describe('a voice with an id whose file is gone, approved from its own book', () => {
    const goneOne = (extra: Row = {}) => writeBook(ONE, 1, [designed('one-uuid', extra)]);
    const send = (override: unknown) =>
      request(app).post(`/api/books/${bookId(ONE)}/cast/wren/voice-override-linked`).send({ confirmLastVoice: true, override });

    it.each<[string, string, () => void]>([
      ['another book has its own voice', 'qwen-one-uuid', () => {}],
      ['the name is a plain label', 'A plain label', () => {}],
      [
        'the other book has a Kokoro voice in the old single field',
        'qwen-one-uuid',
        () => writeBook(THREE, 3, [row('wren', { overrideTtsVoice: { engine: 'kokoro', name: 'bf_emma' } })]),
      ],
      [
        'the other book has a Kokoro voice and names no engine',
        'qwen-one-uuid',
        () => writeBook(THREE, 3, [row('wren', { overrideTtsVoices: { kokoro: { name: 'bf_emma' } } })]),
      ],
      [
        'the other book speaks Kokoro and has a Qwen voice beside it',
        'qwen-one-uuid',
        () => writeBook(THREE, 3, [designed('three-uuid', { ttsEngine: 'kokoro' })]),
      ],
      [
        'the other book plays a My voice',
        'qwen-one-uuid',
        () => {
          writePt('qwen-lib-1', 'LIBRARY-VOICE');
          writeBook(THREE, 3, [designed('three-gone', { overrideTtsVoices: { qwen: mySlot() } })]);
        },
      ],
      [
        'the other book speaks only through a link',
        'qwen-one-uuid',
        () => {
          writePt('qwen-four-uuid', 'FOUR-VOICE');
          writeBook(FOUR, 1, [designed('four-uuid')], 'Another Series');
          const link = { bookId: bookId(FOUR, 'Another Series'), characterId: 'wren', bookTitle: FOUR, confidence: 1 };
          writeBook(THREE, 3, [row('wren', { matchedFrom: link })]);
        },
      ],
      [
        'somebody outside the group is on it too',
        'qwen-one-uuid',
        () => writeBook(TWO, 2, [row('wren'), designed('one-uuid', { name: 'Marlow' }, 'marlow')]),
      ],
      [
        'the other book speaks with a Kokoro voice',
        'qwen-one-uuid',
        () =>
          writeBook(THREE, 3, [row('wren', { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } })]),
      ],
    ])('is refused, and nobody changes: %s', async (_what, name, arrange) => {
      setUp();
      goneOne();
      arrange();
      const res = await refusedWhole(ONE, name);
      expect(res.body.failed[0].error).toBe(refusal);
    });

    it('is refused when the opened book itself speaks with a Kokoro voice, on its own', async () => {
      setUp();
      goneOne({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' }, kokoro: { name: 'bf_emma' } },
      });
      for (const t of [TWO, THREE]) writeBook(t, 2, [row('bob', { name: 'Bob' })]);
      const one = readRows(ONE);
      expect((await windowApprove(ONE, 'wren', 'qwen-one-uuid')).body.updated).toEqual([]);
      expect(readRows(ONE)).toEqual(one);
    });

    it('is refused when it is the voice id of a row on a cloned My voice, which keeps the clone', async () => {
      setUp();
      await libraryEntry(cloned);
      writePt('qwen-lib-1', 'CLONED-VOICE');
      goneOne({ overrideTtsVoices: { qwen: mySlot('cloned') } });
      await refusedWhole(ONE, 'qwen-one-uuid');
    });

    it('is accepted when only somebody else on the link id has a voice', async () => {
      goneOne();
      writeBook(TWO, 2, [row('wren')]);
      writeBook(THREE, 3, [designed('three-uuid', { id: 'crow', name: 'Crow', voiceId: 'wren' })]);
      const before = lookUp(THREE, 'crow');

      const res = await send({ engine: 'qwen', name: 'qwen-one-uuid' });

      expect(res.body.failed).toEqual([]);
      expect(res.body.updated.map((u: Row) => u.bookId).sort()).toEqual([ONE, TWO].map((t) => bookId(t)).sort());
      expect(lookUp(THREE, 'crow')).toEqual(before);
    });

    it('is accepted when no book has a voice to lose for it', async () => {
      setUp();
      goneOne();
      const bob = row('bob', { name: 'Bob', ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bm_george' } } });
      writeBook(TWO, 2, [designed('two-gone'), bob]);
      writeBook(THREE, 3, [row('wren')]);
      const res = await windowApprove(ONE, 'wren', 'qwen-one-uuid');
      expect(res.body.failed).toEqual([]);
      expect(res.body.updated).toHaveLength(3);
    });

    it('is not taken for gone while the voices folder is away', async () => {
      setUp();
      goneOne();
      rmSync(dirname(qwenVoicePtPath('x')), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const res = await windowApprove(ONE, 'wren', 'qwen-one-uuid');
      expect(res.body.failed).toEqual([]);
      expect(group.map((t) => readRow(t).voiceUuid)).toEqual(['one-uuid', 'one-uuid', 'one-uuid']);
    });

    it('does not stop the My voice its slot plays', async () => {
      setUp();
      await libraryEntry();
      writePt('qwen-lib-1', 'LIBRARY-VOICE');
      goneOne({ overrideTtsVoices: { qwen: mySlot() } });
      expect((await windowApprove(ONE, 'wren', 'qwen-lib-1')).body.failed).toEqual([]);
      expect(group.map((t) => heard(t))).toEqual(['LIBRARY-VOICE', 'LIBRARY-VOICE', 'LIBRARY-VOICE']);
      expect(readRow(ONE).voiceUuid).toBe('one-uuid');
    });

    it('does not stop a My voice whose entry cannot be read, which stays in its own book', async () => {
      setUp();
      await removeEntryDir('lib-1');
      goneOne({ overrideTtsVoices: { qwen: mySlot() } });
      const res = await windowApprove(ONE, 'wren', 'qwen-lib-1');
      expect(res.body.updated.map((u: Row) => u.bookId)).toEqual([bookId(ONE)]);
      expect(heard(THREE)).toBe('THREE-VOICE');
    });

    it('is refused when a book speaks only through a link to a book that cannot be read (#6798)', async () => {
      setUp();
      goneOne();
      writePt('qwen-four-uuid', 'FOUR-VOICE');
      writeBook(FOUR, 1, [designed('four-uuid')], 'Another Series');
      const link = { bookId: bookId(FOUR, 'Another Series'), characterId: 'wren', bookTitle: FOUR, confidence: 1 };
      writeBook(TWO, 2, [row('wren', { matchedFrom: link })]);
      writeBook(THREE, 3, [row('wren')]);
      const good = readFileSync(castPath(FOUR, 'Another Series'), 'utf8');
      writeFileSync(castPath(FOUR, 'Another Series'), '{ not json');

      const res = await refusedWhole(ONE, 'qwen-one-uuid');

      expect(res.body.failed[0].error).toBe(refusal);
      writeFileSync(castPath(FOUR, 'Another Series'), good);
      expect(await onQwen(TWO)).toBe('FOUR-VOICE');
    });

    it.each([
      ['', false],
      [', though its uuid has a file', true],
    ])('is refused when it is a My voice with neither entry nor file and the row speaks Kokoro%s (#6798)', async (_what, own) => {
      setUp();
      if (own) writePt('qwen-one-uuid', 'ONE-VOICE');
      goneOne({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: mySlot(), kokoro: { name: 'bf_emma' } },
      });
      expect((await refusedWhole(ONE, 'qwen-lib-1')).body.failed[0].error).toBe(refusal);
    });

    it('does not stop a My voice with a file and no entry, on a row that speaks Kokoro (#6798)', async () => {
      setUp();
      writePt('qwen-lib-1', 'LIBRARY-VOICE');
      goneOne({ ttsEngine: 'kokoro', overrideTtsVoices: { qwen: mySlot(), kokoro: { name: 'bf_emma' } } });
      expect((await windowApprove(ONE, 'wren', 'qwen-lib-1')).body.updated.map((u: Row) => u.bookId)).toEqual([bookId(ONE)]);
      expect(heard(ONE)).toBe('LIBRARY-VOICE');
    });

    it.each<[string, Row]>([
      ['is a clone the render makes the file of again', { ...cloned, master: { file: 'master.wav' } }],
      ['is a copy of a clone', { clonedFrom: 'lib-0' }],
      ['cannot be read', {}],
    ])('does not stop a My voice with no file whose entry %s (#6798)', async (what, entry) => {
      setUp();
      await libraryEntry(entry);
      if (what === 'cannot be read') writeFileSync(join(entryDir('lib-1'), 'voice.json'), '{ not json');
      goneOne({ ttsEngine: 'kokoro', overrideTtsVoices: { qwen: mySlot(), kokoro: { name: 'bf_emma' } } });
      const res = await windowApprove(ONE, 'wren', 'qwen-lib-1');
      await removeEntryDir('lib-1');
      expect(res.body.updated.map((u: Row) => u.bookId)).toEqual([bookId(ONE)]);
      expect(readRow(ONE)).toMatchObject({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot(), kokoro: { name: 'bf_emma' } } });
    });

    it('still says a cloned My voice is kept when its entry and file are gone (#6798)', async () => {
      setUp();
      goneOne({
        ttsEngine: 'kokoro',
        overrideTtsVoices: { qwen: mySlot('cloned'), kokoro: { name: 'bf_emma' } },
      });
      const res = await windowApprove(ONE, 'wren', 'qwen-lib-1');
      expect(res.body.failed.find((f: Row) => f.bookId === bookId(ONE)).reason).toBe('clone_protected');
    });

    it.each([
      ['a voice of another engine', { engine: 'kokoro', name: 'bf_emma' }],
      ['a clear', null],
    ])('does not stop %s', async (_what, override) => {
      setUp();
      goneOne();
      const res = await send(override);
      expect(res.status).toBe(200);
      expect(res.body.updated).toHaveLength(3);
    });
  });

  it.each([ONE, TWO])('is refused when its file is gone though nobody has a voice to lose; approved from %s', async (from) => {
    setUp();
    rmSync(qwenVoicePtPath('qwen-wren'));
    rmSync(qwenVoicePtPath('qwen-wren__angry'));
    writeBook(THREE, 3, [row('wren')]);
    await refusedWhole(from, 'qwen-wren');
  });

  it('is refused under a plain label when its file is gone, so nobody loses a voice for it', async () => {
    setUp();
    rmSync(qwenVoicePtPath('qwen-wren'));
    writeBook(ONE, 1, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'My label' } } })]);
    writeBook(THREE, 3, [row('wren', { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } })]);
    expect((await refusedWhole(ONE, 'My label')).body.failed[0].error).toBe(refusal);
  });

  it('is refused when it is a My voice whose file is gone', async () => {
    setUp();
    await libraryEntry();
    writeBook(ONE, 1, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot() } })]);
    for (const from of [ONE, TWO]) await refusedWhole(from, 'qwen-lib-1');
  });

  it('gives every book the My voice of the opened one, as when it is approved from another book', async () => {
    const after: unknown[] = [];
    for (const from of [ONE, TWO]) {
      setUp();
      writeBook(FOUR, 1, [row('wren', old())], 'Another Series');
      await libraryEntry();
      writePt('qwen-lib-1', 'LIBRARY-VOICE');
      writeBook(ONE, 1, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot() } })]);
      const res = await windowApprove(from, 'wren', 'qwen-lib-1');
      expect([res.status, res.body.failed]).toEqual([200, []]);
      expect(group.map((t) => heard(t))).toEqual(['LIBRARY-VOICE', 'LIBRARY-VOICE', 'LIBRARY-VOICE']);
      after.push(group.map((t) => readRows(t)));
    }
    expect(after[0]).toEqual(after[1]);
    expect((await windowDesign(ONE, 'wren')).status).toBe(200);
    expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
  });

  it.each([
    ['another book', () => {}],
    ['another row of the same book', () => writeBook(ONE, 1, [row('wren', onMyVoice()), designed('three-uuid', {}, 'wren-2')])],
  ])('is not looked for in %s when the opened one plays a My voice', async (_where, arrange) => {
    setUp();
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, 1, [row('wren', onMyVoice())]);
    arrange();
    await refusedWhole(ONE, 'qwen-three-uuid');
  });

  it('gives every book the old voice the opened one reaches by a borrowed link', async () => {
    setUp();
    writePt('qwen-bob', 'BOB-VOICE');
    rmSync(qwenVoicePtPath('qwen-wren'));
    const bob = row('bob', { name: 'Bob', ...old('bob') });
    writeBook(ONE, 1, [bob, row('wren', { voiceId: 'bob', matchedFrom: { confidence: 1 }, ...old('bob') })]);
    expect((await windowApprove(ONE, 'wren', 'qwen-bob')).body.failed).toEqual([]);
    expect(group.map((t) => heard(t))).toEqual(['BOB-VOICE', 'BOB-VOICE', 'BOB-VOICE']);
  });

  it('gives every book the My voice of the opened one, and takes her off a voice id that is also another character\'s', async () => {
    setUp();
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    const bob = designed('bob-uuid', { name: 'Bob' }, 'bob');
    writeBook(ONE, 1, [bob, row('wren', { ttsEngine: 'qwen', voiceUuid: 'bob-uuid', overrideTtsVoices: { qwen: mySlot() } })]);
    const res = await windowApprove(ONE, 'wren', 'qwen-lib-1');
    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect(group.map((t) => heard(t))).toEqual(['LIBRARY-VOICE', 'LIBRARY-VOICE', 'LIBRARY-VOICE']);
    expect(readRow(ONE).voiceUuid).not.toBe('bob-uuid');
    for (const t of group) expect((await windowDesign(t, 'wren')).status).toBe(200);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
  });

  it('leaves the other rows their voice ids when the My voice comes from another book', async () => {
    setUp();
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook(ONE, 1, [row('wren', onMyVoice())]);
    writeBook(TWO, 2, [designed('bob-uuid', { name: 'Bob' }, 'bob'), row('wren', { voiceId: 'bob', voiceUuid: 'bob-uuid', matchedFrom: { confidence: 1 } })]);
    expect((await windowApprove(TWO, 'wren', 'qwen-lib-1')).body.failed).toEqual([]);
    expect(group.map((t) => readRow(t).voiceUuid)).toEqual([undefined, undefined, 'three-uuid']);
    expect((await windowDesign(TWO, 'wren')).status).toBe(200);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
  });

  /* A mark from before "Don't reuse" gave the row a voice of its own. */
  describe('the old voice of a row with a "Don\'t reuse" mark', () => {
    const link = () => ({ matchedFrom: { bookId: bookId(ONE), characterId: 'wren', bookTitle: ONE, confidence: 1 } });
    const marked = () => row('wren', old('wren', { declinedVoiceFrom: [bookId(TWO)] }));
    const setUpMarked = () => {
      writePt('qwen-wren', 'OLD-VOICE');
      writeBook(ONE, 1, [marked()]);
      writeBook(TWO, 2, [row('wren', old())]);
      writeBook(THREE, 3, [row('wren', old('wren', link()))]);
    };
    const breakCast = (t: string) => writeFileSync(castPath(t), '{ not json');

    it.each([
      ['is not confirmed any more', () => unconfirm(ONE)],
      ['cannot be read', () => breakCast(ONE)],
    ])('stays hers on the copy: her follower keeps the new design while her book %s', async (_what, lose) => {
      setUpMarked();
      expect((await windowApprove(ONE, 'wren', 'qwen-wren')).body.updated.map((u: Row) => u.bookId)).toEqual([
        bookId(ONE),
        bookId(THREE),
      ]);
      expect((await windowDesign(ONE, 'wren')).status).toBe(200);
      expect([heard(ONE), heard(THREE)]).toEqual(['DESIGN-1', 'DESIGN-1']);
      lose();
      const three = readRows(THREE);
      await windowApprove(TWO, 'wren', 'qwen-wren');
      expect(readRows(THREE)).toEqual(three);
      expect(heard(THREE)).toBe('DESIGN-1');
      expect(heard(TWO)).toBe('OLD-VOICE');
    });

    it.each([
      ['could not be read', (t: string) => breakCast(t)],
      ['could not be read, before its cast was confirmed', (t: string) => (unconfirm(t), breakCast(t))],
    ])('takes back a follower whose book %s, at the next approve', async (_what, lose) => {
      setUpMarked();
      const cast = readFileSync(castPath(THREE), 'utf8');
      const state = readFileSync(join(bookDir(THREE), '.audiobook', 'state.json'), 'utf8');
      lose(THREE);
      await windowApprove(ONE, 'wren', 'qwen-wren');
      expect((await windowDesign(ONE, 'wren')).status).toBe(200);
      writeFileSync(castPath(THREE), cast);
      writeFileSync(join(bookDir(THREE), '.audiobook', 'state.json'), state);
      expect(heard(THREE)).toBe('OLD-VOICE');

      const res = await windowApprove(ONE, 'wren', readRow(ONE).overrideTtsVoices.qwen.name);

      expect(res.body.failed).toEqual([]);
      expect([heard(ONE), heard(TWO), heard(THREE)]).toEqual(['DESIGN-1', 'OLD-VOICE', 'DESIGN-1']);
    });

    it('records no split when every book was read, nor from a book that is not confirmed', async () => {
      const { readSplitFromSync, isDeclineSeparatedVoiceSync } = await import('../workspace/separated-voices.js');
      for (const arrange of [() => {}, () => (unconfirm(ONE), breakCast(THREE))]) {
        setUpMarked();
        arrange();
        await windowApprove(ONE, 'wren', 'qwen-wren');
        const { voiceUuid } = readRow(ONE);
        expect(isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
        expect(readSplitFromSync(voiceUuid)).toEqual([]);
      }
    });

    it('marks no copy of a row without the mark', async () => {
      setUp();
      await windowApprove(ONE, 'wren', 'qwen-wren');
      const { isDeclineSeparatedVoiceSync } = await import('../workspace/separated-voices.js');
      expect(isDeclineSeparatedVoiceSync(readRow(ONE).voiceUuid, false)).toBe(false);
    });
  });

  it.each([ONE, TWO])('is refused when the name is that of a cloned My voice; approved from %s', async (from) => {
    setUp();
    await libraryEntry(cloned);
    writePt('qwen-lib-1', 'CLONED-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceId: 'lib-1', ...old('lib-1') })]);
    await refusedWhole(from, 'qwen-lib-1');
  });

  it.each([ONE, TWO])('is copied when the name is that of a designed My voice, which keeps its file; approved from %s', async (from) => {
    setUp();
    await libraryEntry();
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceId: 'lib-1', ...old('lib-1') })]);
    expect((await windowApprove(from, 'wren', 'qwen-lib-1')).body.failed).toEqual([]);
    expect(group.map((t) => heard(t))).toEqual(['LIBRARY-VOICE', 'LIBRARY-VOICE', 'LIBRARY-VOICE']);
    expect((await windowDesign(TWO, 'wren')).status).toBe(200);
    expect(readPt('qwen-lib-1')).toBe('LIBRARY-VOICE');
  });

  it.each([ONE, TWO])('is refused for a row that has a voice id since: it plays that voice, not the old one; approved from %s', async (from) => {
    setUp();
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writeBook(ONE, 1, [row('wren', { voiceUuid: 'one-uuid', ...old() })]);
    await refusedWhole(from, 'qwen-wren');
    expect(heard(ONE)).toBe('ONE-VOICE');
  });
});

/* #6798 -- a voice of another engine, or a clear, says nothing about the Qwen voices of the group. */
describe('a series write that names no Qwen voice (#6798)', () => {
  const FOUR = 'Book Four';
  const FAR = 'Another Series';
  const send = (override: unknown, from = ONE) =>
    request(app).post(`/api/books/${bookId(from)}/cast/wren/voice-override-linked`).send({ confirmLastVoice: true, override });
  const put = (voiceId: string, body: Row) => request(app).put(`/api/voices/${voiceId}/override`).send(body);
  const emma = { engine: 'kokoro', name: 'bf_emma' };
  const others = [
    emma,
    { engine: 'coqui', name: 'Damien Black' },
    { engine: 'gemini', name: 'Puck' },
    { engine: 'piper', name: 'en_GB-alba' },
  ];
  const ids = ({ voiceId, voiceUuid, sharedVoiceId, ownVoiceId, matchedFrom }: Row) => ({
    voiceId,
    voiceUuid,
    sharedVoiceId,
    ownVoiceId,
    matchedFrom,
  });
  const link = (t: string, series = SERIES) => ({
    matchedFrom: { bookId: bookId(t, series), characterId: 'wren', bookTitle: t, confidence: 1 },
  });
  const oldVoice = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-sparrow' } } };

  /* Book Three's row, and the Qwen voice she plays. */
  const voices: Array<[string, () => Row, string]> = [
    ['a voice with an id', () => designed('three-uuid', { voiceId: 'wren-sparrow' }), 'THREE-VOICE'],
    ['an old voice under her link id', () => row('wren', { voiceId: 'sparrow', ...oldVoice }), 'SPARROW-VOICE'],
    [
      'an old voice in the old single field',
      () => row('wren', { voiceId: 'sparrow', overrideTtsVoice: { engine: 'qwen', name: 'qwen-sparrow' } }),
      'SPARROW-VOICE',
    ],
    ['a My voice', () => designed('three-uuid', { overrideTtsVoices: { qwen: mySlot() } }), 'LIBRARY-VOICE'],
    ['a My voice and no id', () => row('wren', { overrideTtsVoices: { qwen: mySlot() } }), 'LIBRARY-VOICE'],
    ['a voice she only reaches through her link', () => row('wren', link(FOUR, FAR)), 'FOUR-VOICE'],
  ];

  /** Book One has a voice, Book Two has none, Book Three the given row. */
  const setUp = async (three: Row) => {
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writePt('qwen-three-uuid', 'THREE-VOICE');
    writePt('qwen-sparrow', 'SPARROW-VOICE');
    writePt('qwen-four-uuid', 'FOUR-VOICE');
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    await libraryEntry();
    writeBook(FOUR, 1, [designed('four-uuid')], FAR);
    writeBook(ONE, 1, [designed('one-uuid')]);
    writeBook(TWO, 2, [row('wren')]);
    writeBook(THREE, 3, [three]);
  };
  beforeEach(() => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('Kokoro for the series and back to Qwen: each book plays the voice it had', async () => {
    await setUp(designed('three-uuid'));

    const res = await send(emma);

    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect(res.body.updated).toHaveLength(3);
    for (const [t, name] of [
      [ONE, 'qwen-one-uuid'],
      [THREE, 'qwen-three-uuid'],
    ]) {
      expect(readRow(t)).toMatchObject({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } });
      const back = await put('wren', { override: { engine: 'qwen', name }, scope: 'book', bookId: bookId(t) });
      expect(back.status).toBe(200);
      expect(readRow(t).ttsEngine).toBe('qwen');
    }
    expect([heard(ONE), heard(THREE)]).toEqual(['ONE-VOICE', 'THREE-VOICE']);
  });

  it.each(others.flatMap((o) => voices.map(([what, three, voice]) => [o.engine, what, o, three, voice] as const)))(
    'a %s voice leaves another book %s',
    async (_engine, _what, override, three, voice) => {
      await setUp(three());
      const before = readRow(THREE);
      expect(await onQwen(THREE)).toBe(voice);

      const res = await send(override);

      expect(res.body.failed).toEqual([]);
      const after = readRow(THREE);
      expect(after.ttsEngine).toBe(override.engine);
      expect(after.overrideTtsVoices[override.engine]).toEqual({ name: override.name });
      /* A linked row gets its first mark here, so its link counts as made by hand (plan 317). */
      const was = ids(before);
      expect(ids(after)).toEqual(
        was.matchedFrom ? { ...was, matchedFrom: { ...was.matchedFrom, byHand: true } } : was,
      );
      expect(after).not.toHaveProperty('overrideTtsVoice');
      if (before.overrideTtsVoices) expect(after.overrideTtsVoices.qwen).toEqual(before.overrideTtsVoices.qwen);
      expect([await onQwen(ONE), await onQwen(THREE)]).toEqual(['ONE-VOICE', voice]);
    },
  );

  it.each(voices)('a clear takes the voice off and leaves the ids: %s', async (_what, three) => {
    await setUp(three());
    const before = readRow(THREE);
    expect((await send(null)).body.failed).toEqual([]);
    expect(readRow(THREE).overrideTtsVoices).toBeUndefined();
    expect(ids(readRow(THREE))).toEqual(ids(before));
  });

  it('after a clear, a Kokoro voice still leaves each book its own id, so its voice can be chosen again', async () => {
    await setUp(designed('three-uuid'));
    await send(null);
    await send(emma);
    expect([ONE, THREE].map((t) => readRow(t).voiceUuid)).toEqual(['one-uuid', 'three-uuid']);
    await put('wren', {
      override: { engine: 'qwen', name: 'qwen-three-uuid' },
      scope: 'book',
      bookId: bookId(THREE),
    });
    expect(heard(THREE)).toBe('THREE-VOICE');
  });

  /* Two sounds like Three, whichever of them is written first. */
  it.each([
    [TWO, THREE],
    [THREE, TWO],
  ])('a clear, then the voice of %s again: the book linked to it plays it too', async (own, linked) => {
    await setUp(row('wren'));
    writeBook(own, own === TWO ? 2 : 3, [designed('three-uuid')]);
    writeBook(linked, linked === TWO ? 2 : 3, [row('wren', link(own))]);
    const before = ids(readRow(linked));
    await send(null);
    expect(ids(readRow(linked))).toEqual(before);
    await put('wren', { override: { engine: 'qwen', name: 'qwen-three-uuid' }, scope: 'book', bookId: bookId(own) });
    expect([await onQwen(own), await onQwen(linked)]).toEqual(['THREE-VOICE', 'THREE-VOICE']);
  });

  it.each([
    ['', {}],
    [', with an own-voice mark', { ownVoiceId: 'sparrow' }],
  ])('after a clear, a Kokoro voice leaves an old voice its id as well%s', async (_what, mark) => {
    await setUp(row('wren', { voiceId: 'sparrow', ...mark, ...oldVoice }));
    const before = ids(readRow(THREE));
    await send(null);
    await send(emma);
    expect(ids(readRow(THREE))).toEqual(before);
  });

  it('after a clear, a Kokoro voice leaves the voice of a row that also borrowed a link', async () => {
    await setUp(designed('three-uuid'));
    const bob = designed('bob-uuid', { name: 'Bob' }, 'bob');
    writeBook(THREE, 3, [bob, designed('three-uuid', { voiceId: 'bob' })]);
    await send(emma);
    expect(readRow(THREE)).toMatchObject({ voiceId: 'bob', voiceUuid: 'three-uuid' });
    await send(null);
    await send(emma);
    expect(readRow(THREE).voiceUuid).toBe('three-uuid');
    expect(readRow(THREE, 'bob')).toEqual(bob);
  });

  it('gives a row on the shared link id the shared voice over an old file under that id', async () => {
    await setUp(designed('three-uuid'));
    writePt('qwen-wren', 'LONG-REPLACED');
    await send(emma);
    expect(readRow(TWO).voiceUuid).toBe('one-uuid');
  });

  it('gives a row whose own voice file is gone the shared voice', async () => {
    await setUp(designed('gone-uuid', { voiceId: 'elsewhere' }));
    expect(await onQwen(THREE)).toBe('');
    await send(emma);
    expect(readRow(THREE)).toMatchObject({ voiceId: 'wren', voiceUuid: 'one-uuid' });
    expect(await onQwen(THREE)).toBe('ONE-VOICE');
  });

  it('keeps the voice of a row that changed after the ids were decided', async () => {
    await setUp(designed('three-uuid'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    /* Given a voice since: found inside the lock. */
    await applyToBook(bookDir(THREE), ['wren'], 'wren', 'one-uuid', emma as never, undefined, undefined, undefined, new Set());
    expect(readRow(THREE).voiceUuid).toBe('three-uuid');
    /* Its voice left since, as when the row it links to is cleared first: the decision stands. */
    writeBook(THREE, 3, [row('wren', { voiceUuid: 'file-gone' })]);
    await applyToBook(bookDir(THREE), ['wren'], 'wren', 'one-uuid', emma as never, undefined, undefined, undefined, new Set(['wren']));
    expect(readRow(THREE).voiceUuid).toBe('file-gone');
    /* And its slot gone, on a borrowed link: the uuid is still not taken for the lender's. */
    writeBook(THREE, 3, [row('wren', { voiceId: 'bob', voiceUuid: 'three-uuid', matchedFrom: { confidence: 1 } })]);
    await applyToBook(bookDir(THREE), ['wren'], 'wren', 'one-uuid', null, undefined, undefined, undefined, new Set(['wren']));
    expect(readRow(THREE).voiceUuid).toBe('three-uuid');
  });

  it('a linked row with an old single Qwen pick goes on playing the voice of its link', async () => {
    await setUp(row('wren', { ...link(FOUR, FAR), voiceId: 'sparrow', overrideTtsVoice: { engine: 'qwen', name: 'qwen-sparrow' } }));
    expect(await onQwen(THREE)).toBe('FOUR-VOICE');
    await send(emma);
    expect(readRow(THREE).overrideTtsVoices).toEqual({ kokoro: { name: 'bf_emma' } });
    expect(readRow(THREE).overrideTtsVoice).toEqual({ engine: 'qwen', name: 'qwen-sparrow' });
    expect(await onQwen(THREE)).toBe('FOUR-VOICE');
    const single = readRows(THREE);
    await send(null);
    expect(readRow(THREE)).not.toHaveProperty('overrideTtsVoice');
    writeBook(THREE, 3, single);
    await revoice('qwen-one-uuid');
    expect(readRow(THREE)).not.toHaveProperty('overrideTtsVoice');
  });

  it('a Qwen approval puts an old single pick of another engine into the map', async () => {
    await setUp(row('wren', { overrideTtsVoice: emma }));
    expect((await revoice('qwen-one-uuid')).body.failed).toEqual([]);
    expect(readRow(THREE).overrideTtsVoices).toEqual({ kokoro: { name: 'bf_emma' }, qwen: { name: 'qwen-one-uuid' } });
    expect(readRow(THREE)).not.toHaveProperty('overrideTtsVoice');
  });

  /* The drawer finds the group by `voiceId`, which such a row keeps with the rest of its ids. */
  it('a later pick by voice id passes over a row that kept its own ids', async () => {
    await setUp(designed('three-uuid', { voiceId: 'wren-sparrow' }));
    await send(emma);
    await put('wren', { override: { engine: 'kokoro', name: 'af_bella' }, scope: 'series', bookId: bookId(ONE) });
    expect([ONE, TWO, THREE].map((t) => readRow(t).overrideTtsVoices.kokoro.name)).toEqual(['af_bella', 'af_bella', 'bf_emma']);
  });

  it.each([
    ['', {}],
    [', beside a uuid with no file', { voiceUuid: 'never-designed' }],
  ])('leaves the ids of a book that speaks through a link to a book that cannot be read%s', async (_what, extra) => {
    await setUp(row('wren', { ...link(FOUR, FAR), ...extra }));
    const good = readFileSync(castPath(FOUR, FAR), 'utf8');
    writeFileSync(castPath(FOUR, FAR), '{ not json');
    await send(emma);
    writeFileSync(castPath(FOUR, FAR), good);
    expect(await onQwen(THREE)).toBe('FOUR-VOICE');
  });

  it('leaves another book its voice when the opened one has none', async () => {
    await setUp(designed('three-uuid', { voiceId: 'sparrow' }));
    const before = ids(readRow(THREE));
    await send(emma, TWO);
    expect(ids(readRow(THREE))).toEqual(before);
    expect([await onQwen(ONE), await onQwen(THREE)]).toEqual(['ONE-VOICE', 'THREE-VOICE']);
  });

  /* What the shared id is for: she sounds like the opened book now, and goes on doing so. */
  it.each([
    ['with an id', () => designed('one-uuid')],
    [
      'from before voice ids',
      () => row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }),
    ],
  ])('a book with no Qwen voice shares the voice %s of the opened one, so a later design reaches both', async (_what, one) => {
    await setUp(designed('three-uuid'));
    writePt('qwen-wren', 'OLD-VOICE');
    writeBook(ONE, 1, [one()]);
    writeBook(TWO, 2, [row('wren-2', { voiceId: 'elsewhere' })]);

    await send(emma);

    expect(readRow(TWO, 'wren-2')).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
    expect((await windowDesign(TWO, 'wren-2')).status).toBe(200);
    expect(await onQwen(ONE)).toBe('DESIGN-1');
    expect(await onQwen(THREE)).toBe('THREE-VOICE');
  });

  it.each([
    ['voice', {}, 'ONE-VOICE'],
    ['uuid, with a My voice,', { overrideTtsVoices: { qwen: mySlot() } }, 'LIBRARY-VOICE'],
  ])('a row on the same %s as the opened one gets the shared link id as well', async (_what, extra, voice) => {
    await setUp(designed('three-uuid'));
    writeBook(TWO, 2, [designed('one-uuid', { voiceId: 'elsewhere', ...extra }, 'wren-2')]);
    await send(emma);
    expect(readRow(TWO, 'wren-2')).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren', voiceUuid: 'one-uuid' });
    expect(await onQwen(TWO, 'wren-2')).toBe(voice);
  });

  it('gives a row the shared id over that of a character whose link she only borrowed', async () => {
    await setUp(designed('three-uuid'));
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook(TWO, 2, [
      designed('bob-uuid', { name: 'Bob' }, 'bob'),
      row('wren', { voiceId: 'bob', voiceUuid: 'bob-uuid', matchedFrom: { confidence: 1 } }),
    ]);
    await send(emma);
    expect(readRow(TWO)).toMatchObject({ voiceId: 'wren', voiceUuid: 'one-uuid' });
  });

  it.each([['Kokoro', emma], ['a clear', null]])('%s leaves a row the id of her old voice under a link she only borrowed', async (_what, override) => {
    await setUp(designed('three-uuid'));
    writePt('qwen-bob', 'BOB-VOICE');
    writeBook(TWO, 2, [row('wren', { voiceId: 'bob', matchedFrom: { confidence: 1 }, ...oldVoice })]);
    const before = ids(readRow(TWO));
    await send(override);
    expect(ids(readRow(TWO))).toEqual(before);
    if (override) expect(await onQwen(TWO)).toBe('BOB-VOICE');
  });

  it('gives a row the shared id over one with no file behind it', async () => {
    await setUp(designed('three-uuid'));
    writeBook(TWO, 2, [row('wren', { voiceUuid: 'never-designed' })]);
    await send(emma);
    expect(readRow(TWO).voiceUuid).toBe('one-uuid');
  });

  describe('somebody else is on the voice of the opened book too', () => {
    const marlow = () => designed('one-uuid', { name: 'Marlow' }, 'marlow');

    it('the rows on that voice move to one copy together, and the others keep theirs', async () => {
      await setUp(designed('three-uuid'));
      writeBook(ONE, 1, [designed('one-uuid'), marlow()]);
      writeBook(TWO, 2, [designed('one-uuid', { voiceId: 'elsewhere' })]);
      const preview = previewVoiceIdFor('qwen-one-uuid', bookId(THREE), 'wren');
      const manifest = join(dirname(qwenVoicePtPath('x')), `${preview}.json`);
      writeFileSync(manifest, JSON.stringify({ rowMovedTo: 'qwen-three-uuid' }));

      await send(emma);

      const { voiceUuid } = readRow(ONE);
      expect(voiceUuid).not.toBe('one-uuid');
      expect(readRow(TWO).voiceUuid).toBe(voiceUuid);
      expect(readRow(THREE).voiceUuid).toBe('three-uuid');
      expect([await onQwen(ONE), await onQwen(TWO), await onQwen(THREE)]).toEqual(['ONE-VOICE', 'ONE-VOICE', 'THREE-VOICE']);
      expect(readRow(ONE, 'marlow').voiceUuid).toBe('one-uuid');
      /* A preview of a row that did not move is not told that it did. */
      expect(JSON.parse(readFileSync(manifest, 'utf8')).rowMovedTo).toBe('qwen-three-uuid');
    });

    it('a book on that voice keeps it when the opened one plays a My voice instead', async () => {
      await setUp(designed('three-uuid'));
      writeBook(ONE, 1, [designed('one-uuid', { overrideTtsVoices: { qwen: mySlot() } }), marlow()]);
      writeBook(TWO, 2, [designed('one-uuid')]);
      await send(emma);
      expect([await onQwen(ONE), await onQwen(TWO), await onQwen(THREE)]).toEqual([
        'LIBRARY-VOICE',
        'ONE-VOICE',
        'THREE-VOICE',
      ]);
      expect(readRow(ONE).voiceUuid).not.toBe('one-uuid');
      expect(readRow(TWO).overrideTtsVoices.qwen.name).toBe('qwen-one-uuid');
    });

    it('a book with no voice stays on one id with the opened one when that voice has no file', async () => {
      await setUp(designed('three-uuid'));
      rmSync(qwenVoicePtPath('qwen-one-uuid'));
      writeBook(ONE, 1, [designed('one-uuid'), marlow()]);
      await send(emma);
      expect(readRow(ONE).voiceUuid).not.toBe('one-uuid');
      expect(readRow(TWO).voiceUuid).toBe(readRow(ONE).voiceUuid);
    });

    it('a clear takes the opened row off that voice, as before', async () => {
      await setUp(designed('three-uuid'));
      writeBook(ONE, 1, [designed('one-uuid'), marlow()]);
      await send(null);
      expect(readRow(ONE)).not.toHaveProperty('voiceUuid');
      expect(readRow(THREE).voiceUuid).toBe('three-uuid');
    });
  });

  /* The drawer's own write, by voice id. */
  it.each(['series', 'workspace'].flatMap((scope) => [...others, null].map((o) => [scope, o?.engine ?? 'a clear', o] as const)))(
    'the write by voice id leaves every book its ids: scope %s, %s',
    async (scope, _engine, override) => {
      await setUp(designed('three-uuid'));
      const before = [ONE, TWO, THREE].map((t) => ids(readRow(t)));
      const res = await put('wren', { override, scope, bookId: bookId(ONE) });
      expect(res.status).toBeLessThan(300);
      expect([ONE, TWO, THREE].map((t) => ids(readRow(t)))).toEqual(before);
      if (override) expect([await onQwen(ONE), await onQwen(THREE)]).toEqual(['ONE-VOICE', 'THREE-VOICE']);
    },
  );
});

/* #7053 -- a design taken from a holder row speaks the holder's language, so it reaches no book of
   another one. In the library's order Book Three comes before Book Two. */
describe('a design another book holds, sent for real (#7053)', () => {
  const setLanguage = (t: string, language: string | undefined) => {
    const path = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), language }));
  };
  const threeBytes = () => readFileSync(castPath(THREE), 'utf8');
  /** Book One (Russian) has no voice, Book Two (Russian) a design, Book Three (English) `three`. */
  const setUp = (three: Row, two: Row = designed('two-uuid'), threeLanguage: string | undefined = 'en') => {
    writePt('qwen-two-uuid', 'TWO-VOICE');
    writePt('qwen-en-uuid', 'EN-VOICE');
    writeBook(ONE, 1, [row('wren')]);
    writeBook(TWO, 2, [two]);
    writeBook(THREE, 3, [three]);
    setLanguage(ONE, 'ru');
    setLanguage(TWO, 'ru');
    setLanguage(THREE, threeLanguage);
  };
  const written = async (name = 'qwen-two-uuid') => {
    const res = await revoice(name);
    expect(res.status).toBe(200);
    return res.body.updated.map((u: Row) => u.bookTitle).sort();
  };

  it('1: leaves a book of another language its own design', async () => {
    setUp(designed('en-uuid'));
    const before = threeBytes();
    expect(await written()).toEqual([ONE, TWO]);
    expect(threeBytes()).toBe(before);
    expect([heard(ONE), heard(TWO), heard(THREE)]).toEqual(['TWO-VOICE', 'TWO-VOICE', 'EN-VOICE']);
  });

  it('2: gives a book of another language with no voice none', async () => {
    setUp(row('wren'));
    const before = threeBytes();
    expect(await written()).toEqual([ONE, TWO]);
    expect(threeBytes()).toBe(before);
  });

  it('3: writes a book with no language set, as before', async () => {
    setUp(row('wren'), designed('two-uuid'), '');
    expect(await written()).toEqual([ONE, THREE, TWO]);
    expect(heard(THREE)).toBe('TWO-VOICE');
  });

  it('4: hands a My voice to every book', async () => {
    writePt('qwen-lib-1', 'LIBRARY-VOICE');
    await libraryEntry();
    onTestFinished(() => removeEntryDir('lib-1'));
    setUp(designed('en-uuid'), row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: mySlot() } }));
    expect(await written('qwen-lib-1')).toEqual([ONE, THREE, TWO]);
    expect(heard(THREE)).toBe('LIBRARY-VOICE');
  });

  it('5: takes the holder in the source\'s language before an earlier one in another', async () => {
    setUp(designed('two-uuid'));
    const before = threeBytes();
    expect(await written()).toEqual([ONE, TWO]);
    expect(threeBytes()).toBe(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['TWO-VOICE', 'TWO-VOICE']);
    expect(readRow(ONE).voiceUuid).toBe(readRow(TWO).voiceUuid);
  });

  it('6: takes a design with no language set beside an English design of another voice', async () => {
    setUp(designed('en-uuid'));
    setLanguage(TWO, '');
    const before = threeBytes();
    expect(await written()).toEqual([ONE, TWO]);
    expect(threeBytes()).toBe(before);
  });

  it('7: counts every language of the rows on a design with no language set', async () => {
    setUp(designed('two-uuid'));
    writeBook(ONE, 1, [designed('two-uuid')]);
    setLanguage(ONE, '');
    setLanguage(TWO, 'ru');
    expect(await written()).toEqual([ONE, THREE, TWO]);
  });

  it('8: leaves nobody out for a holder whose voice is in My voices', async () => {
    await libraryEntry({ voiceUuid: 'two-uuid' });
    onTestFinished(() => removeEntryDir('two-uuid'));
    setUp(row('wren'));
    expect(await written()).toEqual([ONE, THREE, TWO]);
  });
});

/* #7053 -- the window's marks for these are asserted in src/lib/merge-series-cast.test.ts. */
describe('the re-voice window over books of two languages, sent for real (#7053)', () => {
  const titles = [ONE, TWO, THREE];
  const states = () => languageStates(titles.map((t) => bookId(t)));
  const setUp = (name: string) => {
    const state = states().find((s) => s.name === name)!;
    for (const v of ['en-uuid', 'ru-uuid', 'shared', 'lib-1']) writePt(`qwen-${v}`, `VOICE-${v}`);
    state.books.forEach((b, i) => {
      writeBook(titles[i], i + 1, [b.row]);
      const path = join(bookDir(titles[i]), '.audiobook', 'state.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), language: b.language }));
    });
    const casts = () => state.books.map((_, i) => readFileSync(castPath(titles[i]), 'utf8'));
    return { state, casts, before: casts() };
  };
  const changed = (before: string[], now: string[]) => now.flatMap((c, i) => (c === before[i] ? [] : [i]));

  const saved = [
    'opened in English, Russian has a voice of its own',
    'opened in English, Russian has none',
    'a My voices voice',
    'a design from a book with no language set',
    'two Russian books and an English one',
    'an English row an approve would reach',
  ];
  it.each(saved)('writes the books the marks count and no other: %s', async (name) => {
    if (name === 'a My voices voice') {
      await libraryEntry();
      onTestFinished(() => removeEntryDir('lib-1'));
    }
    const { state, casts, before } = setUp(name);
    const res = await revoice(state.carried!);
    expect(res.status).toBe(200);
    expect(res.body.updated.map((u: Row) => u.bookId).sort()).toEqual(state.writes.map((i) => bookId(titles[i])).sort());
    /* A save of the voice a book is on already may leave its file as it was. */
    for (const i of changed(before, casts())) expect(state.writes).toContain(i);
  });

  it('leaves a cloned voice of another book as it is', async () => {
    await libraryEntry({ ...cloned });
    onTestFinished(() => removeEntryDir('lib-1'));
    const { state, casts, before } = setUp('a cloned voice');
    await revoice(state.carried!);
    expect(casts()[1]).toBe(before[1]);
  });

  it('hands a ready-made voice to every book', async () => {
    setUp('opened in English, Russian has none');
    writeBook(ONE, 1, [row('wren', { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } })]);
    const res = await request(app)
      .post(`/api/books/${bookId(ONE)}/cast/wren/voice-override-linked`)
      .send({ confirmLastVoice: true, override: { engine: 'kokoro', name: 'bf_emma' } });
    expect(res.status).toBe(200);
    expect(readRow(TWO).overrideTtsVoices.kokoro.name).toBe('bf_emma');
  });

  it('designs one for the Russian book and leaves the English design', async () => {
    designsDiffer();
    const { casts, before } = setUp('opened in Russian with no voice, designed in English');
    const made = await windowDesign(ONE, 'wren');
    expect(made.status).toBe(200);
    expect((await windowApprove(ONE, 'wren', made.body.voiceId)).status).toBe(200);
    expect(changed(before, casts())).toEqual([0]);
    expect(heard(TWO)).toBe('VOICE-en-uuid');
  });

  it('a new design changes nothing an English row plays', async () => {
    designsDiffer();
    setUp('an English row on the file a design would write');
    const made = await windowDesign(ONE, 'wren');
    expect(made.status).toBe(200);
    expect(heard(THREE)).toBe('VOICE-shared');
    expect((await windowApprove(ONE, 'wren', made.body.voiceId)).status).toBe(200);
    expect(heard(THREE)).toBe('VOICE-shared');
  });
});

describe('what the re-voice window says of an approve, done for real (#7053)', () => {
  const titles = [ONE, TWO, THREE];
  const arrange = (books: ApproveState['books']) => {
    designsDiffer();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    writePt('qwen-one-uuid', 'ONE-VOICE');
    writePt('qwen-two-uuid', 'TWO-VOICE');
    books.forEach((b, i) => {
      writeBook(titles[i], i + 1, [b.row as Row]);
      const path = join(bookDir(titles[i]), '.audiobook', 'state.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), language: b.language }));
    });
    return titles.map((t) => readFileSync(castPath(t), 'utf8'));
  };
  const changed = (before: string[]) => titles.flatMap((t, i) => (readFileSync(castPath(t), 'utf8') === before[i] ? [] : [i]));

  /* The book ids are known only once the workspace is. */
  const stateNamed = (name: string) => approveStates(titles.map((t) => bookId(t))).find((s) => s.name === name)!;
  /* The window's rows are these: a linked row is tested there as the server sends it. */
  const expectShownAs = async (books: ApproveState['books']) => {
    for (const [i, { shown }] of books.entries()) {
      if (shown) expect(await castAsRendered(readRows(titles[i]) as never[])).toEqual([shown]);
    }
  };

  /* #7100 - the voice a character is heard in, by what the screens are sent. */
  const playedIn = async (title: string): Promise<string> => {
    const [shown] = (await castAsRendered(readRows(title) as never[])) as Row[];
    return `${shown.ttsEngine}:${shown.overrideTtsVoices?.[shown.ttsEngine]?.name}`;
  };

  it.each(approveStates().map((s) => s.name))('%s', async (stateName) => {
    const s = stateNamed(stateName);
    if (s.carried === 'qwen-lib-1') {
      await libraryEntry();
      onTestFinished(() => removeEntryDir('lib-1'));
    }
    const before = arrange(s.books);
    if (s.carried === 'qwen-lib-1') writePt('qwen-lib-1', 'LIB-VOICE');
    await expectShownAs(s.books);
    const title = titles[s.from ?? s.opened];
    const linked = [0, 1, 2].filter((i) => !s.writes.includes(i));
    const played = await Promise.all(linked.map((i) => playedIn(titles[i])));
    const name = s.carried ?? (await windowDesign(title, 'wren')).body.voiceId;

    const res = await windowApprove(title, 'wren', name);

    expect(res.body.failed).toEqual([]);
    expect(res.body.updated.map((u: Row) => u.bookId).sort()).toEqual(s.writes.map((i) => bookId(titles[i])).sort());
    for (const i of [0, 1, 2]) {
      if (s.kept?.includes(i)) expect(readRow(titles[i]).overrideTtsVoices.qwen.name).not.toBe(name);
      else if (!s.writes.includes(i)) expect(readFileSync(castPath(titles[i]), 'utf8')).toBe(before[i]);
      else expect(readRow(titles[i]).overrideTtsVoices.qwen.name).toBe(name);
    }
    /* #7100 - the window names a linked character exactly when her voice changed, on any row. */
    const after = await Promise.all(linked.map((i) => playedIn(titles[i])));
    expect(linked.filter((_, j) => after[j] !== played[j])).toEqual(s.follows ?? []);
    /* #7100 - a design for one book leaves the file the other one plays. */
    if (!s.carried) expect(readPt('qwen-one-uuid')).toBe('ONE-VOICE');
  });

  it.each(approveStates().filter((s) => s.carried).map((s) => s.name))(
    'writes no other book when the reopened window approves again: %s',
    async (stateName) => {
      const s = stateNamed(stateName);
      if (s.carried === 'qwen-lib-1') {
        await libraryEntry();
        onTestFinished(() => removeEntryDir('lib-1'));
      }
      const before = arrange(approved(s));

      await windowApprove(titles[s.from ?? s.opened], 'wren', s.carried!);

      expect(changed(before).filter((i) => !s.writes.includes(i))).toEqual([]);
    },
  );

  it('refuses a Russian book a design with no language set that an English book plays', async () => {
    const before = arrange(sharedWithEnglish());

    const res = await windowApprove(ONE, 'wren', 'qwen-one-uuid');

    expect(res.body.updated).toEqual([]);
    expect(res.body.failed.find((f: Row) => f.bookId === bookId(ONE))?.error).toContain(refusal);
    expect(changed(before)).toEqual([]);
  });

  it('refuses it too when it only reads the design through its link', async () => {
    const books = linkedToSharedWithEnglish(titles.map((t) => bookId(t)));
    const before = arrange(books);
    await expectShownAs(books);

    const res = await windowApprove(ONE, 'wren', 'qwen-one-uuid');

    expect(res.body.updated).toEqual([]);
    expect(res.body.failed.find((f: Row) => f.bookId === bookId(ONE))?.error).toContain(refusal);
    expect(changed(before)).toEqual([]);
  });
});
