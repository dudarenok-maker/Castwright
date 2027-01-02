/* Shared mocks, fault state and fixtures for the re-voice window tests
   (qwen-voice.revoice-window*.test.ts). Every vi.mock of those tests lives here and only here:
   import this module FIRST in a test file, so the mocks are registered before anything they
   replace is loaded, and call setupRevoiceApp() at the file's top level.
   New cases: put them in the qwen-voice.revoice-window*.test.ts file whose subject they belong to
   (see the header of qwen-voice.revoice-window.test.ts). Add a helper here only when more than one
   file needs it. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
}));
vi.mock('../../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));

/* Lets one test fail the rename that saves a design. */
const renameFault = vi.hoisted(() => ({ staged: false }));
vi.mock('../../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: (src: string, dest: string): Promise<void> =>
      renameFault.staged && src.includes('qwen-staging-')
        ? Promise.reject(Object.assign(new Error('held open'), { code: 'EACCES' }))
        : actual.renameWithRetry(src, dest),
  };
});

/* Lets one test time out the next cast lock taken once `when` holds, with the real error class, or
   act just before the next lock on a list of casts. */
const lockFault = vi.hoisted(() => ({
  when: undefined as undefined | ((bookDir: string) => boolean),
  before: undefined as undefined | (() => void),
}));
vi.mock('../../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/cast-lock.js')>();
  const { LockAcquisitionTimeoutError } = await import('../../workspace/file-lock.js');
  return {
    ...actual,
    withCastLock: <T>(dir: string, fn: () => Promise<T>): Promise<T> => {
      if (!lockFault.when?.(dir)) return actual.withCastLock(dir, fn);
      lockFault.when = undefined;
      return Promise.reject(new LockAcquisitionTimeoutError(join(dir, '.audiobook', 'cast.json'), 10_000));
    },
    withCastLocks: <T>(dirs: string[], fn: () => Promise<T>): Promise<T> => {
      const run = lockFault.before;
      lockFault.before = undefined;
      run?.();
      return actual.withCastLocks(dirs, fn);
    },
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
vi.mock('../../workspace/voice-library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/voice-library.js')>();
  return {
    ...actual,
    isLibraryVoiceUuidOnRecheck: (uuid: Parameters<typeof actual.isLibraryVoiceUuidOnRecheck>[0]) => {
      hook.fire('asked');
      return actual.isLibraryVoiceUuidOnRecheck(uuid);
    },
  };
});
vi.mock('../../workspace/variant-base-rev.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/variant-base-rev.js')>();
  return {
    ...actual,
    recordCopiedFrom: async (...args: Parameters<typeof actual.recordCopiedFrom>): Promise<void> => {
      await actual.recordCopiedFrom(...args);
      hook.fire('copied');
    },
  };
});

/* #6665 -- the Nth look made under `from` that would find a path ending in `end` finds nothing. */
const hidden = vi.hoisted(() => ({ from: '', end: '', skip: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) => {
    const found = actual.existsSync(path);
    if (!found || !hidden.from || !String(path).replace(/\\/g, '/').endsWith(hidden.end)) return found;
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const stack = new Error().stack ?? '';
    Error.stackTraceLimit = limit;
    if (!stack.includes(hidden.from) || hidden.skip-- > 0) return found;
    hidden.from = '';
    return false;
  };
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});

/* Lets one test act after a read of the library for a voice's holders. */
const scanHook = vi.hoisted(() => ({ run: undefined as undefined | (() => Promise<void>) }));
vi.mock('../../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/voice-uuid-fork.js')>();
  return {
    ...actual,
    scanVoiceHolders: async (...args: Parameters<typeof actual.scanVoiceHolders>) => {
      const out = await actual.scanVoiceHolders(...args);
      await scanHook.run?.();
      return out;
    },
  };
});

