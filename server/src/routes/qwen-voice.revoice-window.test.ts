/* #6601 -- a design from the re-voice window beside a book of the series that cannot be read:
   it changes no byte of a voice file that book may use, whatever kind of voice the row has and
   whatever is wrong with the book. Approve then puts the readable books on the new voice, and
   nobody else loses a voice. Driven through the real design and approve routes. */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));

/* Lets one test fail the rename that saves a design. */
const renameFault = vi.hoisted(() => ({ staged: false }));
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: (src: string, dest: string): Promise<void> =>
      renameFault.staged && src.includes('qwen-staging-')
        ? Promise.reject(Object.assign(new Error('held open'), { code: 'EACCES' }))
        : actual.renameWithRetry(src, dest),
  };
});

/* Lets one test act once a voice is copied, before any row is written, or once a rendered design
   asks whether the row is on a My voices entry, before it reads the row to move it off. */
const hook = vi.hoisted(() => ({
  run: () => {},
  at: '' as '' | 'copied' | 'rendering' | 'asked',
  fire(at: string) {
    if (this.at !== at) return;
    this.at = '';
    this.run();
  },
}));
vi.mock('../workspace/voice-library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-library.js')>();
  return {
    ...actual,
    isLibraryVoiceUuid: (uuid: Parameters<typeof actual.isLibraryVoiceUuid>[0]) => {
      hook.fire('asked');
      return actual.isLibraryVoiceUuid(uuid);
    },
  };
});
vi.mock('../workspace/variant-base-rev.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/variant-base-rev.js')>();
  return {
    ...actual,
    recordCopiedFrom: async (...args: Parameters<typeof actual.recordCopiedFrom>): Promise<void> => {
      await actual.recordCopiedFrom(...args);
      hook.fire('copied');
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const OLD_FOLDER = 'The Old Name';
const QWEN_KEY = 'qwen3-tts-0.6b';
const BROKEN = '{ not json';
const [ZERO, ONE, TWO, THREE] = ['Book Zero', 'Book One', 'Book Two', 'Book Three'];

type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let ptPath: (name: string) => string;
let writeEntry: (e: any) => Promise<unknown>;
let separated: typeof import('../workspace/separated-voices.js');
const fetchMock = vi.fn();
let renders = 0;

/* The series folder each book lies in, when it is not called what the series is. */
const folders = new Map<string, string>();
const bookDir = (t: string) => join(workspaceRoot, 'books', AUTHOR, folders.get(t) ?? SERIES, t);
const file = (t: string, name: string) => join(bookDir(t), '.audiobook', name);
const bookId = (t: string) => makeBookId(AUTHOR, SERIES, t);
const readRow = (t: string, id = 'wren'): Row =>
  JSON.parse(readFileSync(file(t, 'cast.json'), 'utf8')).characters.find((c: Row) => c.id === id);
const readPt = (name: string) => readFileSync(ptPath(name), 'utf8');

function writeBook(t: string, rows: Row[], extra: Row = {}) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    file(t, 'state.json'),
    JSON.stringify({
      bookId: bookId(t),
      manuscriptId: `m_${t}`,
      title: t,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra,
    }),
  );
  writeFileSync(join(bookDir(t), 'manuscript.txt'), 'placeholder');
  writeFileSync(file(t, 'cast.json'), JSON.stringify({ characters: rows }));
}

/* A voice's whole base family, each file with its own bytes. */
function writeVoice(key: string, words: string) {
  mkdirSync(dirname(ptPath(key)), { recursive: true });
  writeFileSync(ptPath(key), words);
  writeFileSync(ptPath(key).replace(/\.pt$/, '.json'), JSON.stringify({ voiceId: key, instruct: words }));
  writeFileSync(ptPath(`${key}__master`).replace(/\.pt$/, '.wav'), `${words}-WAV`);
  writeFileSync(ptPath(`${key}__1.7b`), `${words}-17B`);
}

const wren = (extra: Row = {}): Row => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ttsEngine: 'qwen',
  ...extra,
});
const bob = (extra: Row = {}): Row => wren({ id: 'bob', name: 'Bob', ...extra });
const on = (uuid: string, extra: Row = {}): Row => ({
  voiceUuid: uuid,
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
  ...extra,
});
const follows = (t: string): Row => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren', confidence: 1 } });

