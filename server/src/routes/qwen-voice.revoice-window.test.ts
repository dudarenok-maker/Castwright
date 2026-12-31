/* #6601 -- a design from the re-voice window beside a book of the series that cannot be read:
   it changes no byte of a voice file that book may use, whatever kind of voice the row has and
   whatever is wrong with the book. Approve then puts the readable books on the new voice, and
   nobody else loses a voice. Driven through the real design and approve routes. */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

/* Lets one test time out the next cast lock taken once `when` holds, with the real error class, or
   act just before the next lock on a list of casts. */
const lockFault = vi.hoisted(() => ({
  when: undefined as undefined | ((bookDir: string) => boolean),
  before: undefined as undefined | (() => void),
}));
vi.mock('../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/cast-lock.js')>();
  const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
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
vi.mock('../workspace/voice-library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-library.js')>();
  return {
    ...actual,
    isLibraryVoiceUuidOnRecheck: (uuid: Parameters<typeof actual.isLibraryVoiceUuidOnRecheck>[0]) => {
      hook.fire('asked');
      return actual.isLibraryVoiceUuidOnRecheck(uuid);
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
vi.mock('../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-uuid-fork.js')>();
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
vi.mock('../workspace/scan-blind.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/scan-blind.js')>();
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

type Row = Record<string, any>;

let workspaceRoot: string;
let audioDir: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let ptPath: (name: string) => string;
let writeEntry: (e: any) => Promise<unknown>;
let recordPath: (voiceUuid: string) => string;
let separated: typeof import('../workspace/separated-voices.js');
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
  const { castCopyVoiceRouter } = await import('./cast-copy-voice.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { castDesignRouter } = await import('./cast-design.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  ({ makeBookId, qwenVoicePtPath: ptPath, separatedVoicePath: recordPath } = await import('../workspace/paths.js'));
  separated = await import('../workspace/separated-voices.js');
  app = express();
  app.use(express.json());
  for (const router of [qwenVoiceRouter, voiceOverrideLinkedRouter, castDeclineVoiceLinkRouter, castCopyVoiceRouter])
    app.use('/api/books', router);
  for (const router of [singleDesignRouter, castDesignRouter]) app.use('/api/books', router);
  app.use('/api/voice-library', voiceLibraryRouter);
});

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
beforeEach(reset);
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

describe('a repaired book and the next re-voice (#6712)', () => {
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

  it.each(Object.keys(kinds).flatMap((kind) => [TWO, THREE].map((t) => [kind, t] as const)))(
    '%s, re-voiced again from %s',
    async (kind, from) => {
      const { make, clone, apartFromThree, apart = [] } = kinds[kind];
      await make();
      const repair = repairable(THREE);
      const first = await design();
      await approve(first.body.voiceId);
      repair();

      if (from === THREE && apartFromThree) {
        const { words } = await revoice(THREE);
        expect(sounds()).toEqual(['DESIGN-1', 'DESIGN-1', words]);
        return;
      }
      const made = await design({}, from);
      expect([made.status, made.body.error]).toEqual([200, undefined]);
      const res = await approve(made.body.voiceId, from);
      expect(updatedBooks(res)).toEqual(expect.arrayContaining(clone ? [TWO, THREE] : [ONE, TWO, THREE]));
      expect(sounds()).toEqual([clone ? 'CLONED-ENTRY' : 'DESIGN-2', 'DESIGN-2', 'DESIGN-2']);
      for (const [t, id, words] of apart) expect([t, id, heard(t, id)]).toEqual([t, id, words]);
    },
  );

  /* #6597 -- Wren plays Bob's file and is marked "Not the same character" as him. The re-voice that
     passed the broken book moved her off; once repaired, it is still on his file. */
  const onBobs: Record<string, { wren: () => Row; rest: () => Row; bobIn: string }> = {
    'with followers, a voice of her own': {
      wren: () => on('u-bob', { voiceId: 'wren', ownVoiceId: 'wren' }),
      rest: () => on('u-bob', { voiceId: 'wren' }),
      bobIn: ZERO,
    },
    'with followers, a voice of her own beside her link to an earlier book': {
      wren: () => on('u-bob', { voiceId: 'wren', ownVoiceId: 'wren', ...follows(ZERO) }),
      rest: () => on('u-bob', { voiceId: 'wren' }),
      bobIn: ZERO,
    },
    "with followers, a voice of her own under Bob's link id": {
      wren: () => on('u-bob', { voiceId: 'bob', ownVoiceId: 'bob' }),
      rest: () => on('u-bob', { voiceId: 'bob' }),
      bobIn: ONE,
    },
    'with a borrowed link': {
      wren: () => on('u-bob', { voiceId: 'bob' }),
      rest: () => on('u-bob', { voiceId: 'bob' }),
      bobIn: ONE,
    },
    'with followers, no mark of her own': {
      wren: () => on('u-bob'),
      rest: () => on('u-bob'),
      bobIn: ZERO,
    },
  };
  /* The books on disk, Book Three broken; answers its repair. */
  const onBobsFile = (kind: string): (() => void) => {
    const { wren: hers, rest, bobIn } = onBobs[kind];
    const marked = { notLinkedTo: [{ bookId: bookId(bobIn), characterId: 'bob' }] };
    withBob();
    writeVoice('qwen-u-zero', 'ZERO-VOICE');
    writeBook(ONE, [wren({ ...hers(), ...marked }), ...(bobIn === ONE ? [bob(BOB)] : [])]);
    for (const t of [TWO, THREE]) writeBook(t, [wren({ ...rest(), ...follows(ONE), ...marked })]);
    writeBook(ZERO, [wren(on('u-zero')), ...(bobIn === ZERO ? [bob(BOB)] : [])]);
    return repairable(THREE);
  };
  const uses: Record<string, () => Promise<unknown>> = {
    'the window': async () => {
      const { words } = await revoice(THREE);
      expect(sounds()).toEqual([words, words, words]);
    },
    'the drawer': async () => {
      expect((await design({ moveOffUnreadable: false }, THREE)).status).toBe(200);
      expect(heard(THREE)).toBe(`DESIGN-${renders}`);
    },
  };
  it.each(Object.keys(onBobs).flatMap((kind) => Object.keys(uses).map((way) => [kind, way] as const)))("marked different from Bob, on his file, %s: a design from %s in the repaired book leaves his voice alone", async (kind, way) => {
    const { bobIn } = onBobs[kind];
    const repair = onBobsFile(kind);
    await revoice(ONE);
    expect(heard(bobIn, 'bob')).toBe('BOB-VOICE');
    repair();
    expect(heard(THREE)).toBe('BOB-VOICE');

    await uses[way]();

    expect(heard(bobIn, 'bob')).toBe('BOB-VOICE');
  });

  it.each(Object.keys(onBobs))('marked different from Bob, on his file, %s: a design of Bob leaves her as she sounds', async (kind) => {
    const { bobIn } = onBobs[kind];
    const repair = onBobsFile(kind);
    const { words } = await revoice(ONE);
    repair();

    const made = await post(bobIn, 'bob/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'bob' });
    expect([made.status, made.body.error]).toEqual([200, undefined]);

    expect(heard(bobIn, 'bob')).toBe(`DESIGN-${renders}`);
    expect(sounds()).toEqual([words, words, 'BOB-VOICE']);
  });

  const dontReuse = Object.keys(kinds).filter((kind) => kinds[kind].declined);
  it.each(dontReuse.flatMap((kind) => ['still broken', 'repaired first'].map((when) => [kind, when] as const)))(
    '%s: a move that stops after Book Two, tried again with Book Three %s, leaves nobody behind',
    async (kind, when) => {
      const { make, apart = [] } = kinds[kind];
      await make();
      const was = readRow(TWO).voiceUuid;
      const repair = repairable(THREE);
      lockFault.when = (dir) => dir === bookDir(ONE) && readRow(TWO).voiceUuid !== was;
      expect((await design()).status).toBe(500);
      expect(lockFault.when).toBeUndefined();
      expect(readRow(TWO).voiceUuid).not.toBe(readRow(ONE).voiceUuid);

      if (when === 'repaired first') repair();
      const { res, words } = await revoice(ONE);
      const all = when === 'repaired first' ? [ONE, TWO, THREE] : [ONE, TWO];
      expect(updatedBooks(res)).toEqual(expect.arrayContaining(all));
      for (const t of all) expect([t, heard(t)]).toEqual([t, words]);
      for (const [t, id, sound] of apart) expect([t, id, heard(t, id)]).toEqual([t, id, sound]);
    },
  );

  it.each([
    ['the book between two others', TWO, ONE, () => writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })])],
    ['the book the others follow', ONE, TWO, () => {}],
  ] as const)('%s is the broken one: the other two get the voice, and it joins once repaired', async (_label, broken, from, relink) => {
    await reuse();
    relink();
    const before = voiceFiles();
    const repair = repairable(broken);
    const first = await revoice(from);
    expectKept(before);
    expect(first.res.body.unreadableBooks).toEqual([broken]);
    for (const t of [ONE, TWO, THREE].filter((b) => b !== broken)) expect([t, heard(t)]).toEqual([t, first.words]);
    repair();
    expect(heard(broken)).toBe('SEPARATE-VOICE');
    const { words } = await revoice(from);
    expect(sounds()).toEqual([words, words, words]);
    expect(heard(ZERO)).toBe('WREN-VOICE');
  });

  it('she now follows a book that follows the one she was separated from: her own followers still join', async () => {
    const half = 'Book Half';
    await reuse();
    writeBook(half, [wren(on('u1', follows(ZERO)))]);
    writeBook(ONE, [wren({ ...readRow(ONE), ...follows(half) })]);
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    const { words } = await revoice(ONE);
    expect(sounds()).toEqual([words, words, words]);
    expect([heard(ZERO), heard(half)]).toEqual(['WREN-VOICE', 'WREN-VOICE']);
  });

  it('an Approve with no new design leaves the old voice to the broken book, which joins once repaired', async () => {
    await reuse();
    const own = `qwen-${readRow(ONE).voiceUuid}`;
    const repair = repairable(THREE);
    expect((await approve(own)).body.unreadableBooks).toEqual([THREE]);
    for (const t of [ONE, TWO]) expect(`qwen-${readRow(t).voiceUuid}`).not.toBe(own);
    repair();
    const { words } = await revoice(ONE);
    expect(sounds()).toEqual([words, words, words]);
  });

  /* The user separates people after the app split the voice: that always wins. */
  const separations: Array<[string, () => Promise<unknown> | void]> = [
    ['Book Three declined Book One', () => post(THREE, 'wren/decline-voice-link', { fromBookId: bookId(ONE) })],
    ['Book One declined Book Three', () => post(ONE, 'wren/decline-voice-link', { fromBookId: bookId(THREE) })],
    [
      'Book Three was linked by hand to another person',
      () => {
        const link = { bookId: bookId(ONE), characterId: 'bob', confidence: 1 };
        writeBook(THREE, [wren({ ...readRow(THREE), matchedFrom: link })]);
      },
    ],
    [
      'the two were marked as different people',
      () => {
        writeBook(THREE, [wren({ ...readRow(THREE), notLinkedTo: [{ bookId: bookId(ONE), characterId: 'wren' }] })]);
      },
    ],
    [
      'Book Three declined the voice Book One is on, from another book',
      () => {
        const mark = { declinedVoiceFrom: [bookId(ZERO)], declinedVoiceUuids: [readRow(ONE).voiceUuid] };
        writeBook(THREE, [wren({ ...readRow(THREE), ...mark })]);
      },
    ],
    [
      'Book Three was given another voice',
      () => {
        withBob();
        writeBook(THREE, [wren({ ...readRow(THREE), ...BOB })]);
      },
    ],
  ];
  it.each(separations.flatMap(([label, act]) => [ONE, TWO].map((from) => [label, from, act] as const)))(
    '%s after the repair: a re-voice from %s leaves her apart',
    async (_label, from, act) => {
      await reuse();
      const repair = repairable(THREE);
      await revoice(ONE);
      repair();
      await act();
      const words = heard(THREE);
      const { res } = await revoice(from);
      expect(updatedBooks(res)).not.toContain(THREE);
      expect(heard(THREE)).toBe(words);
      expect(heard(ONE)).toBe(heard(TWO));
    },
  );

  /* A voice the user gives a row is hers alone, whenever it was given. `control`: the same steps
     with every book readable; a book it does not reach, a broken book must not make it reach. */
  const gives: Record<string, (t: string) => Promise<{ status: number }>> = {
    'a My voices entry for "Only this book"': async (t) => {
      await entry('lib-9', 'designed');
      const confirm = { replace: true, switchEngine: true, series: 'book' };
      const body = { bookId: bookId(t), characterId: 'wren', modelKey: QWEN_KEY, confirm };
      return request(app).post('/api/voice-library/lib-9/assign').send(body);
    },
    'a copy of another voice': async (t) => {
      writeVoice('qwen-u-cara', 'CARA-VOICE');
      writeBook('Book Cara', [wren(on('u-cara', { id: 'cara', name: 'Cara' }))], { series: 'The Salt Road' });
      return post(t, 'wren/copy-voice', { sourceBookId: bookId('Book Cara'), sourceCharacterId: 'cara', replace: true });
    },
    'a "Don\'t reuse"': async (t) => {
      const fromBookId = readRow(t).matchedFrom?.bookId ?? bookId(t === ONE ? TWO : ONE);
      return post(t, 'wren/decline-voice-link', { fromBookId });
    },
  };
  type When = 'before' | 'while' | 'after';
  const voiceOf = (t: string) => {
    const { voiceUuid, overrideTtsVoices } = readRow(t);
    return { voiceUuid, overrideTtsVoices, words: heard(t) };
  };
  async function played(make: Kind['make'], chain: boolean, way: string, row: string, from: string, when: When, broken?: string) {
    vi.restoreAllMocks();
    reset();
    await make();
    if (chain) writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })]);
    const give = async () => (await gives[way](row)).status;
    let given = when === 'before' ? await give() : 0;
    const repair = broken ? repairable(broken) : () => {};
    const first = await design({}, from);
    await approve(first.body.voiceId, from);
    if (when === 'while') given = await give();
    repair();
    if (when === 'after') given = await give();
    const before = voiceOf(row);
    const made = await design({}, from);
    const res = await approve(made.body.voiceId, from);
    return { given, updated: updatedBooks(res), before, after: voiceOf(row) };
  }
  /* Each step costs two designs, so the broken book is the one with the given voice, or while it is
     given the third one, and only one kind is listed. */
  const ALL = [ONE, TWO, THREE];
  const kind = 'a "Don\'t reuse" voice';
  const givenTo = [[false, Object.keys(gives)[0]], ...Object.keys(gives).map((way) => [true, way])] as Array<[boolean, string]>;
  /* One test per row and moment: all of them in one went over the time limit on Windows CI. */
  const moments = ALL.flatMap((row) => (['before', 'while', 'after'] as const).map((when) => [row, when] as const));
  it.each(givenTo.flatMap(([chain, way]) => moments.map(([row, when]) => [chain, way, row, when] as const)))(
    'a "Don\'t reuse" voice (a chain: %s): %s given to %s (%s the break) is never taken away by a re-voice of another',
    async (chain, way, row, when) => {
      const taken: string[] = [];
      for (const from of ALL.filter((t) => t !== row)) {
        const broken = when === 'while' ? ALL.find((t) => t !== row && t !== from) : row;
        const got = await played(kinds[kind].make, chain, way, row, from, when, broken);
        const label = `${row} ${when} from ${from}`;
        /* Beside a broken book of hers some of these answer an error and write nothing. */
        if (when === 'while' && got.given !== 200) continue;
        expect([label, got.given]).toEqual([label, 200]);
        if (!got.updated.includes(row)) {
          if (JSON.stringify(got.before) !== JSON.stringify(got.after)) taken.push(`${label}: changed`);
          continue;
        }
        const control = await played(kinds[kind].make, chain, way, row, from, when);
        if (!control.updated.includes(row)) taken.push(`${label}: joined`);
      }
      expect(taken).toEqual([]);
    },
  );

  it('a design from the drawer separates her beside a book that lost its file, which joins once restored', async () => {
    await kinds['a "Don\'t reuse" mark from before the records, on the voice it declined'].make();
    const bytes = readFileSync(file(THREE, 'cast.json'));
    ways['a missing cast.json'](THREE);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(readRow(ONE).voiceUuid).not.toBe('u1');
    writeFileSync(file(THREE, 'cast.json'), bytes);
    const { words } = await revoice(ONE);
    expect(sounds()).toEqual([words, words, words]);
    expect(heard(ZERO)).toBe('WREN-VOICE');
  });

  it('a separation that leaves nobody behind records no split', async () => {
    await kinds['a "Don\'t reuse" mark from before the records, on the voice it declined'].make();
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(readRow(ONE).voiceUuid).not.toBe('u1');
    expect(separated.readSplitFromSync(readRow(ONE).voiceUuid)).toEqual([]);
  });

  it('a "Don\'t reuse" pressed while a book had lost its file stays: that book does not take her back', async () => {
    await reuse();
    writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })]);
    const bytes = readFileSync(file(THREE, 'cast.json'));
    ways['a missing cast.json'](THREE);
    expect((await post(TWO, 'wren/decline-voice-link', { fromBookId: bookId(ONE) })).status).toBe(200);
    writeFileSync(file(THREE, 'cast.json'), bytes);
    const { res } = await revoice(THREE);
    expect(updatedBooks(res)).not.toContain(TWO);
    expect(heard(TWO)).toBe('SEPARATE-VOICE');
  });

  it('a voice designed for a book before its cast was confirmed is hers alone, also once confirmed', async () => {
    await reuse();
    writeBook(THREE, [readRow(THREE)], { castConfirmed: false });
    const repair = repairable(TWO);
    expect((await design({}, THREE)).status).toBe(200);
    repair();
    writeBook(THREE, [readRow(THREE)]);
    const words = heard(THREE);
    const { res } = await revoice(ONE);
    expect(updatedBooks(res)).not.toContain(THREE);
    expect(heard(THREE)).toBe(words);
  });

  it('a "Don\'t reuse" pressed in the repaired book leaves her on the voice only she is on now', async () => {
    await reuse();
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    const { voiceUuid } = readRow(THREE);
    expect((await post(THREE, 'wren/decline-voice-link', { fromBookId: bookId(ONE) })).status).toBe(200);
    expect(readRow(THREE).voiceUuid).toBe(voiceUuid);
  });

  it.each([
    ['the voice Book One is on now', (): string => readRow(ONE).voiceUuid],
    ['a voice only Book One was on before', (): string => separated.readSplitFromSync(readRow(ONE).voiceUuid)[0].replace('qwen-', '')],
  ] as const)('Book Three declined %s: a re-voice of either leaves the other', async (_label, uuid) => {
    for (const from of [ONE, THREE]) {
      await reuse();
      const repair = repairable(THREE);
      await revoice(ONE);
      repair();
      const mark = { declinedVoiceFrom: [bookId(ZERO)], declinedVoiceUuids: [uuid()] };
      writeBook(THREE, [wren({ ...readRow(THREE), ...mark })]);
      const other = from === ONE ? THREE : ONE;
      const { res } = await revoice(from);
      expect([from, updatedBooks(res).includes(other)]).toEqual([from, false]);
    }
  });

  it('a My voices entry assigned to the repaired row without the question stays', async () => {
    await reuse();
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    await entry('lib-9', 'designed');
    const body = { bookId: bookId(THREE), characterId: 'wren', modelKey: QWEN_KEY };
    expect((await request(app).post('/api/voice-library/lib-9/assign').send(body)).status).toBe(200);
    const { res } = await revoice(ONE);
    expect(updatedBooks(res)).not.toContain(THREE);
    expect(heard(THREE)).toBe('DESIGNED-ENTRY');
  });

  it.each([
    ['a readable book was on the first copy, so the second one names it', [ONE], [ONE, TWO, THREE]],
    ['nobody readable was on the first copy: neither record leads to the other voice', [ONE, THREE], [ONE, THREE]],
  ] as const)('two halves split one after the other: %s', async (_label, broken, reached) => {
    await reuse();
    const repairs = broken.map((t) => repairable(t));
    await revoice(TWO);
    for (const repair of repairs) repair();
    const again = repairable(TWO);
    await revoice(ONE);
    again();
    const { res } = await revoice(ONE);
    expect(updatedBooks(res).sort()).toEqual([...reached].sort());
  });

  it('a folder of another author that cannot be listed: Approve saves, and joins nobody more', async () => {
    await reuse();
    const repair = repairable(THREE);
    await revoice(ONE);
    repair();
    unlistable.dir = join(workspaceRoot, 'books', 'Somebody Else');
    mkdirSync(unlistable.dir, { recursive: true });
    const res = await approve(`qwen-${readRow(ONE).voiceUuid}`);
    expect([res.status, res.body.failed]).toEqual([200, []]);
    expect(updatedBooks(res)).toEqual([ONE, TWO]);
    expect(heard(THREE)).toBe('SEPARATE-VOICE');
  });

  it.each([
    ['Book Three is marked as somebody else than Book One', THREE, () => ({ notLinkedTo: [{ bookId: bookId(ONE), characterId: 'wren' }] })],
    ['Book One is marked as somebody else than Book Three', ONE, () => ({ notLinkedTo: [{ bookId: bookId(THREE), characterId: 'wren' }] })],
    ['Book Three declined Book One', THREE, () => ({ declinedVoiceFrom: [bookId(ONE)] })],
    ['Book One declined Book Three', ONE, () => ({ declinedVoiceFrom: [bookId(THREE)] })],
  ] as const)('%s, and follows the broken book between them: a design from Book One leaves her voice', async (_label, t, mark) => {
    await reuse();
    writeBook(THREE, [wren({ ...readRow(THREE), ...follows(TWO) })]);
    writeBook(t, [wren({ ...readRow(t), ...mark() })]);
    repairable(TWO);
    expect((await design()).status).toBe(200);
    expect([heard(ONE), heard(THREE)]).toEqual(['DESIGN-1', 'SEPARATE-VOICE']);
  });

  /* A book whose cast is not confirmed: what is designed there stays there, before and after
     Confirm, whatever is wrong with another book. `control`: the same with every book readable. */
  describe('a book whose cast is not confirmed yet', () => {
    const eight = damage.map(([label]) => label);
    const control = 'nothing broken';
    const breaks = (t: string, way: string): (() => void) => {
      const files = ['cast.json', 'state.json'].map((name) => [name, readFileSync(file(t, name))] as const);
      if (way !== control) ways[way](t);
      return () => files.forEach(([name, bytes]) => writeFileSync(file(t, name), bytes));
    };
    const confirmed = (t: string, castConfirmed: boolean) => writeBook(t, [readRow(t)], { castConfirmed });
    /* The books a re-voice from `from` updates, and what each book then plays. */
    const revoiced = async (from: string) => {
      const { res, words } = await revoice(from);
      return { updated: updatedBooks(res).filter((t) => t !== ZERO).sort(), words };
    };
    const panel = async (t: string, extra: Row = {}) => {
      const res = await design({ moveOffUnreadable: undefined, ...extra }, t);
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      return res;
    };

    it.each([control, ...eight])('re-voiced from it, with Book Two: %s, then from Book One', async (way) => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(TWO, way);
      const zero = readRow(ZERO);
      const hers = await revoiced(THREE);
      expect(hers.updated).toEqual([THREE]);
      expect([heard(ONE), heard(THREE)]).toEqual(['SEPARATE-VOICE', hers.words]);
      /* The book she was separated from. */
      expect([readRow(ZERO), heard(ZERO)]).toEqual([zero, 'WREN-VOICE']);
      repair();
      confirmed(THREE, true);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, TWO]);
      expect(sounds()).toEqual([words, words, hers.words]);
      expect([readRow(ZERO), heard(ZERO)]).toEqual([zero, 'WREN-VOICE']);
    });

    it('a "Don\'t reuse" voice recorded before the flag: re-voiced from it, the declined book keeps its own', async () => {
      withBob();
      writeBook(ZERO, [wren(BOB)]);
      await separated.recordSeparatedVoice('u1', { bookId: bookId(ONE), editEpoch: '' });
      series(on('u1', { declinedVoiceFrom: [bookId(ZERO)] }), on('u1'));
      confirmed(THREE, false);
      expect((await revoiced(THREE)).updated).toEqual([THREE]);
      expect(heard(ZERO)).toBe('BOB-VOICE');
    });

    it('an ordinary voice designed there is no "Don\'t reuse" one: a re-voice of the series still reaches it', async () => {
      series(on('u1'));
      confirmed(THREE, false);
      await panel(THREE);
      const { voiceUuid } = readRow(THREE);
      expect(voiceUuid).not.toBe('u1');
      expect(separated.isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(false);
      confirmed(THREE, true);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, THREE, TWO].sort());
      expect(sounds()).toEqual([words, words, words]);
    });

    it.each([control, ...eight])('designed from its window only, with Book Two: %s', async (way) => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(TWO, way);
      expect((await design({}, THREE)).status).toBe(200);
      repair();
      confirmed(THREE, true);
      expect(sounds()).toEqual(['SEPARATE-VOICE', 'SEPARATE-VOICE', 'DESIGN-1']);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, TWO]);
      expect(sounds()).toEqual([words, words, 'DESIGN-1']);
    });

    it.each([control, ...eight])('designed from her panel after a re-voice that passed it over: %s', async (way) => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(THREE, way);
      const first = await revoiced(ONE);
      expect(first.updated).toEqual([ONE, TWO]);
      repair();
      await panel(THREE);
      expect(sounds()).toEqual([first.words, first.words, 'DESIGN-2']);
      confirmed(THREE, true);
      const { updated, words } = await revoiced(ONE);
      expect(updated).toEqual([ONE, TWO]);
      expect(sounds()).toEqual([words, words, 'DESIGN-2']);
    });

    it('a design kept from Design & compare is hers alone too', async () => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(THREE, eight[0]);
      await revoice(ONE);
      repair();
      const { body } = await panel(THREE, { preview: true });
      const kept = await post(THREE, 'wren/promote-voice', { previewVoiceId: body.voiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
      expect([kept.status, kept.body.error]).toEqual([200, undefined]);
      confirmed(THREE, true);
      expect((await revoiced(ONE)).updated).toEqual([ONE, TWO]);
      expect(heard(THREE)).toBe('DESIGN-2');
    });

    /* Only Books One and Three, so no other readable row tells that the voice was split. */
    it.each([control, 'a broken cast.json', 'a broken state.json', 'a missing state.json'])('designed from her panel while the book that left her voice is: %s', async (way) => {
      await reuse();
      rmSync(bookDir(TWO), { recursive: true, maxRetries: 5, retryDelay: 100 });
      confirmed(THREE, false);
      const repairThree = breaks(THREE, eight[0]);
      await revoice(ONE);
      repairThree();
      const repair = breaks(ONE, way);
      await panel(THREE);
      repair();
      confirmed(THREE, true);
      expect((await revoiced(ONE)).updated).toEqual([ONE]);
      expect(heard(THREE)).toBe('DESIGN-2');
    });

    it('parsed again after it left the voice, alone on the copy: a design there is hers alone', async () => {
      await reuse();
      rmSync(bookDir(TWO), { recursive: true, maxRetries: 5, retryDelay: 100 });
      const repair = breaks(THREE, eight[0]);
      await revoice(ONE);
      repair();
      writeBook(ONE, [readRow(ONE)], { castConfirmed: false, editEpoch: 'e2' });
      await panel(ONE);
      writeBook(ONE, [readRow(ONE)], { editEpoch: 'e2' });
      expect((await revoiced(THREE)).updated).toEqual([THREE]);
      expect(heard(ONE)).toBe('DESIGN-2');
    });

    it('an Approve there with no new design gives nobody the old voice back', async () => {
      await reuse();
      confirmed(THREE, false);
      const repair = breaks(THREE, eight[0]);
      const { words } = await revoiced(ONE);
      repair();
      const res = await approve(`qwen-${readRow(THREE).voiceUuid}`, THREE);
      expect(res.body.failed).toEqual([]);
      expect(sounds()).toEqual([words, words, 'SEPARATE-VOICE']);
    });

    it('an Approve there with no new design, beside a broken book, records no split', async () => {
      await reuse();
      confirmed(THREE, false);
      const was = readRow(THREE).voiceUuid;
      breaks(TWO, eight[0]);
      await approve(`qwen-${was}`, THREE);
      const { voiceUuid } = readRow(THREE);
      expect(voiceUuid).not.toBe(was);
      expect(separated.isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
      expect(separated.readSplitFromSync(voiceUuid)).toEqual([]);
    });

    /* Wren in Book One left a copy behind while Book Two was broken, got two moods later, and the
       book was then parsed again. */
    describe('parsed again, with moods on a voice that records the one it left', () => {
      const drop = (t: string) => rmSync(bookDir(t), { recursive: true, maxRetries: 5, retryDelay: 100 });
      const parsedAgain = (castConfirmed: boolean) => writeBook(ONE, [readRow(ONE)], { castConfirmed, editEpoch: 'e2' });
      const addMoods = async () => {
        for (const emotion of ['angry', 'sad']) await panel(ONE, { emotion });
        parsedAgain(false);
      };
      /* What each mood of hers plays. */
      const moods = (): Record<string, string> => {
        const { voiceUuid, overrideTtsVoices } = readRow(ONE);
        const names = Object.keys(overrideTtsVoices.qwen.variants ?? {});
        return Object.fromEntries(names.map((e) => [e, readPt(`qwen-${voiceUuid}__${e}`)]));
      };
      /* Nobody else is on either half: Book Two always had a voice of its own. */
      const alone = async () => {
        await reuse();
        drop(THREE);
        withBob();
        writeBook(TWO, [wren(BOB)]);
        const repair = breaks(TWO, eight[0]);
        await revoice(ONE);
        repair();
        await addMoods();
        expect(separated.readSplitFromSync(readRow(ONE).voiceUuid)).not.toEqual([]);
      };
      const acts: Record<string, { act: () => Promise<unknown>; now: string; more?: Record<string, string> }> = {
        'another mood': { act: () => panel(ONE, { emotion: 'whisper' }), now: 'DESIGN-1', more: { whisper: 'MOOD-3' } },
        'a new base voice': { act: () => panel(ONE), now: 'DESIGN-2' },
        'a kept Design & compare': {
          act: async () => {
            const { body } = await panel(ONE, { preview: true });
            const kept = await post(ONE, 'wren/promote-voice', { previewVoiceId: body.voiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
            expect([kept.status, kept.body.error]).toEqual([200, undefined]);
          },
          now: 'DESIGN-2',
        },
      };

      it.each(Object.keys(acts))('alone on it: %s leaves her other moods, and no re-voice reaches her after Confirm', async (what) => {
        await alone();
        const { voiceUuid } = readRow(ONE);
        await acts[what].act();
        const hers = { angry: 'MOOD-1', sad: 'MOOD-2', ...acts[what].more };
        expect([readRow(ONE).voiceUuid, heard(ONE), moods()]).toEqual([voiceUuid, acts[what].now, hers]);
        /* Still a "Don't reuse" voice, that nobody joins any more. */
        expect(separated.isDeclineSeparatedVoiceSync(voiceUuid, false)).toBe(true);
        expect(separated.readSplitFromSync(voiceUuid)).toEqual([]);
        parsedAgain(true);
        expect((await revoiced(TWO)).updated).toEqual([TWO]);
        expect([heard(ONE), moods()]).toEqual([acts[what].now, hers]);
      });

      const isolated: Record<string, { make: () => Promise<unknown>; then?: () => void }> = {
        'another book is on her voice': {
          make: async () => {
            await reuse();
            const repair = breaks(THREE, eight[0]);
            await revoice(ONE);
            repair();
            drop(THREE);
            await addMoods();
            expect(readRow(TWO).voiceUuid).toBe(readRow(ONE).voiceUuid);
          },
        },
        'another book is on the voice she left': {
          make: async () => {
            await reuse();
            drop(THREE);
            const repair = breaks(TWO, eight[0]);
            await revoice(ONE);
            repair();
            await addMoods();
            expect(separated.readSplitFromSync(readRow(ONE).voiceUuid)).toContain(`qwen-${readRow(TWO).voiceUuid}`);
          },
        },
        'a book that cannot be read may be on one of them': {
          make: async () => {
            await alone();
            ways[eight[0]](TWO);
          },
          then: () => writeBook(TWO, [wren(BOB)]),
        },
        "the record of another book's voice cannot be read": {
          make: async () => {
            await alone();
            mkdirSync(recordPath('u-bob'), { recursive: true });
          },
          then: () => rmSync(recordPath('u-bob'), { recursive: true, maxRetries: 5, retryDelay: 100 }),
        },
        'another book joins her voice just before it is written': {
          make: async () => {
            await alone();
            const { voiceUuid } = readRow(ONE);
            lockFault.before = () => writeBook(TWO, [wren(on(voiceUuid))]);
          },
        },
      };
      it.each(Object.keys(isolated))('%s: a mood designed there moves her to a voice of her own', async (what) => {
        await isolated[what].make();
        const { voiceUuid } = readRow(ONE);
        await panel(ONE, { emotion: 'whisper' });
        expect(readRow(ONE).voiceUuid).not.toBe(voiceUuid);
        expect([heard(ONE), moods()]).toEqual(['DESIGN-1', { angry: 'MOOD-1', sad: 'MOOD-2', whisper: 'MOOD-3' }]);
        isolated[what].then?.();
        parsedAgain(true);
        expect((await revoiced(TWO)).updated).toEqual([TWO]);
        expect(heard(ONE)).toBe('DESIGN-1');
      });

      it('the book on the voice she left lies outside the library during the design: it does not take her back', async () => {
        await reuse();
        drop(TWO);
        const repair = breaks(THREE, eight[0]);
        await revoice(ONE);
        const away = join(workspaceRoot, 'away');
        renameSync(bookDir(THREE), away);
        await addMoods();
        await panel(ONE);
        parsedAgain(true);
        renameSync(away, bookDir(THREE));
        repair();
        expect((await revoiced(THREE)).updated).toEqual([THREE]);
        expect([heard(ONE), moods()]).toEqual(['DESIGN-2', { angry: 'MOOD-1', sad: 'MOOD-2' }]);
      });

      it.each(['written', 'read'])('the record of her voice cannot be %s: the design is refused and nothing changes', async (what) => {
        await alone();
        const row = readRow(ONE);
        const path = recordPath(row.voiceUuid);
        const record = readFileSync(path);
        if (what === 'written') chmodSync(path, 0o444);
        else {
          rmSync(path);
          mkdirSync(path);
        }
        const before = voiceFiles();
        const refused = await design({ moveOffUnreadable: undefined }, ONE);
        expect(refused.status).toBe(500);
        expect(refused.body.error).not.toContain(workspaceRoot);
        expect(readRow(ONE)).toEqual(row);
        expectKept(before);
        if (what === 'written') {
          expect(readFileSync(path)).toEqual(record);
          chmodSync(path, 0o666);
        } else {
          rmSync(path, { recursive: true, maxRetries: 5, retryDelay: 100 });
          writeFileSync(path, record);
        }
        await panel(ONE);
        expect([readRow(ONE).voiceUuid, moods()]).toEqual([row.voiceUuid, { angry: 'MOOD-1', sad: 'MOOD-2' }]);
      });
    });
  });

  /* No book was ever unreadable: a "Don't reuse" voice is shared with nobody new. */
  it('with every book readable, a "Don\'t reuse" character stays apart from both sides', async () => {
    await reuse();
    /* A later book that follows her, with a voice of its own. */
    withBob();
    writeBook(THREE, [wren({ ...BOB, ...follows(ONE) })]);
    const { res, words } = await revoice(ONE);
    expect(updatedBooks(res)).toEqual([ONE, TWO]);
    expect([ZERO, ONE, TWO, THREE].map((t) => heard(t))).toEqual(['WREN-VOICE', words, words, 'BOB-VOICE']);
    const other = await revoice(ZERO);
    expect(updatedBooks(other.res)).not.toContain(ONE);
    expect(updatedBooks(other.res)).not.toContain(TWO);
    expect([heard(ONE), heard(TWO)]).toEqual([words, words]);
  });
});