/* Lets one test make a folder one that cannot be listed. */
const unlistable = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../workspace/scan-blind.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/scan-blind.js')>();
  return {
    ...actual,
    listDirsStrict: (dir: string): string[] => {
      if (dir === unlistable.dir) throw new actual.ScanBlindError(`cannot list ${dir}`);
      return actual.listDirsStrict(dir);
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const OLD_FOLDER = 'The Old Name';
const QWEN_KEY = 'qwen3-tts-0.6b';
const BROKEN = '{ not json';
const [ZERO, ONE, TWO, THREE] = ['Book Zero', 'Book One', 'Book Two', 'Book Three'];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test fixture type
type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let ptPath: (name: string) => string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test fixture type
let writeEntry: (e: any) => Promise<unknown>;
let recordPath: (voiceUuid: string) => string;
let separated: typeof import('../../workspace/separated-voices.js');
const fetchMock = vi.fn();
let renders = 0;
let moodRenders = 0;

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
  /* What an analysis leaves too: the proof that this book had a cast. */
  writeFileSync(file(t, 'manuscript-edits.json'), JSON.stringify({ sentences: [{ id: 1 }] }));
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
  post(t, 'wren/voice-override-linked', { confirmLastVoice: true, override: { engine: 'qwen', name } });
const updatedBooks = (res: { body: Row }): string[] => res.body.updated.map((u: Row) => u.bookTitle);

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

/* Call at the file's top level. */
function setupRevoiceApp(): void {
  beforeAll(async () => {
    process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
    workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-revoice-window-'));
    audioDir = mkdtempSync(join(tmpdir(), 'audiobook-revoice-window-audio-'));
    process.env.WORKSPACE_DIR = workspaceRoot;
    process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
    process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
    vi.stubGlobal('fetch', fetchMock);
    const { qwenVoiceRouter } = await import('../qwen-voice.js');
    const { voiceOverrideLinkedRouter } = await import('../voice-override-linked.js');
    const { castDeclineVoiceLinkRouter } = await import('../cast-decline-voice-link.js');
    const { castCopyVoiceRouter } = await import('../cast-copy-voice.js');
    const { voiceLibraryRouter } = await import('../voice-library.js');
    const { singleDesignRouter } = await import('../single-design.js');
    const { castDesignRouter } = await import('../cast-design.js');
    ({ writeEntry } = await import('../../workspace/voice-library.js'));
    ({ makeBookId, qwenVoicePtPath: ptPath, separatedVoicePath: recordPath } = await import('../../workspace/paths.js'));
    separated = await import('../../workspace/separated-voices.js');
    app = express();
    app.use(express.json());
    for (const router of [qwenVoiceRouter, voiceOverrideLinkedRouter, castDeclineVoiceLinkRouter, castCopyVoiceRouter])
      app.use('/api/books', router);
    for (const router of [singleDesignRouter, castDesignRouter]) app.use('/api/books', router);
    app.use('/api/voice-library', voiceLibraryRouter);
  });

  beforeEach(reset);
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => {
    vi.unstubAllGlobals();
    for (const dir of [workspaceRoot, audioDir])
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const name of ['WORKSPACE_DIR', 'VOICE_SAMPLE_AUDIO_DIR', 'USER_SETTINGS_FILE']) delete process.env[name];
  });
}

