/* #6283 -- every write path over a row carrying a shared-voice mark, with and without a link to
   an earlier book. The expected outcomes are those of main, except where noted. */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EXPECTED } from './own-voice-write-paths.expected.js';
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
/* Lets one test time out a cast lock, with the real error class: the next one, or with `when`
   the next one taken once it holds. */
const lockFault = vi.hoisted(() => ({ armed: false, when: undefined as undefined | (() => boolean) }));
vi.mock('../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/cast-lock.js')>();
  const { LockAcquisitionTimeoutError } = await import('../workspace/file-lock.js');
  return {
    ...actual,
    withCastLock: <T>(bookDir: string, fn: () => Promise<T>): Promise<T> => {
      if (!lockFault.armed || lockFault.when?.() === false) return actual.withCastLock(bookDir, fn);
      lockFault.armed = false;
      return Promise.reject(new LockAcquisitionTimeoutError(join(bookDir, '.audiobook', 'cast.json'), 10_000));
    },
  };
});

/* Lets one test fail the clearing of a copied voice json's copy record (`armed`), or every
   closing of a finished move's record (`close`). */
const clearFault = vi.hoisted(() => ({ armed: false, close: false }));
vi.mock('../workspace/variant-base-rev.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/variant-base-rev.js')>();
  return {
    ...actual,
    clearCopiedFrom: (key: string): Promise<void> => {
      if (!clearFault.armed) return actual.clearCopiedFrom(key);
      clearFault.armed = false;
      return Promise.reject(Object.assign(new Error('held open'), { code: 'EACCES' }));
    },
    clearCopiedFor: (key: string): Promise<void> =>
      clearFault.close
        ? Promise.reject(Object.assign(new Error('held open'), { code: 'EACCES' }))
        : actual.clearCopiedFor(key),
  };
});

/* #6665 -- the Nth look at a matching file finds nothing, as a OneDrive placeholder can. */
/* Holds each file's first matching look until `need` files have been looked at. A list built one
   book at a time never gets there, and is let go after 2 s with `alone` set. */
const statBarrier = vi.hoisted(() => ({
  match: undefined as undefined | RegExp,
  need: 0,
  alone: false,
  seen: new Set<string>(),
  waiting: [] as (() => void)[],
}));
const statFault = vi.hoisted(() => ({ match: undefined as undefined | RegExp, skip: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (...args: Parameters<typeof actual.stat>) => {
    const path = String(args[0]);
    if (statBarrier.match?.test(path) && !statBarrier.seen.has(path)) {
      statBarrier.seen.add(path);
      const together = new Promise<void>((done) => statBarrier.waiting.push(done));
      const giveUp = setTimeout(() => {
        statBarrier.alone = true;
        statBarrier.waiting.splice(0).forEach((done) => done());
      }, 2000);
      if (statBarrier.seen.size >= statBarrier.need)
        statBarrier.waiting.splice(0).forEach((done) => done());
      await together;
      clearTimeout(giveUp);
    }
    if (statFault.match?.test(String(args[0])) && statFault.skip-- <= 0) {
      statFault.match = undefined;
      throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    }
    return actual.stat(...args);
  };
  return { ...actual, default: { ...actual, stat }, stat };
});

/* #6665 -- `file` (a path suffix) is missing for `looks` looks: the first made under `from`
   (a function name; any caller with none). */
const hide = vi.hoisted(() => {
  const h = {
    file: '',
    from: '',
    looks: 0,
    /** Looks at `file` that still find it before the hidden ones. */
    skip: 0,
    /** Run at a hidden look. */
    run: undefined as undefined | (() => void),
    now(path: string): boolean {
      if (!h.file || h.looks <= 0 || !path.endsWith(h.file)) return false;
      if (h.from) {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 40;
        const stack = new Error().stack!;
        Error.stackTraceLimit = limit;
        if (!stack.includes(h.from)) return false;
      }
      if (h.skip > 0) {
        h.skip--;
        return false;
      }
      h.looks--;
      h.run?.();
      return true;
    },
  };
  return h;
});

/* #6735 -- every look at a cast-id-history.json, in order. */
const historyLooks = vi.hoisted(() => ({ on: false, paths: [] as string[] }));
/* #6665 -- the Nth look at `book`'s cast.json made directly by `from` finds nothing. */
const castFault = vi.hoisted(() => ({ from: '', book: '', skip: 0, inScans: false }));
/* #6665 -- the Nth look that would find a My voices entry's folder finds nothing. */
const entryFault = vi.hoisted(() => ({ uuid: '', skip: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) => {
    const found = actual.existsSync(path);
    if (historyLooks.on && String(path).endsWith('cast-id-history.json')) historyLooks.paths.push(String(path));
    if (hide.now(String(path))) return false;
    if (castFault.from && String(path).endsWith('cast.json') && String(path).includes(castFault.book)) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      const stack = new Error().stack!;
      Error.stackTraceLimit = limit;
      /* Only `from`'s own reads, not the library scans it asks for; `inScans` for a read that
         is only ever made under one. */
      const own =
        stack.includes(castFault.from) && (castFault.inScans || !/planGroups|refuseIf|unmovable|scanVoiceHolders/.test(stack));
      if (own && castFault.skip-- <= 0) {
        castFault.from = '';
        return false;
      }
    }
    const entryDir = found && entryFault.uuid && /voice-library[\\/][^\\/]+$/.test(String(path));
    if (!entryDir || !String(path).endsWith(entryFault.uuid) || entryFault.skip-- > 0) return found;
    entryFault.uuid = '';
    return false;
  };
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});

/* #6665 -- at the Nth state.json read of `book` (counting only those made under `from`, when
   set): run `run`, or with none find nothing. */
const stateHook = vi.hoisted(() => ({ book: '', from: '', skip: 0, run: undefined as undefined | (() => void) }));
vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  return {
    ...actual,
    readStateJsonWithRecovery: (path: string) => {
      if (hide.now(path)) return Promise.resolve(null);
      const counted = !stateHook.from || new Error().stack!.includes(stateHook.from);
      if (stateHook.book && path.includes(stateHook.book) && counted && stateHook.skip-- <= 0) {
        stateHook.book = '';
        if (!stateHook.run) return Promise.resolve(null);
        stateHook.run();
      }
      return actual.readStateJsonWithRecovery(path);
    },
  };
});

/* Lets one test hold a file open against its rename. */
const renameFault = vi.hoisted(() => ({ suffix: '' }));
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: (src: string, dest: string): Promise<void> =>
      renameFault.suffix && src.endsWith(renameFault.suffix)
        ? Promise.reject(Object.assign(new Error('held open'), { code: 'EACCES' }))
        : actual.renameWithRetry(src, dest),
  };
});

/* Lets one test act between a read of the holders or of the book's stamp and the write after it. */
const forkHook = vi.hoisted(() => ({
  at: '',
  run: undefined as undefined | (() => Promise<void>),
  scans: 0,
}));
vi.mock('../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/voice-uuid-fork.js')>();
  const hooked =
    <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const out = await fn(...args);
      if (name === 'scanVoiceHolders') forkHook.scans++;
      if (forkHook.at === name) {
        forkHook.at = '';
        await forkHook.run!();
      }
      return out;
    };
  return {
    ...actual,
    scanVoiceHolders: hooked('scanVoiceHolders', actual.scanVoiceHolders),
    readBookOwnStamp: hooked('readBookOwnStamp', actual.readBookOwnStamp),
  };
});

/* A move records its copy just before the rows are written. */
vi.mock('../workspace/separated-voices.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/separated-voices.js')>();
  return {
    ...actual,
    recordSeparatedVoice: async (...args: Parameters<typeof actual.recordSeparatedVoice>) => {
      await actual.recordSeparatedVoice(...args);
      if (forkHook.at === 'recordSeparatedVoice') {
        forkHook.at = '';
        await forkHook.run!();
      }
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
const fetchMock = vi.fn();

const standalone = false;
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

/* A book nobody has analysed: a state.json, no cast.json. */
function unanalysed() {
  writeBook('Book Nine', 9, []);
  const state = join(bookDir('Book Nine'), '.audiobook', 'state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), series: 'Another Series' }));
  rmSync(join(bookDir('Book Nine'), '.audiobook', 'cast.json'));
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

const post = (t: string, path: string, body: Row) =>
  request(app).post(`/api/books/${bookId(t)}/cast/${path}`).send(body);


const KEY = 'qwen-wren-uuid';
let holderBookNow = 'Book One';
let writeEntry: (e: any) => Promise<unknown>;
let mintVoiceCopy: typeof import('./qwen-voice.js').mintVoiceCopy;
let readCopyRecord: typeof import('../workspace/variant-base-rev.js').readCopyRecord;

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-own-voice-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-own-voice-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  vi.stubGlobal('fetch', fetchMock);
  const { castDesignRouter } = await import('./cast-design.js');
  const { singleDesignRouter } = await import('./single-design.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voicesRouter } = await import('./voices.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { castCopyVoiceRouter } = await import('./cast-copy-voice.js');
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { castLinkPriorRouter } = await import('./cast-link-prior.js');
  const { castAliasesRouter } = await import('./cast-aliases.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { revisionsRouter } = await import('./revisions.js');
  ({ writeEntry } = await import('../workspace/voice-library.js'));
  ({ mintVoiceCopy } = await import('./qwen-voice.js'));
  ({ readCopyRecord } = await import('../workspace/variant-base-rev.js'));
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  for (const router of [
    castDesignRouter,
    singleDesignRouter,
    qwenVoiceRouter,
    voiceOverrideLinkedRouter,
    castCopyVoiceRouter,
    castDeclineVoiceLinkRouter,
    castLinkPriorRouter,
    castAliasesRouter,
    bookStateRouter,
    revisionsRouter,
  ])
    app.use('/api/books', router);
  app.use('/api/voices', voicesRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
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
  Object.assign(castFault, { from: '', inScans: false });
  Object.assign(stateHook, { book: '', from: '' });
  Object.assign(hide, { file: '', from: '', skip: 0, run: undefined });
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okAudio());
});

afterAll(() => {
  if (process.env.SNAPSHOT_OUT) writeFileSync(process.env.SNAPSHOT_OUT, JSON.stringify(results, null, 1));
  vi.unstubAllGlobals();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

interface Shape {
  linked: boolean;
  mark: 'ownVoiceId' | 'sharedVoiceId';
  slot: boolean;
  /** The row holding the shared id is in this row's book, not Book One. */
  here: boolean;
}

const designed = (id: string, uuid: string, extra: Row = {}): Row =>
  row(id, {
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
    ...extra,
  });

/** Book Zero has the earlier character, Book One the holder of the shared id, Book Two the row. */
function world({ linked, mark, slot, here }: Shape, sparrowExtra: Row = {}) {
  writePt('qwen-zero-uuid', 'ZERO-VOICE');
  writePt(KEY, 'WREN-VOICE');
  writePt('qwen-bob-uuid', 'BOB-VOICE');
  writeBook('Book Zero', 0, [designed('old', 'zero-uuid', { name: 'Elder Wren' })]);
  const wren = designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] });
  writeBook('Book One', 1, here ? [] : [wren]);
  writeBook('Book Three', 3, [row('wren-later', { name: 'Wren Sparrow' })]);
  writeBook('Book Two', 2, [
    ...(here ? [wren] : []),
    row('wren-sparrow', {
      name: 'Wren Sparrow',
      voiceId: 'wren',
      [mark]: 'wren',
      voiceState: linked ? 'reused' : 'tuned',
      ...(linked
        ? {
            matchedFrom: { bookId: bookId('Book Zero'), characterId: 'old', bookTitle: 'Book Zero' },
            matchFactors: [{ label: 'name', score: 1 }],
          }
        : {}),
      ...(slot
        ? { voiceUuid: 'wren-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: KEY } } }
        : {}),
      ...sparrowExtra,
    }),
    designed('bob', 'bob-uuid'),
  ]);
}

const known = ['wren-uuid', 'zero-uuid', 'bob-uuid', 'lib-1'];
const short = (v: unknown) =>
  typeof v !== 'string'
    ? '-'
    : known.includes(v.replace(/^qwen-/, ''))
      ? v.replace(/^qwen-/, '').replace(/-uuid$/, '')
      : v.length >= 20
        ? 'NEW'
        : v;

/** One row's link fields and voice, on one line. */
function snap(r: Row): string {
  const q = r.overrideTtsVoices?.qwen;
  return [
    `id=${r.voiceId ?? '-'}`,
    `shared=${r.sharedVoiceId ?? '-'}`,
    `own=${r.ownVoiceId ?? '-'}`,
    `from=${r.matchedFrom ? (r.matchedFrom.bookTitle ?? 'yes') : '-'}`,
    `factors=${r.matchFactors ? 'y' : '-'}`,
    `state=${r.voiceState ?? '-'}`,
    `uuid=${short(r.voiceUuid)}`,
    `qwen=${short(q?.name)}${q?.variants ? `+${Object.keys(q.variants)}` : ''}`,
    `kokoro=${r.overrideTtsVoices?.kokoro?.name ?? '-'}`,
  ].join(' ');
}

const sparrow = () => `/api/voices/wren-sparrow/override`;
const pick = (value: Row | null) =>
  request(app)
    .put(sparrow())
    .send({ override: value, scope: 'book', bookId: bookId('Book Two') });
const design = (path: string, body: Row) => post('Book Two', path, { modelKey: QWEN_KEY, ...body });
const libraryEntry = () =>
  writeEntry({
    voiceUuid: 'lib-1',
    name: 'Library Voice',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
const libSlot = {
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' } },
};

const PATHS: Record<
  string,
  { extra?: Row; watch?: [string, string]; run: (holderBook: string) => PromiseLike<{ status: number }> }
> = {
  'preset pick': { run: () => pick({ engine: 'kokoro', name: 'af_heart' }) },
  Auto: { run: () => pick(null) },
  assign: {
    run: async () => {
      await libraryEntry();
      return request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId('Book Two'), characterId: 'wren-sparrow' });
    },
  },
  unassign: {
    extra: libSlot,
    run: () =>
      request(app)
        .delete('/api/voice-library/lib-1/assign')
        .query({ bookId: bookId('Book Two'), characterId: 'wren-sparrow' }),
  },
  copy: {
    run: () =>
      post('Book Two', 'wren-sparrow/copy-voice', {
        sourceBookId: bookId('Book Two'),
        sourceCharacterId: 'bob',
        replace: true,
      }),
  },
  "Don't reuse": {
    run: () =>
      post('Book Two', 'wren-sparrow/decline-voice-link', { fromBookId: bookId('Book Zero') }),
  },
  'full-cast job': { run: () => design('design', { characterIds: ['wren-sparrow'] }) },
  'single design': {
    run: () =>
      design('wren-sparrow/design-voice/stream', {
        persona: 'a bright voice',
        sampleVoiceId: 'wren-sparrow',
      }),
  },
  'JSON design': {
    run: () => design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow' }),
  },
  'emotion variant': {
    run: () =>
      design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow', emotion: 'angry' }),
  },
  'alias removed from the holder': {
    run: () =>
      post(holderBookNow, 'unlink-alias', {
        sourceCharacterId: 'wren',
        aliasName: 'Wren Sparrow',
      }),
  },
  'hand link': {
    run: () =>
      post('Book Two', 'link-prior', {
        sourceCharacterId: 'wren-sparrow',
        targetBookId: bookId('Book Zero'),
        targetCharacterId: 'old',
      }),
  },
  'a preset for the series on the shared id': {
    run: (b) =>
      request(app)
        .put('/api/voices/wren/override')
        .send({ override: { engine: 'kokoro', name: 'bm_george' }, scope: 'series', bookId: bookId(b) }),
  },
  'a later book links to it': {
    run: () =>
      post('Book Three', 'link-prior', {
        sourceCharacterId: 'wren-later',
        targetBookId: bookId('Book Two'),
        targetCharacterId: 'wren-sparrow',
      }),
    watch: ['Book Three', 'wren-later'],
  },
  'rebaseline from the row itself': {
    run: () =>
      post('Book Two', 'wren-sparrow/voice-override-linked', {
        override: { engine: 'qwen', name: KEY },
      }),
  },
  'second rebaseline': {
    run: (b) =>
      post(b, 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } }),
  },
};

const HOLDER = 'id=- shared=- own=- from=- factors=- state=- uuid=wren qwen=wren kokoro=-';
const results: Record<string, string> = {};
const CASES = Object.keys(PATHS).flatMap((path) =>
  [true, false].flatMap((linked) =>
    (['ownVoiceId', 'sharedVoiceId'] as const).flatMap((mark) =>
      [true, false].flatMap((slot) =>
        [false, true].map((here) => ({
          path,
          linked,
          mark,
          slot,
          here,
          key: `${path} | ${linked ? 'linked' : 'unlinked'} ${mark === 'ownVoiceId' ? 'own' : 'shared'}${slot ? '' : ' no-slot'}${here ? ' holder-here' : ''}`,
        })),
      ),
    ),
  ),
);

describe('write paths over a row with a shared-voice mark (#6283)', () => {
  it.each(CASES)('$key', async ({ path, key, ...shape }) => {
    world(shape, PATHS[path].extra);
    const holder = shape.here ? 'Book Two' : 'Book One';
    holderBookNow = holder;
    const res = await PATHS[path].run(holder);
    const watch = PATHS[path].watch ?? ['Book Two', 'wren-sparrow'];
    const holderLine = snap(readRow(holder, 'wren'));
    results[key] = [
      res.status,
      snap(readRow(...watch)),
      ...(holderLine === HOLDER ? [] : [`holder: ${holderLine}`]),
      ...(readPt(KEY) === 'WREN-VOICE' ? [] : ['shared file rewritten']),
    ].join(' | ');
    expect(results[key]).toBe(EXPECTED[key]);
  });
});

describe('an alias edit and the share the rows are on (#6283)', () => {
  interface Spec {
    holder?: string[];
    sparrow?: string[];
    /** The sharing row is in Book Two, not beside the holder. */
    apart?: boolean;
  }
  /* Wren holds the id; Wren Sparrow is on it; Vale is on no share. */
  function share({ holder = [], sparrow = [], apart }: Spec) {
    const wren = designed('wren', 'wren-uuid', { name: 'Wren', aliases: holder });
    const second = row('wren-sparrow', {
      name: 'Wren Sparrow',
      aliases: sparrow,
      voiceId: 'wren',
      sharedVoiceId: 'wren',
    });
    writeBook('Book One', 1, [wren, row('vale', { name: 'Vale' }), ...(apart ? [] : [second])]);
    if (apart) writeBook('Book Two', 2, [second, row('tern', { name: 'Tern' })]);
  }

  const cases: [string, Spec & { from: 'wren' | 'wren-sparrow'; alias: string; leaves: boolean }][] = [
    ['the sharing row loses the name that ties it', { sparrow: ['Wren'], from: 'wren-sparrow', alias: 'Wren', leaves: true }],
    ['the same, the rows in two books', { sparrow: ['Wren'], apart: true, from: 'wren-sparrow', alias: 'Wren', leaves: true }],
    ['both carry a third name, taken off the sharing row', { holder: ['Birdie'], sparrow: ['Birdie'], from: 'wren-sparrow', alias: 'Birdie', leaves: true }],
    ['the holder loses the name, the sharing row in another book', { holder: ['Wren Sparrow'], apart: true, from: 'wren', alias: 'Wren Sparrow', leaves: true }],
    ['another name still ties it: off the holder', { holder: ['Wren Sparrow'], sparrow: ['Wren'], from: 'wren', alias: 'Wren Sparrow', leaves: false }],
    ['another name still ties it: off the sharing row', { holder: ['Wren Sparrow'], sparrow: ['Wren'], from: 'wren-sparrow', alias: 'Wren', leaves: false }],
    ['another name still ties it, in another book', { holder: ['Wren Sparrow'], sparrow: ['Wren'], apart: true, from: 'wren', alias: 'Wren Sparrow', leaves: false }],
    ['the name never tied it', { sparrow: ['Birdie'], from: 'wren-sparrow', alias: 'Birdie', leaves: false }],
  ];

  const moves = [
    ['removed', undefined],
    ['moved to a third row', 'third'],
    ['moved to the other row', 'other'],
  ] as const;

  it.each(cases.flatMap((c) => moves.map((m) => [c[0], m[0], c[1], m[1]] as const)))(
    '%s, %s',
    async (_what, _how, spec, move) => {
      share(spec);
      const sourceBook = spec.from === 'wren' || !spec.apart ? 'Book One' : 'Book Two';
      const sparrowBook = spec.apart ? 'Book Two' : 'Book One';
      /* The other row of the pair is out of the source's book when the rows are apart. */
      if (move === 'other' && spec.apart) return;
      const third = sourceBook === 'Book One' ? 'vale' : 'tern';
      const target =
        move === 'third' ? third : spec.from === 'wren' ? 'wren-sparrow' : 'wren';
      const res = await post(sourceBook, move ? 'repoint-alias' : 'unlink-alias', {
        sourceCharacterId: spec.from,
        aliasName: spec.alias,
        ...(move ? { targetCharacterId: target } : {}),
      });
      expect(res.status).toBe(200);

      /* A move onto the other row leaves that row holding the name. */
      const after = readRow(sparrowBook, 'wren-sparrow');
      expect(after.voiceId).toBe('wren');
      expect([after.sharedVoiceId, after.ownVoiceId]).toEqual(
        spec.leaves ? [undefined, 'wren'] : ['wren', undefined],
      );
      expect(res.body.leftShare).toEqual(
        spec.leaves && sourceBook === sparrowBook ? ['wren-sparrow'] : [],
      );
      expect(readRow('Book One', 'wren')).not.toHaveProperty('ownVoiceId');
    },
  );
});

it('two rows tied to each other do not stay on a voice whose holder gave up their name (#6283)', async () => {
  const on = { voiceId: 'wren', sharedVoiceId: 'wren' };
  writeBook('Book One', 1, [
    designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] }),
    row('wren-sparrow', { name: 'Wren Sparrow', aliases: ['Wren Ashby'], ...on }),
    row('wren-ashby', { name: 'Wren Ashby', aliases: ['Wren Sparrow'], ...on }),
    /* On the voice by its id alone: no name ever tied it, so none is taken from it. */
    row('tern', { name: 'Tern', ...on }),
  ]);
  const res = await post('Book One', 'unlink-alias', {
    sourceCharacterId: 'wren',
    aliasName: 'Wren Sparrow',
  });
  expect(res.body.leftShare).toEqual(['wren-sparrow', 'wren-ashby']);
});

/* A row after an Auto pick: its own-voice mark, the uuid it had on the share and no Qwen slot. */
it('a rebaseline from a row with a voice of its own spreads its uuid, as main does (#6283)', async () => {
  writePt(KEY, 'WREN-VOICE');
  writeBook('Book One', 1, [row('wren', { name: 'Wren', aliases: ['Wren Sparrow'] })]);
  /* No row of the shared id in its book: there main reads the link as her own. */
  writeBook('Book Two', 2, [
    row('wren-sparrow', {
      name: 'Wren Sparrow',
      voiceId: 'wren',
      ownVoiceId: 'wren',
      voiceUuid: 'wren-uuid',
    }),
  ]);
  await post('Book Two', 'wren-sparrow/voice-override-linked', {
    override: { engine: 'qwen', name: KEY },
  });
  expect(readRow('Book One', 'wren')).toMatchObject({ voiceId: 'wren', voiceUuid: 'wren-uuid' });
});

it('a rebaseline reaches a row with a voice of its own by the shared id alone, as main does (#6283)', async () => {
  writePt(KEY, 'WREN-VOICE');
  writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
  writeBook('Book Two', 2, [row('ashby', { name: 'Ashby', voiceId: 'wren', ownVoiceId: 'wren' })]);
  await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
  expect(readRow('Book Two', 'ashby')).toMatchObject({ voiceId: 'wren', sharedVoiceId: 'wren' });
  expect(readRow('Book Two', 'ashby')).not.toHaveProperty('ownVoiceId');
});

it('a name the row with the id still carries holds a row when another row gives it up (#6283)', async () => {
  const on = { voiceId: 'wren', sharedVoiceId: 'wren' };
  writeBook('Book One', 1, [
    designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Birdie'] }),
    row('wren-sparrow', { name: 'Birdie', ...on }),
    row('wren-ashby', { name: 'Ashby', aliases: ['Birdie'], ...on }),
  ]);
  const res = await post('Book One', 'unlink-alias', {
    sourceCharacterId: 'wren-ashby',
    aliasName: 'Birdie',
  });
  expect(res.body.leftShare).toEqual(['wren-ashby']);
});

/* A link to an earlier book, a voice of her own by the mark and no Qwen slot: the row renders the
   linked voice, so a variant is made from it (#6821), on a copy of her own as with a slot, and only
   a full design gives her another. */
const toOwnWithoutSlot: Record<string, () => Promise<unknown>> = {
  'My voices assigned then removed': async () => {
    await post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
    await libraryEntry();
    await request(app)
      .post('/api/voice-library/lib-1/assign')
      .send({ bookId: bookId('Book Two'), characterId: 'wren-sparrow' });
    await request(app)
      .delete('/api/voice-library/lib-1/assign')
      .query({ bookId: bookId('Book Two'), characterId: 'wren-sparrow' });
  },
  'rebaseline onto a preset then the alias removed': async () => {
    await post('Book One', 'wren/voice-override-linked', {
      override: { engine: 'kokoro', name: 'bm_george' },
    });
    await post('Book One', 'unlink-alias', { sourceCharacterId: 'wren', aliasName: 'Wren Sparrow' });
  },
};

const variant = (emotion: string) =>
  design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow', emotion });
const variantNames = (r: Row) => Object.keys(r.overrideTtsVoices?.qwen?.variants ?? {});

