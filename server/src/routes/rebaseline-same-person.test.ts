/* Plan 317 part 4 (#6597), rows 51 to 57: Wren carries `voiceId: bob`. A series-wide re-voice of
   her must not take Bob along unless the two are one person. "Bob is unchanged" is read from his
   row and from the bytes of the file it would render, after the write and after a design of Wren.
   STATES is one table for every series write: the rebaseline and "All books" of a My voice. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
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

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;
let qwenVoiceWavPath: (name: string) => string;
let writeEntry: typeof import('../workspace/voice-library.js').writeEntry;
let qwenStorageKey: typeof import('../tts/voice-mapping.js').qwenStorageKey;
const fetchMock = vi.fn();

const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, t);
const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const castPath = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
const readRow = (t: string, id: string): Row =>
  (JSON.parse(readFileSync(castPath(t), 'utf8')).characters as Row[]).find((c) => c.id === id)!;
/** The bytes of the file this row would render. */
const sound = (row: Row) => readFileSync(qwenVoicePtPath(qwenStorageKey(row as never, row.id)), 'utf8');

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

function writePt(uuid: string, bytes: string) {
  const path = qwenVoicePtPath(`qwen-${uuid}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

/** A row with a designed voice. */
const designed = (id: string, name: string, uuid: string, extra: Row = {}): Row => ({
  id,
  name,
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  voiceUuid: uuid,
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
  ...extra,
});

const wren = (extra: Row = {}, uuid = 'wren-uuid') => designed('wren', 'Wren', uuid, { voiceId: 'bob', ...extra });
const bob = (extra: Row = {}, uuid = 'bob-uuid') => designed('bob', 'Bob', uuid, extra);
const linkTo = (t: string, characterId: string) => ({
  matchedFrom: { bookId: bookId(t), characterId, bookTitle: t },
});

interface State {
  row: number;
  title: string;
  /** Writes the books. Wren is `wren` in `wrenIn`, Bob is `bob` in `bobIn`. */
  world: () => void;
  wrenIn: string;
  bobIn: string;
  /** The key the group gets. */
  key: string;
  bobChanges: boolean;
  /** Another row that is re-voiced with her. */
  also?: { book: string; id: string };
}

const STATES: State[] = [
  {
    row: 51,
    title: 'she has the own-voice mark; Bob is in another book',
    world: () => {
      writeBook('Book One', 1, [wren({ ownVoiceId: 'bob' })]);
      writeBook('Book Two', 2, [bob()]);
    },
    wrenIn: 'Book One',
    bobIn: 'Book Two',
    key: 'wren',
    bobChanges: false,
  },
  {
    row: 52,
    title: 'the own-voice mark and a full link to an earlier Wren; Bob is in her book',
    world: () => {
      writePt('old-uuid', 'OLD-VOICE');
      writeBook('Book One', 1, [designed('wren', 'Wren', 'old-uuid')]);
      writeBook('Book Two', 2, [wren({ ownVoiceId: 'bob', ...linkTo('Book One', 'wren') }), bob()]);
    },
    wrenIn: 'Book Two',
    bobIn: 'Book Two',
    key: 'wren',
    bobChanges: false,
    also: { book: 'Book One', id: 'wren' },
  },
  {
    row: 53,
    title: 'no mark, no link; Bob is in another book, on another file',
    world: () => {
      writeBook('Book One', 1, [wren()]);
      writeBook('Book Two', 2, [bob()]);
    },
    wrenIn: 'Book One',
    bobIn: 'Book Two',
    key: 'wren',
    bobChanges: false,
  },
  {
    row: 54,
    title: 'no mark, no link; both on the identical file',
    world: () => {
      writeBook('Book One', 1, [wren({}, 'bob-uuid')]);
      writeBook('Book Two', 2, [bob()]);
    },
    wrenIn: 'Book One',
    bobIn: 'Book Two',
    key: 'wren',
    bobChanges: false,
  },
  {
    row: 55,
    title: '`sharedVoiceId: bob`: she shares on purpose',
    world: () => {
      writeBook('Book One', 1, [wren({ sharedVoiceId: 'bob' }, 'bob-uuid')]);
      writeBook('Book Two', 2, [bob()]);
    },
    wrenIn: 'Book One',
    bobIn: 'Book Two',
    key: 'bob',
    bobChanges: true,
  },
  {
    row: 56,
    title: 'a full link from Wren to Bob',
    world: () => {
      writeBook('Book One', 1, [bob()]);
      writeBook('Book Two', 2, [wren(linkTo('Book One', 'bob'), 'bob-uuid')]);
    },
    wrenIn: 'Book Two',
    bobIn: 'Book One',
    key: 'bob',
    bobChanges: true,
  },
  {
    row: 57,
    title: 'Sparrow left a share with Wren (#6283) and is put back',
    world: () => {
      writePt('sparrow-uuid', 'SPARROW-VOICE');
      /* The one state with Wren on her own link id: a row that left a share with her is told by
         being on that id (rule 5), so a `voiceId` of `bob` could not reach it. */
      writeBook('Book One', 1, [wren({ voiceId: undefined })]);
      writeBook('Book Two', 2, [bob()]);
      writeBook('Book Three', 3, [
        designed('sparrow', 'Sparrow', 'sparrow-uuid', { voiceId: 'wren', ownVoiceId: 'wren' }),
      ]);
    },
    wrenIn: 'Book One',
    bobIn: 'Book Two',
    key: 'wren',
    bobChanges: false,
    also: { book: 'Book Three', id: 'sparrow' },
  },
];

/* The request the rebaseline modal sends: the source's own designed voice, by name. */
const rebaseline = (s: Pick<State, 'wrenIn'>) =>
  request(app)
    .post(`/api/books/${bookId(s.wrenIn)}/cast/wren/voice-override-linked`)
    .send({ confirmLastVoice: true, override: { engine: 'qwen', name: qwenStorageKey(readRow(s.wrenIn, 'wren') as never, 'wren') } });

const design = (t: string) =>
  request(app)
    .post(`/api/books/${bookId(t)}/cast/wren/design-voice`)
    .send({ modelKey: QWEN_KEY, sampleVoiceId: 'wren' });

const bobNow = (s: Pick<State, 'bobIn'>) => {
  const row = readRow(s.bobIn, 'bob');
  return { row, sound: sound(row) };
};

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-same-person-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-same-person-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  ({ makeBookId, qwenVoicePtPath, qwenVoiceWavPath } = await import('../workspace/paths.js'));
  ({ qwenStorageKey } = await import('../tts/voice-mapping.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/books', voiceOverrideLinkedRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
});

beforeEach(() => {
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
  writePt('wren-uuid', 'WREN-VOICE');
  writePt('bob-uuid', 'BOB-VOICE');
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe('the series rebaseline and Bob', () => {
  it.each(STATES)('row $row: $title', async (s) => {
    s.world();
    const before = bobNow(s);

    const res = await rebaseline(s);

    expect(res.status).toBe(200);
    expect(res.body.failed).toEqual([]);
    expect(res.body.canonicalVoiceId).toBe(s.key);
    expect(readRow(s.wrenIn, 'wren').voiceId).toBe(s.key);
    if (s.also) {
      const other = readRow(s.also.book, s.also.id);
      expect(other.voiceId).toBe(s.key);
      expect(other.voiceUuid).toBe(readRow(s.wrenIn, 'wren').voiceUuid);
      expect(other.ownVoiceId).toBeUndefined();
    }
    if (!s.bobChanges) expect(bobNow(s)).toEqual(before);

    expect((await design(s.wrenIn)).status).toBe(200);

    const wrenSound = sound(readRow(s.wrenIn, 'wren'));
    expect(wrenSound).toBe('STAGED-BY-SIDECAR');
    if (s.bobChanges) expect(bobNow(s).sound).toBe(wrenSound);
    else expect(bobNow(s)).toEqual(before);
  });
});

describe('who is outside the group', () => {
  it('a pair marked "Not the same character" with equal link ids is not one person', async () => {
    const veto = { notLinkedTo: [{ bookId: bookId('Book Two'), characterId: 'bob' }] };
    writeBook('Book One', 1, [wren({ sharedVoiceId: 'bob', ...veto })]);
    writeBook('Book Two', 2, [bob({ voiceId: 'bob', sharedVoiceId: 'bob' })]);
    const before = bobNow({ bobIn: 'Book Two' });

    const res = await rebaseline({ wrenIn: 'Book One' });

    expect(res.status).toBe(200);
    expect(res.body.canonicalVoiceId).toBe('wren');
    expect(res.body.updated.map((u: Row) => u.characterId)).toEqual(['wren']);
    expect(bobNow({ bobIn: 'Book Two' })).toEqual(before);
  });

  it('a Bob in an unconfirmed book counts: the group leaves his link id', async () => {
    writeBook('Book One', 1, [wren()]);
    writeBook('Book Two', 2, [bob()], { castConfirmed: false });
    const before = bobNow({ bobIn: 'Book Two' });

    const res = await rebaseline({ wrenIn: 'Book One' });

    expect(res.status).toBe(200);
    expect(res.body.canonicalVoiceId).toBe('wren');
    expect(bobNow({ bobIn: 'Book Two' })).toEqual(before);
  });

  it('a link to a character with another link id keeps her own, with nobody outside', async () => {
    writePt('elder-uuid', 'ELDER-VOICE');
    writeBook('Book One', 1, [designed('elder', 'Elder Wren', 'elder-uuid')]);
    writeBook('Book Two', 2, [wren({ voiceId: 'wren', ...linkTo('Book One', 'elder') })]);

    const res = await rebaseline({ wrenIn: 'Book Two' });

    expect(res.status).toBe(200);
    expect(res.body.canonicalVoiceId).toBe('wren');
    expect(readRow('Book One', 'elder').voiceId).toBe('wren');
  });

  it('with nobody else on her link id, the key stays', async () => {
    writeBook('Book One', 1, [wren()]);

    const res = await rebaseline({ wrenIn: 'Book One' });

    expect(res.status).toBe(200);
    expect(res.body.canonicalVoiceId).toBe('bob');
  });
});

/* "All books in the series" of a My voice, as the page sends it: the question first, then the
   answer with its digest. */
/* Bird and Sparrow share neither a name nor a link id. Each has a voice of its own, so a row the
   write passes over still speaks with that. */
const linkedToOneThird = (marks: { bird?: Row; sparrow?: Row } = {}) => {
  writePt('sparrow-uuid', 'SPARROW-VOICE');
  writeBook('Book One', 1, [bob()]);
  writeBook('Book Two', 2, [designed('wren', 'Bird', 'wren-uuid', { ...linkTo('Book One', 'bob'), ...marks.bird })]);
  writeBook('Book Three', 3, [
    designed('sparrow', 'Sparrow', 'sparrow-uuid', { ...linkTo('Book One', 'bob'), ...marks.sparrow }),
  ]);
};
const keptApart: Array<[string, () => { bird?: Row; sparrow?: Row }]> = [
  ['marked "Not the same character"', () => ({ sparrow: { notLinkedTo: [{ bookId: bookId('Book Two'), characterId: 'wren' }] } })],
  ['one declined that link with "Don\'t reuse"', () => ({ sparrow: { declinedVoiceFrom: [bookId('Book One')] } })],
];

describe('two characters linked to the same third one (owner decision, PR #6738)', () => {
  it('a re-voice of one gives the other its voice, now and at the next design', async () => {
    linkedToOneThird();
    const res = await rebaseline({ wrenIn: 'Book Two' });
    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect(sound(readRow('Book Three', 'sparrow'))).toBe('WREN-VOICE');
    expect((await design('Book Two')).status).toBe(200);
    expect(sound(readRow('Book Three', 'sparrow'))).toBe('STAGED-BY-SIDECAR');
  });

  it.each(keptApart)('a re-voice of one leaves the other alone: %s', async (_why, marks) => {
    linkedToOneThird(marks());
    const before = readRow('Book Three', 'sparrow');
    const res = await rebaseline({ wrenIn: 'Book Two' });
    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect((await design('Book Two')).status).toBe(200);
    expect(readRow('Book Three', 'sparrow')).toEqual(before);
    expect(sound(before)).toBe('SPARROW-VOICE');
  });
});

describe('"All books" of a My voice and Bob', () => {
  beforeEach(async () => {
    await writeEntry({
      voiceUuid: 'lib-new',
      name: 'Library Voice',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    writePt('lib-new', 'LIBRARY-VOICE');
  });

  const assign = (wrenIn: string, confirm: Row) =>
    request(app)
      .post('/api/voice-library/lib-new/assign')
      .send({ bookId: bookId(wrenIn), characterId: 'wren', modelKey: QWEN_KEY, confirm });
  const ask = (wrenIn: string) => assign(wrenIn, { series: 'all' });
  const answer = (wrenIn: string, asked: { body: Row }) =>
    assign(wrenIn, {
      replace: true,
      switchEngine: true,
      series: 'all',
      seriesDigest: asked.body.seriesDigest,
    });
  const assignAll = async (wrenIn: string) => answer(wrenIn, await ask(wrenIn));

  it('two characters linked to a third whose book waits for its analysis both get it, as in a re-voice', async () => {
    linkedToOneThird();
    const saved = join(bookDir('Book One'), '.audiobook');
    renameSync(join(saved, 'cast.json'), join(saved, 'cast-reuse-carryover.json'));

    const asked = await ask('Book Two');
    expect(asked.body.seriesBooks.map((b: Row) => b.bookId)).toEqual([bookId('Book Three')]);
    expect((await answer('Book Two', asked)).status).toBe(200);

    expect(readRow('Book Three', 'sparrow').overrideTtsVoices.qwen.libraryUuid).toBe('lib-new');
  });

  it.each(STATES)('row $row: $title', async (s) => {
    s.world();
    const before = bobNow(s);

    const asked = await ask(s.wrenIn);
    expect(asked.status).toBe(409);
    if (!s.bobChanges && s.bobIn !== s.wrenIn) {
      expect(asked.body.seriesBooks.map((b: Row) => b.bookId)).not.toContain(bookId(s.bobIn));
    }
    const res = await answer(s.wrenIn, asked);

    expect(res.status).toBe(200);
    const written = readRow(s.wrenIn, 'wren');
    expect(written.voiceId).toBe(s.key);
    expect(written.overrideTtsVoices.qwen.libraryUuid).toBe('lib-new');
    if (s.also) {
      const other = readRow(s.also.book, s.also.id);
      expect(other.voiceId).toBe(s.key);
      expect(other.voiceUuid).toBe(written.voiceUuid);
      expect(other.ownVoiceId).toBeUndefined();
      expect(other.overrideTtsVoices.qwen.libraryUuid).toBe('lib-new');
    }
    if (s.bobChanges) {
      expect(readRow(s.bobIn, 'bob').overrideTtsVoices.qwen.libraryUuid).toBe('lib-new');
      expect(readRow(s.bobIn, 'bob').voiceUuid).toBe(written.voiceUuid);
    } else expect(bobNow(s)).toEqual(before);

    expect((await design(s.wrenIn)).status).toBe(200);

    const wrenSound = sound(readRow(s.wrenIn, 'wren'));
    expect(wrenSound).toBe('STAGED-BY-SIDECAR');
    if (s.bobChanges) expect(bobNow(s).sound).toBe(wrenSound);
    else expect(bobNow(s)).toEqual(before);
  });

  it('a character linked to the same third one gets the voice, and the next design', async () => {
    linkedToOneThird();
    expect((await assignAll('Book Two')).status).toBe(200);
    expect(readRow('Book Three', 'sparrow').overrideTtsVoices.qwen.libraryUuid).toBe('lib-new');
    expect((await design('Book Two')).status).toBe(200);
    expect(sound(readRow('Book Three', 'sparrow'))).toBe('STAGED-BY-SIDECAR');
  });

  it.each(keptApart)('a character linked to the same third one is left alone: %s', async (_why, marks) => {
    linkedToOneThird(marks());
    const before = readRow('Book Three', 'sparrow');
    const asked = await ask('Book Two');
    expect(asked.body.seriesBooks.map((b: Row) => b.bookId)).not.toContain(bookId('Book Three'));
    expect((await answer('Book Two', asked)).status).toBe(200);
    expect((await design('Book Two')).status).toBe(200);
    expect(readRow('Book Three', 'sparrow')).toEqual(before);
    expect(sound(before)).toBe('SPARROW-VOICE');
  });

  it('a written row kept apart by the picked row still counts as inside: the key stays', async () => {
    writeBook('Book One', 1, [
      wren({ sharedVoiceId: 'bob', declinedVoiceFrom: [bookId('Book Two')] }, 'bob-uuid'),
    ]);
    writeBook('Book Two', 2, [bob({ voiceId: 'bob', sharedVoiceId: 'bob' })]);

    expect((await assignAll('Book One')).status).toBe(200);

    expect(readRow('Book One', 'wren').voiceId).toBe('bob');
    expect(readRow('Book Two', 'bob').voiceId).toBe('bob');
    expect(readRow('Book Two', 'bob').overrideTtsVoices.qwen.libraryUuid).toBe('lib-new');
  });

  it('a row that plays the library voice and keeps a designed Qwen voice takes its sound along', async () => {
    writeFileSync(qwenVoiceWavPath('qwen-lib-new__master'), 'REF-CLIP');
    writePt('three-uuid', 'THREE-VOICE');
    const coqui = { name: 'xtts-lib-new', libraryUuid: 'lib-new', provenance: 'designed' };
    writeBook('Book One', 1, [wren({}, 'bob-uuid')]);
    writeBook('Book Two', 2, [bob()]);
    for (const [title, position, uuid] of [
      ['Book Three', 3, 'bob-uuid'],
      ['Book Four', 4, 'bob-uuid'],
      ['Book Five', 5, 'three-uuid'],
    ] as const) {
      writeBook(title, position, [
        wren(
          { ttsEngine: 'coqui', overrideTtsVoices: { coqui, qwen: { name: `qwen-${uuid}` } } },
          uuid,
        ),
      ]);
    }
    const before = bobNow({ bobIn: 'Book Two' });

    expect((await assignAll('Book One')).status).toBe(200);

    const shared = readRow('Book One', 'wren').voiceUuid;
    expect(shared).not.toBe('bob-uuid');
    for (const title of ['Book Three', 'Book Four']) {
      const row = readRow(title, 'wren');
      expect(row.voiceUuid).toBe(shared);
      expect(row.overrideTtsVoices).toEqual({ coqui, qwen: { name: `qwen-${shared}` } });
      expect(sound(row)).toBe('BOB-VOICE');
    }
    /* Another file cannot sit under the shared uuid: it gets a copy of its own. */
    const five = readRow('Book Five', 'wren');
    expect(five.voiceUuid).not.toBe(shared);
    expect(five.voiceUuid).not.toBe('three-uuid');
    expect(five.overrideTtsVoices.qwen.name).toBe(`qwen-${five.voiceUuid}`);
    expect(sound(five)).toBe('THREE-VOICE');
    expect(bobNow({ bobIn: 'Book Two' })).toEqual(before);
  });

  it('a row that keeps a designed Qwen voice is not copied when the uuid stays', async () => {
    writeFileSync(qwenVoiceWavPath('qwen-lib-new__master'), 'REF-CLIP');
    const coqui = { name: 'xtts-lib-new', libraryUuid: 'lib-new', provenance: 'designed' };
    const overrideTtsVoices = { coqui, qwen: { name: 'qwen-wren-uuid' } };
    writeBook('Book One', 1, [wren()]);
    writeBook('Book Two', 2, [wren({ ttsEngine: 'coqui', overrideTtsVoices })]);

    expect((await assignAll('Book One')).status).toBe(200);

    expect(readRow('Book Two', 'wren').voiceUuid).toBe('wren-uuid');
    expect(readRow('Book Two', 'wren').overrideTtsVoices).toEqual(overrideTtsVoices);
  });

  it('a row with a designed Qwen voice of its own keeps that when the uuid stays', async () => {
    writeFileSync(qwenVoiceWavPath('qwen-lib-new__master'), 'REF-CLIP');
    writePt('three-uuid', 'THREE-VOICE');
    const coqui = { name: 'xtts-lib-new', libraryUuid: 'lib-new', provenance: 'designed' };
    const plays = (uuid: string) => ({ ttsEngine: 'coqui', overrideTtsVoices: { coqui, qwen: { name: `qwen-${uuid}` } } });
    writeBook('Book One', 1, [wren()]);
    writeBook('Book Two', 2, [wren(plays('wren-uuid'))]);
    writeBook('Book Three', 3, [wren(plays('three-uuid'), 'three-uuid')]);
    writeBook('Book Four', 4, [wren(plays('three-uuid'), 'three-uuid')]);

    expect((await assignAll('Book One')).status).toBe(200);

    expect(readRow('Book One', 'wren').voiceUuid).toBe('wren-uuid');
    expect(readRow('Book Two', 'wren').voiceUuid).toBe('wren-uuid');
    const three = readRow('Book Three', 'wren');
    expect(sound(three)).toBe('THREE-VOICE');
    expect(three.overrideTtsVoices).toEqual({ coqui, qwen: { name: `qwen-${three.voiceUuid}` } });
    /* Two rows on one file stay together. */
    expect(readRow('Book Four', 'wren').voiceUuid).toBe(three.voiceUuid);

    /* The next design of the picked row writes the shared file, not hers. */
    expect((await design('Book One')).status).toBe(200);
    expect(sound(readRow('Book Three', 'wren'))).toBe('THREE-VOICE');
  });

  /* Neither change below touches the picked row or a listed book. */
  it.each<[string, () => void]>([
    ['the key', () => writeBook('Book One', 1, [wren(), bob({ voiceUuid: undefined, overrideTtsVoices: {} })])],
    ['the uuid', () => writeBook('Book Two', 2, [designed('zed', 'Zed', 'wren-uuid')])],
  ])('asks to try again when %s changes between the plan and the lock', async (_what, change) => {
    writeBook('Book One', 1, [wren()]);
    const asked = await ask('Book One');
    const before = readRow('Book One', 'wren');
    const jobs = await import('../workspace/book-op-lock.js');
    const real = jobs.withBookOps;
    const spy = vi.spyOn(jobs, 'withBookOps').mockImplementation((ids, fn, opts) => {
      change();
      return real(ids, fn, opts);
    });
    try {
      const res = await answer('Book One', asked);
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('try again');
    } finally {
      spy.mockRestore();
    }
    expect(readRow('Book One', 'wren')).toEqual(before);
  });
});