function reset() {
  for (const dir of ['books', 'voices', 'voice-library'])
    rmSync(join(workspaceRoot, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  folders.clear();
  hook.at = '';
  hidden.from = '';
  lockFault.when = undefined;
  lockFault.before = undefined;
  scanHook.run = undefined;
  unlistable.dir = '';
  renameFault.staged = false;
  renders = 0;
  moodRenders = 0;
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
    if (/mint-variant/.test(String(url)))
      writeFileSync(ptPath(JSON.parse(init?.body ?? '{}').variantVoiceId), `MOOD-${++moodRenders}`);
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
}

/* Book One is where the window is open; Two and Three follow it. */
/* A My voice assigned to Book One's row, with the rows of Two and Three left on their voice: what a
   library from before followers moved with an assignment holds (plan 317). */
async function assignToOneAlone(voiceUuid: string) {
  const casts = [TWO, THREE].map((t) => [file(t, 'cast.json'), readFileSync(file(t, 'cast.json'))] as const);
  const res = await request(app)
    .post(`/api/voice-library/${voiceUuid}/assign`)
    .send({ bookId: bookId(ONE), characterId: 'wren', modelKey: QWEN_KEY, confirmLastVoice: true });
  expect(res.status).toBe(200);
  for (const [path, bytes] of casts) writeFileSync(path, bytes);
}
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
  /* Book Three's own voice is not the "Don't reuse" one, and Book Zero may share it, so a
     re-voice started there leaves the character Books One and Two separated alone. */
  apartFromThree?: true;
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
    apartFromThree: true,
    apart: [[ZERO, 'wren', 'WREN-VOICE']],
    make: () => {
      series(on('u1', { declinedVoiceFrom: [bookId(ZERO)], declinedVoiceUuids: ['u1'] }), on('u1'));
      writeBook(ZERO, [wren(on('u1'))]);
    },
  },
  'a "Don\'t reuse" mark and no voice yet': {
    declined: true,
    apartFromThree: true,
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
      await assignToOneAlone('lib-1');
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

const repairable = (t: string): (() => void) => {
  const bytes = readFileSync(file(t, 'cast.json'));
  ways['a broken cast.json'](t);
  return () => writeFileSync(file(t, 'cast.json'), bytes);
};
const revoice = async (t: string) => {
  const made = await design({}, t);
  expect([made.status, made.body.error]).toEqual([200, undefined]);
  const res = await approve(made.body.voiceId, t);
  expect(res.body.failed).toEqual([]);
  return { res, words: `DESIGN-${renders}` };
};
const reuse = kinds['a "Don\'t reuse" voice'].make;
const sounds = () => [ONE, TWO, THREE].map((t) => heard(t));

/* The #6601 cases, one per kind of voice and way a book breaks. Split over two files by kind. */
function unreadableBookCases(kindNames: string[]) {
  describe('a design from the re-voice window beside a book that cannot be read (#6601)', () => {
    const table = kindNames.flatMap((kind) => Object.keys(ways).map((way) => [kind, way] as const));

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

      /* Repaired, the book sounds as it did, and the next re-voice includes it (#6712). */
      for (const [name, bytes] of files) writeFileSync(file(THREE, name), bytes);
      expect(heard(THREE)).toBe(threeHeard);
      const third = await design();
      expect([third.status, third.body.error]).toEqual([200, undefined]);
      const again = await approve(third.body.voiceId);
      expect(again.body.unreadableBooks).toEqual([]);
      expect(updatedBooks(again)).toEqual(expect.arrayContaining(clone ? [TWO, THREE] : [ONE, TWO, THREE]));
      expect([heard(TWO), heard(THREE)]).toEqual(['DESIGN-3', 'DESIGN-3']);
      expect(heard(ONE)).toBe(clone ? 'CLONED-ENTRY' : 'DESIGN-3');
      for (const [t, id, words] of apart) expect([t, id, heard(t, id)]).toEqual([t, id, words]);
    });
  });
}

export {
  renameFault,
  lockFault,
  hook,
  hidden,
  scanHook,
  unlistable,
  QWEN_KEY,
  ZERO,
  ONE,
  TWO,
  THREE,
  type Row,
  workspaceRoot,
  app,
  recordPath,
  separated,
  renders,
  folders,
  bookDir,
  file,
  bookId,
  readRow,
  readPt,
  writeBook,
  writeVoice,
  wren,
  bob,
  on,
  follows,
  heard,
  post,
  design,
  approve,
  updatedBooks,
  voiceFiles,
  expectKept,
  entry,
  setupRevoiceApp,
  reset,
  series,
  assignToOneAlone,
  BOB,
  withBob,
  type Kind,
  kinds,
  damage,
  ways,
  repairable,
  revoice,
  reuse,
  sounds,
  unreadableBookCases,
};