describe('a design over a linked row with her own voice and no slot (#6283)', () => {
  async function reach(way: string) {
    world({ linked: true, mark: 'sharedVoiceId', slot: false, here: false });
    await toOwnWithoutSlot[way]();
    const before = readRow('Book Two', 'wren-sparrow');
    expect(before).toMatchObject({ voiceId: 'wren', ownVoiceId: 'wren' });
    expect(before.overrideTtsVoices?.qwen).toBeUndefined();
    return { before, holder: readRow('Book One', 'wren') };
  }
  const ways = Object.keys(toOwnWithoutSlot);

  it.each(ways)('%s: a variant is made from the voice she speaks with', async (way) => {
    const { before, holder } = await reach(way);
    expect((await variant('angry')).status).toBe(200);

    const after = readRow('Book Two', 'wren-sparrow');
    expect(after).toMatchObject({ matchedFrom: before.matchedFrom, voiceState: before.voiceState });
    expect(after).not.toHaveProperty('voiceId');
    /* My voices leaves her on the shared uuid, which names a file, so the render plays that one. A
       preset leaves her ids alone (#6798): with no uuid she speaks with the linked voice. */
    const [uuid, voice] =
      way === 'My voices assigned then removed' ? ['wren-uuid', 'WREN-VOICE'] : [undefined, 'ZERO-VOICE'];
    expect(before.voiceUuid).toBe(uuid);
    expect(readPt(`qwen-${after.voiceUuid}`)).toBe(voice);
    expect(variantNames(after)).toEqual(['angry']);
    expect(readRow('Book One', 'wren')).toEqual(holder);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* The job makes no variant for a row with no base slot, so it has nothing to change. */
  it.each(ways)('%s: the full-cast job leaves the row for a variant', async (way) => {
    const { before, holder } = await reach(way);
    const res = await design('design', {
      scope: 'variants',
      variantTasks: [{ characterId: 'wren-sparrow', emotions: ['angry'] }],
    });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren-sparrow')).toEqual(before);
    expect(readRow('Book One', 'wren')).toEqual(holder);
  });

  it.each(ways)('%s: a full design gives her a voice of her own', async (way) => {
    const { holder } = await reach(way);
    const res = await design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow' });
    expect(res.status).toBe(200);

    const after = readRow('Book Two', 'wren-sparrow');
    expect(after).not.toHaveProperty('voiceId');
    expect(after).not.toHaveProperty('ownVoiceId');
    expect(after.voiceUuid).not.toBe('wren-uuid');
    expect(after.matchedFrom?.bookId).toBe(bookId('Book Zero'));
    expect(readRow('Book One', 'wren')).toEqual(holder);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a second variant on a row with no uuid stays on the linked voice too', async () => {
    world({ linked: true, mark: 'ownVoiceId', slot: false, here: false });
    await variant('angry');
    expect((await variant('sad')).status).toBe(200);

    const after = readRow('Book Two', 'wren-sparrow');
    expect(readPt(`qwen-${after.voiceUuid}`)).toBe('ZERO-VOICE');
    expect(variantNames(after)).toEqual(['angry', 'sad']);
  });
});

describe('an alias edit and the other books of the series (#6283)', () => {
  const on = { voiceId: 'wren', sharedVoiceId: 'wren' };
  let gate: typeof import('../workspace/repaired-book-gate.js');
  beforeAll(async () => {
    gate = await import('../workspace/repaired-book-gate.js');
  });
  beforeEach(() => gate.__resetRepairedBookGateForTest());
  afterAll(() => gate.__resetRepairedBookGateForTest());

  function books() {
    writeBook('Book One', 1, [
      designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] }),
      row('vale', { name: 'Vale' }),
    ]);
    writeBook('Book Two', 2, [row('wren-sparrow', { name: 'Wren Sparrow', ...on })]);
    writeBook('Book Three', 3, [row('tern', { name: 'Tern' })]);
  }
  const edits = {
    'unlink-alias': {},
    'repoint-alias': { targetCharacterId: 'vale' },
  };
  const edit = (path: keyof typeof edits, epoch?: string) =>
    post('Book One', path, {
      sourceCharacterId: 'wren',
      aliasName: 'Wren Sparrow',
      ...edits[path],
    }).set(epoch ? { [gate.REPAIR_EPOCH_HEADER]: epoch } : {});
  const paths = Object.keys(edits) as (keyof typeof edits)[];

  it.each(
    paths.flatMap((path) => ['cast.json', 'state.json'].map((file) => [path, file] as const)),
  )('%s passes over a book whose %s cannot be read', async (path, file) => {
    books();
    writeFileSync(join(bookDir('Book Three'), '.audiobook', file), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await edit(path);
    expect(res.status).toBe(200);
    expect(readRow('Book One', 'wren').aliases).toEqual([]);
    expect(readRow('Book Two', 'wren-sparrow')).toMatchObject({ ownVoiceId: 'wren' });
    expect(warn.mock.calls.join('\n')).toContain('Book Three');
    warn.mockRestore();
  });

  it.each(paths)('%s is refused whole when it would write a repaired book', async (path) => {
    books();
    await gate.registerRepairedBook(bookId('Book Two'), null);
    const res = await edit(path);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(gate.BOOK_REPAIRED_RELOAD);
    expect(readRow('Book One', 'wren').aliases).toEqual(['Wren Sparrow']);
    expect(readRow('Book Two', 'wren-sparrow')).toMatchObject(on);

    expect((await edit(path, gate.currentRepairEpoch()!)).status).toBe(200);
    expect(readRow('Book Two', 'wren-sparrow')).toMatchObject({ ownVoiceId: 'wren' });
  });

  it.each(paths)('%s goes ahead when it writes no repaired book', async (path) => {
    books();
    await gate.registerRepairedBook(bookId('Book Three'), null);
    expect((await edit(path)).status).toBe(200);
  });

  it.each(paths)('%s goes ahead when a repaired book on the voice is not written', async (path) => {
    books();
    /* Her own "Wren" alias still ties her to the holder, so her row stays as it is. */
    writeBook('Book Two', 2, [row('wren-sparrow', { name: 'Wren Sparrow', aliases: ['Wren'], ...on })]);
    await gate.registerRepairedBook(bookId('Book Two'), null);
    expect((await edit(path)).status).toBe(200);
  });
});

/* A row with a voice of its own that still renders from the file of the row it left. */
const ptOf = (r: Row) => readPt(`qwen-${r.voiceUuid}`);
const ownRows = [true, false].flatMap((linked) => [true, false].map((here) => ({ linked, here })));
const jsonDesign = (extra: Row = {}) =>
  design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow', ...extra });
const sparrowRow = () => readRow('Book Two', 'wren-sparrow');

describe('a design of a row with a voice of its own (#6392)', () => {
  function own(shape: { linked: boolean; here: boolean }, extra: Row = {}) {
    world({ ...shape, mark: 'ownVoiceId', slot: true }, extra);
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    const holder = shape.here ? 'Book Two' : 'Book One';
    return { holder, holderBefore: readRow(holder, 'wren') };
  }
  function expectWrenUntouched({ holder, holderBefore }: ReturnType<typeof own>) {
    expect(readRow(holder, 'wren')).toEqual(holderBefore);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
  }

  it.each(ownRows.flatMap((s) => ['single design', 'JSON design'].map((path) => ({ ...s, path }))))(
    '$path (linked $linked, holder here $here) gets its own uuid and file',
    async ({ path, ...shape }) => {
      const before = own(shape);
      expect((await PATHS[path].run(before.holder)).status).toBe(200);
      expectWrenUntouched(before);
      expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
      expect(ptOf(sparrowRow())).not.toBe('WREN-VOICE');
    },
  );

  it.each(ownRows)('%o: a full-cast job that skips her leaves her as she was', async (shape) => {
    const before = own(shape);
    const row = sparrowRow();
    const files = voiceFiles();
    await PATHS['full-cast job'].run(before.holder);
    expectWrenUntouched(before);
    expect(sparrowRow()).toEqual(row);
    expect(voiceFiles()).toEqual(files);
  });

  it.each(ownRows)('%o: variant after variant stays on her own base', async (shape) => {
    const before = own(shape, {
      overrideTtsVoices: { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } },
    });
    expect((await variant('sad')).status).toBe(200);
    const uuid = sparrowRow().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(readPt(`qwen-${uuid}__angry`)).toBe('WREN-ANGRY');

    expect((await variant('angry')).status).toBe(200);
    expect(sparrowRow().voiceUuid).toBe(uuid);
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(variantNames(sparrowRow()).sort()).toEqual(['angry', 'sad']);
    expectWrenUntouched(before);
  });

  it.each(ownRows)('%o: a variant and then a full design leave Wren alone', async (shape) => {
    const before = own(shape);
    expect((await variant('angry')).status).toBe(200);
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expectWrenUntouched(before);
  });

  it('a row from before the marks, its slot on the holder uuid, is moved off it', async () => {
    const before = own({ linked: false, here: true }, { ownVoiceId: undefined });
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expectWrenUntouched(before);
  });

  it('a library voice slot over the shared uuid does not write the shared file', async () => {
    const before = own({ linked: false, here: false }, libSlot);
    expect((await PATHS['single design'].run(before.holder)).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expectWrenUntouched(before);
  });

  it('a design keeps her library voice and takes only the shared uuid off it', async () => {
    own({ linked: false, here: false }, libSlot);
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(sparrowRow().overrideTtsVoices.qwen.libraryUuid).toBe('lib-1');
  });

  it('a shared uuid with no file to copy is still given up', async () => {
    own({ linked: false, here: false });
    rmSync(qwenVoicePtPath(KEY));
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(existsSync(qwenVoicePtPath(KEY))).toBe(false);
  });

  it('a uuid that a book with an unreadable cast may hold is not written', async () => {
    writePt('qwen-own-uuid', 'OWN-VOICE');
    own({ linked: false, here: false }, {
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    });
    writeBook('Book Three', 3, []);
    for (const file of ['cast.json', 'state.json'])
      writeFileSync(join(bookDir('Book Three'), '.audiobook', file), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await jsonDesign()).status).toBe(200);
    warn.mockRestore();
    expect(sparrowRow().voiceUuid).not.toBe('own-uuid');
    expect(readPt('qwen-own-uuid')).toBe('OWN-VOICE');
  });

  it('a row whose uuid is its own keeps it', async () => {
    writePt('qwen-own-uuid', 'OWN-VOICE');
    own({ linked: false, here: false }, {
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    });
    expect((await jsonDesign()).status).toBe(200);
    expect(sparrowRow().voiceUuid).toBe('own-uuid');
  });
});

const voiceFiles = () => readdirSync(dirname(qwenVoicePtPath(KEY))).filter((f) => f.endsWith('.pt')).sort();
/* The design calls fail; the engine's other calls answer. */
const engineDown = () =>
  fetchMock.mockImplementation(async (url: unknown) =>
    /\/qwen\/(design-voice|mint-variant)/.test(String(url))
      ? { ...okAudio(), ok: false, status: 500, text: async () => 'engine down' }
      : okAudio(),
  );
const engineUp = () => fetchMock.mockImplementation(async () => okAudio());
const slotShapes = [
  { name: 'no Qwen slot', slot: false, extra: {} },
  { name: 'a My voices slot', slot: true, extra: libSlot },
];
/* One book and two books. */
const books = [true, false];

/* #6419 review pass 1. */
describe('a series rebaseline after a design moved her onto a copy (#6392)', () => {
  const rebaseline = (t: string) =>
    post(t, 'wren/voice-override-linked', { override: { engine: 'qwen', name: KEY } });
  const start = (here: boolean) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here });
    return here ? 'Book Two' : 'Book One';
  };

  it.each(books.flatMap((here) => ['JSON design', 'single design', 'emotion variant', 'copy'].map((path) => [here, path] as const)))(
    'holder here %s, after %s, puts both on one voice again',
    async (here, path) => {
      const holder = start(here);
      expect((await PATHS[path].run(holder)).status).toBe(200);
      expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
      const res = await rebaseline(holder);
      expect(res.status).toBe(200);
      expect(sparrowRow().voiceUuid).toBe('wren-uuid');
    },
  );

  it("still leaves her out after Don't reuse", async () => {
    const holder = start(false);
    expect((await jsonDesign()).status).toBe(200);
    expect(
      (await post('Book Two', 'wren-sparrow/decline-voice-link', { fromBookId: bookId('Book One') })).status,
    ).toBe(200);
    const declined = sparrowRow();
    expect((await rebaseline(holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(declined);
  });
});

describe('a cast save after a design that wrote nothing (#6392)', () => {
  const save = (characters: Row[]) =>
    request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters } });
  const shapes = books.flatMap((here) => slotShapes.map((s) => ({ ...s, here })));
  const ways: Record<string, () => Promise<unknown>> = {
    'a failed design': async () => {
      engineDown();
      await jsonDesign();
      engineUp();
    },
    'a variant first': async () => {
      await variant('angry');
    },
  };

  it.each(shapes.flatMap((s) => Object.keys(ways).map((way) => ({ ...s, way }))))(
    '$name, holder here $here, $way: the next design leaves Wren alone',
    async ({ slot, here, extra, way }) => {
      world({ linked: false, mark: 'ownVoiceId', slot, here }, { voiceUuid: 'wren-uuid', ...extra });
      const page = sparrowRow();
      await ways[way]();
      const rows = here ? [readRow('Book Two', 'wren')] : [];
      expect((await save([...rows, page, readRow('Book Two', 'bob')])).status).toBe(200);
      expect((await jsonDesign()).status).toBe(200);
      expect(readPt(KEY)).toBe('WREN-VOICE');
    },
  );
});

