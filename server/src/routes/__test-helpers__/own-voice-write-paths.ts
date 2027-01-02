/* Shared mocks, fault state and fixtures for the own-voice write-path tests
   (own-voice-*.test.ts). Every vi.mock of those tests lives here and only here: import this module
   FIRST in a test file, so the mocks are registered before anything they replace is loaded, and
   call setupOwnVoiceApp() at the file's top level.
   New cases: put them in the own-voice-*.test.ts file whose subject they belong to (see the header
   of own-voice-write-paths.test.ts); hidden looks at the writer's own cast.json go in
   own-voice-hidden-cast-looks.test.ts. Add a helper here only when more than one file needs it. */
import { beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const { writesStagedPt } = await import('../../test-utils/staged-sidecar-fetch.js');
  return {
    ...actual,
    fetch: writesStagedPt((...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args)),
  };
});
vi.mock('../../analyzer/voice-style.js', () => ({
  generateVoiceStylePersona: vi.fn().mockResolvedValue('a bright voice'),
  personaSharesGpu: vi.fn().mockReturnValue(false),
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));
vi.mock('../../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));
vi.mock('../../gpu/gpu-load.js', () => ({
  withGpuLoad: async (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {
    code = 'GPU_BUSY';
  },
}));
/* Lets one test time out a cast lock, with the real error class: the next one, or with `when`
   the next one taken once it holds. */
const lockFault = vi.hoisted(() => ({ armed: false, when: undefined as undefined | (() => boolean) }));
vi.mock('../../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/cast-lock.js')>();
  const { LockAcquisitionTimeoutError } = await import('../../workspace/file-lock.js');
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
vi.mock('../../workspace/variant-base-rev.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/variant-base-rev.js')>();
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
  const readFile = async (...args: Parameters<typeof actual.readFile>) => {
    if (hide.busy && hide.now(String(args[0]))) {
      throw Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' });
    }
    return actual.readFile(...args);
  };
  return { ...actual, default: { ...actual, stat, readFile }, stat, readFile };
});

/* #6665 -- `file` (a path suffix) is missing for `looks` looks: the first made under `from`
   (a function name; any caller with none). */
const hide = vi.hoisted(() => {
  const h = {
    file: '',
    from: '',
    looks: 0,
    /** A look is a read that fails with EBUSY, not a file that is not found. */
    busy: false,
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
    if (!hide.busy && hide.now(String(path))) return false;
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
vi.mock('../../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/state-migrate.js')>();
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

/* Lets one test hold a file open against its rename: by the end of the source's name, or by a part
   of the destination's path (a whole path counts too). */
const renameFault = vi.hoisted(() => ({ suffix: '', dest: '' }));
vi.mock('../../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: (src: string, dest: string): Promise<void> =>
      (renameFault.suffix && src.endsWith(renameFault.suffix)) ||
      (renameFault.dest && dest.includes(renameFault.dest))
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
vi.mock('../../workspace/voice-uuid-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/voice-uuid-fork.js')>();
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
vi.mock('../../workspace/separated-voices.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspace/separated-voices.js')>();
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

/* Lets one test act between X's write and the follow step: run once, then the real step. */
const followHook = vi.hoisted(() => ({ run: undefined as undefined | (() => Promise<void>) }));
vi.mock('../voice-follow.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../voice-follow.js')>();
  return {
    ...actual,
    followChange: async (p: Parameters<typeof actual.followChange>[0]) => {
      const run = followHook.run;
      followHook.run = undefined;
      if (run) await run();
      return actual.followChange(p);
    },
  };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const QWEN_KEY = 'qwen3-tts-0.6b';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test fixture type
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
  /* What an analysis leaves too: the proof that this book had a cast. */
  writeFileSync(join(bookDir(t), '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }] }));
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
  rmSync(join(bookDir('Book Nine'), '.audiobook', 'manuscript-edits.json'));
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose test fixture type
let writeEntry: (e: any) => Promise<unknown>;
let mintVoiceCopy: typeof import('../qwen-voice.js').mintVoiceCopy;
let readCopyRecord: typeof import('../../workspace/variant-base-rev.js').readCopyRecord;


const okAudio = () => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
  arrayBuffer: async () => new Uint8Array(24_000 * 2 * 0.3).buffer,
  json: async () => ({}),
});

/** The app, its temp workspace and the per-test reset. Call once at the top of each test file. */
function setupOwnVoiceApp() {
  beforeAll(async () => {
    process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
    workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-own-voice-'));
    audioDir = mkdtempSync(join(tmpdir(), 'audiobook-own-voice-audio-'));
    process.env.WORKSPACE_DIR = workspaceRoot;
    process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
    process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
    vi.stubGlobal('fetch', fetchMock);
    const { castDesignRouter } = await import('../cast-design.js');
    const { singleDesignRouter } = await import('../single-design.js');
    const { qwenVoiceRouter } = await import('../qwen-voice.js');
    const { voicesRouter } = await import('../voices.js');
    const { voicesAutoRouter } = await import('../voices-auto.js');
    const { voiceOverrideLinkedRouter } = await import('../voice-override-linked.js');
    const { castCopyVoiceRouter } = await import('../cast-copy-voice.js');
    const { castDeclineVoiceLinkRouter } = await import('../cast-decline-voice-link.js');
    const { castLinkPriorRouter } = await import('../cast-link-prior.js');
    const { castAddFromRosterRouter } = await import('../cast-add-from-roster.js');
    const { castAliasesRouter } = await import('../cast-aliases.js');
    const { voiceLibraryRouter } = await import('../voice-library.js');
    const { bookStateRouter } = await import('../book-state.js');
    const { revisionsRouter } = await import('../revisions.js');
    const { voiceStyleRouter } = await import('../voice-style.js');
    const { castMergeRouter } = await import('../cast-merge.js');
    const { castMergeSuggestionsRouter } = await import('../cast-merge-suggestions.js');
    ({ writeEntry } = await import('../../workspace/voice-library.js'));
    ({ mintVoiceCopy } = await import('../qwen-voice.js'));
    ({ readCopyRecord } = await import('../../workspace/variant-base-rev.js'));
    ({ makeBookId, qwenVoicePtPath } = await import('../../workspace/paths.js'));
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
      castAddFromRosterRouter,
      castAliasesRouter,
      bookStateRouter,
      revisionsRouter,
      voiceStyleRouter,
      castMergeRouter,
      castMergeSuggestionsRouter,
    ])
      app.use('/api/books', router);
    app.use('/api/voices', voicesAutoRouter, voicesRouter);
    app.use('/api/voice-library', voiceLibraryRouter);
  });


  beforeEach(() => {
    Object.assign(castFault, { from: '', inScans: false });
    Object.assign(stateHook, { book: '', from: '' });
    Object.assign(hide, { file: '', from: '', skip: 0, run: undefined, busy: false });
    rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(join(workspaceRoot, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okAudio());
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env.WORKSPACE_DIR;
    delete process.env.VOICE_SAMPLE_AUDIO_DIR;
    delete process.env.USER_SETTINGS_FILE;
  });
}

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
/* `series`: the answer to the question a confirmed character above her brings (#6391). */
const pick = (value: Row | null, series?: 'book') =>
  request(app)
    .put(sparrow())
    .send({ confirmLastVoice: true, override: value, scope: 'book', bookId: bookId('Book Two'), series });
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
        .send({ confirmLastVoice: true, override: { engine: 'kokoro', name: 'bm_george' }, scope: 'series', bookId: bookId(b) }),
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
        confirmLastVoice: true, override: { engine: 'qwen', name: KEY },
      }),
  },
  'second rebaseline': {
    run: (b) =>
      post(b, 'wren/voice-override-linked', { confirmLastVoice: true, override: { engine: 'qwen', name: KEY } }),
  },
};