/* The file the render reads for a row; '' for a row with no voice. */
function keyPlayed(row: Row): string {
  const slot = row.overrideTtsVoices?.qwen;
  if (slot?.libraryUuid) return `qwen-${slot.libraryUuid}`;
  if (!slot?.name) return '';
  return `qwen-${row.voiceUuid ?? row.voiceId ?? row.id}`;
}
const heard = (t: string, id = 'wren'): string => {
  const key = keyPlayed(readRow(t, id));
  return key && existsSync(ptPath(key)) ? readPt(key) : '';
};

const post = (t: string, path: string, body: Row) =>
  request(app).post(`/api/books/${bookId(t)}/cast/${path}`).send(body);
const design = (extra: Row = {}, t = ONE) =>
  post(t, 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', moveOffUnreadable: true, ...extra });
const approve = (name: string, t = ONE) =>
  post(t, 'wren/voice-override-linked', { override: { engine: 'qwen', name } });

/* Every voice file, by name. */
function voiceFiles(): Record<string, string> {
  const dir = dirname(ptPath('x'));
  return Object.fromEntries(
    readdirSync(dir, { withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => [f.name, readFileSync(join(dir, f.name), 'base64')]),
  );
}
function expectKept(before: Record<string, string>) {
  const now = voiceFiles();
  for (const [name, bytes] of Object.entries(before)) expect([name, now[name]]).toEqual([name, bytes]);
}

async function entry(voiceUuid: string, provenance: 'designed' | 'cloned') {
  await writeEntry({
    voiceUuid,
    name: 'Library Voice',
    provenance,
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready' } },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...(provenance === 'cloned'
      ? {
          consent: {
            personName: 'Della',
            relationship: 'self',
            permittedUse: 'personal',
            attestedAt: '2026-01-01T00:00:00.000Z',
            attestedBy: 'Della',
          },
        }
      : {}),
  });
  writeVoice(`qwen-${voiceUuid}`, `${provenance.toUpperCase()}-ENTRY`);
}

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-revoice-window-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-revoice-window-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  ({ makeBookId, qwenVoicePtPath: ptPath } = await import('../workspace/paths.js'));
  separated = await import('../workspace/separated-voices.js');
  app = express();
  app.use(express.json());
  for (const router of [qwenVoiceRouter, voiceOverrideLinkedRouter, castDeclineVoiceLinkRouter])
    app.use('/api/books', router);
  app.use('/api/voice-library', voiceLibraryRouter);
});