describe('a design of her that lands nothing does not move her (#6392)', () => {
  const start = (extra: Row = {}) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }, extra);
    return { row: sparrowRow(), files: voiceFiles() };
  };
  const failures: Record<string, () => PromiseLike<unknown>> = {
    'JSON design': () => jsonDesign(),
    'single design': () => PATHS['single design'].run('Book One'),
    'emotion variant': () => variant('angry'),
  };

  it.each(Object.keys(failures))('%s with the engine down', async (way) => {
    const before = start();
    engineDown();
    await failures[way]();
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('a full-cast emotion variant with the engine down', async () => {
    const before = start();
    engineDown();
    await design('design', {
      scope: 'variants',
      variantTasks: [{ characterId: 'wren-sparrow', emotions: ['angry'] }],
    });
    expect(fetchMock).toHaveBeenCalled();
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('the drawer save after a skipping full-cast job is stored', async () => {
    start();
    await PATHS['full-cast job'].run('Book One');
    expect((await pick({ engine: 'qwen', name: KEY })).status).toBe(200);
  });

  it.each(['preview', 'library preview'])('a %s, then cancel, changes nothing', async (kind) => {
    const before = start(kind === 'preview' ? {} : libSlot);
    const res = await jsonDesign({ preview: true });
    expect(res.status).toBe(200);
    expect(sparrowRow()).toEqual(before.row);
    await post('Book Two', 'wren-sparrow/discard-voice', {
      previewVoiceId: res.body.voiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it.each(['preview', 'library preview'])('a %s, then keep, gives her a file of her own', async (kind) => {
    start(kind === 'preview' ? {} : libSlot);
    const res = await jsonDesign({ preview: true });
    const kept = await post('Book Two', 'wren-sparrow/promote-voice', {
      previewVoiceId: res.body.voiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
    expect(kept.status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(kept.body.voiceUuid).toBe(sparrowRow().voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

/* The open page keeps `voiceId` and `ownVoiceId` through a design, and a cast save sends them. */
describe('a cast save from a page open through a design (#6413)', () => {
  const save = (characters: Row[]) =>
    request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters } });
  /* A shared id with no uuid to copy: the design has nothing to move but the link. */
  const own = () =>
    world({ linked: false, mark: 'ownVoiceId', slot: false, here: false }, { voiceState: 'generated' });

  it('does not put her back within reach of the shared id', async () => {
    own();
    const page = sparrowRow();
    expect((await jsonDesign()).status).toBe(200);
    const designed = sparrowRow();
    expect((await save([{ ...page, voiceUuid: designed.voiceUuid }, readRow('Book Two', 'bob')])).status).toBe(200);
    expect(sparrowRow()).not.toHaveProperty('voiceId');

    await PATHS['a preset for the series on the shared id'].run('Book One');
    expect(sparrowRow().overrideTtsVoices?.kokoro).toBeUndefined();
  });

  it('keeps a hand link made after the design', async () => {
    own();
    await jsonDesign();
    expect((await PATHS['hand link'].run('Book One')).status).toBe(200);
    const linked = sparrowRow();
    expect(linked.voiceId).toBeDefined();
    expect((await save([linked, readRow('Book Two', 'bob')])).status).toBe(200);
    expect(sparrowRow().voiceId).toBe(linked.voiceId);
  });

  it('keeps the variants copied to her when the page dropped them with the old uuid', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }, {
      overrideTtsVoices: { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } },
    });
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    const page = sparrowRow();
    expect((await variant('sad')).status).toBe(200);
    const uuid = sparrowRow().voiceUuid;
    /* What the page holds after a changed uuid (cast-slice forkRow). */
    const stale = { ...page, voiceUuid: uuid, overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } } };
    expect((await save([stale, readRow('Book Two', 'bob')])).status).toBe(200);
    expect(variantNames(sparrowRow()).sort()).toEqual(['angry', 'sad']);
  });
});

/* Two books whose "wren" rows share an id; only the first has a uuid. */
describe('a redesign and a same-id row in another book (#6409)', () => {
  const kokoro = { overrideTtsVoices: { kokoro: { name: 'af_heart' } }, ttsEngine: 'kokoro' };
  function twoBooks(other: Row = {}) {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
    writeBook('Book Two', 2, [row('wren', { name: 'Wren', ...other })]);
    return readRow('Book Two', 'wren');
  }
  const seriesPick = (name: string) =>
    request(app)
      .put('/api/voices/wren/override')
      .send({ override: { engine: 'qwen', name }, scope: 'series', bookId: bookId('Book One') });
  const redesigns: Record<string, () => PromiseLike<unknown>> = {
    'single design': () =>
      post('Book One', 'wren/design-voice/stream', {
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      }),
    'the drawer save after a redesign': () => seriesPick(KEY),
  };
  const ways = Object.keys(redesigns);

  it.each(ways)('%s: a voiceless row gets name and uuid together', async (way) => {
    twoBooks();
    await redesigns[way]();
    const other = readRow('Book Two', 'wren');
    expect(other.voiceUuid).toBe('wren-uuid');
    expect(other.overrideTtsVoices.qwen.name).toBe(KEY);
  });

  it.each(ways)('%s: a row with a preset of its own is left alone', async (way) => {
    const before = twoBooks(kokoro);
    await redesigns[way]();
    expect(readRow('Book Two', 'wren')).toEqual(before);
  });

  it.each(ways)('%s: a row with its own designed voice is left alone', async (way) => {
    writePt('qwen-wren', 'LEGACY-VOICE');
    const before = twoBooks({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } });
    await redesigns[way]();
    expect(readRow('Book Two', 'wren')).toEqual(before);
  });

  it('a pick for that one row replaces the voice it had', async () => {
    twoBooks(kokoro);
    const res = await request(app)
      .put('/api/voices/wren/override')
      .send({ override: { engine: 'qwen', name: KEY }, scope: 'book', bookId: bookId('Book Two') });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren')).toMatchObject({
      voiceUuid: 'wren-uuid',
      overrideTtsVoices: { qwen: { name: KEY } },
    });
  });

  it('a name with no voice file behind it writes no uuid', async () => {
    writeBook('Book One', 1, [row('wren', { name: 'Wren' })]);
    writeBook('Book Two', 2, [row('wren', { name: 'Wren' })]);
    await seriesPick('qwen-nobody');
    expect(readRow('Book Two', 'wren')).not.toHaveProperty('voiceUuid');
  });

  it('a voice under the row id alone is written without a uuid', async () => {
    writePt('qwen-wren', 'LEGACY-VOICE');
    writeBook('Book One', 1, [row('wren', { name: 'Wren' })]);
    writeBook('Book Two', 2, [row('wren', { name: 'Wren' })]);
    await seriesPick('qwen-wren');
    const other = readRow('Book Two', 'wren');
    expect(other.overrideTtsVoices.qwen.name).toBe('qwen-wren');
    expect(other).not.toHaveProperty('voiceUuid');
  });
});

/* #6419 review pass 2: the row moves when a design lands, so requests may overlap one. */
describe('a design that overlaps other work (#6392)', () => {
  const run = <T>(p: PromiseLike<T>) => Promise.resolve(p.then((x) => x));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const isDesignCall = (url: unknown) => /\/qwen\/(design-voice|mint-variant)/.test(String(url));
  const down = () => ({ ...okAudio(), ok: false, status: 500, text: async () => 'engine down' });

  /** Holds the first design call until `release`; `first` then answers it, `later` the others. */
  function holdFirst(first: () => unknown, later: () => unknown = okAudio) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    fetchMock.mockImplementation(async (url: unknown) => {
      if (!isDesignCall(url)) return okAudio();
      if (++calls > 1) return later();
      await gate;
      return first();
    });
    return { release, started: () => vi.waitFor(() => expect(calls).toBeGreaterThan(0)) };
  }
  const start = (extra: Row = {}) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }, extra);
    writePt(`${KEY}__sad`, 'WREN-SAD');
    return { row: sparrowRow(), files: voiceFiles(), wren: readRow('Book One', 'wren') };
  };
  const expectWrenUntouched = (before: ReturnType<typeof start>) => {
    expect(readRow('Book One', 'wren')).toEqual(before.wren);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readPt(`${KEY}__sad`)).toBe('WREN-SAD');
  };
  const save = (characters: Row[]) =>
    request(app)
      .put(`/api/books/${bookId('Book Two')}/state`)
      .send({ slice: 'cast', patch: { characters } });
  const keep = (previewVoiceId: string) =>
    post('Book Two', 'wren-sparrow/promote-voice', {
      previewVoiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
  /* The mock writes no manifest; the engine writes one beside every preview. */
  const preview = async () => {
    const res = await jsonDesign({ preview: true });
    expect(res.status).toBe(200);
    writeFileSync(qwenVoicePtPath(res.body.voiceId).replace(/\.pt$/, '.json'), '{}');
    return res.body.voiceId as string;
  };

  it.each([
    ['a second emotion', () => variant('sad')],
    ['a full design', () => jsonDesign()],
  ])('a failing design, then %s queued behind it, leaves Wren alone', async (_what, second) => {
    const before = start();
    const held = holdFirst(down);
    const first = run(variant('angry'));
    await held.started();
    const next = run(second());
    await sleep(250);
    held.release();
    expect((await first).status).toBe(502);
    expect((await next).status).toBe(200);
    expectWrenUntouched(before);
    const uuid = sparrowRow().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(sparrowRow().overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
    expect(existsSync(qwenVoicePtPath(`qwen-${uuid}`))).toBe(true);
    if (_what === 'a second emotion') expect(variantNames(sparrowRow())).toEqual(['sad']);
  });

  it('a book linked to her while her failing design runs keeps its voice file', async () => {
    start();
    const held = holdFirst(down);
    const failing = run(variant('angry'));
    await held.started();
    expect((await PATHS['a later book links to it'].run('Book One')).status).toBe(200);
    held.release();
    await failing;
    const later = readRow('Book Three', 'wren-later');
    expect(existsSync(qwenVoicePtPath(`qwen-${later.voiceUuid}`))).toBe(true);
  });

  it('a page loaded during a failing design and saved after it keeps her off Wren', async () => {
    const before = start();
    const held = holdFirst(down);
    const failing = run(variant('angry'));
    await held.started();
    const page = await request(app).get(`/api/books/${bookId('Book Two')}/state`);
    held.release();
    await failing;
    engineUp();
    expect((await save(page.body.cast.characters)).status).toBe(200);
    expect((await jsonDesign()).status).toBe(200);
    expectWrenUntouched(before);
  });

  it('a cast save during a failing design leaves her as she was', async () => {
    const before = start();
    const held = holdFirst(down);
    const page = readRows('Book Two');
    const failing = run(variant('angry'));
    await held.started();
    expect((await save(page)).status).toBe(200);
    held.release();
    await failing;
    expect(sparrowRow()).toEqual(before.row);
    engineUp();
    expect((await jsonDesign()).status).toBe(200);
    expectWrenUntouched(before);
  });

  it('a Keep queued ahead of a failing emotion design is not lost', async () => {
    const before = start();
    const previewId = await preview();
    const held = holdFirst(okAudio, down);
    const other = run(design('bob/design-voice', { sampleVoiceId: 'bob' }));
    await held.started();
    const kept = run(keep(previewId));
    await sleep(250);
    const failing = run(variant('angry'));
    await sleep(250);
    held.release();
    await other;
    const res = await kept;
    expect(res.status).toBe(200);
    expect((await failing).status).toBe(502);
    expect(sparrowRow().voiceUuid).toBe(res.body.voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expectWrenUntouched(before);
  });

  it.each([
    ['stream', () => design('wren-sparrow/design-voice/stream', { persona: 'a bright voice', sampleVoiceId: 'wren-sparrow', preview: true })],
    ['JSON', () => jsonDesign({ preview: true })],
  ])('an emotion design asked for while her %s preview renders does not fail it', async (kind, redesign) => {
    const before = start();
    const held = holdFirst(okAudio);
    const previewing = run(redesign());
    await held.started();
    const emotion = run(variant('angry'));
    await sleep(1000);
    held.release();
    const res = await previewing;
    expect(res.status).toBe(200);
    if (kind === 'stream') expect(res.text).toContain('preview_ready');
    expect((await emotion).status).toBe(200);
    expectWrenUntouched(before);
  });

  it('a series book that cannot be read after the row is read does not move her', async () => {
    const before = start();
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await variant('angry')).status).toBe(500);
    warn.mockRestore();
    error.mockRestore();
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('a design that fails after the move leaves her whole on a copy of the same voice', async () => {
    const before = start({
      overrideTtsVoices: { qwen: { name: KEY, variants: { sad: { name: `${KEY}__sad` } } } },
    });
    lockFault.when = () => !sparrowRow().voiceId;
    lockFault.armed = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await variant('angry')).status).toBe(500);
    error.mockRestore();
    expect(lockFault.armed).toBe(false);
    lockFault.when = undefined;
    const uuid = sparrowRow().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(sparrowRow().overrideTtsVoices.qwen).toEqual({
      name: `qwen-${uuid}`,
      variants: { sad: { name: `qwen-${uuid}__sad` } },
    });
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(readPt(`qwen-${uuid}__sad`)).toBe('WREN-SAD');
    expectWrenUntouched(before);
  });

  it('a link id changed under the render is not dropped by the move', async () => {
    start();
    const held = holdFirst(okAudio);
    const rendering = run(jsonDesign());
    await held.started();
    const rows = readRows('Book Two').map((r) => (r.id === 'wren-sparrow' ? { ...r, voiceId: 'bob' } : r));
    writeFileSync(join(bookDir('Book Two'), '.audiobook', 'cast.json'), JSON.stringify({ characters: rows }));
    held.release();
    expect((await rendering).status).toBe(500);
    expect(sparrowRow().voiceId).toBe('bob');
  });

  /* #4948 (plan 312) -- a variant on a row's own My voice is refused, so nothing is written. */
  it('an emotion design over her library voice is refused and writes nothing', async () => {
    const before = start(libSlot);
    const row = sparrowRow();
    const files = () =>
      Object.fromEntries(
        readdirSync(dirname(qwenVoicePtPath(KEY))).map((f) => [
          f,
          readFileSync(join(dirname(qwenVoicePtPath(KEY)), f), 'utf8'),
        ]),
      );
    const voices = files();
    expect((await variant('angry')).status).toBe(409);
    expect(sparrowRow()).toEqual(row);
    expect(files()).toEqual(voices);
    expectWrenUntouched(before);
  });

  it.each([
    ['a full design', () => jsonDesign()],
    ['an emotion design and then a full design', async () => (await variant('angry'), jsonDesign())],
  ])('Keep works on a preview made before %s', async (_what, then) => {
    const before = start();
    const previewId = await preview();
    expect((await then()).status).toBe(200);
    writeFileSync(qwenVoicePtPath(sparrowRow().overrideTtsVoices.qwen.name), 'LATER-DESIGN');
    const res = await keep(previewId);
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBe(sparrowRow().voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(existsSync(qwenVoicePtPath(previewId))).toBe(false);
    expectWrenUntouched(before);
  });

  /* The isolation moves rows by link id, so it would take the holder along. */
  it('a design in an unconfirmed book leaves the holder in that book alone', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    writeBook('Book Three', 3, [designed('wren-later', 'wren-uuid', { name: 'Wren Sparrow' })]);
    const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    const wren = readRow('Book Two', 'wren');
    expect((await jsonDesign()).status).toBe(200);
    expect(readRow('Book Two', 'wren')).toEqual(wren);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* No file to copy: she gets a fresh uuid, and the persist is keyed by the id left on her. */
  it('her first design does not reach a same-id row by the link it drops', async () => {
    start();
    rmSync(qwenVoicePtPath(KEY));
    writeBook('Book Three', 3, [row('wren', { name: 'Wren' })]);
    const other = readRow('Book Three', 'wren');
    expect((await PATHS['single design'].run('Book One')).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(readRow('Book Three', 'wren')).toEqual(other);
  });

  it('a full-cast emotion variant lands on a copy of her own', async () => {
    const before = start();
    await design('design', {
      scope: 'variants',
      variantTasks: [{ characterId: 'wren-sparrow', emotions: ['angry'] }],
    });
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(variantNames(sparrowRow())).toEqual(['angry']);
    expect(ptOf(sparrowRow())).toBe('WREN-VOICE');
    expect(existsSync(qwenVoicePtPath(`${KEY}__angry`))).toBe(false);
    expectWrenUntouched(before);
  });

  it('Keep refuses that preview once she is on yet another voice', async () => {
    start();
    const previewId = await preview();
    expect((await jsonDesign()).status).toBe(200);
    expect((await PATHS.copy.run('Book One')).status).toBe(200);
    expect((await keep(previewId)).status).toBe(400);
  });

  /* The move drops her uuid and the uuid step mints another: the preview records that one. */
  it('Keep works on a preview of a My voices row made before a full design', async () => {
    const before = start(libSlot);
    const previewId = await preview();
    expect((await jsonDesign()).status).toBe(200);
    const res = await keep(previewId);
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBe(sparrowRow().voiceUuid);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expectWrenUntouched(before);
  });

  it.each([
    ['a My voices row', libSlot, async () => {}],
    [
      'a full design in between',
      {},
      async () => {
        await jsonDesign();
        writeFileSync(qwenVoicePtPath(sparrowRow().overrideTtsVoices.qwen.name), 'LATER-DESIGN');
      },
    ],
  ])('a Keep that fails after carrying the preview can be tried again: %s', async (_what, extra, between) => {
    const before = start(extra);
    const previewId = await preview();
    await between();
    lockFault.when = () => !existsSync(qwenVoicePtPath(previewId));
    lockFault.armed = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await keep(previewId)).status).toBe(500);
    error.mockRestore();
    expect(lockFault.armed).toBe(false);
    lockFault.when = undefined;
    /* Another id is not the one that was carried. */
    expect((await keep('qwen-nobody-preview-0000')).status).toBe(400);
    expect((await keep(previewId)).status).toBe(200);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expectWrenUntouched(before);
  });

  it('a preview of a row whose link is borrowed writes no other row, marked Don\'t reuse or not', async () => {
    world({ linked: true, mark: 'ownVoiceId', slot: true, here: true });
    writeBook('Book Zero', 0, [designed('old', 'wren-uuid', { name: 'Elder Wren' })]);
    writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
    expect((await PATHS["Don't reuse"].run('Book One')).status).toBe(200);
    const linked = await post('Book Two', 'link-prior', {
      targetBookId: bookId('Book One'),
      targetCharacterId: 'wren',
      sourceCharacterId: 'wren-sparrow',
    });
    expect(linked.status).toBe(200);
    expect((await PATHS['second rebaseline'].run('Book One')).status).toBe(200);
    expect((await pick({ engine: 'kokoro', name: 'af_heart' })).status).toBe(200);
    const others = () => readRows('Book Two').filter((r) => r.id !== 'wren-sparrow');
    const before = { others: others(), row: sparrowRow() };
    await preview();
    expect(others()).toEqual(before.others);
    expect(sparrowRow()).toEqual(before.row);
  });

  /* Each of Keep's two writes before the promote, with a rename asked for just ahead of it. */
  it.each([
    ['moving the row', 'scanVoiceHolders', {}],
    ['minting her uuid', 'readBookOwnStamp', libSlot],
  ])('a rename while Keep is %s does not bring the old folder back', async (_what, at, extra) => {
    start(extra);
    const previewId = await preview();
    let renamed: Promise<{ status: number }> | undefined;
    forkHook.at = at;
    forkHook.run = async () => {
      renamed = run(
        request(app)
          .put(`/api/books/${bookId('Book Two')}/state`)
          .send({ slice: 'state', patch: { title: 'Book Two Renamed' } }),
      );
      await sleep(500);
    };
    await keep(previewId);
    expect((await renamed!).status).toBe(200);
    expect(existsSync(bookDir('Book Two'))).toBe(false);
    expect(readRows('Book Two Renamed').map((r) => r.id)).toContain('wren-sparrow');
  });
});

/* #6429 -- the other direction: a design of Wren writes the file a row that left her voice still
   renders, so that row moves to a copy of its own just before the file changes. */
describe('a design of the other character and a row that left her voice (#6429)', () => {
  const angry = { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } };
  const run = <T>(p: PromiseLike<T>) => Promise.resolve(p.then((x) => x));
  const isDesignCall = (url: unknown) => /\/qwen\/(design-voice|mint-variant)/.test(String(url));
  const start = (here = false, extra: Row = {}) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here }, { overrideTtsVoices: angry, ...extra });
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    const holder = here ? 'Book Two' : 'Book One';
    return { holder, row: sparrowRow(), files: voiceFiles(), wren: readRow(holder, 'wren') };
  };
  const wrenDesign = (holder: string, extra: Row = {}) =>
    post(holder, 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  const wrenKeep = (holder: string, previewVoiceId: string, extra: Row = {}) =>
    post(holder, 'wren/promote-voice', {
      previewVoiceId,
      sampleVoiceId: 'wren',
      modelKey: QWEN_KEY,
      ...extra,
    });
  const wrenPreview = async (holder: string) => {
    const res = await wrenDesign(holder, { preview: true });
    expect(res.status).toBe(200);
    return res.body.voiceId as string;
  };
  const rowFile = (r: Row) => `qwen-${r.voiceUuid}`;
  function expectOwnCopy(r: Row = sparrowRow()) {
    expect(r.voiceUuid).toBeTruthy();
    expect(r.voiceUuid).not.toBe('wren-uuid');
    expect(r).not.toHaveProperty('voiceId');
    expect(r).not.toHaveProperty('ownVoiceId');
    expect(r.overrideTtsVoices.qwen).toEqual({
      name: rowFile(r),
      variants: { angry: { name: `${rowFile(r)}__angry` } },
    });
    expect(readPt(rowFile(r))).toBe('WREN-VOICE');
    expect(readPt(`${rowFile(r)}__angry`)).toBe('WREN-ANGRY');
  }

  const writes: Record<string, { key: string; run: (holder: string) => Promise<unknown> }> = {
    'the JSON design': {
      key: KEY,
      run: async (h) => expect((await wrenDesign(h)).status).toBe(200),
    },
    'the single-design stream': {
      key: KEY,
      run: async (h) =>
        expect(
          (
            await post(h, 'wren/design-voice/stream', {
              persona: 'a bright voice',
              sampleVoiceId: 'wren',
              modelKey: QWEN_KEY,
            })
          ).text,
        ).toContain('"designed"'),
    },
    'an emotion variant': {
      key: `${KEY}__angry`,
      run: async (h) => expect((await wrenDesign(h, { emotion: 'angry' })).status).toBe(200),
    },
    'the full-cast job': {
      key: `${KEY}__angry`,
      run: async (h) =>
        expect(
          (
            await post(h, 'design', {
              modelKey: QWEN_KEY,
              scope: 'variants',
              variantTasks: [{ characterId: 'wren', emotions: ['angry'] }],
            })
          ).status,
        ).toBe(200),
    },
    'Keep of a preview': {
      key: KEY,
      run: async (h) => expect((await wrenKeep(h, await wrenPreview(h))).status).toBe(200),
    },
  };

  it.each(books.flatMap((here) => Object.keys(writes).map((way) => [here, way] as const)))(
    'holder here %s, %s: she keeps the voice she had',
    async (here, way) => {
      const before = start(here);
      /* The variant paths read the holder's own angry take. */
      await writes[way].run(before.holder);
      expectOwnCopy();
      expect(readRow(before.holder, 'wren').voiceUuid).toBe('wren-uuid');
      expect(readPt(writes[way].key)).toBe('STAGED-BY-SIDECAR');
    },
  );

  it('holders in two other books each get a copy, from two scans and one under the lock', async () => {
    const before = start();
    writeBook('Book Three', 3, [
      row('wren-sparrow', {
        voiceId: 'wren',
        ownVoiceId: 'wren',
        voiceUuid: 'wren-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: angry,
      }),
    ]);
    forkHook.scans = 0;
    expect((await wrenDesign(before.holder)).status).toBe(200);
    /* Is she one of a group, who else is, and both again under the lock. */
    expect(forkHook.scans).toBe(3);
    expectOwnCopy();
    expectOwnCopy(readRow('Book Three', 'wren-sparrow'));
  });

  it('an ordinary series on one uuid does not split', async () => {
    writePt(KEY, 'WREN-VOICE');
    const wren = () => designed('wren', 'wren-uuid', { name: 'Wren' });
    writeBook('Book One', 1, [wren()]);
    writeBook('Book Two', 2, [wren()]);
    writeBook('Book Three', 3, [
      designed('wren-later', 'wren-uuid', { voiceId: 'wren', sharedVoiceId: 'wren' }),
    ]);
    const others = () => [readRows('Book Two'), readRows('Book Three')];
    const before = { others: others(), files: voiceFiles() };
    expect((await wrenDesign('Book One')).status).toBe(200);
    expect(others()).toEqual(before.others);
    expect(voiceFiles()).toEqual(before.files);
    expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
  });

  const nothing: Record<string, (holder: string) => Promise<unknown>> = {
    'a preview and its cancel': async (h) => {
      const previewVoiceId = await wrenPreview(h);
      await post(h, 'wren/discard-voice', { previewVoiceId, sampleVoiceId: 'wren', modelKey: QWEN_KEY });
    },
    'a design with the engine down': async (h) => {
      engineDown();
      expect((await wrenDesign(h)).status).toBe(502);
    },
    'a variant with the engine down': async (h) => {
      engineDown();
      expect((await wrenDesign(h, { emotion: 'angry' })).status).toBe(502);
    },
    'a Keep with no sample id': async (h) => {
      const previewVoiceId = await wrenPreview(h);
      expect((await wrenKeep(h, previewVoiceId, { sampleVoiceId: '' })).status).toBe(400);
      rmSync(qwenVoicePtPath(previewVoiceId));
    },
    'a Keep with no preview waiting': async (h) => {
      const previewVoiceId = await wrenPreview(h);
      rmSync(qwenVoicePtPath(previewVoiceId));
      expect((await wrenKeep(h, previewVoiceId)).status).toBe(409);
    },
    'a render the engine did not save': async (h) => {
      fetchMock.mockImplementation(async (url: unknown) => {
        if (isDesignCall(url)) {
          const dir = dirname(qwenVoicePtPath(KEY));
          setImmediate(() => {
            for (const f of readdirSync(dir))
              if (f.startsWith('qwen-staging-')) rmSync(join(dir, f), { force: true });
          });
        }
        return okAudio();
      });
      expect((await wrenDesign(h)).status).not.toBe(200);
    },
  };
  it.each(Object.keys(nothing))('%s moves nothing', async (way) => {
    const before = start();
    await nothing[way](before.holder);
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a full-cast job that skips a row given a voice during its render moves nothing', async () => {
    const before = start();
    const unslotted = () =>
      readRows('Book One').map(({ overrideTtsVoices: _drop, ...r }) => r);
    const cast = join(bookDir('Book One'), '.audiobook', 'cast.json');
    writeFileSync(cast, JSON.stringify({ characters: unslotted() }));
    fetchMock.mockImplementation(async (url: unknown) => {
      if (isDesignCall(url))
        writeFileSync(cast, JSON.stringify({ characters: [before.wren] }));
      return okAudio();
    });
    await post('Book One', 'design', { modelKey: QWEN_KEY, characterIds: ['wren'] });
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
  });

  it('a holder whose voice cannot be copied refuses the design', async () => {
    const before = start();
    mkdirSync(qwenVoicePtPath(KEY).replace(/\.pt$/, '.json'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenDesign(before.holder);
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('could not be kept apart');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(sparrowRow()).toEqual(before.row);
    expect(voiceFiles()).toEqual(before.files);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a series book that cannot be read refuses a redesign', async () => {
    const before = start();
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenDesign(before.holder);
    warn.mockRestore();
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('could not be read');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a series book that cannot be read does not refuse a first design', async () => {
    const before = start();
    rmSync(qwenVoicePtPath(KEY));
    writeBook('Book Two', 2, [row('bob')]);
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await wrenDesign(before.holder)).status).toBe(200);
    warn.mockRestore();
  });

  it('a holder given another voice after the scan is left alone', async () => {
    const before = start();
    writePt('qwen-own-uuid', 'OWN-VOICE');
    const changed = {
      ...before.row,
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    };
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => {
      writeFileSync(
        join(bookDir('Book Two'), '.audiobook', 'cast.json'),
        JSON.stringify({ characters: [changed] }),
      );
    };
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(changed);
  });

  it('a My voices row with no uuid is not a holder of the name-based voice', async () => {
    writePt('qwen-wren', 'WREN-VOICE');
    writePt('qwen-lib-1', 'LIB-VOICE');
    writeBook('Book One', 1, [
      row('wren', { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }),
    ]);
    writeBook('Book Two', 2, [
      row('wren-sparrow', { voiceId: 'wren', ownVoiceId: 'wren', ...libSlot }),
    ]);
    const before = sparrowRow();
    expect((await wrenDesign('Book One', { emotion: 'angry' })).status).toBe(200);
    expect(sparrowRow()).toEqual(before);
  });

  it('a Keep of another preview id that has a file moves nothing', async () => {
    const before = start();
    const { previewVoiceIdFor } = await import('./qwen-voice.js');
    const other = previewVoiceIdFor('qwen-other', bookId(before.holder), 'wren');
    writePt(other, 'OTHER');
    expect((await wrenKeep(before.holder, other)).status).toBe(400);
    expect(sparrowRow()).toEqual(before.row);
  });

  it('a borrowing row with no own mark keeps following Wren', async () => {
    const before = start(true, { ownVoiceId: undefined });
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(before.row);
  });

  it('a holder on a My voices slot keeps it and loses only the shared uuid', async () => {
    const before = start(false, libSlot);
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).not.toHaveProperty('voiceUuid');
    expect(sparrowRow()).not.toHaveProperty('voiceId');
    expect(sparrowRow().overrideTtsVoices).toEqual(libSlot.overrideTtsVoices);
  });

  it.each(['emotion variant', 'Keep'])(
    'a voice with no uuid, %s of Wren leaves the holder on a copy',
    async (way) => {
      const legacy = { qwen: { name: 'qwen-wren' } };
      writePt('qwen-wren', 'WREN-VOICE');
      writeBook('Book One', 1, [row('wren', { ttsEngine: 'qwen', overrideTtsVoices: legacy })]);
      writeBook('Book Two', 2, [
        row('wren-sparrow', {
          voiceId: 'wren',
          ownVoiceId: 'wren',
          ttsEngine: 'qwen',
          overrideTtsVoices: legacy,
        }),
      ]);
      if (way === 'Keep') {
        /* A preview now gives Wren a uuid; one staged before that sits on the name-based key. */
        const { previewVoiceIdFor } = await import('./qwen-voice.js');
        const id = previewVoiceIdFor('qwen-wren', bookId('Book One'), 'wren');
        writePt(id, 'KEPT');
        expect((await wrenKeep('Book One', id)).status).toBe(200);
        expect(readPt('qwen-wren')).toBe('KEPT');
      } else {
        expect((await wrenDesign('Book One', { emotion: 'angry' })).status).toBe(200);
      }
      expect(sparrowRow()).not.toHaveProperty('voiceId');
      expect(readPt(rowFile(sparrowRow()))).toBe('WREN-VOICE');
    },
  );

  it.each(['design', 'Keep'])(
    'an unconfirmed book: a holder in it keeps her variants through a %s of Wren',
    async (way) => {
      const before = start(true);
      writeBook('Book Three', 3, [designed('wren-later', 'wren-uuid')]);
      const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
      writeFileSync(
        state,
        JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }),
      );
      if (way === 'Keep') {
        const id = await wrenPreview(before.holder);
        expect((await wrenKeep(before.holder, id)).status).toBe(200);
      } else {
        expect((await wrenDesign(before.holder)).status).toBe(200);
      }
      /* Wren leaves the file, so the holder needs no copy. */
      expect(sparrowRow()).toEqual(before.row);
      expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
      expect(readRow('Book Two', 'wren').voiceUuid).not.toBe(sparrowRow().voiceUuid);
      expect(readRow('Book Three', 'wren-later').voiceUuid).toBe('wren-uuid');
      expect(readPt(KEY)).toBe('WREN-VOICE');
    },
  );

  it('a series rebaseline puts the two on one voice again', async () => {
    const before = start();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    const res = await post(before.holder, 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: KEY },
    });
    expect(res.status).toBe(200);
    expect(sparrowRow().voiceUuid).toBe('wren-uuid');
  });

  it("a row marked Don't reuse stays apart", async () => {
    const before = start();
    expect((await PATHS["Don't reuse"].run('Book One')).status).toBe(200);
    const declined = sparrowRow();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    expect(sparrowRow()).toEqual(declined);
  });

  it('a preview the holder has waiting can still be kept', async () => {
    const before = start();
    const res = await jsonDesign({ preview: true });
    const previewVoiceId = res.body.voiceId as string;
    writeFileSync(qwenVoicePtPath(previewVoiceId).replace(/\.pt$/, '.json'), '{}');
    expect((await wrenDesign(before.holder)).status).toBe(200);
    const kept = await post('Book Two', 'wren-sparrow/promote-voice', {
      previewVoiceId,
      sampleVoiceId: 'wren-sparrow',
      modelKey: QWEN_KEY,
    });
    expect(kept.status).toBe(200);
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
  });

  /** Holds the first design call until `release`. */
  function holdFirst() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    fetchMock.mockImplementation(async (url: unknown) => {
      if (isDesignCall(url) && ++calls === 1) await gate;
      return okAudio();
    });
    return { release, started: () => vi.waitFor(() => expect(calls).toBeGreaterThan(0)) };
  }

  it('her full design running while Wren is designed still lands on her own voice', async () => {
    const before = start();
    const held = holdFirst();
    const hers = run(jsonDesign());
    await held.started();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    held.release();
    expect((await hers).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(ptOf(sparrowRow())).toBe('STAGED-BY-SIDECAR');
    expect(readRow(before.holder, 'wren').voiceUuid).toBe('wren-uuid');
  });

  it('her variant rendering while Wren is designed is discarded, not built on the new voice', async () => {
    const before = start();
    const held = holdFirst();
    const hers = run(variant('angry'));
    await held.started();
    expect((await wrenDesign(before.holder)).status).toBe(200);
    held.release();
    expect((await hers).status).toBe(500);
    expectOwnCopy();
  });

  it('a Keep that would write a repaired book moves nothing until the page reloads', async () => {
    const gate = await import('../workspace/repaired-book-gate.js');
    gate.__resetRepairedBookGateForTest();
    const before = start();
    const previewVoiceId = await wrenPreview(before.holder);
    await gate.registerRepairedBook(bookId('Book Two'), null);
    const res = await wrenKeep(before.holder, previewVoiceId);
    gate.__resetRepairedBookGateForTest();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(gate.BOOK_REPAIRED_RELOAD);
    expect(sparrowRow()).toEqual(before.row);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  /* The page takes the voices of the rows a write moved from its answer. */
  const answers: Record<string, () => Promise<Row[]>> = {
    'the JSON design': async () => (await wrenDesign('Book Two')).body.castVoices,
    Keep: async () =>
      (await wrenKeep('Book Two', await wrenPreview('Book Two'))).body.castVoices,
    'the single-design stream': async () =>
      sse(
        (
          await post('Book Two', 'wren/design-voice/stream', {
            persona: 'a bright voice',
            sampleVoiceId: 'wren',
            modelKey: QWEN_KEY,
          })
        ).text,
        'designed',
      ).castVoices,
    'the full-cast job': async () => {
      const { overrideTtsVoices: _none, ...bare } = readRow('Book Two', 'wren');
      writeBook(
        'Book Two',
        2,
        readRows('Book Two').map((r) => (r.id === 'wren' ? bare : r)),
      );
      const res = await post('Book Two', 'design', {
        modelKey: QWEN_KEY,
        characterIds: ['wren'],
        scope: 'bases',
      });
      return sse(res.text, 'character_designed').castVoices;
    },
  };
  const sse = (text: string, type: string): Row =>
    text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as Row)
      .find((e) => e.type === type)!;

  it.each(Object.keys(answers))('%s answers with the voices of the rows it moved', async (way) => {
    start(true);
    const castVoices = await answers[way]();
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(castVoices?.find((v) => v.id === 'wren-sparrow')?.voiceUuid).toBe(
      sparrowRow().voiceUuid,
    );
  });
});

/* #6429 -- Keep carries a preview staged under a key the row has left, but only one that exists. */
describe('Keep and another preview id on a row with no base file (#6429)', () => {
  async function start() {
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    const { previewVoiceIdFor } = await import('./qwen-voice.js');
    writeBook('Book Two', 2, [row('wren-sparrow', { voiceUuid: 'own-uuid', ttsEngine: 'qwen' })]);
    await recordSeparatedVoice('own-uuid', { bookId: bookId('Book Two'), editEpoch: '' });
    const id = (key: string) => previewVoiceIdFor(key, bookId('Book Two'), 'wren-sparrow');
    const keep = (previewVoiceId: string) =>
      post('Book Two', 'wren-sparrow/promote-voice', {
        previewVoiceId,
        sampleVoiceId: 'wren-sparrow',
        modelKey: QWEN_KEY,
      });
    return { id, keep };
  }

  it('an id with no file behind it answers 400 and leaves the waiting preview', async () => {
    const { id, keep } = await start();
    writePt(id('qwen-own-uuid'), 'WAITING');
    expect((await keep(id('qwen-other'))).status).toBe(400);
    expect(readPt(id('qwen-own-uuid'))).toBe('WAITING');
    expect(existsSync(qwenVoicePtPath('qwen-own-uuid'))).toBe(false);
  });

  it('a preview still waiting under the key the row left is carried', async () => {
    const { id, keep } = await start();
    writePt(id('qwen-wren-sparrow'), 'EARLIER');
    expect((await keep(id('qwen-wren-sparrow'))).status).toBe(200);
    expect(readPt('qwen-own-uuid')).toBe('EARLIER');
  });
});

/* #6665 -- a holder's cast.json hidden for one look must not read as "it holds nothing". */
describe('a design while a holder’s cast.json is hidden for one look (#6665)', () => {
  it('moveVoiceGroup: the other character keeps her voice', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    Object.assign(castFault, { from: 'moveVoiceGroup', book: 'Book Two', skip: 0 });
    const res = await post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(castFault.from).toBe(''); // the fault fired
    const sparrow = readRow('Book Two', 'wren-sparrow');
    expect(readPt(`qwen-${sparrow.voiceUuid}`)).toBe('WREN-VOICE');
  });
});