it('a "Don\'t reuse" pressed as a design lands does not discard the design (#6712)', async () => {
  series(on('u1', follows(ZERO)), on('u1'));
  writeBook(ZERO, [wren(on('u1'))]);
  /* The library is being read, after the render. */
  let declined: Promise<{ status: number }> | undefined;
  scanHook.run = async () => {
    if (!renders) return;
    scanHook.run = undefined;
    declined = post(ONE, 'wren/decline-voice-link', { fromBookId: bookId(ZERO) }).then((r) => r);
    await declined;
  };
  const res = await design({ moveOffUnreadable: false });
  expect((await declined)?.status).toBe(200);
  expect([res.status, res.body.error]).toEqual([200, undefined]);
  expect([ZERO, ONE, TWO, THREE].map((t) => heard(t))).toEqual(['WREN-VOICE', 'DESIGN-1', 'DESIGN-1', 'DESIGN-1']);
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

describe('a broken book whose series name is spelled differently (#6712)', () => {
  const respell = (name: string) => {
    const state = JSON.parse(readFileSync(file(THREE, 'state.json'), 'utf8'));
    writeFileSync(file(THREE, 'state.json'), JSON.stringify({ ...state, series: name }));
    ways['a broken cast.json'](THREE);
  };
  const spellings = ['The hollow tide', ' The Hollow Tide ', 'The Hollow Tide.'];

  /* A rebaseline does not reach it when it can be read, so the window must not promise it will. */
  it.each(spellings)('"%s": its voice is kept, and the window does not say it joins', async (name) => {
    series(on('u1'));
    respell(name);
    const before = voiceFiles();
    const panel = await design({ moveOffUnreadable: false });
    expect(panel.status).toBe(500);
    expect(panel.body.error).toMatch(/Book Three" in this series could not be read/);
    const res = await design();
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect((await approve(res.body.voiceId)).body.unreadableBooks).toEqual([]);
    expectKept(before);
  });

  it('it lies in another folder: nobody of this series was given its voices', async () => {
    series(on('u1'));
    rmSync(bookDir(THREE), { recursive: true, maxRetries: 5, retryDelay: 100 });
    folders.set(THREE, 'Elsewhere');
    writeBook(THREE, [wren(on('u1'))]);
    respell('The hollow tide');
    const panel = await design({ moveOffUnreadable: false });
    expect([panel.status, panel.body.voiceId]).toEqual([200, 'qwen-u1']);
  });

  it.each([{ series: 1984 }, { author: 7 }, { series: { a: 1 } }, { author: null }])(
    'a book whose state.json has %o stops nobody',
    async (odd) => {
      series(on('u1'));
      const state = JSON.parse(readFileSync(file(THREE, 'state.json'), 'utf8'));
      writeFileSync(file(THREE, 'state.json'), JSON.stringify({ ...state, ...odd }));
      const panel = await design({ moveOffUnreadable: false });
      expect([panel.status, panel.body.error]).toEqual([200, undefined]);
      const res = await design();
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      expect((await approve(res.body.voiceId)).status).toBe(200);
    },
  );

  it('a different series in the same folder is neither', async () => {
    series(on('u1'));
    respell('The Salt Road');
    const panel = await design({ moveOffUnreadable: false });
    expect([panel.status, panel.body.voiceId]).toEqual([200, 'qwen-u1']);
    expect((await approve('qwen-u1')).body.unreadableBooks).toEqual([]);
  });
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

  it('a copy that no row takes is removed (#6712)', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    writeBook(ONE, [wren(on('u1')), bob(BOB)]);
    writeBook(THREE, [wren(on('u1'))]);
    withBob();
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hook, { at: 'copied', run: linkToBob });
    expect((await design()).status).toBe(500);
    expect(hook.at).toBe('');
    expect(voiceFiles()).toEqual(before);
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

  const markedGroup = () =>
    series(on('u1', { voiceId: 'bob', ownVoiceId: 'bob' }), on('u1', { voiceId: 'bob' }), [bob(on('u1'))]);
  /* Look 0 is leaveUnreadableKey's own read of the row, look 1 the one that asks whether a broken
     book is on the voice. */
  it.each(
    [0, 1].flatMap((skip) => [
      ['an ordinary shared voice', () => series(on('u1')), skip] as const,
      ['a marked group with followers', markedGroup, skip] as const,
    ]),
  )('%s, her own cast.json hidden once (case %#): the design is saved (#6665)', async (_kind, make, skip) => {
    make();
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hidden, { from: 'leaveUnreadableKey', end: `${ONE}/.audiobook/cast.json`, skip });
    const res = await design();
    expect(hidden.from).toBe(''); // the fault fired
    expectKept(before);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
  });

  it('a clone’s entry, hidden for one look while the row leaves its voice, is not copied (#6665)', async () => {
    await entry('lib-c', 'cloned');
    series(on('lib-c'));
    ways['a broken cast.json'](THREE);
    const before = voiceFiles();
    Object.assign(hidden, { from: 'leaveUnreadableKey', end: 'voice-library/lib-c', skip: 0 });
    const res = await design();
    expect(hidden.from).toBe('');
    expect(voiceFiles()).toEqual(before);
    expect(res.body.error).toMatch(/My voices file that cannot be copied/);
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

  it('a left-behind row whose design failed after the move is designed once the broken book is repaired', async () => {
    writeVoice('qwen-u1', 'WREN-VOICE');
    writeVoice('qwen-u0', 'ZERO-VOICE');
    writeBook(ZERO, [wren(on('u0'))]);
    writeBook(ONE, [wren(on('u1', follows(ZERO)))]);
    writeBook(TWO, [bob(on('u1'))]);
    writeBook(THREE, [wren()]);
    const whole = readFileSync(file(THREE, 'cast.json'));
    ways['a broken cast.json'](THREE);
    renameFault.staged = true;
    expect((await design()).status).not.toBe(200);
    renameFault.staged = false;
    expect(readRow(ONE).voiceUuid).not.toBe('u1');
    writeFileSync(file(THREE, 'cast.json'), whole);

    const res = await drawer();

    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect([heard(ONE), heard(TWO, 'bob')]).toEqual([`DESIGN-${renders}`, 'WREN-VOICE']);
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
    expect(readRow(book, 'bob')).toEqual(bob(shared));
    expect(heard(book, 'bob')).toBe('CHOIR-VOICE');
    expect(heard(ONE)).toBe('DESIGN-1');
  });

  /* #6609 -- the drawer's job also saves the design; that save writes her row only. The
     full-cast job skips a row that has a voice, so only a first design goes through it. */
  it.each([
    ['another book', TWO],
    ['her own book', ONE],
  ])('leaves Bob in %s untouched through the single design job', async (_where, book) => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared), ...(book === ONE ? [bob(shared)] : [])]);
    if (book === TWO) writeBook(TWO, [bob(shared)]);
    const res = await post(ONE, 'wren/design-voice/stream', {
      modelKey: QWEN_KEY,
      persona: 'a bright voice',
      sampleVoiceId: 'wren',
    });
    expect(res.text).toMatch(/"designed"/);
    expect(readRow(book, 'bob')).toEqual(bob(shared));
    expect(heard(book, 'bob')).toBe('CHOIR-VOICE');
  });

  it('leaves Bob on his voice in a book whose cast is not confirmed', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared), bob(shared), wren({ ...shared, id: 'wren-2' })], { castConfirmed: false });
    const res = await design({ moveOffUnreadable: false });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect([heard(ONE), heard(ONE, 'bob')]).toEqual(['DESIGN-1', 'CHOIR-VOICE']);
    /* The same person's other row in the book goes along. */
    expect(readRow(ONE, 'wren-2').voiceUuid).toBe(readRow(ONE).voiceUuid);
  });

  it('still takes the same character of another book along', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared)]);
    writeBook(TWO, [wren(shared)]);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(heard(TWO)).toBe('DESIGN-1');
  });

  it('still takes a character of another name along whose link leads to her', async () => {
    writeVoice('qwen-choir', 'CHOIR-VOICE');
    writeBook(ONE, [wren(shared)]);
    writeBook(TWO, [bob({ ...shared, ...follows(ONE) })]);
    expect((await design({ moveOffUnreadable: false })).status).toBe(200);
    expect(heard(TWO, 'bob')).toBe('DESIGN-1');
  });

  /* Nobody has a voice yet: the landing of the first design shares it, not the mint. */
  describe('the first design of a voice', () => {
    const designOf = async (t: string, id: string) => {
      const res = await post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id });
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      return res.body.voiceId as string;
    };

    it.each([
      ['Wren first, Bob in another book', TWO, 'wren'],
      ['Wren first, Bob in her book', ONE, 'wren'],
      ['Bob first, in another book', TWO, 'bob'],
      ['Bob first, in her book', ONE, 'bob'],
    ])('leaves the other one without a voice, whose own design then keeps it: %s', async (_what, bobIn, first) => {
      writeBook(ONE, [wren({ voiceId: 'bob' }), ...(bobIn === ONE ? [bob()] : [])]);
      if (bobIn === TWO) writeBook(TWO, [bob()]);
      const at = { wren: ONE, bob: bobIn };
      const [mine, theirs] = first === 'wren' ? (['wren', 'bob'] as const) : (['bob', 'wren'] as const);

      const key = await designOf(at[mine], mine);
      expect(readPt(key)).toBe('DESIGN-1');
      const other = await designOf(at[theirs], theirs);
      expect([other === key, readPt(key), readPt(other)]).toEqual([false, 'DESIGN-1', 'DESIGN-2']);
    });

    /* #6609 -- the two jobs that save by voice id afterwards. */
    it.each(
      [
        ['single design', 'wren/design-voice/stream', /"designed"/],
        ['full-cast', 'design', /"character_designed"/],
      ].flatMap(([job, path, done]) => [TWO, ONE].map((bobIn) => ({ job, path, done, bobIn }))),
    )('$job leaves Bob in $bobIn as he was', async ({ path, done, bobIn }) => {
      writeBook(ONE, [wren({ voiceId: 'bob' }), ...(bobIn === ONE ? [bob()] : [])]);
      if (bobIn === TWO) writeBook(TWO, [bob()]);
      const res = await post(ONE, path as string, {
        modelKey: QWEN_KEY,
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        characterIds: ['wren'],
      });
      expect(res.text).toMatch(done as RegExp);
      expect(readRow(bobIn, 'bob')).toEqual(bob());
      expect(heard(ONE)).toBe('DESIGN-1');
    });

    it.each([
      ['the same character', () => wren({ voiceId: 'bob' }), 'wren'],
      ['one with her name as an alias', () => bob({ aliases: ['Wren'] }), 'bob'],
      ['one whose link leads to her', () => bob(follows(ONE)), 'bob'],
    ])('is still shared with %s in another book', async (_who, row, id) => {
      writeBook(ONE, [wren({ voiceId: 'bob' })]);
      writeBook(TWO, [row()]);
      const key = await designOf(ONE, 'wren');
      expect(`qwen-${readRow(TWO, id).voiceUuid}`).toBe(key);
    });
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