/** PATHS['alias removed from the holder'] writes to the book named here. */
function setHolderBookNow(t: string) {
  holderBookNow = t;
}

const variant = (emotion: string) =>
  design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow', emotion });
const variantNames = (r: Row) => Object.keys(r.overrideTtsVoices?.qwen?.variants ?? {});

/* A row with a voice of its own that still renders from the file of the row it left. */
const ptOf = (r: Row) => readPt(`qwen-${r.voiceUuid}`);
const ownRows = [true, false].flatMap((linked) => [true, false].map((here) => ({ linked, here })));
const jsonDesign = (extra: Row = {}) =>
  design('wren-sparrow/design-voice', { sampleVoiceId: 'wren-sparrow', ...extra });
const sparrowRow = () => readRow('Book Two', 'wren-sparrow');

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

export {
  followHook,
  lockFault,
  statBarrier,
  statFault,
  castFault,
  entryFault,
  stateHook,
  renameFault,
  forkHook,
  AUTHOR,
  SERIES,
  QWEN_KEY,
  KEY,
  PATHS,
  LEGITIMATE,
  app,
  workspaceRoot,
  fetchMock,
  writeEntry,
  qwenVoicePtPath,
  mintVoiceCopy,
  readCopyRecord,
  setupOwnVoiceApp,
  setHolderBookNow,
  bookDir,
  bookId,
  readRows,
  readRow,
  readPt,
  writeBook,
  writePt,
  unanalysed,
  row,
  post,
  okAudio,
  designed,
  world,
  snap,
  sparrow,
  pick,
  design,
  libraryEntry,
  libSlot,
  variant,
  variantNames,
  ptOf,
  ownRows,
  jsonDesign,
  sparrowRow,
  voiceFiles,
  engineDown,
  engineUp,
  slotShapes,
  books,
  stateOf,
  noCast,
  hide,
  historyLooks,
  clearFault,
};
export type { Row };