/* #6665 -- the row's cast.json hidden for one look must not skip the move off a My voices file. */
describe('a design in an unconfirmed book while its cast.json is hidden for one look (#6665)', () => {
  afterEach(() => {
    rmSync(join(workspaceRoot, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("the My voices entry whose uuid the row holds keeps its voice", async () => {
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    writeBook('Book Two', 2, [designed('wren', 'lib-1', { name: 'Wren' })]);
    const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    Object.assign(castFault, { from: 'readRowForDesign', book: 'Book Two', skip: 1 });
    const res = await post('Book Two', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(castFault.from).toBe(''); // the fault fired
    expect(readPt('qwen-lib-1')).toBe('LIB-VOICE');
  });
});

/* #6665 -- a scan reads each book's cast.json and state.json: neither a folder renamed between
   the two nor a state.json hidden for one look may drop a holder of the voice. */
/* #6665 -- the confirmed, the absent, the never-analysed and the books on other voices are not
   books that went missing. */
const stateOf = (t: string, patch: Row) => {
  const state = join(bookDir(t), '.audiobook', 'state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), ...patch }));
};
const noCast = (t: string) => rmSync(join(bookDir(t), '.audiobook', 'cast.json'));
const LEGITIMATE: Record<string, () => void> = {
  'a book never analysed': () => {
    writeBook('Book Nine', 9, []);
    noCast('Book Nine');
    stateOf('Book Nine', { castConfirmed: false });
  },
  'an unconfirmed book': () => {
    writeBook('Book Nine', 9, [row('stranger')]);
    stateOf('Book Nine', { castConfirmed: false });
  },
  'a deleted book': () => {
    writeBook('Book Nine', 9, [row('stranger')]);
    rmSync(bookDir('Book Nine'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  },
  'a book with no id, on another voice': () => {
    writeBook('Book Nine', 9, [row('stranger')]);
    stateOf('Book Nine', { bookId: undefined });
  },
  'a book with no state.json, on another voice': () => {
    writeBook('Book Nine', 9, [row('stranger')]);
    rmSync(join(bookDir('Book Nine'), '.audiobook', 'state.json'));
  },
  'a confirmed book of another series with no cast': unanalysed,
};

describe('a design while a holder’s state.json or folder goes missing mid-scan (#6665)', () => {
  const MOVED = 'Book Two moved';
  async function run(route: 'design' | 'Keep', skip: number, how: 'hidden' | 'renamed', mustFire = true) {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    unanalysed();
    const wrenPost = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const previewVoiceId =
      route === 'Keep' ? (await wrenPost('design-voice', { preview: true })).body.voiceId : undefined;
    const rename = () => renameSync(bookDir('Book Two'), bookDir(MOVED));
    Object.assign(stateHook, { book: 'Book Two', skip, run: how === 'renamed' ? rename : undefined });
    const res =
      route === 'Keep'
        ? await wrenPost('promote-voice', { previewVoiceId })
        : await wrenPost('design-voice', {});
    if (mustFire) expect(stateHook.book).toBe(''); // the hook fired
    else if (stateHook.book) return res;
    const sparrow = readRow(how === 'renamed' ? MOVED : 'Book Two', 'wren-sparrow');
    expect(readPt(sparrow.overrideTtsVoices.qwen.name)).toBe('WREN-VOICE');
    return res;
  }

  it.each([
    ['design', 2],
    ['Keep', 0],
  ] as const)('%s: renamed after its cast is read, the request is refused', async (route, skip) => {
    const res = await run(route, skip, 'renamed');
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('scan_blind');
  });

  /* Every point the folder can go at, the unnamed-holder check's among them. */
  it.each(['design', 'Keep'] as const)(
    '%s: renamed at any read of its state.json, nobody loses a voice or is told to move the book',
    async (route) => {
      for (let skip = 0; ; skip++) {
        for (const d of ['books', 'voices'])
          rmSync(join(workspaceRoot, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        const res = await run(route, skip, 'renamed', false);
        if (stateHook.book) break;
        expect([200, 409], `${skip}: ${JSON.stringify(res.body)}`).toContain(res.status);
        expect(res.body.error ?? '', `${skip}`).not.toContain('move that book');
        expect(res.body.error ?? '', `${skip}`).not.toContain("Move that book");
      }
    },
  );

  it.each(
    (['design', 'Keep'] as const).flatMap((route) => Object.keys(LEGITIMATE).map((what) => [route, what] as const)),
  )('%s still succeeds beside %s', async (route, what) => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    LEGITIMATE[what]();
    const wrenPost = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const previewVoiceId =
      route === 'Keep' ? (await wrenPost('design-voice', { preview: true })).body.voiceId : undefined;
    const res =
      route === 'Keep'
        ? await wrenPost('promote-voice', { previewVoiceId })
        : await wrenPost('design-voice', {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(readRow('Book Two', 'wren-sparrow').overrideTtsVoices.qwen.name)).toBe('WREN-VOICE');
  });

  /* The check before the render reads the library itself: a book renamed under it looks unnamed. */
  it('design: renamed as the check before the render reads it, the request is refused', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    Object.assign(stateHook, {
      book: 'Book Two',
      from: 'unmovableHolderBook',
      skip: 0,
      run: () => renameSync(bookDir('Book Two'), bookDir(MOVED)),
    });
    const res = await post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(stateHook.book).toBe('');
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('scan_blind');
  });

  it.each([
    ['design', 2],
    ['Keep', 0],
  ] as const)('%s: state.json hidden for one look costs nobody a voice', async (route, skip) => {
    await run(route, skip, 'hidden');
  });
});

/* #6665 -- GET /api/voices reads the books' casts together, so their rechecks share one wait. */
describe('the voice list over several books with a linked row with no file of its own (#6665)', () => {
  it('looks in all the books at once, and lists them in order', async () => {
    const linked = (i: number) =>
      row(`who-${i}`, { voiceUuid: `gone-${i}`, matchedFrom: { bookId: 'none', characterId: 'x' } });
    const names = ['Book One', 'Book Two', 'Book Three'];
    /* The shared card takes its name from the first book in directory order. */
    const shared = (i: number) => row('shared', { voiceId: 'shared', name: `Shared ${i}` });
    names.forEach((t, i) => writeBook(t, i + 1, [linked(i), shared(i)]));
    writePt('qwen-other', 'X'); // the voices folder is there
    Object.assign(statBarrier, { match: /qwen-gone-\d\.pt$/, need: 3, alone: false });
    const res = await request(app).get('/api/voices?engine=qwen');
    statBarrier.match = undefined;
    expect(res.status).toBe(200);
    expect(statBarrier.seen.size).toBe(3); // every book looked
    expect(statBarrier.alone).toBe(false); // none waited for the one before it
    const card = (res.body.voices as { id: string; character: string }[]).find((v) => v.id === 'shared');
    expect(card?.character).toBe('Shared 0'); // Book One sorts first
  });
});

describe('a Save of a My voices name and the entry it names (#6456)', () => {
  const LIB = 'qwen-lib-1';
  const libSlotOf = (provenance: string) => ({ name: LIB, libraryUuid: 'lib-1', provenance });
  const consent = {
    personName: 'Della',
    relationship: 'self',
    permittedUse: 'personal',
    attestedAt: new Date().toISOString(),
    attestedBy: 'Della',
  };
  const badRow = () => designed('wren', 'lib-1');
  /* "All books" picking `row` of Book One, with no other book in the series. */
  const pickOf = (picked: Row) => ({
    bookDir: bookDir('Book One'),
    bookId: bookId('Book One'),
    rows: [picked as never],
    characterId: 'wren',
    series: { seriesBooks: [], declineBooks: [], books: [] },
  });

  async function entry(extra: Row = {}) {
    await writeEntry({
      voiceUuid: 'lib-1',
      name: 'Library Wren',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...extra,
    });
    writePt(LIB, 'LIB-VOICE');
  }
  afterEach(() => {
    rmSync(join(workspaceRoot, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const save = (t: string, name = LIB, scope = 'series') =>
    request(app)
      .put('/api/voices/wren/override')
      .send({ override: { engine: 'qwen', name }, scope, bookId: bookId(t) });
  const design = (t: string, body: Row = {}) =>
    post(t, 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
  const wrenIn = (t: string) => readRow(t, 'wren');

  async function assignedAndSaved(other: Row = row('wren')) {
    await entry();
    writeBook('Book One', 1, [row('wren')]);
    writeBook('Book Two', 2, [other]);
    const assigned = await request(app)
      .post('/api/voice-library/lib-1/assign')
      .send({ bookId: bookId('Book One'), characterId: 'wren' });
    expect(assigned.status).toBe(200);
    expect((await save('Book One')).status).toBe(204);
  }

  it('leaves a row holding another cloned voice as it is', async () => {
    const theirs = designed('wren', 'their-uuid', {
      overrideTtsVoices: {
        qwen: { name: 'qwen-c-1', libraryUuid: 'c-1', provenance: 'cloned' },
      },
    });
    await assignedAndSaved(theirs);
    expect(wrenIn('Book Two')).toEqual(theirs);
  });

  it('gives a row with no voice the whole My voice slot and no uuid', async () => {
    await assignedAndSaved();
    for (const t of ['Book One', 'Book Two']) {
      expect(wrenIn(t).overrideTtsVoices.qwen).toEqual(libSlotOf('designed'));
      expect(wrenIn(t)).not.toHaveProperty('voiceUuid');
    }
  });

  it.each(['base', 'angry'])(
    'a %s design in the other book leaves the library file as it was',
    async (kind) => {
      await assignedAndSaved();
      const before = wrenIn('Book Two');
      const res = await design('Book Two', kind === 'base' ? {} : { emotion: kind });
      /* #4948 -- a row's own My voice takes no emotion variant (plan 312). */
      expect(res.status).toBe(kind === 'base' ? 200 : 409);
      if (kind !== 'base') {
        expect(res.body.error).toContain('uses a voice from My voices');
        expect(wrenIn('Book Two')).toEqual(before);
      }
      expect(readPt(LIB)).toBe('LIB-VOICE');
      expect(existsSync(qwenVoicePtPath(`${LIB}__angry`))).toBe(false);
    },
  );

  it.each(['JSON design', 'Keep'].flatMap((way) => [0, 1, 2, 3].map((n) => [way, n] as const)))(
    'a %s of a row on the entry’s uuid leaves the library file, its folder hidden at look %i (#6665)',
    async (way, n) => {
      await entry();
      writeBook('Book One', 1, [badRow()]);
      let preview: Row = {};
      if (way === 'Keep') preview = (await design('Book One', { preview: true })).body;
      Object.assign(entryFault, { uuid: 'lib-1', skip: n });
      const res =
        way === 'Keep'
          ? await post('Book One', 'wren/promote-voice', {
              previewVoiceId: preview.voiceId,
              sampleVoiceId: 'wren',
              modelKey: QWEN_KEY,
            })
          : await design('Book One');
      entryFault.uuid = '';
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(readPt(LIB)).toBe('LIB-VOICE');
    },
  );

  it('a Save of the name gives no row the entry’s uuid, its folder hidden once (#6665)', async () => {
    await entry();
    writeBook('Book One', 1, [row('wren')]);
    Object.assign(entryFault, { uuid: 'lib-1', skip: 0 });
    expect((await save('Book One')).status).toBe(204);
    expect(entryFault.uuid).toBe(''); // the fault fired
    expect(wrenIn('Book One').overrideTtsVoices.qwen).toEqual(libSlotOf('designed'));
    expect(wrenIn('Book One')).not.toHaveProperty('voiceUuid');
  });

  it('the series’ shared uuid is never a separated one, its record hidden once (#6665)', async () => {
    const { sharedIdentity } = await import('./assign-series-all.js');
    const { recordSeparatedVoice, UNNAMED_OWN_STAMP } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('sep-1', UNNAMED_OWN_STAMP);
    const picked = designed('wren', 'sep-1');
    writeBook('Book One', 1, [picked]);
    statFault.match = /separated[\\/]sep-1$/;
    statFault.skip = 0;
    const identity = await sharedIdentity(pickOf(picked));
    expect(statFault.match).toBeUndefined();
    expect(identity.voiceUuid).not.toBe('sep-1');
  });

  it('the series’ shared uuid is never the entry’s, its folder hidden once (#6665)', async () => {
    await entry();
    const { sharedIdentity } = await import('./assign-series-all.js');
    writeBook('Book One', 1, [badRow()]);
    entryFault.uuid = 'lib-1';
    const identity = await sharedIdentity(pickOf(badRow()));
    expect(entryFault.uuid).toBe('');
    expect(identity.voiceUuid).not.toBe('lib-1');
  });

  it.each(['JSON design', 'Keep'])(
    'a rebaseline Re-design (%s) leaves every book off the My voices slot',
    async (way) => {
      await assignedAndSaved();
      writeBook('Book Three', 3, [row('wren')]);
      expect((await save('Book One')).status).toBe(204);
      let name: string;
      if (way === 'Keep') {
        const preview = await design('Book One', { preview: true });
        const kept = await post('Book One', 'wren/promote-voice', {
          previewVoiceId: preview.body.voiceId,
          sampleVoiceId: 'wren',
          modelKey: QWEN_KEY,
        });
        expect(kept.status).toBe(200);
        name = kept.body.voiceId;
      } else {
        const made = await design('Book One');
        expect(made.status).toBe(200);
        name = made.body.voiceId;
      }
      const res = await post('Book One', 'wren/voice-override-linked', {
        override: { engine: 'qwen', name },
      });
      expect(res.status).toBe(200);
      for (const t of ['Book One', 'Book Two', 'Book Three'])
        expect(wrenIn(t).overrideTtsVoices.qwen).toEqual({ name });
      expect(readPt(LIB)).toBe('LIB-VOICE');
    },
  );

  it('a book-scoped pick on a row with a preset writes the whole slot and no uuid', async () => {
    await entry();
    writeBook('Book Two', 2, [
      row('wren', { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } }),
    ]);
    expect((await save('Book Two', LIB, 'book')).status).toBeLessThan(300);
    expect(wrenIn('Book Two').overrideTtsVoices.qwen).toEqual(libSlotOf('designed'));
    expect(wrenIn('Book Two')).not.toHaveProperty('voiceUuid');
  });

  it('leaves a row with a voice of its own alone when met by voice id', async () => {
    const own = row('wren', {
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_heart' } },
    });
    await assignedAndSaved(own);
    expect(wrenIn('Book Two')).toEqual(own);
  });

  it.each(['design', 'angry', 'Keep'])(
    'a row already holding the entry uuid: its next %s writes a copy of its own',
    async (way) => {
      await entry();
      writeBook('Book Two', 2, [badRow()]);
      if (way === 'Keep') {
        const preview = await design('Book Two', { preview: true });
        expect(preview.status).toBe(200);
        const kept = await post('Book Two', 'wren/promote-voice', {
          previewVoiceId: preview.body.voiceId,
          sampleVoiceId: 'wren',
          modelKey: QWEN_KEY,
        });
        expect(kept.status).toBe(200);
      } else {
        expect((await design('Book Two', way === 'design' ? {} : { emotion: way })).status).toBe(200);
      }
      expect(readPt(LIB)).toBe('LIB-VOICE');
      expect(existsSync(qwenVoicePtPath(`${LIB}__angry`))).toBe(false);
      const after = wrenIn('Book Two');
      expect(after.voiceUuid).toBeTruthy();
      expect(after.voiceUuid).not.toBe('lib-1');
      if (way === 'angry') expect(readPt(`qwen-${after.voiceUuid}`)).toBe('LIB-VOICE');
    },
  );

  it('a series row holding the entry uuid keeps its link through the move', async () => {
    await entry();
    const link = { voiceId: 'series-wren', sharedVoiceId: 'series-wren' };
    writeBook('Book Two', 2, [{ ...badRow(), ...link }]);
    expect((await design('Book Two')).status).toBe(200);
    expect(readPt(LIB)).toBe('LIB-VOICE');
    expect(wrenIn('Book Two')).toMatchObject(link);
    expect(wrenIn('Book Two').voiceUuid).not.toBe('lib-1');
  });

  it('does not hand a cloned voice to another row', async () => {
    await entry({ provenance: 'cloned', consent });
    writeBook('Book Two', 2, [row('wren')]);
    expect((await save('Book Two')).status).toBe(404); // nothing to write
    expect(wrenIn('Book Two')).toEqual(row('wren'));
  });

  it('leaves a row alone when the entry cannot be read', async () => {
    await entry();
    writeFileSync(join(workspaceRoot, 'voice-library', 'lib-1', 'voice.json'), '{');
    writeBook('Book Two', 2, [row('wren')]);
    expect((await save('Book Two')).status).toBe(404); // nothing to write
    expect(wrenIn('Book Two')).toEqual(row('wren'));
  });

  it.each(['cloned', 'unreadable'])(
    'a row already holding the uuid of a %s entry copies nothing and is refused',
    async (kind) => {
      await entry(kind === 'cloned' ? { provenance: 'cloned', consent } : {});
      if (kind === 'unreadable')
        writeFileSync(join(workspaceRoot, 'voice-library', 'lib-1', 'voice.json'), '{');
      writeBook('Book Two', 2, [badRow()]);
      const before = voiceFiles();
      expect((await design('Book Two')).status).toBe(500);
      expect(voiceFiles()).toEqual(before);
      expect(wrenIn('Book Two')).toEqual(badRow());
    },
  );
});

/* #6429 -- a row with a voice of its own and the rows that follow her by link are one group. */
describe('a moved row and the rows that follow her by link (#6429)', () => {
  const angry = { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } };
  const SPARROW = 'wren-sparrow';
  const two = () => readRow('Book Two', SPARROW);
  const three = () => readRow('Book Three', SPARROW);
  const link = (from: string, to: string) =>
    post(from, 'link-prior', {
      sourceCharacterId: SPARROW,
      targetBookId: bookId(to),
      targetCharacterId: SPARROW,
    });
  /** Wren in Book One, Sparrow (her own mark) in Book Two, a follower of hers in Book Three. */
  async function start() {
    world(
      { linked: false, mark: 'ownVoiceId', slot: true, here: false },
      { overrideTtsVoices: angry },
    );
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    writeBook('Book Three', 3, [row(SPARROW, { name: 'Wren Sparrow' })]);
    const linked = await link('Book Three', 'Book Two');
    expect(linked.status).toBe(200);
    /* The page stores the link with its next cast save. */
    writeBook('Book Three', 3, [{ ...three(), matchedFrom: linked.body.matchedFrom }]);
    expect(three().voiceUuid).toBe('wren-uuid');
    expect(three()).not.toHaveProperty('ownVoiceId');
    return { wren: readRow('Book One', 'wren'), bob: readRow('Book Two', 'bob') };
  }
  const wrenPost = (path: string, body: Row) => post('Book One', path, body);
  const wrenDesign = (extra: Row = {}) =>
    wrenPost('wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  async function keep(t: string, id: string) {
    const preview = await post(t, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      preview: true,
    });
    expect(preview.status).toBe(200);
    return post(t, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
  }
  const stream = async (t: string, id: string) =>
    expect(
      (
        await post(t, `${id}/design-voice/stream`, {
          persona: 'a bright voice',
          sampleVoiceId: id,
          modelKey: QWEN_KEY,
        })
      ).text,
    ).toContain('"designed"');
  function expectOneCopy() {
    const uuid = two().voiceUuid;
    expect(uuid).not.toBe('wren-uuid');
    expect(three().voiceUuid).toBe(uuid);
    for (const r of [two(), three()]) {
      expect(r).not.toHaveProperty('ownVoiceId');
      expect(r).not.toHaveProperty('sharedVoiceId');
      expect(r.voiceId ?? r.id).toBe(r.id);
      expect(r.overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
      expect(r.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `qwen-${uuid}__angry` } });
    }
    expect(three().matchedFrom.bookId).toBe(bookId('Book Two'));
    expect(readPt(`qwen-${uuid}__angry`)).toBe('WREN-ANGRY');
  }

  const writes: Record<string, { key: string; run: () => Promise<unknown> }> = {
    'the JSON design': { key: KEY, run: async () => expect((await wrenDesign()).status).toBe(200) },
    'the single-design stream': { key: KEY, run: () => stream('Book One', 'wren') },
    'an emotion variant': {
      key: `${KEY}__angry`,
      run: async () => expect((await wrenDesign({ emotion: 'angry' })).status).toBe(200),
    },
    'the full-cast job': {
      key: `${KEY}__angry`,
      run: async () =>
        expect(
          (
            await wrenPost('design', {
              modelKey: QWEN_KEY,
              scope: 'variants',
              variantTasks: [{ characterId: 'wren', emotions: ['angry'] }],
            })
          ).status,
        ).toBe(200),
    },
    'Keep of a preview': {
      key: KEY,
      run: async () => expect((await keep('Book One', 'wren')).status).toBe(200),
    },
  };

  it.each(Object.keys(writes))('%s of Wren moves her whole group to one copy', async (way) => {
    const before = await start();
    await writes[way].run();
    expectOneCopy();
    expect(ptOf(two())).toBe('WREN-VOICE');
    expect(readPt(writes[way].key)).toBe('STAGED-BY-SIDECAR');
    expect(readRow('Book One', 'wren').voiceUuid).toBe('wren-uuid');
    expect(readRow('Book Two', 'bob')).toEqual(before.bob);
  });

  const hers: Record<string, (t: string) => Promise<unknown>> = {
    'the JSON design': async (t) =>
      expect(
        (await post(t, `${SPARROW}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW }))
          .status,
      ).toBe(200),
    'the single-design stream': (t) => stream(t, SPARROW),
    'Keep of a preview': async (t) => expect((await keep(t, SPARROW)).status).toBe(200),
  };

  it.each(['Book Two', 'Book Three'].flatMap((t) => Object.keys(hers).map((w) => [t, w] as const)))(
    'from %s, %s gives the new voice to her whole group and nobody else',
    async (t, way) => {
      const before = await start();
      await hers[way](t);
      const uuid = two().voiceUuid;
      expect(uuid).not.toBe('wren-uuid');
      expect(three().voiceUuid).toBe(uuid);
      expect(ptOf(two())).toBe('STAGED-BY-SIDECAR');
      expect(three().matchedFrom.bookId).toBe(bookId('Book Two'));
      expect(readRow('Book One', 'wren')).toEqual(before.wren);
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
    },
  );

  it('an emotion variant from the follower leaves the shared variant file alone', async () => {
    const before = await start();
    const res = await post('Book Three', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      emotion: 'angry',
    });
    expect(res.status).toBe(200);
    expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
    expect(three().voiceUuid).not.toBe('wren-uuid');
    expect(two().voiceUuid).toBe(three().voiceUuid);
    expect(ptOf(two())).toBe('WREN-VOICE');
    expect(readRow('Book One', 'wren')).toEqual(before.wren);
  });

  it('the answer to a design says a borrowed link id is gone', async () => {
    await start();
    writeBook('Book Three', 3, [{ ...three(), voiceId: 'wren' }, row('kept', { voiceId: 'own-id' })]);
    const res = await post('Book Three', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
    });
    expect(res.status).toBe(200);
    expect(three()).not.toHaveProperty('voiceId');
    const sent = (id: string) => res.body.castVoices.find((v: Row) => v.id === id);
    expect(sent(SPARROW).voiceId).toBeNull();
    expect(sent('kept').voiceId).toBe('own-id');
  });

  it('a holder on a My voices file leaves no unused copy behind', async () => {
    await start();
    writeBook('Book Three', 3, []);
    writeBook('Book Two', 2, [
      { ...two(), overrideTtsVoices: { qwen: { name: KEY, libraryUuid: 'lib-1' } } },
    ]);
    const files = voiceFiles();
    expect((await wrenDesign()).status).toBe(200);
    expect(two()).not.toHaveProperty('voiceUuid');
    expect(voiceFiles()).toEqual(files);
  });

  it('a holder given another voice after the copy is made leaves no unused copy behind', async () => {
    await start();
    writeBook('Book Three', 3, []);
    const changed = { ...two(), voiceUuid: 'own-uuid', overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } } };
    const files = voiceFiles();
    forkHook.at = 'recordSeparatedVoice';
    forkHook.run = async () => writeBook('Book Two', 2, [changed]);
    expect((await wrenDesign()).status).toBe(200);
    expect(two()).toEqual(changed);
    expect(voiceFiles()).toEqual(files);
  });

  it('a follower still carrying the borrowed link id loses it with the move', async () => {
    await start();
    writeBook('Book Three', 3, [{ ...three(), voiceId: 'wren' }]);
    expect((await wrenDesign()).status).toBe(200);
    expectOneCopy();
  });

  it('a row whose mark names another voice moves with nobody and follows the series', async () => {
    await start();
    writeBook('Book Three', 3, []);
    const stale = { ...two(), voiceId: 'wren', ownVoiceId: 'long-gone' };
    writeBook('Book Two', 2, [stale]);
    expect((await wrenDesign()).status).toBe(200);
    expect(two()).toEqual(stale);
    expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
  });

  it('a declined row leaves a marked holder of her own book behind on a copy', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    /* Both still on the voice Wren declined, so her design first separates her, which takes the
       rows on her link id along. */
    const onZero = { voiceUuid: 'zero-uuid', overrideTtsVoices: { qwen: { name: 'qwen-zero-uuid' } } };
    writeBook(
      'Book Two',
      2,
      readRows('Book Two').map((r) =>
        r.id === 'wren'
          ? { ...r, ...onZero, declinedVoiceFrom: [bookId('Book Zero')] }
          : r.id === 'wren-sparrow'
            ? { ...r, ...onZero }
            : r,
      ),
    );
    const res = await post('Book Two', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
    });
    expect(res.status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe(readRow('Book Two', 'wren').voiceUuid);
    expect(ptOf(sparrowRow())).toBe('ZERO-VOICE');
  });

  it('a declined row leaves a marked holder in another book on its file', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    const onZero = { voiceUuid: 'zero-uuid', overrideTtsVoices: { qwen: { name: 'qwen-zero-uuid' } } };
    writeBook(
      'Book Two',
      2,
      readRows('Book Two').map((r) =>
        r.id === 'wren' ? { ...r, ...onZero, declinedVoiceFrom: [bookId('Book Zero')] } : r,
      ),
    );
    writeBook('Book Three', 3, [designed('holder', 'zero-uuid', { ownVoiceId: 'holder', voiceId: 'holder' })]);
    const res = await post('Book Two', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
    });
    expect(res.status).toBe(200);
    expect(readRow('Book Three', 'holder').voiceUuid).toBe('zero-uuid');
    expect(readPt('qwen-zero-uuid')).toBe('ZERO-VOICE');
  });

  it('a declined row with a follower of her own still leaves a marked holder of her book behind', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: true });
    const onZero = { voiceUuid: 'zero-uuid', overrideTtsVoices: { qwen: { name: 'qwen-zero-uuid' } } };
    writeBook(
      'Book Two',
      2,
      readRows('Book Two').map((r) =>
        r.id === 'wren'
          ? { ...r, ...onZero, voiceId: 'wren', ownVoiceId: 'wren', declinedVoiceFrom: [bookId('Book Zero')] }
          : r.id === 'wren-sparrow'
            ? { ...r, ...onZero }
            : r,
      ),
    );
    writeBook('Book Three', 3, [
      row('wren', {
        name: 'Wren',
        voiceId: 'wren',
        ttsEngine: 'qwen',
        ...onZero,
        matchedFrom: { bookId: bookId('Book Two'), characterId: 'wren', bookTitle: 'Book Two' },
      }),
    ]);
    const res = await post('Book Two', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
    });
    expect(res.status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe(readRow('Book Two', 'wren').voiceUuid);
    expect(ptOf(sparrowRow())).toBe('ZERO-VOICE');
  });

  it('a follower design with nobody else on the voice is written in place', async () => {
    await start();
    writeBook('Book One', 1, []);
    const before = two();
    await hers['the JSON design']('Book Three');
    expect(two()).toEqual(before);
    expect(three().voiceUuid).toBe('wren-uuid');
    expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
  });

  it.each(['Wren', 'the follower'])(
    'a book of the group that cannot be written: nobody loses a voice, a retry by %s finishes',
    async (who) => {
      await start();
      const files = voiceFiles().length;
      lockFault.armed = true;
      lockFault.when = () => three().voiceUuid !== 'wren-uuid';
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const failed = await wrenDesign();
      error.mockRestore();
      lockFault.armed = false;
      lockFault.when = undefined;
      expect(failed.status).toBe(500);
      expect(failed.body.error).not.toContain(workspaceRoot);
      const copy = three().voiceUuid;
      expect(two().voiceUuid).toBe('wren-uuid');
      expect(ptOf(two())).toBe('WREN-VOICE');
      expect(ptOf(three())).toBe('WREN-VOICE');
      expect(readPt(KEY)).toBe('WREN-VOICE');

      if (who === 'Wren') {
        expect((await wrenDesign()).status).toBe(200);
        expect(ptOf(two())).toBe('WREN-VOICE');
      } else {
        await hers['the JSON design']('Book Three');
        expect(ptOf(two())).toBe('STAGED-BY-SIDECAR');
        expect(readPt(KEY)).toBe('WREN-VOICE');
      }
      expectOneCopy();
      expect(two().voiceUuid).toBe(copy);
      /* One copy of the base and its variant, never a second one. */
      expect(voiceFiles().length).toBe(files + 2);
    },
  );

  it('a follower given another voice after the scan is left alone', async () => {
    await start();
    writePt('qwen-own-uuid', 'OWN-VOICE');
    const changed = {
      ...three(),
      voiceUuid: 'own-uuid',
      overrideTtsVoices: { qwen: { name: 'qwen-own-uuid' } },
    };
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => writeBook('Book Three', 3, [changed]);
    expect((await wrenDesign()).status).toBe(200);
    expect(three()).toEqual(changed);
    expect(ptOf(two())).toBe('WREN-VOICE');
    expect(two().voiceUuid).not.toBe('wren-uuid');
  });

  const state = (t: string) => join(bookDir(t), '.audiobook', 'state.json');
  const readState = (t: string) => JSON.parse(readFileSync(state(t), 'utf8'));

  it('a holder whose book is renamed between the scan and the move is moved at its new place', async () => {
    await start();
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () => {
      renameSync(bookDir('Book Two'), bookDir('Book Two Again'));
      writeFileSync(
        state('Book Two Again'),
        JSON.stringify({
          ...readState('Book Two Again'),
          title: 'Book Two Again',
          bookId: bookId('Book Two Again'),
        }),
      );
    };
    expect((await wrenDesign()).status).toBe(200);
    const moved = readRow('Book Two Again', SPARROW);
    expect(moved.voiceUuid).not.toBe('wren-uuid');
    expect(ptOf(moved)).toBe('WREN-VOICE');
  });

  it('a follower whose book gets another id between the scan and the move still moves', async () => {
    await start();
    forkHook.at = 'scanVoiceHolders';
    forkHook.run = async () =>
      writeFileSync(
        state('Book Three'),
        JSON.stringify({ ...readState('Book Three'), bookId: bookId('Book Three Again') }),
      );
    expect((await wrenDesign()).status).toBe(200);
    expectOneCopy();
    expect(ptOf(three())).toBe('WREN-VOICE');
  });

  it('a holder in a book with no id refuses the write before the render and names it', async () => {
    await start();
    fetchMock.mockClear();
    const { bookId: _gone, ...rest } = readState('Book Two');
    writeFileSync(state('Book Two'), JSON.stringify(rest));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenDesign();
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('"Book Two" has no book id');
    expect(res.body.error).toContain('Move that book\'s folder out of the library');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(fetchMock.mock.calls.filter(([url]) => /design-voice/.test(String(url)))).toEqual([]);
    /* The way out it names works. */
    renameSync(bookDir('Book Two'), join(workspaceRoot, 'out-of-the-library'));
    expect((await wrenDesign()).status).toBe(200);
    rmSync(join(workspaceRoot, 'out-of-the-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each([
    ['Wren', 'Book One', 'wren'],
    ['the follower', 'Book Three', SPARROW],
  ])('a Keep by %s is refused when a holder is in a book with no id', async (_who, t, id) => {
    await start();
    /* A second row with a voice of its own on the same file, for the follower's own group. */
    writeBook('Book Four', 4, [{ ...two(), matchedFrom: undefined, voiceId: 'x', ownVoiceId: 'x' }]);
    const holder = t === 'Book One' ? 'Book Two' : 'Book Four';
    const preview = await post(t, `${id}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: id,
      preview: true,
    });
    expect(preview.status).toBe(200);
    const { bookId: _gone, ...rest } = readState(holder);
    writeFileSync(state(holder), JSON.stringify(rest));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await post(t, `${id}/promote-voice`, {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: id,
      modelKey: QWEN_KEY,
    });
    error.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(`"${holder}" has no book id`);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('a Keep whose holder is locked answers with the curated sentence', async () => {
    await start();
    const preview = await wrenDesign({ preview: true });
    lockFault.armed = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await wrenPost('wren/promote-voice', {
      previewVoiceId: preview.body.voiceId,
      sampleVoiceId: 'wren',
      modelKey: QWEN_KEY,
    });
    error.mockRestore();
    lockFault.armed = false;
    expect(res.status).toBe(500);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

describe('a book that cannot be read and a design (#6429)', () => {
  function start() {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
  }
  const wrenDesign = (extra: Row = {}) =>
    post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  const breakBook = (dir: string, files = ['cast.json', 'state.json']) => {
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    for (const file of files) writeFileSync(join(dir, '.audiobook', file), '{ not json');
  };
  const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      return await run();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  };
  const elsewhere = () => join(workspaceRoot, 'books', 'Other Author', 'Other Series', 'Broken');

  it.each([
    ['a design', {}],
    ['a variant', { emotion: 'angry' }],
    ['a preview', { preview: true }],
  ] as const)('%s is refused before the render and names the book', async (_name, extra) => {
    start();
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    breakBook(bookDir('Book Three'), ['cast.json']);
    const res = await quietly(() => wrenDesign(extra));
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('"Book Three"');
    expect(res.body.error).toContain('move its folder out of the library');
    expect(res.body.error).not.toContain(workspaceRoot);
    expect(fetchMock.mock.calls.filter(([url]) => /design-voice|mint-variant/.test(String(url)))).toEqual([]);
  });

  it.each(['the single-design stream', 'the full-cast job'])('%s names the book too', async (way) => {
    start();
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    breakBook(bookDir('Book Three'), ['cast.json']);
    const res = await quietly(() =>
      way === 'the single-design stream'
        ? post('Book One', 'wren/design-voice/stream', {
            persona: 'a bright voice',
            sampleVoiceId: 'wren',
            modelKey: QWEN_KEY,
          })
        : post('Book One', 'design', {
            modelKey: QWEN_KEY,
            scope: 'variants',
            variantTasks: [{ characterId: 'wren', emotions: ['angry'] }],
          }),
    );
    expect(res.text).toContain('Book Three');
    expect(res.text).not.toContain(workspaceRoot);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('names a book with no readable title by its folder in the library', async () => {
    start();
    breakBook(bookDir('Book Three'));
    const res = await quietly(() => wrenDesign());
    expect(res.body.error).toContain(`"${AUTHOR}/${SERIES}/Book Three"`);
  });

  it('a broken book of another series blocks nothing', async () => {
    start();
    breakBook(elsewhere());
    expect((await quietly(() => wrenDesign())).status).toBe(200);
  });

  it('a standalone book is not blocked by another book', async () => {
    start();
    const state = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(
      state,
      JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), isStandalone: true }),
    );
    breakBook(bookDir('Book Three'));
    expect((await quietly(() => wrenDesign())).status).toBe(200);
  });

  it('a first variant in a standalone book is not refused for another book', async () => {
    start();
    const state = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(
      state,
      JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), isStandalone: true }),
    );
    breakBook(elsewhere());
    expect((await quietly(() => wrenDesign({ emotion: 'angry' }))).status).toBe(200);
  });

  /* #6665, plan 310 -- standalones share one folder: another one that reads with rows but no
     bookId is not a book of this book's series, so it refuses nothing. */
  describe('another book in the folder with rows and no id (#6665)', () => {
    /* Answers the damage to Book Two, for the caller to do when it wants it. */
    function linkedPair(isStandalone: boolean, damage: 'no state.json' | 'no bookId') {
      writePt(KEY, 'WREN-VOICE');
      const voice = { ttsEngine: 'qwen', voiceUuid: 'wren-uuid', overrideTtsVoices: { qwen: { name: KEY } } };
      writeBook('Book One', 1, [row('wren', { name: 'Wren', ...voice })]);
      writeBook('Book Two', 2, [
        row('wren-sparrow', {
          name: 'Wren Sparrow',
          ...voice,
          voiceState: 'reused',
          matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', bookTitle: 'Book One' },
        }),
      ]);
      const two = join(bookDir('Book Two'), '.audiobook', 'state.json');
      for (const file of [join(bookDir('Book One'), '.audiobook', 'state.json'), two]) {
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), isStandalone }));
      }
      const { bookId: _id, ...rest } = JSON.parse(readFileSync(two, 'utf8'));
      return () => (damage === 'no state.json' ? rmSync(two) : writeFileSync(two, JSON.stringify(rest)));
    }
    const write = async (way: 'a design' | 'a re-voice' | 'Keep', breakTwo: () => void) => {
      if (way !== 'Keep') {
        breakTwo();
        return wrenDesign(way === 'a re-voice' ? { moveOffUnreadable: true } : {});
      }
      const preview = await wrenDesign({ preview: true });
      expect(preview.status).toBe(200);
      breakTwo();
      return post('Book One', 'wren/promote-voice', {
        modelKey: QWEN_KEY,
        sampleVoiceId: 'wren',
        previewVoiceId: preview.body.voiceId,
      });
    };
    const cases = (['a design', 'a re-voice', 'Keep'] as const).flatMap((way) =>
      (['no state.json', 'no bookId'] as const).map((damage) => [way, damage] as const),
    );

    it.each(cases)('%s in a standalone is not refused for one with %s', async (way, damage) => {
      const breakTwo = linkedPair(true, damage);
      const res = await quietly(() => write(way, breakTwo));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    });

    it.each(cases.filter(([way]) => way !== 'a re-voice'))(
      '%s in a series book is refused beside one with %s',
      async (way, damage) => {
        const breakTwo = linkedPair(false, damage);
        const res = await quietly(() => write(way, breakTwo));
        expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
        expect(readPt(KEY)).toBe('WREN-VOICE');
      },
    );
  });

  /* A book that breaks during the render, past the clone gate (which reads the whole series and
     refuses on any broken book, as before #6429). What fails after the landing is not this rule. */
  it.each([
    ['a first variant overwrites nothing and is saved', false, 'STAGED-BY-SIDECAR'],
    ['a variant redesign overwrites a file and is refused', true, 'WREN-ANGRY'],
  ] as const)('%s', async (_name, had, bytes) => {
    start();
    if (had) writePt(`${KEY}__angry`, 'WREN-ANGRY');
    /* Its rows read and are on the voice; its series cannot be told. */
    writeBook('Book Three', 3, [designed('cousin', 'wren-uuid')]);
    fetchMock.mockImplementation(async () => {
      breakBook(bookDir('Book Three'), ['state.json']);
      return okAudio();
    });
    const res = await quietly(() => wrenDesign({ emotion: 'angry' }));
    if (!had) {
      expect(res.status).toBe(500);
      expect(res.body.error).toContain('Book Three" in this series could not be read');
      expect(res.body.error).not.toMatch(/Unexpected|JSON|not json/);
      expect(res.body.error).not.toContain(workspaceRoot);
    }
    expect(String(res.body.error).includes('could not be read, and it may use this voice')).toBe(had);
    expect(readPt(`${KEY}__angry`)).toBe(bytes);
  });

  /* #6702 -- the books that follow her are on the voice too, whoever it was recorded for. */
  const recorded: Record<string, () => Promise<unknown>> = {
    'an ordinary shared voice': async () => {},
    "a voice recorded as the row's own": async () => {
      const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
      await recordSeparatedVoice('wren-uuid', { bookId: bookId('Book One'), editEpoch: '' });
    },
    'a "Don\'t reuse" voice': async () => {
      const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
      await recordSeparatedVoice('wren-uuid');
    },
  };
  const panelWays: Record<string, () => Promise<{ text: string }>> = {
    'a design': () => wrenDesign(),
    'a redesigned mood': () => wrenDesign({ emotion: 'angry' }),
    'Design & compare': () => wrenDesign({ preview: true }),
    'the single-design stream': () =>
      post('Book One', 'wren/design-voice/stream', {
        persona: 'a bright voice',
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      }),
    'the full-cast job': () =>
      post('Book One', 'design', { modelKey: QWEN_KEY, scope: 'bases', characterIds: ['wren'] }),
    Keep: async () => {
      const preview = await wrenDesign({ preview: true });
      expect(preview.status).toBe(200);
      breakBook(bookDir('Book Three'), ['cast.json']);
      return post('Book One', 'wren/promote-voice', {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: 'wren',
        modelKey: QWEN_KEY,
      });
    },
  };
  it.each(Object.keys(recorded).flatMap((voice) => Object.keys(panelWays).map((way) => [voice, way] as const)))(
    '%s is refused in %s, and its file kept (#6702)',
    async (voice, way) => {
      start();
      writePt(`${KEY}__angry`, 'WREN-ANGRY');
      const linked = { matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', confidence: 1 } };
      writeBook('Book Three', 3, [designed('wren', 'wren-uuid', linked)]);
      await recorded[voice]();
      if (way !== 'Keep') breakBook(bookDir('Book Three'), ['cast.json']);
      const res = await quietly(panelWays[way]);
      expect(res.text).toContain('Book Three');
      expect(res.text).toContain('could not be read, and it may use this voice');
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readPt(`${KEY}__angry`)).toBe('WREN-ANGRY');
    },
  );

  it('the book she was separated from may be on her voice too, by a hand link: refused (#6702)', async () => {
    start();
    writePt('qwen-two-uuid', 'TWO-VOICE');
    writeBook('Book One', 1, [row('wren', { name: 'Wren' })]);
    writeBook('Book Two', 2, [
      designed('wren', 'two-uuid', { name: 'Wren', declinedVoiceFrom: [bookId('Book One')], declinedVoiceUuids: ['wren-uuid'] }),
    ]);
    const { recordSeparatedVoice } = await import('../workspace/separated-voices.js');
    await recordSeparatedVoice('two-uuid');
    const link = await post('Book One', 'link-prior', {
      sourceCharacterId: 'wren',
      targetBookId: bookId('Book Two'),
      targetCharacterId: 'wren',
    });
    expect([link.status, readRow('Book One', 'wren').voiceUuid]).toEqual([200, 'two-uuid']);
    breakBook(bookDir('Book One'), ['cast.json']);
    const res = await quietly(() =>
      post('Book Two', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' }),
    );
    expect(res.text).toContain('could not be read, and it may use this voice');
    expect(readPt('qwen-two-uuid')).toBe('TWO-VOICE');
  });

  it('a voice first designed in a book not confirmed yet can be designed again: nobody else was given it', async () => {
    start();
    writeBook('Book One', 1, [designed('wren', 'wren-uuid')]);
    writeBook('Book Two', 2, []);
    const state = join(bookDir('Book One'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    await recorded["a voice recorded as the row's own"]();
    breakBook(bookDir('Book Three'), ['cast.json']);
    const res = await quietly(() => wrenDesign());
    expect([res.status, res.body.voiceId]).toEqual([200, KEY]);
  });
});

/* #6601 -- the re-voice window asks a design to move off the key a broken book may be on, not to
   refuse. The broken book's voice file is never written. */
describe('a design from the re-voice window beside a broken book (#6601)', () => {
  const OLD = 'qwen-wren-uuid';
  let renders = 0;
  /* Each render writes its own bytes, so a file says which design it holds. */
  const numberedRenders = () => {
    renders = 0;
    fetchMock.mockImplementation(async (url: unknown, init?: { body?: string }) => {
      const staged = /design-voice/.test(String(url)) ? JSON.parse(init?.body ?? '{}').voiceId : undefined;
      if (staged) writePt(staged, `DESIGN-${++renders}`);
      return okAudio();
    });
  };
  const design = (extra: Row = {}) =>
    post('Book One', 'wren/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren',
      moveOffUnreadable: true,
      ...extra,
    });
  const approve = (name: string) =>
    post('Book One', 'wren/voice-override-linked', { override: { engine: 'qwen', name } });
  const breakThree = (file: string) =>
    writeFileSync(join(bookDir('Book Three'), '.audiobook', file), '{ not json');
  const wrenIn = (t: string) => readRow(t, 'wren');
  const speaks = (t: string) => readPt(wrenIn(t).overrideTtsVoices.qwen.name);

  const wren = (extra: Row = {}) => row('wren', { name: 'Wren', ttsEngine: 'qwen', ...extra });
  const follows = () => ({ matchedFrom: { bookId: bookId('Book One'), characterId: 'wren' } });

  function series(one: Row, rest: Row = one) {
    writePt(OLD, 'WREN-VOICE');
    writeBook('Book One', 1, [one]);
    writeBook('Book Two', 2, [{ ...rest, ...follows() }]);
    writeBook('Book Three', 3, [{ ...rest, ...follows() }]);
  }
  const slotted = () => wren({ voiceUuid: 'wren-uuid', overrideTtsVoices: { qwen: { name: OLD } } });

  beforeEach(() => {
    numberedRenders();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const rowsOfOne: Array<[string, () => void]> = [
    ['a Re-design of a series voice', () => series(slotted())],
    ['a Propose after an earlier one left a file and no slot', () => series(wren({ voiceUuid: 'wren-uuid' }), slotted())],
    [
      'a Re-design of a row with a voice of its own and its followers',
      () => series({ ...slotted(), voiceId: 'wren', ownVoiceId: 'wren' }, { ...slotted(), voiceId: 'wren' }),
    ],
  ];

  describe.each(['cast.json', 'state.json'])('with a broken %s', (file) => {
    it.each(rowsOfOne)('%s is saved to another key, and Approve follows', async (_name, make) => {
      make();
      breakThree(file);
      const first = await design();
      expect(first.body.error).toBeUndefined();
      expect(first.status).toBe(200);
      expect(first.body.voiceId).not.toBe(OLD);
      expect(readPt(OLD)).toBe('WREN-VOICE');

      /* Regenerate. */
      const second = await design();
      expect(second.body.error).toBeUndefined();
      expect(readPt(second.body.voiceId)).toBe('DESIGN-2');
      expect(readPt(OLD)).toBe('WREN-VOICE');

      const res = await approve(second.body.voiceId);
      expect(res.body.failed).toEqual([]);
      expect(res.body.unreadableBooks).toEqual(['Book Three']);
      expect(speaks('Book One')).toBe('DESIGN-2');
      expect(speaks('Book Two')).toBe('DESIGN-2');
      expect(readPt(OLD)).toBe('WREN-VOICE');
    });

    it('a new character can be proposed, regenerated and approved', async () => {
      series(wren());
      rmSync(qwenVoicePtPath(OLD));
      breakThree(file);
      const first = await design();
      expect(first.body.error).toBeUndefined();
      const second = await design();
      expect(second.body.error).toBeUndefined();
      /* A book whose cast is broken may be on any key of the series, the first proposal's too. */
      if (file === 'cast.json') expect(readPt(first.body.voiceId)).toBe('DESIGN-1');

      const res = await approve(second.body.voiceId);
      expect(res.body.failed).toEqual([]);
      expect(speaks('Book One')).toBe('DESIGN-2');
      expect(speaks('Book Two')).toBe('DESIGN-2');
    });

    it('a row still on the never-designed key leaves its file alone', async () => {
      writePt('qwen-wren', 'LEGACY-VOICE');
      writeBook('Book One', 1, [wren()]);
      writeBook('Book Three', 3, [wren()]);
      breakThree(file);
      const res = await design();
      expect(res.body.error).toBeUndefined();
      expect(res.body.voiceId).not.toBe('qwen-wren');
      expect(readPt('qwen-wren')).toBe('LEGACY-VOICE');
      expect(readPt(res.body.voiceId)).toBe('DESIGN-1');
    });
  });

  it('a follower in this series moves with the row', async () => {
    series(slotted());
    breakThree('cast.json');
    const res = await design();
    expect(res.body.error).toBeUndefined();
    expect(wrenIn('Book Two').voiceUuid).toBe(wrenIn('Book One').voiceUuid);
    expect(wrenIn('Book Two').voiceUuid).not.toBe('wren-uuid');
  });

  it('never copies a cloned My voices entry to move off its key', async () => {
    await writeEntry({
      voiceUuid: 'lib-clone',
      name: 'Aunt Wren',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      consent: {
        personName: 'Della',
        relationship: 'self',
        permittedUse: 'personal',
        attestedAt: new Date().toISOString(),
        attestedBy: 'Della',
      },
    });
    writePt('qwen-lib-clone', 'CLONE-VOICE');
    writeBook('Book One', 1, [designed('wren', 'lib-clone', { name: 'Wren' })]);
    writeBook('Book Three', 3, [wren()]);
    breakThree('cast.json');
    const res = await design();
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('cannot be copied');
    expect(wrenIn('Book One').voiceUuid).toBe('lib-clone');
    const voices = readdirSync(dirname(qwenVoicePtPath('qwen-lib-clone'))).filter((f) => f.endsWith('.pt'));
    expect(voices).toEqual(['qwen-lib-clone.pt']);
  });

  it('writes in place when every book reads', async () => {
    series(slotted());
    const res = await design();
    expect(res.body.voiceId).toBe(OLD);
    expect(readPt(OLD)).toBe('DESIGN-1');
  });

  it.each([
    ['a design from anywhere else', { moveOffUnreadable: undefined }],
    ['a variant', { emotion: 'angry' }],
    ['a preview', { preview: true }],
  ] as const)('%s is still refused', async (_name, extra) => {
    series(slotted());
    writePt(`${OLD}__angry`, 'WREN-ANGRY');
    breakThree('cast.json');
    const res = await design(extra);
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('"Book Three"');
    expect(renders).toBe(0);
  });

  it('a render that fails moves nothing', async () => {
    series(slotted());
    breakThree('cast.json');
    fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'no', text: async () => 'no' });
    const res = await design();
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(wrenIn('Book One').voiceUuid).toBe('wren-uuid');
    expect(wrenIn('Book Two').voiceUuid).toBe('wren-uuid');
  });
});

describe('drift after a row is moved onto a copy (#6429)', () => {
  const chapters = [1, 2, 3].map((id) => ({ id, slug: `0${id}-ch`, title: `Chapter ${id}` }));
  const SPARROW = 'wren-sparrow';
  function renderedIn(voice: string, synthesizedAt = new Date().toISOString(), renderedAt?: string) {
    const state = join(bookDir('Book Two'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), chapters }));
    const audio = join(bookDir('Book Two'), 'audio');
    mkdirSync(audio, { recursive: true });
    for (const c of chapters) {
      writeFileSync(join(audio, `${c.slug}.mp3`), 'MP3');
      writeFileSync(
        join(audio, `${c.slug}.segments.json`),
        JSON.stringify({
          chapterId: c.id,
          chapterTitle: c.title,
          durationSec: 1,
          synthesizedAt,
          segments: [{ characterId: SPARROW, baseVoiceName: voice, voiceName: voice }],
          characterSnapshots: {
            [SPARROW]: { voiceEngine: 'qwen', resolvedVoiceName: voice, renderedAt },
          },
        }),
      );
    }
  }
  const voiceEvents = async () => {
    const res = await request(app).get(`/api/books/${bookId('Book Two')}/revisions`);
    expect(res.status).toBe(200);
    return res.body.drift.filter((d: Row) => d.factor === 'voice' && d.characterId === SPARROW);
  };
  function start() {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    renderedIn(KEY);
  }
  const wrenDesign = (extra: Row = {}) =>
    post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...extra });
  const hers = (extra: Row = {}) =>
    post('Book Two', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      ...extra,
    });

  it('a design of Wren raises no event for her', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    expect(await voiceEvents()).toEqual([]);
  });

  it('a variant of her own raises no event for her base', async () => {
    start();
    expect((await hers({ emotion: 'angry' })).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe('wren-uuid');
    expect(await voiceEvents()).toEqual([]);
  });

  it('a second move still raises none', async () => {
    start();
    const before = new Date().toISOString();
    expect((await wrenDesign()).status).toBe(200);
    const first = sparrowRow().voiceUuid;
    /* Given a borrowed link again, on a uuid another character now holds: she moves once more. */
    const again = { ...sparrowRow(), voiceId: 'wren', ownVoiceId: 'wren' };
    writeBook('Book Two', 2, [again]);
    writeBook('Book Three', 3, [designed('owl', first)]);
    renderedIn(KEY, before);
    expect((await hers({ emotion: 'angry' })).status).toBe(200);
    expect(sparrowRow().voiceUuid).not.toBe(first);
    expect(await voiceEvents()).toEqual([]);
  });

  it.each(['design', 'Keep'])('a later real %s of her is reported', async (way) => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    if (way === 'Keep') {
      const preview = await hers({ preview: true });
      /* A manifest that cannot be moved leaves the committed one, with its copy record. */
      writeFileSync(qwenVoicePtPath(preview.body.voiceId).replace(/\.pt$/, '.json'), '{}');
      renameFault.suffix = `${preview.body.voiceId}.json`;
      const kept = await post('Book Two', `${SPARROW}/promote-voice`, {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: SPARROW,
        modelKey: QWEN_KEY,
      });
      renameFault.suffix = '';
      expect(kept.status).toBe(200);
    } else {
      expect((await hers()).status).toBe(200);
    }
    expect(await voiceEvents()).toHaveLength(3);
  });

  /* A render job reads the cast once, so a chapter still rendering while Wren was redesigned
     carries the old key for audio made with the new voice. */
  it('a chapter finished after the copy, under the old key, is reported', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    /* A full render records its time as `renderedAt` (since v1.15.0), and that is what the
       check reads: `synthesizedAt` alone also moves on a partial write. */
    const later = new Date(Date.now() + 60_000).toISOString();
    renderedIn(KEY, later, later);
    expect(await voiceEvents()).toHaveLength(3);
  });

  it('a copy recorded with no time hides the old key as before', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    const path = qwenVoicePtPath(`qwen-${sparrowRow().voiceUuid}`).replace(/\.pt$/, '.json');
    const { copiedAt: _gone, ...record } = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify(record));
    renderedIn(KEY, new Date(Date.now() + 60_000).toISOString());
    expect(await voiceEvents()).toEqual([]);
  });

  it('a voice the user chose instead is reported', async () => {
    start();
    expect((await wrenDesign()).status).toBe(200);
    const chosen = await post('Book Two', `${SPARROW}/copy-voice`, {
      sourceBookId: bookId('Book Two'),
      sourceCharacterId: 'bob',
      replace: true,
    });
    expect(chosen.status).toBe(200);
    expect(await voiceEvents()).toHaveLength(3);
  });
});

/* A "Don't reuse" mark on a match that has nothing to do with the voice in question. */
describe('a group, unrelated "Don\'t reuse" marks and an unconfirmed book (#6429)', () => {
  const angry = { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } };
  const SPARROW = 'wren-sparrow';
  const group = () => ['Book Two', 'Book Three', 'Book Four'].map((t) => readRow(t, SPARROW));
  type Who = 'Wren' | 'Two' | 'Three' | 'Four';
  interface Case {
    here: boolean;
    confirmed: boolean;
    marks: Who[];
    by: Who;
  }
  const at = (who: Who, here: boolean): [string, string] =>
    who === 'Wren' ? [here ? 'Book Two' : 'Book One', 'wren'] : [`Book ${who}`, SPARROW];

  function patch(t: string, id: string, extra: Row) {
    writeFileSync(
      join(bookDir(t), '.audiobook', 'cast.json'),
      JSON.stringify({ characters: readRows(t).map((r) => (r.id === id ? { ...r, ...extra } : r)) }),
    );
  }
  async function follow(from: string, to: string) {
    const res = await post(from, 'link-prior', {
      sourceCharacterId: SPARROW,
      targetBookId: bookId(to),
      targetCharacterId: SPARROW,
    });
    expect(res.status).toBe(200);
    patch(from, SPARROW, { matchedFrom: res.body.matchedFrom });
  }
  /** Wren, Sparrow (her own mark) in Book Two, and a chain of two followers. */
  async function start({ here, confirmed, marks, by }: Case) {
    world(
      { linked: false, mark: 'ownVoiceId', slot: true, here },
      { overrideTtsVoices: angry },
    );
    writePt(`${KEY}__angry`, 'WREN-ANGRY');
    writeBook('Book Three', 3, [row(SPARROW, { name: 'Wren Sparrow' })]);
    writeBook('Book Four', 4, [row(SPARROW, { name: 'Wren Sparrow' })]);
    await follow('Book Three', 'Book Two');
    await follow('Book Four', 'Book Three');
    for (const who of marks) {
      const [t, id] = at(who, here);
      patch(t, id, { declinedVoiceFrom: [bookId('Book Zero')] });
    }
    if (!confirmed) {
      const state = join(bookDir(at(by, here)[0]), '.audiobook', 'state.json');
      writeFileSync(
        state,
        JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }),
      );
    }
    for (const r of group()) expect(r.voiceUuid).toBe('wren-uuid');
  }

  const routes: Record<string, (t: string, id: string) => Promise<unknown>> = {
    'the JSON design': async (t, id) =>
      expect(
        (await post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id })).status,
      ).toBe(200),
    'the stream': async (t, id) =>
      expect(
        (
          await post(t, `${id}/design-voice/stream`, {
            persona: 'a bright voice',
            sampleVoiceId: id,
            modelKey: QWEN_KEY,
          })
        ).text,
      ).toContain('"designed"'),
    Keep: async (t, id) => {
      const preview = await post(t, `${id}/design-voice`, {
        modelKey: QWEN_KEY,
        sampleVoiceId: id,
        preview: true,
      });
      expect(preview.status).toBe(200);
      const kept = await post(t, `${id}/promote-voice`, {
        previewVoiceId: preview.body.voiceId,
        sampleVoiceId: id,
        modelKey: QWEN_KEY,
      });
      expect(kept.status).toBe(200);
    },
    'a variant': async (t, id) =>
      expect(
        (
          await post(t, `${id}/design-voice`, {
            modelKey: QWEN_KEY,
            sampleVoiceId: id,
            emotion: 'angry',
          })
        ).status,
      ).toBe(200),
    'the full-cast job': async (t, id) => {
      const res = await post(t, 'design', {
        modelKey: QWEN_KEY,
        scope: 'variants',
        /* Not 'angry': the job skips a mood the row already has. */
        variantTasks: [{ characterId: id, emotions: ['sad'] }],
      });
      expect(res.text).not.toContain('"character_failed"');
    },
  };
  const marks: Who[][] = [[], ['Wren'], ['Two'], ['Three'], ['Wren', 'Two', 'Three', 'Four']];
  const cases: Array<Case & { route: string; label: string }> = [];
  for (const route of Object.keys(routes))
    for (const by of ['Wren', 'Two', 'Three'] as Who[])
      for (const here of [true, false])
        for (const confirmed of [true, false])
          for (const m of marks)
            cases.push({
              route,
              by,
              here,
              confirmed,
              marks: m,
              label: `${route} by ${by}, same book ${here}, confirmed ${confirmed}, marks [${m.join(',')}]`,
            });

  it.each(cases)('$label', async (c) => {
    await start(c);
    await routes[c.route](...at(c.by, c.here));
    const wren = readRow(c.here ? 'Book Two' : 'Book One', 'wren');
    const uuids = new Set(group().map((r) => r.voiceUuid));
    if (c.by === 'Wren') {
      expect(uuids.size).toBe(1);
      expect(uuids.has(wren.voiceUuid)).toBe(false);
      for (const r of group()) {
        expect(ptOf(r)).toBe('WREN-VOICE');
        expect(readPt(`qwen-${r.voiceUuid}__angry`)).toBe('WREN-ANGRY');
      }
      return;
    }
    expect(readPt(`qwen-${wren.voiceUuid}`)).toBe('WREN-VOICE');
    expect(readPt(`qwen-${wren.voiceUuid}__angry`)).toBe('WREN-ANGRY');
    /* A book that is not confirmed writes only its own rows: her followers there are the
       open owner decision ("not until confirmed"). */
    if (!c.confirmed) {
      /* A follower that leaves does not move the row it follows. */
      if (c.by === 'Three') expect(readRow('Book Two', SPARROW).voiceUuid).toBe('wren-uuid');
      return;
    }
    expect(uuids.size).toBe(1);
    const file = c.route === 'a variant' ? '__angry' : c.route === 'the full-cast job' ? '__sad' : '';
    for (const r of group()) expect(readPt(`qwen-${r.voiceUuid}${file}`)).toBe('STAGED-BY-SIDECAR');
  });

  /* The bytes of every file a row renders: its base and its angry mood. */
  const bytesOf = (t: string, id: string) => {
    const r = readRow(t, id);
    const angryFile = r.overrideTtsVoices?.qwen?.variants?.angry?.name;
    return [ptOf(r), angryFile ? readPt(`qwen-${r.voiceUuid}__angry`) : null];
  };

  /* History: a follower moved onto a file of her own, and the key it was copied from was designed
     again since. Her file says where it was copied from, but it is hers. */
  const historyCases = Object.keys(routes).flatMap((route) =>
    (['Wren', 'Two', 'Three'] as Who[]).flatMap((by) =>
      [true, false].map((here) => ({ route, by, here, label: `${route} by ${by}, same book ${here}` })),
    ),
  );
  it.each(historyCases)('after a move of her own: $label', async (c) => {
    await start({ here: c.here, confirmed: true, marks: [], by: c.by });
    rmSync(bookDir('Book Four'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const own = await mintVoiceCopy(KEY, true, true);
    patch('Book Three', SPARROW, {
      voiceUuid: own.voiceUuid,
      ownVoiceId: 'wren',
      voiceId: 'wren',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: own.key, variants: { angry: { name: `${own.key}__angry` } } } },
    });
    writePt(KEY, 'WREN-V1');
    writePt(`${KEY}__angry`, 'WREN-ANGRY-V1');
    const rows: Array<[Who, string, string]> = (['Wren', 'Two', 'Three'] as Who[]).map((who) => [
      who,
      ...at(who, c.here),
    ]);
    const before = rows.map(([, t, id]) => bytesOf(t, id));
    await routes[c.route](...at(c.by, c.here));
    rows.forEach(([who, t, id], i) => {
      if (who !== c.by) expect([who, bytesOf(t, id)]).toEqual([who, before[i]]);
    });
  });

  /* The same history made by the routes alone, then one more step. */
  const override = (t: string, value: Row) =>
    request(app)
      .put(`/api/voices/${SPARROW}/override`)
      .send({ override: value, scope: 'book', bookId: bookId(t) })
      .then((res) => expect(res.status).toBe(200));
  async function presetThenBack(t: string) {
    const name = readRow(t, SPARROW).overrideTtsVoices.qwen.name;
    await override(t, { engine: 'kokoro', name: 'bm_george' });
    await override(t, { engine: 'qwen', name });
  }
  /** Put `tag` on the files of a row, so a later overwrite shows. */
  const tag = (t: string, id: string, label: string) => {
    const r = readRow(t, id);
    writePt(`qwen-${r.voiceUuid}`, label);
    if (r.overrideTtsVoices?.qwen?.variants?.angry) writePt(`qwen-${r.voiceUuid}__angry`, `${label}-ANGRY`);
  };
  it.each([
    ['a design in Book Two', 'Two', 'the JSON design'],
    ['Keep in Book Two', 'Two', 'Keep'],
    ['an angry mood in Book Two', 'Two', 'a variant'],
    ['a design in Book Three', 'Three', 'the JSON design'],
    ['a second design of Wren', 'Wren', 'the JSON design'],
  ] as const)('a follower with a voice of her own keeps it through %s', async (_name, by, route) => {
    await start({ here: false, confirmed: true, marks: [], by });
    rmSync(bookDir('Book Four'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    /* As a series rebaseline of Wren leaves them: all on her file, by her id. */
    for (const t of ['Book Two', 'Book Three'])
      patch(t, SPARROW, { voiceId: 'wren', ownVoiceId: undefined, sharedVoiceId: 'wren' });
    await presetThenBack('Book Three');
    await routes['a variant']('Book Three', SPARROW);
    tag('Book Three', SPARROW, 'THREE');
    await routes['the JSON design']('Book One', 'wren');
    tag('Book One', 'wren', 'WREN-V1');
    await presetThenBack('Book Two');
    tag('Book Two', SPARROW, 'TWO-V1');
    const rows: Array<[Who, string, string]> = (['Wren', 'Two', 'Three'] as Who[]).map((who) => [
      who,
      ...at(who, false),
    ]);
    const before = rows.map(([, t, id]) => bytesOf(t, id));
    await routes[route](...at(by, false));
    rows.forEach(([who, t, id], i) => {
      if (who !== by) expect([who, bytesOf(t, id)]).toEqual([who, before[i]]);
    });
  });

  it('two linked rows each given a voice of their own on one file both change with either', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Wren' });
    patch('Book Three', SPARROW, { ownVoiceId: 'wren', voiceId: 'wren' });
    for (const by of ['Book Two', 'Book Three']) {
      writePt(KEY, 'WREN-VOICE');
      await routes['the JSON design'](by, SPARROW);
      const [two, three] = ['Book Two', 'Book Three'].map((t) => readRow(t, SPARROW));
      expect(three.voiceUuid).toBe(two.voiceUuid);
      expect(ptOf(two)).toBe('STAGED-BY-SIDECAR');
      writePt(`qwen-${two.voiceUuid}`, 'WREN-VOICE');
    }
  });

  it('a follower that declined the book of the row she links to keeps Wren safe from a design of hers', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    patch('Book Three', SPARROW, { declinedVoiceFrom: [bookId('Book Two')] });
    await routes['the JSON design']('Book Four', SPARROW);
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each(Object.keys(routes))(
    '%s of a row marked against a book that still holds her voice keeps her followers with her',
    async (route) => {
      await start({ here: false, confirmed: true, marks: [], by: 'Two' });
      patch('Book Two', SPARROW, { declinedVoiceFrom: [bookId('Book One')] });
      await routes[route]('Book Two', SPARROW);
      expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
      expect(new Set(group().map((r) => r.voiceUuid)).size).toBe(1);
    },
  );

  const rowsNow = (who: Who[]) => who.map((w) => bytesOf(...at(w, false)));
  const rootId = (t: string) => `${bookId(t)}|${SPARROW}`;
  const onCopy = (key: string, uuid: string) => ({
    voiceUuid: uuid,
    voiceId: 'wren',
    ownVoiceId: 'wren',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: key, variants: { angry: { name: `${key}__angry` } } } },
  });
  const noFour = () =>
    rmSync(bookDir('Book Four'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) => [0, 1, 2, 3].map((n) => [route, n] as const)),
  )('%s of a follower leaves Wren alone though the new file is hidden at look %i', async (route, n) => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    statFault.match = route === 'Keep' ? /-preview-[^\\/]*\.pt$/ : /qwen-staging-[^\\/]*\.pt$/;
    statFault.skip = n;
    try {
      await routes[route]('Book Two', SPARROW);
    } finally {
      statFault.match = undefined;
    }
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it('a design of a group whose own cast.json is hidden for one look still leaves Wren her voice (#6665)', async () => {
    /* A design from a follower: only moveOwnGroup takes the group off Wren's file, and the
       root row it reads is in another book. */
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    Object.assign(castFault, { from: 'moveOwnGroup', book: 'Book Two', skip: 0 });
    await routes['the JSON design']('Book Three', SPARROW);
    expect(castFault.from).toBe(''); // the fault fired
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it('a design from a follower whose own cast.json is hidden for one look keeps Wren her voice (#6665)', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    Object.assign(castFault, { from: 'planVoiceGroups', book: 'Book Three', skip: 0, inScans: true });
    await routes['the JSON design']('Book Three', SPARROW);
    expect(castFault.from).toBe(''); // the fault fired
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each([
    ['writeMembers', 1, 'the JSON design', true, 'Three'],
    ['isolateUnconfirmedRow', 0, 'the JSON design', false, 'Three'],
    ['isolateForKeep', 0, 'Keep', false, 'Two'],
  ] as const)(
    "%s: a cast.json hidden for one look keeps Wren her voice (#6665)",
    async (from, skip, route, confirmed, by) => {
      await start({ here: false, confirmed, marks: [], by });
      Object.assign(castFault, { from, book: '', skip });
      await routes[route](`Book ${by}`, SPARROW);
      expect(castFault.from).toBe(''); // the fault fired
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
    },
  );

  /* Each look, undone, loses a voice: the recheck there is what keeps it. */
  it.each([
    ['readOtherBookRows', 1, 'the JSON design', 'Two'],
    ['landStagedDesign', 0, 'the JSON design', 'Wren'],
    ['keptKey', 2, 'Keep', 'Wren'],
  ] as const)(
    '%s (look %i), %s by %s: a cast.json hidden for one look costs nobody a voice (#6665)',
    async (from, skip, route, by) => {
      await start({ here: false, confirmed: true, marks: [], by: 'Two' });
      const followers = () => ['Book Two', 'Book Three', 'Book Four'].map((t) => ptOf(readRow(t, SPARROW)));
      const before = followers();
      Object.assign(castFault, { from, book: '', skip, inScans: true });
      await routes[route](...at(by, false));
      expect(castFault.from).toBe(''); // the fault fired
      if (by === 'Wren') expect(followers()).toEqual(before);
      else {
        expect(readPt(KEY)).toBe('WREN-VOICE');
        expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
      }
    },
  );

  /* chainFollowers reads the followed book's rows for a link to a retired id. Asked of the scan:
     through the routes the left-behind groups (#6597) find her too. */
  it('selfRows: a cast.json hidden for one look still finds the follower of a retired id (#6665)', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    patch('Book Three', SPARROW, {
      matchedFrom: { ...readRow('Book Three', SPARROW).matchedFrom, characterId: 'old-sparrow' },
    });
    writeFileSync(
      join(bookDir('Book Two'), '.audiobook', 'cast-id-history.json'),
      JSON.stringify({ schema: 1, supersededBy: { 'old-sparrow': SPARROW } }),
    );
    const { scanVoiceHolders } = await import('../workspace/voice-uuid-fork.js');
    const sparrow = readRow('Book Two', SPARROW) as { id: string };
    Object.assign(castFault, { from: 'selfRows', book: 'Book Two', skip: 0, inScans: true });
    const scan = await scanVoiceHolders(bookDir('Book Two'), sparrow, () => true);
    expect(castFault.from).toBe(''); // the fault fired
    expect(scan.followers.map((f) => f.bookId)).toContain(bookId('Book Three'));
  });

  /* #6735 -- Book Three names Sparrow by an id she has retired: Book Two's history is all that
     says it is her. */
  async function retiredLink(by: Who) {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    patch('Book Three', SPARROW, {
      matchedFrom: { ...readRow('Book Three', SPARROW).matchedFrom, characterId: 'old-sparrow' },
    });
    return at(by, false);
  }

  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) =>
      (['Wren', 'Two', 'Three'] as const).flatMap((by) =>
        ['', 'planVoiceGroups'].map((from) => [route, by, from] as const),
      ),
    ),
  )('%s by %s: a retired id history hidden for one look (from "%s") costs nobody a voice (#6735)', async (route, by, from) => {
    const [t, id] = await retiredLink(by);
    writeFileSync(
      join(bookDir('Book Two'), '.audiobook', 'cast-id-history.json'),
      JSON.stringify({ schema: 1, supersededBy: { 'old-sparrow': SPARROW } }),
    );
    Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast-id-history.json'), from, looks: 1 });
    await routes[route](t, id);
    hide.file = '';
    const wren = readRow('Book One', 'wren');
    expect(new Set(group().map((r) => r.voiceUuid)).size).toBe(1);
    if (by === 'Wren') for (const r of group()) expect(ptOf(r)).toBe('WREN-VOICE');
    else expect(readPt(`qwen-${wren.voiceUuid}`)).toBe('WREN-VOICE');
  });

  /* #6735 -- a pass is one look at each history asked for. Read together, a scan that reads makes
     two (the look and the shared recheck) however many books there are; read one book after
     another, it makes one per book. */
  function historyPasses() {
    let passes = 0;
    let seen = new Set<string>();
    for (const path of historyLooks.paths) {
      if (!passes || seen.has(path)) {
        passes++;
        seen = new Set();
      }
      seen.add(path);
    }
    return passes;
  }
  async function designCountingHistories(t: string, id: string, preview: boolean) {
    for (let n = 5; n < 30; n++) writeBook(`Book ${n}`, n, [row(`other-${n}`)]);
    Object.assign(historyLooks, { on: true, paths: [] });
    const res = await post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id, preview });
    historyLooks.on = false;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  it('a design in a library of 30 books with no history file makes at most two shared waits (#6735)', async () => {
    /* A preview, the request a design starts with: its scan has to ask for histories. A design
       that lands scans the library again, and each such scan waits once. */
    const [t, id] = await retiredLink('Two');
    await designCountingHistories(t, id, true);
    expect(new Set(historyLooks.paths).size, `looks ${historyLooks.paths.length}`).toBe(30);
    expect(historyPasses()).toBeGreaterThan(1); // the look and the recheck
    expect(historyPasses()).toBeLessThanOrEqual(4); // two looks to a wait
  });

  it('a redesign in a library where every link names a current id reads no history (#6735)', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    await designCountingHistories('Book Two', SPARROW, false);
    expect(historyLooks.paths).toEqual([]);
  });

  /* Missing at both looks of the scan and back afterwards: what the scan read decides, so the
     write is refused rather than a later read finding nothing wrong. */
  async function besideHidden(
    route: 'the JSON design' | 'Keep',
    file: string,
    from: string,
    writer: Who = 'Wren',
    other = 'Book Two',
  ) {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    const [t, id] = at(writer, false);
    const own = (path: string, body: Row) =>
      post(t, `${id}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
    const previewVoiceId =
      route === 'Keep' ? (await own('design-voice', { preview: true })).body.voiceId : undefined;
    /* A follower's Keep reads the library more than once before it writes: hide it through the
       looks of the later scans too, or the second one would refuse on its own. */
    const looks = route === 'Keep' && writer === 'Three' ? 5 : 2;
    Object.assign(hide, { file: join(other, '.audiobook', file), from, looks });
    const res =
      route === 'Keep'
        ? await own('promote-voice', { previewVoiceId })
        : await own('design-voice', {});
    expect(hide.looks).toBeLessThanOrEqual(looks - 2); // hidden at both looks of the first scan
    hide.file = '';
    /* The writer's own row aside, nobody's voice changed. */
    for (const who of ['Wren', 'Two', 'Three', 'Four'] as const) {
      if (who === writer && res.status === 200) continue;
      const [book, rowId] = at(who, false);
      expect(ptOf(readRow(book, rowId)), who).toBe('WREN-VOICE');
    }
    return res;
  }

  /* The writer, the book the first scan misses and the file it misses there: a follower beside a
     holder outside her group, a follower beside her group's marked row, and the voice's owner
     beside a follower of another group on it. */
  const MISSED: ReadonlyArray<readonly [Who, string, string]> = [
    ['Wren', 'Book Two', 'state.json'],
    ['Wren', 'Book Two', 'cast.json'],
    ['Three', 'Book One', 'state.json'],
    ['Three', 'Book One', 'cast.json'],
    ['Three', 'Book Two', 'state.json'],
    ['Three', 'Book Two', 'cast.json'],
    ['Wren', 'Book Three', 'state.json'],
  ];
  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) =>
      MISSED.map(([writer, other, file]) => [route, writer, other, file] as const),
    ),
  )('%s by %s: %s %s hidden through both looks of the scan is refused (#6665)', async (route, writer, other, file) => {
    const res = await besideHidden(route, file, 'planGroups', writer, other);
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    /* The book was only hidden: the user is not told to move it. */
    expect(res.body.error).not.toContain('Move that book');
  });

  it.each(
    (['the JSON design', 'Keep'] as const).flatMap((route) =>
      (['Wren', 'Three'] as const).flatMap((writer) =>
        Object.keys(LEGITIMATE).map((what) => [route, writer, what] as const),
      ),
    ),
  )('%s by %s still succeeds beside %s (#6665)', async (route, writer, what) => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    LEGITIMATE[what]();
    await routes[route](...at(writer, false));
  });

  /* A "Don't reuse" row with nobody following her writes a copy of her own, never the key a book
     that cannot be read may use. */
  it('a row that leaves its voice still designs beside a confirmed book with no cast (#6665)', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    patch('Book Two', SPARROW, { declinedVoiceFrom: [bookId('Book Zero')] });
    writeBook('Book Nine', 9, []);
    rmSync(join(bookDir('Book Nine'), '.audiobook', 'cast.json'));
    await routes['the JSON design']('Book Two', SPARROW);
  });

  it('writeMembers: a cast.json missing at both looks is not passed over (#6665)', async () => {
    const res = await besideHidden('the JSON design', 'cast.json', 'writeMembers');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('a follower on the group copy of another marked row is not taken for a half-finished move', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Two' });
    noFour();
    patch('Book Two', SPARROW, { voiceId: 'wren', ownVoiceId: 'wren' });
    /* A move of Three's group that stopped before its copy was closed. */
    const copy = await mintVoiceCopy(KEY, true, true, rootId('Book Three'));
    patch('Book Three', SPARROW, onCopy(copy.key, copy.voiceUuid));
    expect((await readCopyRecord(copy.key)).groupRoot).toBe(rootId('Book Three'));
    const before = rowsNow(['Wren', 'Three']);
    await routes['the JSON design']('Book Two', SPARROW);
    expect(rowsNow(['Wren', 'Three'])).toEqual(before);
  });

  it('a half-finished move of a follower that had moved on her own is finished for her group', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Three' });
    const own = await mintVoiceCopy(KEY, true, true);
    patch('Book Three', SPARROW, onCopy(own.key, own.voiceUuid));
    writePt(KEY, 'WREN-V1');
    writePt(`${KEY}__angry`, 'WREN-ANGRY-V1');
    /* The character outside the group whose file the move was taking the group off. */
    writeBook('Book Five', 5, [row('other', { ...onCopy(own.key, own.voiceUuid), voiceId: 'other', ownVoiceId: undefined })]);
    tag('Book Five', 'other', 'OTHER');
    const half = await mintVoiceCopy(own.key, true, true, rootId('Book Three'));
    patch('Book Four', SPARROW, { ...onCopy(half.key, half.voiceUuid), ownVoiceId: undefined });
    const before = [...rowsNow(['Wren', 'Two']), bytesOf('Book Five', 'other')];
    await routes['the JSON design']('Book Three', SPARROW);
    expect([...rowsNow(['Wren', 'Two']), bytesOf('Book Five', 'other')]).toEqual(before);
    const [three, four] = ['Book Three', 'Book Four'].map((t) => readRow(t, SPARROW));
    expect(four.voiceUuid).toBe(three.voiceUuid);
    expect(ptOf(four)).toBe('STAGED-BY-SIDECAR');
  });

  it.each([
    ['a move of her own', true],
    ['a voice chosen for her', false],
  ])(
    'a copy of a group copy for %s is not the group\'s when its record could not be cleared',
    async (_why, moved) => {
      await start({ here: false, confirmed: true, marks: [], by: 'Two' });
      noFour();
      /* A move of the group that stopped before any row was written. */
      const group = await mintVoiceCopy(KEY, true, true, rootId('Book Two'));
      clearFault.armed = true;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const hers = await mintVoiceCopy(group.key, true, moved);
      error.mockRestore();
      expect(clearFault.armed).toBe(false);
      patch('Book Three', SPARROW, onCopy(hers.key, hers.voiceUuid));
      writePt(`${hers.key}__angry`, 'THREE-ANGRY');
      const before = rowsNow(['Wren', 'Three']);
      await routes['the JSON design']('Book Two', SPARROW);
      expect(rowsNow(['Wren', 'Three'])).toEqual(before);
    },
  );

  it('a group copy that is copied again, or designed on, no longer counts for the group', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Wren' });
    const group1 = await mintVoiceCopy(KEY, true, true, 'some-row');
    expect((await readCopyRecord(group1.key)).groupRoot).toBe('some-row');
    for (const moved of [true, false]) {
      const again = await mintVoiceCopy(group1.key, true, moved);
      expect((await readCopyRecord(again.key)).groupRoot).toBeUndefined();
    }
    await routes['the JSON design']('Book One', 'wren');
    const two = readRow('Book Two', SPARROW);
    const key = two.overrideTtsVoices.qwen.name;
    /* The move finished, so only where the file came from is left. */
    expect(await readCopyRecord(key)).toEqual({ from: [KEY] });
    await routes['the JSON design']('Book Two', SPARROW);
    expect(await readCopyRecord(key)).toEqual({ from: [] });
  });

  /* #6665 -- the writer's OWN cast.json is missing for the early looks and back for the later
     ones: a row that was not there is not "nothing to move", and nothing is written. */
  it.each([
    ['Keep', 'Two', 'keptKey', 4, {}],
    ['Keep', 'Three', 'keptKey', 4, {}],
    ['Keep', 'Two', 'isolateForKeep', 2, {}],
    ['the JSON design', 'Wren', 'moveOwnGroup', 2, {}],
    ['the JSON design', 'Wren', 'planVoiceGroups', 2, {}],
    ['the JSON design', 'Two', 'moveOwnGroup', 2, {}],
    ['the JSON design', 'Wren', 'landStagedDesign', 2, {}],
    ['the JSON design', 'Wren', 'planGroups', 2, {}],
    ['Keep', 'Two', 'moveOwnVoiceHolders', 2, {}],
    ['the JSON design', 'Wren', 'leaveUnreadableKey', 2, { body: { moveOffUnreadable: true } }],
    ['Keep', 'Two', 'readRow (', 2, { confirmed: false }],
    ['Keep', 'Two', 'isolateUnconfirmedRow', 2, { confirmed: false }],
    ['the JSON design', 'Two', 'isolateUnconfirmedRow', 2, { confirmed: false }],
  ] as const)('%s by %s: its own row missing under %s writes nothing (#6665)', async (route, writer, from, looks, more) => {
    const { confirmed = true, body = {} } = more as { confirmed?: boolean; body?: Row };
    await start({ here: false, confirmed, marks: [], by: writer });
    const [t, id] = at(writer, false);
    const own = (path: string, body: Row) => post(t, `${id}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
    const previewVoiceId = route === 'Keep' ? (await own('design-voice', { preview: true })).body.voiceId : undefined;
    Object.assign(hide, { file: join(t, '.audiobook', 'cast.json'), from, looks });
    const res = route === 'Keep' ? await own('promote-voice', { previewVoiceId }) : await own('design-voice', body);
    expect(hide.looks).toBeLessThanOrEqual(looks - 2); // missing at both looks of one read
    hide.file = '';
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    for (const who of ['Wren', 'Two', 'Three', 'Four'] as const) {
      const [book, rowId] = at(who, false);
      expect(ptOf(readRow(book, rowId)), who).toBe('WREN-VOICE');
    }
  });

  describe('after a finished move, the copy is each row\'s own (#6429)', () => {
    const CAPTAIN = 'captain';
    type Step = [string, (three: string) => [string, string], string];
    const lastSteps: Step[] = [
      ['a design in Book Two', () => ['Book Two', SPARROW], 'the JSON design'],
      ['Keep in Book Two', () => ['Book Two', SPARROW], 'Keep'],
      ['an angry mood in Book Two', () => ['Book Two', SPARROW], 'a variant'],
      ['a design in Book Three', (three) => ['Book Three', three], 'the JSON design'],
      ['a second design of Wren', () => ['Book One', 'wren'], 'the JSON design'],
    ];

    const setConfirmed = (t: string, castConfirmed: boolean) => {
      const state = join(bookDir(t), '.audiobook', 'state.json');
      writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed }));
    };
    const rebaseline = async () => {
      const name = `qwen-${readRow('Book One', 'wren').voiceUuid}`;
      const res = await post('Book One', 'wren/voice-override-linked', {
        override: { engine: 'qwen', name },
      });
      expect(res.status).toBe(200);
    };
    async function designWren(label: string) {
      await routes['the JSON design']('Book One', 'wren');
      tag('Book One', 'wren', label);
    }
    /* A series rebaseline has put Book Two's Sparrow on Wren's file, and Book Three's character
       is linked to her. `together`: Book Three was there for the rebaseline. */
    async function begin(three: string, name: string, together = false) {
      writePt(KEY, 'V0');
      writeFileSync(qwenVoicePtPath(KEY).replace(/\.pt$/, '.json'), '{}');
      writeBook('Book One', 1, [
        designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] }),
      ]);
      writeBook('Book Two', 2, [row(SPARROW, { name: 'Wren Sparrow' })]);
      if (!together) await rebaseline();
      writeBook('Book Three', 3, [row(three, { name })]);
      const res = await post('Book Three', 'link-prior', {
        sourceCharacterId: three,
        targetBookId: bookId('Book Two'),
        targetCharacterId: SPARROW,
      });
      expect(res.status).toBe(200);
      patch('Book Three', three, { matchedFrom: res.body.matchedFrom });
      if (together) await rebaseline();
    }
    /* Stop the next move of the group after the follower landed. */
    async function stoppedWrenDesign(three: string) {
      const was = readRow('Book Three', three).voiceUuid;
      lockFault.armed = true;
      lockFault.when = () => readRow('Book Three', three).voiceUuid !== was;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
      error.mockRestore();
      expect(lockFault.armed).toBe(false);
      lockFault.when = undefined;
      expect(readRow('Book Three', three).voiceUuid).not.toBe(was);
    }

    const histories: Array<[string, string, (three: string) => Promise<void>]> = [
      [
        'a new Wren voice between',
        CAPTAIN,
        async (three) => {
          await begin(three, 'Captain Sparrow');
          await presetThenBack('Book Two');
          await designWren('WREN-V1');
          await rebaseline();
          await presetThenBack('Book Two');
        },
      ],
      [
        'the same name, Book Three under review for the second rebaseline',
        SPARROW,
        async (three) => {
          await begin(three, 'Wren Sparrow', true);
          await presetThenBack('Book Two');
          await designWren('WREN-V1');
          setConfirmed('Book Three', false);
          await rebaseline();
          setConfirmed('Book Three', true);
          await presetThenBack('Book Two');
        },
      ],
      [
        'a group moved for a mood, with no new Wren voice',
        CAPTAIN,
        async (three) => {
          await begin(three, 'Captain Sparrow');
          await presetThenBack('Book Two');
          await routes['a variant']('Book Two', SPARROW);
          tag('Book Two', SPARROW, 'V0');
          await rebaseline();
          await presetThenBack('Book Two');
        },
      ],
      [
        'a stopped move, then a rebaseline, then a new Wren voice',
        CAPTAIN,
        async (three) => {
          await begin(three, 'Captain Sparrow');
          await presetThenBack('Book Two');
          await stoppedWrenDesign(three);
          await rebaseline();
          await designWren('WREN-V2');
          await presetThenBack('Book Two');
        },
      ],
    ];

    it.each(
      histories.flatMap(([history, three, run]) =>
        lastSteps.map(([step, who, route]) => ({ history, step, three, run, who, route })),
      ),
    )('$history: $step changes nobody else', async ({ three, run, who, route }) => {
      await run(three);
      /* The follower has a mood of her own, so a lost one shows. */
      const hers = readRow('Book Three', three);
      writePt(`qwen-${hers.voiceUuid}__angry`, 'HERS-ANGRY');
      patch('Book Three', three, {
        overrideTtsVoices: {
          qwen: {
            ...hers.overrideTtsVoices.qwen,
            variants: { angry: { name: `qwen-${hers.voiceUuid}__angry` } },
          },
        },
      });
      const [by, byId] = who(three);
      const rows: Array<[string, string]> = [
        ['Book One', 'wren'],
        ['Book Two', SPARROW],
        ['Book Three', three],
      ];
      const others = rows.filter(([t]) => t !== by);
      /* The render reads a mood beside the row's own key; a slot with no file there is none. */
      const sounds = ([t, id]: [string, string]) => {
        const r = readRow(t, id);
        const mood = `qwen-${r.voiceUuid}__angry`;
        const slot = r.overrideTtsVoices?.qwen?.variants?.angry;
        return [t, ptOf(r), slot && existsSync(qwenVoicePtPath(mood)) ? readPt(mood) : null];
      };
      const before = others.map(sounds);
      await routes[route](by, byId);
      expect(others.map(sounds)).toEqual(before);
    });

    it.each([
      ['the same mood on both', 'A', 'A', true],
      ['a mood only the copy has', null, 'A', false],
      ['a mood only the source has', 'A', null, false],
      ['a mood that differs', 'A', 'B', false],
      ['a mood that cannot be read', 'unreadable', null, false],
    ] as const)('an open record over %s', async (_why, source, copy, counts) => {
      writePt(KEY, 'V0');
      const made = await mintVoiceCopy(KEY, false, true, 'some-row');
      if (source === 'unreadable') mkdirSync(qwenVoicePtPath(`${KEY}__angry`));
      else if (source) writePt(`${KEY}__angry`, source);
      if (copy) writePt(`${made.key}__angry`, copy);
      expect((await readCopyRecord(made.key)).groupRoot).toBe(counts ? 'some-row' : undefined);
    });

    it('a move stopped part way keeps its record, the next write finishes it and closes it', async () => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      await stoppedWrenDesign(CAPTAIN);
      const key = readRow('Book Three', CAPTAIN).overrideTtsVoices.qwen.name;
      expect((await readCopyRecord(key)).groupRoot).toBe(rootId('Book Two'));
      await routes['the JSON design']('Book Two', SPARROW);
      const [two, captain] = [readRow('Book Two', SPARROW), readRow('Book Three', CAPTAIN)];
      expect(two.voiceUuid).toBe(captain.voiceUuid);
      expect(ptOf(two)).toBe('STAGED-BY-SIDECAR');
      expect((await readCopyRecord(key)).groupRoot).toBeUndefined();
    });

    /* The bytes of a row's base and of its angry mood, both read beside its own key. */
    const soundsOf = ([t, id]: [string, string]) => {
      const r = readRow(t, id);
      const mood = `qwen-${r.voiceUuid}__angry`;
      return [t, ptOf(r), existsSync(qwenVoicePtPath(mood)) ? readPt(mood) : null];
    };
    const everyRow: Array<[string, string]> = [
      ['Book One', 'wren'],
      ['Book Two', SPARROW],
      ['Book Three', CAPTAIN],
    ];
    const design = (t: string, id: string, extra: Row = {}) =>
      post(t, `${id}/design-voice`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...extra });
    /* A move of the group that leaves its record on the copy: it stops after the follower
       landed, or it finishes and the record cannot be removed. */
    async function leftOpen(how: 'stopped' | 'not closed', run: () => Promise<unknown>) {
      const was = readRow('Book Three', CAPTAIN).voiceUuid;
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      if (how === 'stopped') {
        lockFault.armed = true;
        lockFault.when = () => readRow('Book Three', CAPTAIN).voiceUuid !== was;
      } else clearFault.close = true;
      await run();
      error.mockRestore();
      expect(lockFault.armed).toBe(false);
      lockFault.when = undefined;
      clearFault.close = false;
      const copy = readRow('Book Three', CAPTAIN).voiceUuid;
      expect(copy).not.toBe(was);
      const json = qwenVoicePtPath(`qwen-${copy}`).replace(/\.pt$/, '.json');
      expect(JSON.parse(readFileSync(json, 'utf8')).copiedFor).toBeDefined();
    }
    async function nobodyElseChanges(by: [string, string], run: () => Promise<unknown>) {
      const others = everyRow.filter(([t]) => t !== by[0]);
      const before = others.map(soundsOf);
      await run();
      expect(others.map(soundsOf)).toEqual(before);
    }

    it.each(['a design in Book Two', 'Keep in Book Two', 'an angry mood in Book Two', 'a design in Book Three'])(
      'a move stopped by a mood, then a mood of the follower\'s own: %s changes nobody else',
      async (step) => {
        await begin(CAPTAIN, 'Captain Sparrow');
        await presetThenBack('Book Two');
        await leftOpen('stopped', () => design('Book One', 'wren', { emotion: 'angry' }));
        await rebaseline();
        await routes['a variant']('Book Three', CAPTAIN);
        writePt(`qwen-${readRow('Book Three', CAPTAIN).voiceUuid}__angry`, 'HERS-ANGRY');
        await presetThenBack('Book Two');
        const [t, id, route] =
          step === 'a design in Book Three'
            ? ['Book Three', CAPTAIN, 'the JSON design']
            : [
                'Book Two',
                SPARROW,
                step === 'Keep in Book Two' ? 'Keep' : step.includes('mood') ? 'a variant' : 'the JSON design',
              ];
        await nobodyElseChanges([t, id], () => routes[route](t, id));
      },
    );

    it('a record that could not be removed: the next mood keeps the follower\'s last copy', async () => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      await leftOpen('not closed', () => design('Book Two', SPARROW, { emotion: 'angry' }));
      writePt(`qwen-${readRow('Book Three', CAPTAIN).voiceUuid}__angry`, 'MOOD-1');
      await rebaseline();
      await presetThenBack('Book Two');
      await nobodyElseChanges(['Book Two', SPARROW], () => routes['a variant']('Book Two', SPARROW));
    });

    it('a mood only the source has: a stopped move does not take the marked row off it', async () => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      await leftOpen('stopped', () => design('Book One', 'wren', { emotion: 'angry' }));
      await rebaseline();
      await routes['a variant']('Book One', 'wren');
      writePt(`${KEY}__angry`, 'WREN-ANGRY');
      patch('Book Two', SPARROW, {
        overrideTtsVoices: {
          qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } },
        },
      });
      await presetThenBack('Book Two');
      await nobodyElseChanges(['Book One', 'wren'], () => routes['a variant']('Book One', 'wren'));
    });

    it.each([
      ['not closed', 'the JSON design'],
      ['stopped', 'Keep'],
    ] as const)(
      'an open record (%s) over a base that landed without its json: %s keeps the follower\'s voice',
      async (how, route) => {
        await begin(CAPTAIN, 'Captain Sparrow');
        await designWren('WREN-V1');
        await presetThenBack('Book Two');
        await leftOpen(how, () => design('Book One', 'wren', { emotion: 'angry' }));
        await rebaseline();
        /* What a new design of Wren leaves when its `.pt` lands and its json does not: new
           bytes under the old `rev`. */
        writePt(KEY, 'WREN-V2');
        await presetThenBack('Book Two');
        await nobodyElseChanges(['Book Two', SPARROW], () => routes[route]('Book Two', SPARROW));
      },
    );

    it.each([
      ['with a slot for it', true],
      ['with no slot for it', false],
    ])('a move stopped over a voice with a mood, the rows %s, still finishes', async (_how, slots) => {
      await begin(CAPTAIN, 'Captain Sparrow');
      await presetThenBack('Book Two');
      writePt(`${KEY}__angry`, 'V0-ANGRY');
      if (slots)
        for (const [t, id] of everyRow.slice(1))
          patch(t, id, {
            overrideTtsVoices: {
              qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } },
            },
          });
      await leftOpen('stopped', () => design('Book One', 'wren'));
      await routes['the JSON design']('Book Two', SPARROW);
      const [two, captain] = [readRow('Book Two', SPARROW), readRow('Book Three', CAPTAIN)];
      expect(two.voiceUuid).toBe(captain.voiceUuid);
      expect(ptOf(captain)).toBe('STAGED-BY-SIDECAR');
      expect(readPt(`qwen-${captain.voiceUuid}__angry`)).toBe('V0-ANGRY');
    });

    it.each([0, 1, 2, 3, 4, 5])(
      'a move finished while a mood file is hidden at look %i keeps the mood',
      async (n) => {
        await begin(CAPTAIN, 'Captain Sparrow');
        await presetThenBack('Book Two');
        writePt(`${KEY}__angry`, 'V0-ANGRY');
        for (const [t, id] of everyRow.slice(1))
          patch(t, id, {
            overrideTtsVoices: { qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } } },
          });
        await leftOpen('stopped', () => design('Book One', 'wren'));
        Object.assign(statFault, { match: /__angry\.pt$/, skip: n });
        try {
          await routes['the JSON design']('Book Two', SPARROW);
        } finally {
          statFault.match = undefined;
        }
        expect(readRow('Book Two', SPARROW).overrideTtsVoices.qwen.variants?.angry).toBeDefined();
      },
    );

    /* A copy record left open (its closing failed): a `rev` tells whether the source is still
       the voice that was copied, and a voice designed once has none, so then its bytes do. */
    it.each([
      ['the same voice', {}, {}, 'V0', true],
      ['the same voice with a rev', { rev: 'a' }, { rev: 'a' }, 'V0', true],
      ['a voice designed again', { rev: 'b' }, { rev: 'a' }, 'V0', false],
      ['a first rev on the source', { rev: 'b' }, {}, 'V0', false],
      ['different bytes and no rev', {}, {}, 'V1', false],
      ['a source json that cannot be read', '{ not json', {}, 'V0', false],
      ['no source json', null, {}, 'V0', true],
      ['no source json for a copy with a rev', null, { rev: 'a' }, 'V0', false],
      ['no source base file', {}, {}, null, false],
      ['the same rev over different bytes', { rev: 'a' }, { rev: 'a' }, 'V1', false],
    ] as const)('an open record over %s', async (_why, source, copy, bytes, counts) => {
      const json = (key: string) => qwenVoicePtPath(key).replace(/\.pt$/, '.json');
      writePt(KEY, 'V0');
      writeFileSync(json(KEY), JSON.stringify(copy));
      const made = await mintVoiceCopy(KEY, false, true, 'some-row');
      if (bytes === null) rmSync(qwenVoicePtPath(KEY));
      else writePt(KEY, bytes);
      if (source === null) rmSync(json(KEY));
      else writeFileSync(json(KEY), typeof source === 'string' ? source : JSON.stringify(source));
      expect((await readCopyRecord(made.key)).groupRoot).toBe(counts ? 'some-row' : undefined);
    });
  });

  it('a follower of a row that once declined that very book still moves with her', async () => {
    await start({ here: false, confirmed: true, marks: [], by: 'Wren' });
    patch('Book Two', SPARROW, { declinedVoiceFrom: [bookId('Book Three')] });
    await routes['the JSON design']('Book One', 'wren');
    for (const r of group()) expect(ptOf(r)).toBe('WREN-VOICE');
  });
});