beforeEach(() => {
  for (const dir of ['books', 'voices', 'voice-library'])
    rmSync(join(workspaceRoot, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  folders.clear();
  hook.at = '';
  renameFault.staged = false;
  renders = 0;
  fetchMock.mockReset();
  /* The stand-in engine: each render writes other bytes, in every file it makes. */
  fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
    if (/design-voice/.test(String(url))) {
      const key = JSON.parse(init?.body ?? '{}').voiceId;
      const words = `DESIGN-${++renders}`;
      if (hook.at === 'rendering') hook.at = 'asked';
      mkdirSync(dirname(ptPath(key)), { recursive: true });
      writeFileSync(ptPath(key), words);
      writeFileSync(ptPath(key).replace(/\.pt$/, '.json'), JSON.stringify({ voiceId: key, instruct: words }));
      writeFileSync(ptPath(`${key}__master`).replace(/\.pt$/, '.wav'), `${words}-WAV`);
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
      json: async () => ({}),
    };
  });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

afterAll(() => {
  vi.unstubAllGlobals();
  for (const dir of [workspaceRoot, audioDir])
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const name of ['WORKSPACE_DIR', 'VOICE_SAMPLE_AUDIO_DIR', 'USER_SETTINGS_FILE']) delete process.env[name];
});

/* Book One is where the window is open; Two and Three follow it. */
function series(one: Row, rest: Row = one, others: Row[] = []) {
  writeVoice('qwen-u1', 'WREN-VOICE');
  writeBook(ONE, [wren(one), ...others]);
  for (const t of [TWO, THREE]) writeBook(t, [wren({ ...rest, ...follows(ONE) })]);
}
const BOB = on('u-bob');
const withBob = () => writeVoice('qwen-u-bob', 'BOB-VOICE');

interface Kind {
  make: () => void | Promise<void>;
  /* The other rows that must sound as before, with what they play. */
  apart?: Array<[book: string, id: string, words: string]>;
  /* Approve leaves Book One on its clone. */
  clone?: true;
  /* The voice stays a "Don't reuse" one on every key it moves to. */
  declined?: true;
}

const kinds: Record<string, Kind> = {
  'an ordinary shared voice': { make: () => series(on('u1')) },
  "a voice recorded as the book's own": {
    make: async () => {
      await separated.recordSeparatedVoice('u1', { bookId: bookId(ONE), editEpoch: '' });
      series(on('u1'));
    },
  },
  'a "Don\'t reuse" voice': {
    declined: true,
    apart: [[ZERO, 'wren', 'WREN-VOICE']],
    make: async () => {
      series(on('u1', follows(ZERO)), on('u1'));
      writeBook(ZERO, [wren(on('u1'))]);
      const res = await post(ONE, 'wren/decline-voice-link', { fromBookId: bookId(ZERO) });
      expect(res.status).toBe(200);
      const own = readRow(ONE).voiceUuid;
      expect(own).not.toBe('u1');
      expect(readRow(THREE).voiceUuid).toBe(own);
      writeVoice(`qwen-${own}`, 'SEPARATE-VOICE');
    },
  },
  'a "Don\'t reuse" mark from before the records, on the voice it declined': {
    declined: true,
    apart: [[ZERO, 'wren', 'WREN-VOICE']],
    make: () => {
      series(on('u1', { declinedVoiceFrom: [bookId(ZERO)], declinedVoiceUuids: ['u1'] }), on('u1'));
      writeBook(ZERO, [wren(on('u1'))]);
    },
  },
  'a "Don\'t reuse" mark and no voice yet': {
    declined: true,
    make: () => {
      series({ declinedVoiceFrom: [bookId(ZERO)] }, {});
      rmSync(ptPath('qwen-u1'));
      writeBook(ZERO, [wren(BOB)]);
      withBob();
    },
    apart: [[ZERO, 'wren', 'BOB-VOICE']],
  },
  'a marked group with followers': {
    apart: [[ONE, 'bob', 'WREN-VOICE']],
    make: () => series(on('u1', { voiceId: 'bob', ownVoiceId: 'bob' }), on('u1', { voiceId: 'bob' }), [bob(on('u1'))]),
  },
  'a marked row alone': {
    apart: [[ONE, 'bob', 'BOB-VOICE']],
    make: () => {
      series(on('u1', { voiceId: 'bob', ownVoiceId: 'bob' }), {}, [bob(BOB)]);
      withBob();
      writeBook(TWO, [wren()]);
      writeBook(THREE, [wren(on('u1'))]);
    },
  },
  'a My voices entry, assigned over her own voice': {
    make: async () => {
      series(on('u1'));
      await entry('lib-1', 'designed');
      const res = await request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId(ONE), characterId: 'wren', modelKey: QWEN_KEY });
      expect(res.status).toBe(200);
      expect(heard(ONE)).toBe('DESIGNED-ENTRY');
    },
  },
  'a My voices entry, assigned over a "Don\'t reuse" voice': {
    declined: true,
    make: async () => {
      await separated.recordSeparatedVoice('u1');
      const slot = { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' };
      series({ voiceUuid: 'u1', overrideTtsVoices: { qwen: slot } }, on('u1'));
      await entry('lib-1', 'designed');
    },
  },
  'a My voices entry under her own uuid': {
    make: async () => {
      await entry('lib-1', 'designed');
      series(on('lib-1'));
    },
  },
  'a clone from My voices, over her own voice': {
    clone: true,
    make: async () => {
      const slot = { name: 'qwen-lib-c', libraryUuid: 'lib-c', provenance: 'cloned' };
      series({ voiceUuid: 'u1', overrideTtsVoices: { qwen: slot } }, on('u1'));
      await entry('lib-c', 'cloned');
    },
  },
  'a borrowed link on the voice it borrows': {
    apart: [[ONE, 'bob', 'WREN-VOICE']],
    make: () => series(on('u1', { voiceId: 'bob', matchedFrom: { confidence: 1 } }), on('u1'), [bob(on('u1'))]),
  },
  'a borrowed link over a voice of her own': {
    apart: [[ONE, 'bob', 'BOB-VOICE']],
    make: () => {
      withBob();
      series(on('u1', { voiceId: 'bob', matchedFrom: { confidence: 1 } }), {}, [bob(BOB)]);
      writeBook(TWO, [wren()]);
      writeBook(THREE, [wren(on('u1'))]);
    },
  },
  'a borrowed link and no uuid': {
    apart: [[ONE, 'bob', 'BOB-VOICE']],
    make: () => {
      const slot = { overrideTtsVoices: { qwen: { name: 'qwen-bob' } } };
      series({ voiceId: 'bob', matchedFrom: { confidence: 1 }, ...slot }, { voiceId: 'bob', ...slot }, [bob(slot)]);
      writeVoice('qwen-bob', 'BOB-VOICE');
    },
  },
  'a row with a uuid and no slot': { make: () => series({ voiceUuid: 'u1' }, on('u1')) },
  'a row still on the key of its id': {
    make: () => {
      series({ overrideTtsVoices: { qwen: { name: 'qwen-wren' } } });
      writeVoice('qwen-wren', 'LEGACY-VOICE');
    },
  },
  'a row with no voice at all': { make: () => series({}) },
};

const damage: Array<[string, string, string | null]> = ['cast.json', 'state.json'].flatMap((name) => [
  [`a broken ${name}`, name, BROKEN] as [string, string, string],
  [`a missing ${name}`, name, null] as [string, string, null],
  [`a ${name} that holds null`, name, 'null'] as [string, string, string],
  [`a ${name} that holds {}`, name, '{}'] as [string, string, string],
]);
const ways: Record<string, (t: string) => void> = Object.fromEntries(
  damage.map(([label, name, content]) => [
    label,
    (t: string) => (content === null ? rmSync(file(t, name)) : writeFileSync(file(t, name), content)),
  ]),
);
/* The readable books lie in a folder with another name; the broken one in the series' own. */
for (const label of ['a broken cast.json', 'a broken state.json'])
  ways[`${label}, in the folder its series name gives`] = (t) => {
    for (const other of [ZERO, ONE, TWO].filter((b) => existsSync(bookDir(b)))) {
      const from = bookDir(other);
      folders.set(other, OLD_FOLDER);
      mkdirSync(dirname(bookDir(other)), { recursive: true });
      renameSync(from, bookDir(other));
    }
    ways[label](t);
  };

describe('a design from the re-voice window beside a book that cannot be read (#6601)', () => {
  const table = Object.keys(kinds).flatMap((kind) => Object.keys(ways).map((way) => [kind, way] as const));

  it.each(table)('%s, beside %s', async (kind, way) => {
    const { make, apart = [], clone, declined } = kinds[kind];
    await make();
    const files = ['cast.json', 'state.json'].map((name) => [name, readFileSync(file(THREE, name))] as const);
    const threeHeard = heard(THREE);
    ways[way](THREE);
    const before = voiceFiles();

    const first = await design();
    expect([first.status, first.body.error]).toEqual([200, undefined]);
    expectKept(before);
    const second = await design(); // Regenerate
    expect([second.status, second.body.error]).toEqual([200, undefined]);
    expectKept(before);
    expect(readPt(second.body.voiceId)).toBe('DESIGN-2');
    expect(separated.isDeclineSeparatedVoiceSync(readRow(ONE).voiceUuid, false)).toBe(!!declined);

    const res = await approve(second.body.voiceId);
    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual([THREE]);
    expectKept(before);
    if (clone) {
      expect(res.body.failed.map((f: Row) => [f.bookId, f.reason])).toEqual([[bookId(ONE), 'clone_protected']]);
      expect(heard(ONE)).toBe('CLONED-ENTRY');
      expect(readRow(ONE).overrideTtsVoices.qwen.provenance).toBe('cloned');
    } else {
      expect(res.body.failed).toEqual([]);
      expect(heard(ONE)).toBe('DESIGN-2');
    }
    expect(heard(TWO)).toBe('DESIGN-2');
    for (const [t, id, words] of apart) expect([t, id, heard(t, id)]).toEqual([t, id, words]);

    /* Repaired, the book sounds as it did. */
    for (const [name, bytes] of files) writeFileSync(file(THREE, name), bytes);
    expect(heard(THREE)).toBe(threeHeard);
  });
});