/* #6431 review pass 3 -- a row from before the marks: Wren borrows Bob's link and holds a slot on
   his uuid (the old Assign, then a design of Bob). A series write must not take that uuid for hers. */
describe('a series write from a row that borrows its link and holds a slot on the lender uuid', () => {
  const world = () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    const bob = designed('bob', 'bob-uuid');
    const wren = designed('wren', 'bob-uuid', { voiceId: 'bob' });
    writeBook('Book One', 1, [bob, wren]);
    writeBook('Book Two', 2, [row('wren')]);
  };
  const designWren = () =>
    post('Book One', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
  afterEach(() => {
    rmSync(join(workspaceRoot, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('"All books" from My voices, then a design of her, leaves his voice file', async () => {
    world();
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const send = (confirm: Row) =>
      request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId('Book One'), characterId: 'wren', modelKey: QWEN_KEY, confirm });
    const asked = await send({});
    expect(asked.status).toBe(409);
    const res = await send({ replace: true, series: 'all', seriesDigest: asked.body.seriesDigest });
    expect(res.status).toBe(200);
    expect(readRow('Book Two', 'wren').voiceUuid).toBe(readRow('Book One', 'wren').voiceUuid);

    expect((await designWren()).status).toBe(200);
    expect(readPt('qwen-bob-uuid')).toBe('BOB-VOICE');
  });

  /* #6585 — the series rebaseline drops the link too. The request is the app's own: the
     row's slot name, and every book must be written. */
  const slotName = (t: string, id: string): string => readRow(t, id).overrideTtsVoices.qwen.name;
  const rebaseline = async (from = 'wren', name: string | null = slotName('Book One', from)) => {
    const res = await post('Book One', `${from}/voice-override-linked`, {
      override: name === null ? null : { engine: 'qwen', name },
    });
    expect([res.status, res.body.failed ?? res.text]).toEqual([200, []]);
    expect(res.status).toBe(200);
    return res;
  };
  /* The file a row renders, and what is in it. */
  const keyOf = (t: string, id: string): string => {
    const c = readRow(t, id);
    return `qwen-${c.voiceUuid ?? c.voiceId ?? c.id}`;
  };
  const heard = (t: string, id: string): string => readPt(keyOf(t, id));
  const oldAssign = { matchedFrom: { confidence: 1 } };
  /* A borrower whose uuid is really her own. */
  const herOwn = (extra: Row = {}) => designed('wren', 'wren-uuid', { voiceId: 'bob', ...oldAssign, ...extra });
  it('a series rebaseline copies the voice she borrows, so a design of her leaves his', async () => {
    world();
    const res = await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-bob-uuid');
    expect(heard('Book One', 'wren')).toBe('BOB-VOICE');
    expect(keyOf('Book Two', 'wren')).toBe(keyOf('Book One', 'wren'));
    expect(slotName('Book One', 'wren')).toBe(keyOf('Book One', 'wren'));
    /* The answer says what was saved, for the page that mirrors it. */
    for (const u of res.body.updated) {
      const t = u.bookId === bookId('Book One') ? 'Book One' : 'Book Two';
      expect(u.saved.voiceUuid).toBe(readRow(t, 'wren').voiceUuid);
      expect(u.saved.qwen.name).toBe(slotName(t, 'wren'));
    }
    expect(keyOf('Book One', 'bob')).toBe('qwen-bob-uuid');

    expect((await designWren()).status).toBe(200);
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  it('a series rebaseline sees him in another book, and copies her variants', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    const slot = { qwen: { name: 'qwen-bob-uuid', variants: { angry: { name: 'qwen-bob-uuid__angry' } } } };
    const extra = { overrideTtsVoices: slot };
    writeBook('Book One', 1, [designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign, ...extra })]);
    writeBook('Book Two', 2, [designed('bob', 'bob-uuid', extra)]);
    await rebaseline();
    const hers = readRow('Book One', 'wren').overrideTtsVoices.qwen.variants.angry.name;
    expect(hers).toBe(`${keyOf('Book One', 'wren')}__angry`);
    expect(readPt(hers)).toBe('BOB-ANGRY');

    expect((await designWren()).status).toBe(200);
    expect(heard('Book Two', 'bob')).toBe('BOB-VOICE');
    expect(readPt('qwen-bob-uuid__angry')).toBe('BOB-ANGRY');
  });

  it('a series rebaseline leaves a borrower the uuid that is her own', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    writeBook('Book Two', 2, [designed('wren', 'wren-uuid')]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).toBe('qwen-wren-uuid');
    expect(keyOf('Book Two', 'wren')).toBe('qwen-wren-uuid');
  });

  it('rows that share her voice on purpose stay together', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    const sparrow = designed('sparrow', 'wren-uuid', { voiceId: 'wren', sharedVoiceId: 'wren' });
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn(), sparrow]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).toBe('qwen-wren-uuid');
    expect(keyOf('Book One', 'sparrow')).toBe('qwen-wren-uuid');
  });

  it('a series rebaseline from the sharer puts them back, an alias in one book only', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    const sparrow = designed('sparrow', 'wren-uuid', { voiceId: 'wren', sharedVoiceId: 'wren' });
    writeBook('Book One', 1, [sparrow, designed('wren', 'wren-uuid', { aliases: ['sparrow'] })]);
    writeBook('Book Two', 2, [designed('wren', 'wren-uuid')]);
    await rebaseline('sparrow');
    for (const [t, id] of [['Book One', 'sparrow'], ['Book One', 'wren'], ['Book Two', 'wren']]) {
      expect(heard(t, id)).toBe('WREN-VOICE');
    }
  });

  it('an unreadable book of another series does not move her own voice', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    const broken = join(workspaceRoot, 'books', AUTHOR, 'Another Series', 'Broken');
    mkdirSync(join(broken, '.audiobook'), { recursive: true });
    writeFileSync(
      join(broken, '.audiobook', 'state.json'),
      JSON.stringify({ bookId: 'broken', title: 'Broken', author: AUTHOR, series: 'Another Series' }),
    );
    writeFileSync(join(broken, '.audiobook', 'cast.json'), '{ not json');
    try {
      await rebaseline();
      expect(keyOf('Book One', 'wren')).toBe('qwen-wren-uuid');
    } finally {
      rmSync(broken, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a book that cannot be read and may hold her voice leads to a copy', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    /* Her series, not confirmed: the rebaseline's own series scan does not read its cast. */
    writeBook('Broken', 3, []);
    const state = join(bookDir('Broken'), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
    writeFileSync(join(bookDir('Broken'), '.audiobook', 'cast.json'), '{ not json');
    try {
      await rebaseline();
      expect(keyOf('Book One', 'wren')).not.toBe('qwen-wren-uuid');
      expect(heard('Book One', 'wren')).toBe('WREN-VOICE');
    } finally {
      rmSync(bookDir('Broken'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a borrower with no uuid and nobody else on the file keeps her voice as a copy', async () => {
    writePt('qwen-bob', 'BOB-VOICE');
    const slot = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-bob' } } };
    writeBook('Book One', 1, [row('wren', { voiceId: 'bob', ...oldAssign, ...slot })]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-wren');
    expect(heard('Book One', 'wren')).toBe('BOB-VOICE');
  });

  it('a voice that cannot be copied is refused, and nothing is written', async () => {
    world();
    /* A folder where a file of the voice should be: the copy fails. */
    const blocked = qwenVoicePtPath('qwen-bob-uuid').replace(/\.pt$/, '.json');
    rmSync(blocked, { force: true });
    mkdirSync(blocked, { recursive: true });
    const before = readRows('Book One');
    const res = await post('Book One', 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: 'qwen-bob-uuid' },
    });
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed.map((f: Row) => f.bookId)).toEqual([bookId('Book One'), bookId('Book Two')]);
    expect(res.body.failed[0].error).toContain('could not be copied');
    expect(readRows('Book One')).toEqual(before);
  });

  it('a clear leaves his file alone at a later design of her', async () => {
    world();
    await rebaseline('wren', null);
    expect(readRow('Book One', 'wren').voiceUuid).toBeUndefined();
    expect((await designWren()).status).toBe(200);
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  it('a row that renders the file under its link id keeps that voice, as a copy', async () => {
    writePt('qwen-bob', 'BOB-VOICE');
    const slot = { ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-bob' } } };
    writeBook('Book One', 1, [row('bob', slot), row('wren', { voiceId: 'bob', ...oldAssign, ...slot })]);
    await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-bob');
    expect(heard('Book One', 'wren')).toBe('BOB-VOICE');
    expect((await designWren()).status).toBe(200);
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  /* Design both, his first: her design must leave what he got. */
  const designBothLeavesHis = async (hisBook = 'Book One') => {
    const his = await post(hisBook, 'bob/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'bob' });
    expect(his.status).toBe(200);
    writePt(keyOf(hisBook, 'bob'), 'BOB-NEW');
    expect((await designWren()).status).toBe(200);
    expect(keyOf('Book One', 'wren')).not.toBe(keyOf(hisBook, 'bob'));
    expect(heard(hisBook, 'bob')).toBe('BOB-NEW');
  };

  it('a source on a My voice gets a uuid of her own and keeps the voice', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const slot = { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' } };
    const hers = designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign, ttsEngine: 'kokoro', overrideTtsVoices: slot });
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), hers]);
    await rebaseline();
    expect(readRow('Book One', 'wren').voiceUuid).not.toBe('bob-uuid');
    expect(readRow('Book One', 'wren').overrideTtsVoices.qwen).toEqual(slot.qwen);
    // She plays the library's file, so no copy of his is left behind for her new uuid.
    expect(existsSync(qwenVoicePtPath(`qwen-${readRow('Book One', 'wren').voiceUuid}`))).toBe(false);
    await designBothLeavesHis();
  });

  it('a borrowed voice whose file is gone leaves her a new uuid with no file', async () => {
    world();
    rmSync(qwenVoicePtPath('qwen-bob-uuid'));
    await rebaseline();
    expect(keyOf('Book One', 'wren')).not.toBe('qwen-bob-uuid');
    expect(keyOf('Book Two', 'wren')).toBe(keyOf('Book One', 'wren'));
    await designBothLeavesHis();
    expect(keyOf('Book One', 'bob')).toBe('qwen-bob-uuid');
  });

  it('a source with no Qwen slot is moved off a uuid he holds', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign })]);
    const linked = { matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', confidence: 1 } };
    writeBook('Book Two', 2, [row('wren', { voiceUuid: 'bob-uuid', ttsEngine: 'kokoro', ...linked })]);
    const res = await post('Book Two', 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: 'qwen-bob-uuid' },
    });
    expect([res.status, res.body.failed]).toEqual([200, []]);
    for (const t of ['Book One', 'Book Two']) {
      expect(keyOf(t, 'wren')).not.toBe('qwen-bob-uuid');
      expect(heard(t, 'wren')).toBe('BOB-VOICE');
    }
    await designBothLeavesHis();
  });

  it('his row with no Qwen slot still holds his uuid', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    const bob = row('bob', { voiceUuid: 'bob-uuid', ttsEngine: 'kokoro' });
    writeBook('Book One', 1, [bob, designed('wren', 'bob-uuid', { voiceId: 'bob', ...oldAssign })]);
    await rebaseline();
    const hers = keyOf('Book One', 'wren');
    expect(hers).not.toBe('qwen-bob-uuid');
    await designBothLeavesHis();
    expect(keyOf('Book One', 'bob')).toBe('qwen-bob-uuid');
  });

  const refused = async (words: string) => {
    const before = readRows('Book One');
    const res = await post('Book One', 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: slotName('Book One', 'wren') },
    });
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed[0].error).toContain(words);
    expect(readRows('Book One')).toEqual(before);
  };

  it('a voices folder that is away is refused, and nothing is written', async () => {
    world();
    const folder = dirname(qwenVoicePtPath('qwen-bob-uuid'));
    renameSync(folder, `${folder}-away`);
    try {
      await refused('voices folder');
    } finally {
      renameSync(`${folder}-away`, folder);
    }
    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
  });

  it('an emotion file left without its base is kept, and the write refused', async () => {
    world();
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    rmSync(qwenVoicePtPath('qwen-bob-uuid'));
    await refused('could not be read');
    expect(readPt('qwen-bob-uuid__angry')).toBe('BOB-ANGRY');
  });

  it.each([undefined, 0, 1])('a cloned My voice is never copied to an ordinary uuid (folder hidden at look %s)', async (n) => {
    await writeEntry({
      voiceUuid: 'clone-1',
      name: 'A Clone',
      provenance: 'designed',
      clonedFrom: 'someone',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    writePt('qwen-clone-1', 'CLONE-VOICE');
    writeBook('Book One', 1, [designed('bob', 'clone-1'), designed('wren', 'clone-1')]);
    const folder = dirname(qwenVoicePtPath('qwen-clone-1'));
    const files = readdirSync(folder).sort();
    if (n !== undefined) Object.assign(entryFault, { uuid: 'clone-1', skip: n }); // #6665
    await refused('cannot be copied');
    entryFault.uuid = '';
    expect(readdirSync(folder).sort()).toEqual(files);
  });

  it('a preview waiting on the old key learns where the row went', async () => {
    world();
    const { previewVoiceIdFor } = await import('../tts/preview-voice-id.js');
    /* The manifest sits beside the preview's `.pt`. */
    const manifest = qwenVoicePtPath(previewVoiceIdFor('qwen-bob-uuid', bookId('Book One'), 'wren')).replace(/\.pt$/, '.json');
    writeFileSync(manifest, '{}');
    await rebaseline();
    expect(JSON.parse(readFileSync(manifest, 'utf8')).rowMovedTo).toBe(keyOf('Book One', 'wren'));
  });

  it('"All books" gives a borrower a fresh uuid, so a book left alone keeps its voice', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('bob', 'bob-uuid'), herOwn()]);
    const other = designed('wren', 'wren-uuid', { notLinkedTo: [{ bookId: bookId('Book One'), characterId: 'wren' }] });
    writeBook('Book Two', 2, [other]);
    await libraryEntry();
    writePt('qwen-lib-1', 'LIB-VOICE');
    const send = (confirm: Row) =>
      request(app)
        .post('/api/voice-library/lib-1/assign')
        .send({ bookId: bookId('Book One'), characterId: 'wren', modelKey: QWEN_KEY, confirm });
    const asked = await send({});
    const res = await send({ replace: true, series: 'all', seriesDigest: asked.body.seriesDigest });
    expect(res.status).toBe(200);

    expect((await designWren()).status).toBe(200);
    expect(heard('Book Two', 'wren')).toBe('WREN-VOICE');
  });

  it('a rebaseline of an own-mark row leaves another character his voice and mood', async () => {
    writePt('qwen-bob-uuid', 'BOB-VOICE');
    writePt('qwen-bob-uuid__angry', 'BOB-ANGRY');
    const slot = { qwen: { name: 'qwen-bob-uuid', variants: { angry: { name: 'qwen-bob-uuid__angry' } } } };
    const bob = designed('bob', 'bob-uuid', { overrideTtsVoices: slot });
    const wren = designed('wren', 'bob-uuid', { voiceId: 'bob', ownVoiceId: 'bob', overrideTtsVoices: slot });
    writeBook('Book One', 1, [bob, wren]);
    writeBook('Book Two', 2, [row('ann')]);

    await rebaseline();
    expect((await designWren()).status).toBe(200);

    expect(heard('Book One', 'bob')).toBe('BOB-VOICE');
    expect(readPt(readRow('Book One', 'bob').overrideTtsVoices.qwen.variants.angry.name)).toBe('BOB-ANGRY');
  });

  /* A row the rebaseline writes counts as the same character; any other keeps its file. */
  it.each([
    ['the other row lists her name', { name: 'Wren', aliases: ['Wren Sparrow'] }, { name: 'Wren Sparrow' }, true],
    ['her row lists the other name', { name: 'Wren' }, { name: 'Sparrow', aliases: ['Wren'] }, true],
    ['the two share a first name only', { name: 'Wren Hale' }, { name: 'Wren Sparrow' }, false],
    ['the same name, no own-voice mark', { name: 'Wren' }, { name: 'Wren', ownVoiceId: undefined, ...oldAssign }, true],
  ])('an own-mark row and the holder of its file: %s', async (_label, holder, hers, together) => {
    writePt('qwen-hale-uuid', 'HALE-VOICE');
    writeBook('Book One', 1, [
      designed('hale', 'hale-uuid', holder),
      designed('wren', 'hale-uuid', { voiceId: 'hale', ownVoiceId: 'hale', ...hers }),
    ]);
    writeBook('Book Two', 2, [row('ann')]);
    await rebaseline();
    expect(keyOf('Book One', 'wren') === 'qwen-hale-uuid').toBe(together);
    expect(heard('Book One', 'wren')).toBe('HALE-VOICE');
    expect(keyOf('Book One', 'hale')).toBe('qwen-hale-uuid');
    if (!together) {
      expect((await designWren()).status).toBe(200);
      expect(heard('Book One', 'hale')).toBe('HALE-VOICE');
    }
  });

  /* A "Don't reuse" voice stays one when a rebaseline moves it: Three follows Two, who declined One. */
  const separatedChain = async () => {
    writePt('qwen-one-uuid', 'ONE-VOICE');
    const follows = (t: string) => ({ matchedFrom: { bookId: bookId(t), characterId: 'wren', confidence: 1 } });
    writeBook('Book One', 1, [designed('wren', 'one-uuid')]);
    writeBook('Book Two', 2, [designed('wren', 'one-uuid', follows('Book One'))]);
    writeBook('Book Three', 3, [designed('wren', 'one-uuid', follows('Book Two'))]);
    const no = await post('Book Two', 'wren/decline-voice-link', { fromBookId: bookId('Book One') });
    expect(no.status).toBe(200);
    const res = await post('Book Two', 'wren/design-voice', { modelKey: QWEN_KEY, sampleVoiceId: 'wren' });
    expect(res.status).toBe(200);
    writePt(keyOf('Book Two', 'wren'), 'SEPARATE-VOICE');
    expect(keyOf('Book Three', 'wren')).toBe(keyOf('Book Two', 'wren'));
  };
  const rebaselineFrom = async (t: string) => {
    const res = await post(t, 'wren/voice-override-linked', {
      override: { engine: 'qwen', name: slotName(t, 'wren') },
    });
    expect([res.status, res.body.failed ?? res.text]).toEqual([200, []]);
  };
  const setUnconfirmed = (t: string) => {
    const state = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
  };

  it.each(['copied', 'gone'])('a "Don\'t reuse" voice stays apart once %s by a rebaseline', async (file) => {
    await separatedChain();
    const before = keyOf('Book Three', 'wren');
    setUnconfirmed('Book Two');
    if (file === 'gone') rmSync(qwenVoicePtPath(before));
    await rebaselineFrom('Book Three');
    const moved = keyOf('Book Three', 'wren');
    expect(moved).not.toBe(before);
    await rebaselineFrom('Book One');
    expect(keyOf('Book Three', 'wren')).toBe(moved);
    if (file === 'copied') expect(heard('Book Three', 'wren')).toBe('SEPARATE-VOICE');
  });

  it('a "Don\'t reuse" voice copied past an unreadable book stays apart once Two is deleted', async () => {
    await separatedChain();
    const before = keyOf('Book Three', 'wren');
    writeBook('Broken', 4, []);
    setUnconfirmed('Broken');
    writeFileSync(join(bookDir('Broken'), '.audiobook', 'cast.json'), '{ not json');
    try {
      await rebaselineFrom('Book Two');
      expect(keyOf('Book Three', 'wren')).not.toBe(before);
      rmSync(bookDir('Book Two'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await rebaselineFrom('Book One');
      expect(heard('Book Three', 'wren')).toBe('SEPARATE-VOICE');
    } finally {
      rmSync(bookDir('Broken'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a request naming the voice of a row with no slot is refused while the voices folder is away', async () => {
    writePt('qwen-wren-uuid', 'WREN-VOICE');
    writeBook('Book One', 1, [designed('wren', 'wren-uuid')]);
    setUnconfirmed('Book One');
    const linked = { matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', confidence: 1 } };
    writeBook('Book Two', 2, [row('wren', { voiceUuid: 'wren-uuid', ...linked })]);
    const before = readRows('Book Two');
    const folder = dirname(qwenVoicePtPath('qwen-wren-uuid'));
    renameSync(folder, `${folder}-away`);
    try {
      const res = await post('Book Two', 'wren/voice-override-linked', {
        override: { engine: 'qwen', name: 'qwen-wren-uuid' },
      });
      expect(res.status).toBe(207);
      expect(res.body.failed[0].error).toContain('voices folder');
      expect(readRows('Book Two')).toEqual(before);
    } finally {
      renameSync(`${folder}-away`, folder);
    }
  });
});

/* #6665 -- the writer's own cast.json missing for two looks, from each look in turn: a row that
   was not there is not "nothing to move", whatever shape the writer has. */
describe('the writer\'s own cast.json hidden from each look in turn (#6665)', () => {
  const SPARROW = 'wren-sparrow';
  type At = [book: string, id: string];
  interface Shape {
    writer: At;
    /** Rows of other characters on the voice: none may sound different after. */
    others: At[];
    make: () => void | Promise<unknown>;
  }
  const onWren = { voiceUuid: 'wren-uuid', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: KEY } } };
  const wren = (extra: Row = {}) => row('wren', { name: 'Wren', ...onWren, ...extra });
  const sparrow = (extra: Row = {}) => row(SPARROW, { name: 'Wren Sparrow', voiceId: 'wren', ...onWren, ...extra });
  const marked = () => sparrow({ ownVoiceId: 'wren', voiceState: 'tuned' });
  const linksTo = (book: string, id: string) => ({
    voiceState: 'reused',
    matchedFrom: { bookId: bookId(book), characterId: id, bookTitle: book },
  });
  function books(one: Row[], two: Row[], three: Row[] = []) {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, one);
    writeBook('Book Two', 2, two);
    writeBook('Book Three', 3, three);
  }
  const follower = () => row(SPARROW, { name: 'Wren Sparrow', voiceId: 'wren', ...onWren, ...linksTo('Book Two', SPARROW) });
  function unconfirmed(t: string) {
    const state = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), castConfirmed: false }));
  }
  const SHAPES: Record<string, Shape> = {
    'the owner': {
      writer: ['Book One', 'wren'],
      others: [['Book Two', SPARROW]],
      make: () => books([wren()], [marked()]),
    },
    'a marked character with followers': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => books([wren()], [marked()], [follower()]),
    },
    'a marked character with no followers': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => books([wren()], [marked()]),
    },
    'a linked character': {
      writer: ['Book Three', SPARROW],
      others: [['Book One', 'wren']],
      make: () => books([wren()], [marked()], [follower()]),
    },
    'a borrowed voice': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren'], ['Book Two', 'wren']],
      make: () => books([wren()], [wren(linksTo('Book One', 'wren')), sparrow()]),
    },
    'a My voices voice': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: async () => {
        const lib = { voiceUuid: 'lib-1', ...libSlot };
        books([wren(lib)], [sparrow({ voiceId: undefined, ...lib })]);
        writePt('qwen-lib-1', 'WREN-VOICE');
        await libraryEntry();
      },
    },
    'a row in an unconfirmed book': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => {
        books([wren()], [sparrow(linksTo('Book One', 'wren'))]);
        unconfirmed('Book Two');
      },
    },
    'a first design with no uuid': {
      writer: ['Book Two', SPARROW],
      others: [['Book One', 'wren']],
      make: () => {
        const bare = { voiceUuid: undefined, overrideTtsVoices: undefined };
        books([wren(bare)], [sparrow({ ...bare, ...linksTo('Book One', 'wren') })]);
        writePt('qwen-wren', 'WREN-VOICE');
        unconfirmed('Book Two');
      },
    },
    'an old voice with no uuid, borrowed in an unconfirmed book': {
      writer: ['Book Two', 'wren'],
      others: [['Book Two', SPARROW]],
      make: () => {
        const old = { voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
        books([], [wren(old), sparrow(old)]);
        writePt('qwen-wren', 'WREN-VOICE');
        unconfirmed('Book Two');
      },
    },
  };
  const speaks = ([book, id]: At): string => {
    const r = readRow(book, id);
    return readPt(r.overrideTtsVoices?.qwen?.name ?? `qwen-${r.voiceUuid ?? r.voiceId ?? r.id}`);
  };

  /* Every start look, in four parts so that each case fits the default timeout on a busy box. */
  const SWEEPS = Object.keys(SHAPES).flatMap((shape) =>
    (['design', 'Keep'] as const).flatMap((route) => [0, 1, 2, 3].map((part) => [route, shape, part] as const)),
  );
  it.each(SWEEPS)(
    '%s by %s changes no other voice (start looks from %i)',
    async (route, shape, part) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { writer, others, make } = SHAPES[shape];
      const [t, id] = writer;
      const own = (path: string, body: Row) => post(t, `${id}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: id, ...body });
      const lost: string[] = [];
      try {
        for (let skip = part; ; skip += 4) {
          expect(skip).toBeLessThan(80);
          for (const d of ['books', 'voices', 'voice-library']) {
            rmSync(join(workspaceRoot, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          }
          await make();
          const preview = route === 'Keep' ? await own('design-voice', { preview: true }) : undefined;
          if (preview) expect(preview.status, JSON.stringify(preview.body)).toBe(200);
          Object.assign(hide, { file: join(t, '.audiobook', 'cast.json'), skip, looks: 2 });
          const res = preview ? await own('promote-voice', { previewVoiceId: preview.body.voiceId }) : await own('design-voice', {});
          const reached = hide.looks < 2;
          Object.assign(hide, { file: '', skip: 0 });
          for (const other of others) {
            if (speaks(other) !== 'WREN-VOICE') lost.push(`look ${skip}: ${other.join(' ')} (${res.status})`);
          }
          if (!reached) {
            /* Nothing was hidden, so a refusal here would pass every check above by writing nothing. */
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            break;
          }
        }
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
      expect(lost).toEqual([]);
    },
  );

  /* Review pass 9. Alone on her voice, so nothing isolates her before the mint: a Keep that answers
     200 must have given her an id first, whichever look at her row found nothing. */
  it.each([1, 2])('Keep never writes a voice from before ids in place (%i looks hidden)', async (looks) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const old = { voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    const own = (path: string, body: Row) => post('Book Two', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const inPlace: string[] = [];
    try {
      for (let skip = 0; ; skip++) {
        expect(skip).toBeLessThan(80);
        for (const d of ['books', 'voices', 'voice-library']) {
          rmSync(join(workspaceRoot, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
        books([], [wren(old)]);
        writePt('qwen-wren', 'WREN-VOICE');
        unconfirmed('Book Two');
        const preview = await own('design-voice', { preview: true });
        expect(preview.status, JSON.stringify(preview.body)).toBe(200);
        Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), skip, looks });
        const res = await own('promote-voice', { previewVoiceId: preview.body.voiceId });
        const reached = hide.looks < looks;
        Object.assign(hide, { file: '', skip: 0 });
        if (res.status === 200 && (!readRow('Book Two', 'wren').voiceUuid || readPt('qwen-wren') !== 'WREN-VOICE'))
          inPlace.push(`look ${skip}`);
        if (!reached) {
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          break;
        }
      }
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(inPlace).toEqual([]);
  });

  /* Reads of the writer's row that the shapes above do not put between a hide and a lost voice. */
  const ownHidden = async (path: string, body: Row, from: string, looks = 2) => {
    Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from, looks });
    const res = await post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
    expect(hide.looks).toBe(0);
    hide.file = '';
    return res;
  };

  it('Keep beside a book broken since the preview: its own row missing writes nothing', async () => {
    books([wren({ ...linksTo('Book Two', SPARROW) })], [sparrow({ voiceId: undefined })]);
    const preview = await post('Book Two', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      preview: true,
    });
    expect(preview.status).toBe(200);
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'), '{ not json');
    const res = await ownHidden('promote-voice', { previewVoiceId: preview.body.voiceId }, 'unreadableBookOn');
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('Keep of a row moved alone: its own row missing after the move is not "nothing to carry"', async () => {
    books([wren()], [marked()]);
    const preview = await post('Book Two', `${SPARROW}/design-voice`, {
      modelKey: QWEN_KEY,
      sampleVoiceId: SPARROW,
      preview: true,
    });
    expect(preview.status).toBe(200);
    const res = await ownHidden('promote-voice', { previewVoiceId: preview.body.voiceId }, 'readRow (');
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(speaks(['Book One', 'wren'])).toBe('WREN-VOICE');
  });

  const previewThenKeep = async (break_: () => void) => {
    books([wren({ ...linksTo('Book Two', SPARROW) })], [sparrow({ voiceId: undefined })]);
    const own = (path: string, body: Row) =>
      post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
    const preview = await own('design-voice', { preview: true });
    expect(preview.status).toBe(200);
    break_();
    return own('promote-voice', { previewVoiceId: preview.body.voiceId });
  };

  it('Keep of a book renamed under it answers that the book moved', async () => {
    const res = await previewThenKeep(() => {
      let renamed = false;
      const run = () => {
        if (!renamed) renameSync(bookDir('Book Two'), bookDir('Book Two moved'));
        renamed = true;
      };
      Object.assign(hide, { file: join('Book Two', '.audiobook', 'cast.json'), from: 'keptKey', looks: 1, run });
    });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toBe('This book moved while the voice was being promoted; try again.');
  });

  it('Keep beside a confirmed book with no cast names it by title', async () => {
    const res = await previewThenKeep(() => {
      const state = join(bookDir('Book Three'), '.audiobook', 'state.json');
      writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), title: 'The Third Tide' }));
      rmSync(join(bookDir('Book Three'), '.audiobook', 'cast.json'));
    });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toContain('"The Third Tide"');
  });

  it('a variant of a declined row with no uuid: its own row missing at the uuid step writes nothing', async () => {
    const bare = { voiceUuid: undefined, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } };
    books(
      [wren(bare)],
      [sparrow({ ...bare, ...linksTo('Book One', 'wren'), declinedVoiceFrom: [bookId('Book One')] })],
    );
    writePt('qwen-wren', 'WREN-VOICE');
    writePt('qwen-wren__angry', 'WREN-ANGRY');
    const res = await ownHidden(
      'design-voice',
      { emotion: 'angry', persona: 'an angry voice' },
      'forkDeclinedVoiceUuidIfShared',
    );
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(readPt('qwen-wren__angry')).toBe('WREN-ANGRY');
  });
});

/* #6795, #6836 -- a holder the scan knows about but cannot read as a live row still counts: a book
   of the series with no cast.json, and a book that waits to be analysed again. */
describe('a voice held in a book with a lost or waiting cast (#6795, #6836)', () => {
  const SPARROW = 'wren-sparrow';
  type Route = 'design' | 'Keep';
  const ROUTES: Route[] = ['design', 'Keep'];
  const patchSparrow = (extra: Row) =>
    writeFileSync(
      join(bookDir('Book Two'), '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: readRows('Book Two').map((r) => (r.id === SPARROW ? { ...r, ...extra } : r)),
      }),
    );
  /* As a re-parse leaves a book: no cast.json, its rows in the reuse carryover. */
  async function reparse(t: string) {
    const { castReuseCarryoverJsonPath } = await import('../workspace/paths.js');
    renameSync(join(bookDir(t), '.audiobook', 'cast.json'), castReuseCarryoverJsonPath(bookDir(t)));
    stateOf(t, { castConfirmed: false });
  }
  async function analyseAgain(t: string) {
    const { castReuseCarryoverJsonPath } = await import('../workspace/paths.js');
    renameSync(castReuseCarryoverJsonPath(bookDir(t)), join(bookDir(t), '.audiobook', 'cast.json'));
  }
  /** Design the row in Book Two, or Keep a preview of it; `damage` happens before that request. */
  async function write(route: Route, damage: () => unknown = () => {}) {
    const own = (path: string, body: Row) =>
      post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
    if (route === 'design') {
      await damage();
      return own('design-voice', {});
    }
    const preview = await own('design-voice', { preview: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    await damage();
    return own('promote-voice', { previewVoiceId: preview.body.voiceId });
  }
  const marked = () => world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
  const shared = () => world({ linked: false, mark: 'sharedVoiceId', slot: true, here: false });

  it.each(ROUTES)('%s of a marked row while the owner cast.json is hidden until after the scan', async (route) => {
    marked();
    await write(route, () => {
      Object.assign(hide, { file: join('Book One', '.audiobook', 'cast.json'), looks: 1e9 });
      /* Keep's move off her own group reads the library once before the scan in question. */
      let scans = route === 'Keep' ? 2 : 1;
      const lift = async () => {
        if (--scans) forkHook.at = 'scanVoiceHolders';
        else hide.file = '';
      };
      Object.assign(forkHook, { at: 'scanVoiceHolders', run: lift });
    });
    expect(forkHook.at).toBe(''); // every scan under the hide ran
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it.each(ROUTES)('%s of a linked row in an unconfirmed book while Book One has no cast', async (route) => {
    shared();
    patchSparrow({
      matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', bookTitle: 'Book One' },
    });
    stateOf('Book Two', { castConfirmed: false });
    const before = readRows('Book Two');
    const res = await write(route, () => noCast('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRows('Book Two')).toEqual(before);
  });

  it.each(ROUTES)('%s of a marked row leaves a waiting book its voice', async (route) => {
    marked();
    const res = await write(route, () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    await analyseAgain('Book One');
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each(ROUTES)('%s in an unconfirmed book leaves a waiting book its voice', async (route) => {
    shared();
    stateOf('Book Two', { castConfirmed: false });
    const res = await write(route, () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    await analyseAgain('Book One');
    expect(ptOf(readRow('Book One', 'wren'))).toBe('WREN-VOICE');
  });

  it.each(ROUTES)('%s in an unconfirmed book leaves a waiting follower of hers its voice', async (route) => {
    shared();
    rmSync(bookDir('Book One'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    writeBook('Book Three', 3, [
      designed(SPARROW, 'wren-uuid', {
        matchedFrom: { bookId: bookId('Book Two'), characterId: SPARROW, bookTitle: 'Book Two' },
      }),
    ]);
    stateOf('Book Two', { castConfirmed: false });
    const res = await write(route, () => reparse('Book Three'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it("Don't reuse separates her from a voice only a waiting book holds", async () => {
    world({ linked: true, mark: 'sharedVoiceId', slot: true, here: false });
    await reparse('Book One');
    const res = await post('Book Two', `${SPARROW}/decline-voice-link`, {
      fromBookId: bookId('Book Zero'),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it.each([
    ['a waiting book she declined', 'Book One', []],
    ['the voice she declined, which a waiting book holds', 'Book Zero', ['wren-uuid']],
  ])('a design of a row declined against %s separates her first', async (_what, from, uuids) => {
    shared();
    patchSparrow({ declinedVoiceFrom: [bookId(from)], declinedVoiceUuids: uuids });
    const res = await write('design', () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
  });

  /* A row on a voice of her own is neither refused nor moved by books that are none of her concern. */
  const HARMLESS: Record<string, () => unknown> = {
    'a waiting book on other voices': () => reparse('Book One'),
    'an unconfirmed book with no cast.json': () => {
      noCast('Book One');
      stateOf('Book One', { castConfirmed: false });
    },
    'a lost cast in another series': unanalysed,
  };
  it.each(
    ROUTES.flatMap((route) =>
      Object.keys(HARMLESS).flatMap((what) =>
        [true, false].map((confirmed) => [route, what, confirmed] as const),
      ),
    ),
  )('%s still writes in place beside %s (confirmed: %s)', async (route, what, confirmed) => {
    if (confirmed) marked();
    else shared();
    writePt('qwen-solo-uuid', 'SOLO-VOICE');
    patchSparrow({ voiceUuid: 'solo-uuid', overrideTtsVoices: { qwen: { name: 'qwen-solo-uuid' } } });
    if (!confirmed) stateOf('Book Two', { castConfirmed: false });
    const res = await write(route, HARMLESS[what]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readRow('Book Two', SPARROW).voiceUuid).toBe('solo-uuid');
    expect(readPt('qwen-solo-uuid')).toBe('STAGED-BY-SIDECAR');
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

/* #6795 -- a book's state.json and cast.json hidden together, and a follower in a standalone
   whose state.json is hidden. */
describe('a book whose files are hidden together (#6795)', () => {
  const SPARROW = 'wren-sparrow';
  const ROUTES = ['design', 'Keep'] as const;
  const edit = (t: string, extra: Row) => {
    const file = join(bookDir(t), '.audiobook', 'state.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...extra }));
  };
  /* Wren in Book One; Book Two has a row with a voice of its own on the same file. */
  function shared() {
    writePt(KEY, 'WREN-VOICE');
    writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren', aliases: ['Wren Sparrow'] })]);
    writeBook('Book Two', 2, [
      designed(SPARROW, 'wren-uuid', { name: 'Wren Sparrow', voiceId: 'wren', ownVoiceId: 'wren' }),
    ]);
  }
  /* Design Wren, or Keep a preview of her, with `files` missing from the scan to after the write. */
  async function write(route: (typeof ROUTES)[number], files?: RegExp) {
    const own = (path: string, body: Row) =>
      post('Book One', `wren/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: 'wren', ...body });
    const preview = route === 'Keep' ? await own('design-voice', { preview: true }) : undefined;
    if (preview) expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const now = hide.now;
    if (files) hide.now = (path: string) => files.test(path);
    try {
      return preview
        ? await own('promote-voice', { previewVoiceId: preview.body.voiceId })
        : await own('design-voice', {});
    } finally {
      hide.now = now;
    }
  }

  const PROOFS: Record<string, [string, string]> = {
    'its edited manuscript': ['.audiobook', 'manuscript-edits.json'],
    'its retired ids': ['.audiobook', 'cast-id-history.json'],
    "a chapter's segments": ['audio', '01-one.segments.json'],
  };
  it.each(ROUTES.flatMap((route) => Object.keys(PROOFS).map((proof) => [route, proof] as const)))(
    '%s is refused while state.json and cast.json are both hidden in a book with %s',
    async (route, proof) => {
      shared();
      const [folder, file] = PROOFS[proof];
      mkdirSync(join(bookDir('Book Two'), folder), { recursive: true });
      writeFileSync(join(bookDir('Book Two'), folder, file), '{}');
      const before = readRows('Book Two');
      const res = await write(route, /Book Two[\\/]\.audiobook[\\/](state|cast)\.json$/);
      expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readRows('Book Two')).toEqual(before);
    },
  );

  /* In the order import.ts writes a new book, up to its state.json. */
  const NEVER_WRITTEN: Record<string, (dir: string) => void> = {
    'an empty folder': (dir) => mkdirSync(dir, { recursive: true }),
    'a book an import has just begun to write': (dir) => {
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      mkdirSync(join(dir, 'audio'), { recursive: true });
      writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
      writeFileSync(join(dir, '.audiobook', 'cover.jpg'), 'jpeg');
    },
    'a book imported and never analysed': () => {
      writeBook('Book Five', 5, []);
      rmSync(join(bookDir('Book Five'), '.audiobook', 'cast.json'));
      edit('Book Five', { castConfirmed: false });
    },
    'the folders a delete could not remove': (dir) => {
      mkdirSync(join(dir, '.audiobook'), { recursive: true });
      mkdirSync(join(dir, 'audio'), { recursive: true });
    },
  };
  it.each(ROUTES.flatMap((route) => Object.keys(NEVER_WRITTEN).map((what) => [route, what] as const)))(
    '%s is not refused beside %s',
    async (route, what) => {
      writePt(KEY, 'WREN-VOICE');
      writeBook('Book One', 1, [designed('wren', 'wren-uuid', { name: 'Wren' })]);
      NEVER_WRITTEN[what](bookDir('Book Five'));
      const res = await write(route);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(readRow('Book One', 'wren').voiceUuid).toBe('wren-uuid');
      expect(readPt(KEY)).toBe('STAGED-BY-SIDECAR');
    },
  );

  /* Standalones: Book Three follows the row in Book Two, which leaves Wren's file before she is
     written. Without its id that follower cannot go along. */
  function standalones() {
    shared();
    writeBook('Book Three', 3, [
      designed(SPARROW, 'wren-uuid', {
        name: 'Wren Sparrow',
        voiceId: 'wren',
        matchedFrom: { bookId: bookId('Book Two'), characterId: SPARROW, bookTitle: 'Book Two' },
      }),
    ]);
    for (const t of ['Book One', 'Book Two', 'Book Three']) edit(t, { isStandalone: true });
  }
  const voiceOf = (t: string) => ptOf(readRow(t, SPARROW));

  it.each(ROUTES)('%s in a standalone is refused while a follower’s state.json is hidden', async (route) => {
    standalones();
    const before = readRows('Book Three');
    const res = await write(route, /Book Three[\\/]\.audiobook[\\/]state\.json$/);
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect(voiceOf('Book Three')).toBe('WREN-VOICE');
    expect(readRows('Book Three')).toEqual(before);
  });

  it.each(ROUTES)('%s in a standalone moves that follower with nothing hidden', async (route) => {
    standalones();
    const res = await write(route);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(voiceOf('Book Two')).toBe('WREN-VOICE');
    expect(voiceOf('Book Three')).toBe('WREN-VOICE');
  });
});