/* The window and the refusal of any other design (#6429) go by the same list of books. */
it.each(Object.keys(ways))('a design from the drawer is refused beside %s', async (way) => {
  series(on('u1'));
  ways[way](THREE);
  const before = voiceFiles();
  const res = await design({ moveOffUnreadable: false });
  expect(res.status).toBe(500);
  expect(res.body.error).toMatch(/Book Three" in this series could not be read/);
  expectKept(before);
});

describe('the ways such a design can go wrong (#6601)', () => {
  /* What the page's "Assign" of Bob's voice writes, made while the voice is being copied. */
  const linkToBob = () => {
    const cast = JSON.parse(readFileSync(file(ONE, 'cast.json'), 'utf8'));
    cast.characters = cast.characters.map((c: Row) =>
      c.id === 'wren' ? wren(on('u-bob', { voiceId: 'bob', matchedFrom: { confidence: 1 } })) : c,
    );
    writeFileSync(file(ONE, 'cast.json'), JSON.stringify(cast));
  };

  it('a link made while the row leaves its voice: the design is not saved over the linked one', async () => {
    series(on('u1'), on('u1'), [bob(BOB)]);
    withBob();
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hook, { at: 'copied', run: linkToBob });
    const res = await design();
    expect(hook.at).toBe('');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/voice changed while it was being designed/);
    expectKept(before);
    expect(heard(ONE, 'bob')).toBe('BOB-VOICE');
  });

  it('the same link while a marked group moves, in a design from the drawer', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    withBob();
    const rows = [wren(on('u1', { voiceId: 'cara', ownVoiceId: 'cara' })), bob(BOB), wren(on('u1', { id: 'cara', name: 'Cara' }))];
    writeBook(ONE, rows);
    writeBook(TWO, [wren(on('u1', { voiceId: 'cara', ...follows(ONE) }))]);
    const before = voiceFiles();
    Object.assign(hook, { at: 'copied', run: linkToBob });
    const res = await design({ moveOffUnreadable: false });
    expect(hook.at).toBe('');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/voice changed while it was being designed/);
    expectKept(before);
  });

  it('the same link just before a row leaves a My voices entry', async () => {
    await entry('lib-1', 'designed');
    withBob();
    writeBook(ONE, [wren(on('lib-1')), bob(BOB)]);
    const before = voiceFiles();
    Object.assign(hook, { at: 'rendering', run: linkToBob });
    const res = await design();
    expect(hook.at).toBe('');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/voice changed while it was being designed/);
    expectKept(before);
  });

  it('a book renamed while the rows move is found again, and nobody is left behind', async () => {
    series(on('u1'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hook, {
      at: 'copied',
      run: () => {
        const state = JSON.parse(readFileSync(file(TWO, 'state.json'), 'utf8'));
        writeFileSync(file(TWO, 'state.json'), JSON.stringify({ ...state, bookId: `${state.bookId}-renamed` }));
      },
    });
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expectKept(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-1', 'DESIGN-1']);
  });

  /* A clone whose slot lost its library id: only its mark still says what it is. */
  const damagedClone = {
    voiceUuid: 'u1',
    overrideTtsVoices: { qwen: { name: 'qwen-u1', provenance: 'cloned' } },
  };

  it('a clone that lost its library id is refused before anything is rendered, and keeps its mark', async () => {
    series(damagedClone, on('u1'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const row = readRow(ONE);
    const res = await design();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/My voices file that cannot be copied/);
    expect(renders).toBe(0);
    expectKept(before);
    expect(readRow(ONE)).toEqual(row);
  });

  it('a follower that is such a clone is left as it is', async () => {
    series(on('u1'));
    writeBook(TWO, [wren({ ...damagedClone, ...follows(ONE) })]);
    ways['a broken cast.json'](THREE);
    const row = readRow(TWO);
    expect((await design()).status).toBe(200);
    expect(readRow(TWO)).toEqual(row);
  });

  it('a Regenerate that moved the row and then failed: Approve takes the design before it', async () => {
    series(on('u1'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const first = await design();
    renameFault.staged = true;
    expect((await design()).status).not.toBe(200);
    renameFault.staged = false;
    expect(`qwen-${readRow(ONE).voiceUuid}`).not.toBe(first.body.voiceId);
    const res = await approve(first.body.voiceId);
    expect([res.status, res.body.failed]).toEqual([207, []]);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-1', 'DESIGN-1']);
    expectKept(before);
  });

  it('a book whose own cast is not confirmed leaves the voice too, alone', async () => {
    series(on('u1'));
    writeBook(ONE, [wren(on('u1'))], { castConfirmed: false });
    await separated.recordSeparatedVoice('u1', { bookId: bookId(ONE), editEpoch: '' });
    ways['a missing cast.json'](THREE);
    const before = voiceFiles();
    expect((await design()).status).toBe(200);
    expectKept(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-1', 'WREN-VOICE']);
  });

  it.each([
    ['a folder with neither file', () => rmSync(file(THREE, 'state.json'))],
    ['a book whose cast is not confirmed yet', () => writeBook(THREE, [], { castConfirmed: false })],
  ])('%s is not a book that cannot be read', async (_label, make) => {
    series(on('u1'));
    make();
    rmSync(file(THREE, 'cast.json'));
    const res = await design();
    expect(res.body.voiceId).toBe('qwen-u1');
    const saved = await approve('qwen-u1');
    expect([saved.status, saved.body.unreadableBooks]).toEqual([200, []]);
  });

  /* Approve never reaches it, so it is not named; its rows may be on the voice all the same. */
  it('an unconfirmed book with a broken cast.json keeps its voice and is not named', async () => {
    series(on('u1'));
    writeBook(THREE, [], { castConfirmed: false });
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const res = await design();
    expect(res.status).toBe(200);
    expectKept(before);
    expect((await approve(res.body.voiceId)).body.unreadableBooks).toEqual([]);
  });
});

/* #6597 against #6601 -- Book Two was moved along by the window, so she is not "left behind"
   while Book One's slot still names the My voice. An assignment with no window design after it
   is the user's choice, and protects her. */
describe('a follower the window moved along with a character on a My voice (#6597, #6776)', () => {
  const assign = async (voiceUuid: string) => {
    const res = await request(app)
      .post(`/api/voice-library/${voiceUuid}/assign`)
      .send({ bookId: bookId(ONE), characterId: 'wren', modelKey: QWEN_KEY });
    expect(res.status).toBe(200);
  };
  const drawer = () => design({ moveOffUnreadable: false });
  const stateJson = () => readFileSync(file(THREE, 'state.json'));
  async function onMyVoice() {
    await kinds['a My voices entry, assigned over a "Don\'t reuse" voice'].make();
    const good = stateJson();
    ways['a broken state.json'](THREE);
    return () => writeFileSync(file(THREE, 'state.json'), good);
  }

  it('Regenerate twice, then Approve: both play the last design', async () => {
    await onMyVoice();
    const before = voiceFiles();
    let name = '';
    for (let i = 0; i < 3; i++) name = (await design()).body.voiceId;
    expectKept(before);
    const res = await approve(name);
    expect([res.status, res.body.failed]).toEqual([207, []]);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGN-3', 'DESIGN-3']);
  });

  it('the window closed without Approve: a later design of the character still takes her along', async () => {
    const repair = await onMyVoice();
    await design();
    await design();
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGNED-ENTRY', 'DESIGN-2']);
    repair();
    expect((await drawer()).status).toBe(200);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGNED-ENTRY', 'DESIGN-3']);
  });

  it('a My voice assigned after the window: her next design leaves the follower as she was', async () => {
    const repair = await onMyVoice();
    const name = (await design()).body.voiceId;
    await approve(name);
    repair();
    await entry('lib-2', 'designed');
    await assign('lib-1');
    const two = heard(TWO);
    expect((await drawer()).status).toBe(200);
    expect(heard(TWO)).toBe(two);
    expect(heard(ONE)).toBe('DESIGNED-ENTRY');
  });

  it('a My voice assigned with no window design, beside a broken book: her file is not written', async () => {
    series(on('u1'));
    await entry('lib-1', 'designed');
    await assign('lib-1');
    ways['a broken state.json'](THREE);
    const before = voiceFiles();
    await drawer();
    expectKept(before);
    expect([heard(ONE), heard(TWO)]).toEqual(['DESIGNED-ENTRY', 'WREN-VOICE']);
  });

  it('a row that was itself left behind leaves a broken book with her follower, links kept', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    writeVoice('qwen-u0', 'ZERO-VOICE');
    writeBook(ZERO, [wren(on('u0'))]);
    writeBook(ONE, [wren(on('u1', follows(ZERO)))]);
    writeBook(TWO, [wren(on('u1', follows(ONE)))]);
    writeBook(THREE, [wren()]);
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expectKept(before);
    expect([heard(ZERO), heard(TWO)]).toEqual(['ZERO-VOICE', 'DESIGN-1']);
    expect(readRow(ONE).matchedFrom).toEqual(follows(ZERO).matchedFrom);
    expect(readRow(TWO).matchedFrom).toEqual(follows(ONE).matchedFrom);
  });

  it('a follower waiting to be analysed again is moved in the carryover with her group', async () => {
    series(on('u1', { voiceId: 'wren', ownVoiceId: 'wren' }), on('u1', { voiceId: 'wren' }));
    renameSync(file(TWO, 'cast.json'), file(TWO, 'cast-reuse-carryover.json'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expectKept(before);
    const waiting = JSON.parse(readFileSync(file(TWO, 'cast-reuse-carryover.json'), 'utf8'))
      .characters[0];
    expect(waiting.voiceUuid).toBe(readRow(ONE).voiceUuid);
    expect(waiting.voiceUuid).not.toBe('u1');
    expect(existsSync(file(TWO, 'cast.json'))).toBe(false);
  });
});

/* Plan 317 rows 51 to 57, at the design route's own mint: an equal link id ties nobody. */
describe("a design's mint and a row tied only by the link id (#6776)", () => {
  const shared = { voiceId: 'choir', overrideTtsVoices: { qwen: { name: 'qwen-choir' } } };

  it.each([
    ['another book', TWO],
    ['her own book', ONE],
  ])('leaves Bob in %s on his voice', async (_where, book) => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared), ...(book === ONE ? [bob(shared)] : [])]);
    if (book === TWO) writeBook(TWO, [bob(shared)]);
    const res = await design({ moveOffUnreadable: false });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(readRow(book, 'bob').voiceUuid).toBeUndefined();
    expect(heard(book, 'bob')).toBe('CHOIR-VOICE');
    expect(heard(ONE)).toBe('DESIGN-1');
  });

  it('still takes the same character of another book along', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared)]);
    writeBook(TWO, [wren(shared)]);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(heard(TWO)).toBe('DESIGN-1');
  });
});

/* #6621 -- an unconfirmed book, a character with her own voice mark on a file that an unlinked
   character of the same book also uses. */
it('an unconfirmed book: a character with her own mark is designed, the other keeps her voice', async () => {
  writeVoice('qwen-u1', 'WREN-VOICE');
  writeBook(ONE, [wren(on('u1', { voiceId: 'wren', ownVoiceId: 'wren' })), bob(on('u1'))], {
    castConfirmed: false,
  });
  const res = await design({ moveOffUnreadable: false });
  expect([res.status, res.body.error]).toEqual([200, undefined]);
  expect([heard(ONE), heard(ONE, 'bob')]).toEqual(['DESIGN-1', 'WREN-VOICE']);
});
