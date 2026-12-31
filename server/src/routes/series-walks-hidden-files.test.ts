/* #6715 -- the walks that collect the books of a series, and the two tests that keep another
   character's row off a voice, must not take a file that is hidden for a moment (OneDrive, an
   antivirus scan) for one that is not there. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* A wait no other timer uses, so that the recheck waits can be counted. */
const WAIT = vi.hoisted(() => {
  (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs = 7;
  return 7;
});

/* `file` (a path suffix) is missing for `looks` looks, counting only those made under `from`,
   when set. */
const hide = vi.hoisted(() => {
  const h = {
    file: '',
    from: '',
    looks: 0,
    now(path: unknown): boolean {
      if (!h.file || h.looks <= 0 || !String(path).endsWith(h.file)) return false;
      if (h.from) {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 40;
        const stack = new Error().stack!;
        Error.stackTraceLimit = limit;
        if (!stack.includes(h.from)) return false;
      }
      h.looks--;
      return true;
    },
  };
  return h;
});
const absent = () => Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) => !hide.now(path) && actual.existsSync(path);
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (hide.now(args[0])) throw absent();
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, existsSync, readFileSync }, existsSync, readFileSync };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (...args: Parameters<typeof actual.stat>) => {
    if (hide.now(args[0])) throw absent();
    return actual.stat(...args);
  };
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (hide.now(args[0])) throw absent();
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, default: { ...actual, stat, readFile }, stat, readFile };
});

/* The voice engine is a stub. */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return { ...actual, selectTtsProvider: vi.fn(() => ({ synthesize: vi.fn() })) };
});
vi.mock('../gpu/gpu-load.js', () => ({
  withGpuLoad: (fn: () => Promise<unknown>) => fn(),
  GpuBusyError: class GpuBusyError extends Error {},
}));
vi.mock('../gpu/sidecar-vram-sample.js', () => ({ maybeSampleSidecarEngine: async () => {} }));
vi.mock('../gpu/capacity-retry.js', () => ({
  withCapacityRetry: (doPost: (signal?: AbortSignal) => unknown, opts: { signal?: AbortSignal }) => doPost(opts.signal),
}));

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';

let app: Express;
let audioDir: string;
let paths: typeof import('../workspace/paths.js');
let groups: typeof import('../workspace/series-voice-group.js');
let walks: typeof import('../workspace/series-full-cast-scan.js');

beforeAll(async () => {
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  audioDir = fs.mkdtempSync(join(tmpdir(), 'castwright-series-walks-audio-'));
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  paths = await import('../workspace/paths.js');
  groups = await import('../workspace/series-voice-group.js');
  walks = await import('../workspace/series-full-cast-scan.js');
  const { qwenVoiceRouter } = await import('./qwen-voice.js');
  const { voicesRouter } = await import('./voices.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', qwenVoiceRouter);
  app.use('/api/voices', voicesRouter);
});

beforeEach(() => {
  for (const dir of [paths.BOOKS_ROOT, dirname(paths.qwenVoicePtPath('x')), dirname(paths.separatedVoicePath('x'))]) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  vi.stubGlobal('fetch', async (url: unknown, init?: { body?: string }) => {
    const id = (JSON.parse(init?.body ?? '{}') as { voiceId?: string }).voiceId;
    /* An evict names the staged voice too, and writes nothing. */
    if (id && !String(url).includes('evict')) voice(id);
    const bytes = new Uint8Array(24_000 * 2 * 0.3);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => bytes.buffer,
      json: async () => ({}),
    };
  });
});
afterEach(() => {
  Object.assign(hide, { file: '', from: '', looks: 0 });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => {
  fs.rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface Row {
  id: string;
  name?: string;
  voiceId?: string;
  voiceUuid?: string;
  matchedFrom?: { bookId: string; characterId: string };
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  [more: string]: unknown;
}

const row = (id: string, more: Partial<Row> = {}): Row => ({ id, name: 'Wren', ...more });

function book(
  title: string,
  characters: Row[] | null,
  opts: { confirmed?: boolean } = {},
) {
  const bookDir = join(paths.BOOKS_ROOT, AUTHOR, SERIES, title);
  const bookId = paths.makeBookId(AUTHOR, SERIES, title);
  fs.mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const state = {
    bookId,
    manuscriptId: `m_${bookId}`,
    title,
    author: AUTHOR,
    series: SERIES,
    seriesPosition: null,
    isStandalone: false,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: opts.confirmed ?? true,
    chapters: [],
    language: 'en',
    coverGradient: ['#000', '#fff'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const statePath = join(bookDir, '.audiobook', 'state.json');
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  const cast = paths.castJsonPath(bookDir);
  if (characters) {
    fs.writeFileSync(cast, JSON.stringify({ characters }));
    /* What an analysis leaves too: the proof that this book had a cast. */
    fs.writeFileSync(paths.manuscriptEditsJsonPath(bookDir), JSON.stringify({ sentences: [{ id: 1 }] }));
  }
  const end = (file: string) => join(title, '.audiobook', file);
  return {
    bookDir,
    bookId,
    statePath,
    cast,
    carryover: paths.castReuseCarryoverJsonPath(bookDir),
    history: join(bookDir, '.audiobook', 'cast-id-history.json'),
    /* The ends of the paths that name this book's files and no other's. */
    castFile: end('cast.json'),
    stateFile: end('state.json'),
    carryoverFile: end('cast-reuse-carryover.json'),
    historyFile: end('cast-id-history.json'),
    rows: (): Row[] => (JSON.parse(fs.readFileSync(cast, 'utf8')) as { characters: Row[] }).characters,
  };
}

function voice(key: string) {
  fs.mkdirSync(dirname(paths.qwenVoicePtPath(key)), { recursive: true });
  fs.writeFileSync(paths.qwenVoicePtPath(key), key);
  fs.writeFileSync(paths.qwenVoiceSidecarPath(key), JSON.stringify({ voiceId: key }));
}

const hideOnce = (file: string) => Object.assign(hide, { file, looks: 1 });
const fullScan = () => walks.scanSeriesFullCharacters(AUTHOR, SERIES);
const titles = (books: Array<{ bookTitle: string }>) => books.map((b) => b.bookTitle);
const ids = (records: Array<{ bookTitle: string; character: { id: string } }>) =>
  records.map((r) => `${r.bookTitle}/${r.character.id}`);

/* Item 4. */
describe('the full walk of a series (#6715)', () => {
  it('keeps the rows of a book whose cast is hidden for one look, in order', async () => {
    book('A', [row('a')]);
    const b = book('B', [row('b')]);
    book('C', [row('c')]);
    hideOnce(b.castFile);
    const scan = await fullScan();
    expect(hide.looks).toBe(0);
    expect(ids(scan.records)).toEqual(['A/a', 'B/b', 'C/c']);
    expect(scan.unreadable).toEqual([]);
  });

  it('names a damaged unconfirmed book whose cast is hidden for one look', async () => {
    const b = book('B', null, { confirmed: false });
    fs.writeFileSync(b.cast, '{ damaged');
    hideOnce(b.castFile);
    const scan = await fullScan();
    expect(hide.looks).toBe(0);
    expect(titles(scan.unconfirmed)).toEqual(['B']);
  });

  it('counts a book whose state.json is gone while its cast is hidden for one look', async () => {
    book('A', [row('a')]);
    const b = book('B', [row('b')]);
    fs.rmSync(b.statePath);
    hideOnce(b.castFile);
    const scan = await fullScan();
    expect(hide.looks).toBe(0);
    expect(titles(scan.unreadable)).toEqual(['B']);
  });

  /* state.json's recovering read looks twice itself, so one miss of it is two looks. */
  it('keeps a book whose state.json is hidden for one of its reads', async () => {
    const b = book('B', [row('b')]);
    Object.assign(hide, { file: b.stateFile, looks: 2 });
    const scan = await fullScan();
    expect(hide.looks).toBe(0);
    expect(ids(scan.records)).toEqual(['B/b']);
  });
});

/* Item 9. */
describe('the reuse carryover in the full walk (#6715)', () => {
  it('names an unconfirmed book whose damaged carryover is hidden for one look', async () => {
    const b = book('B', null, { confirmed: false });
    fs.writeFileSync(b.carryover, '{ damaged');
    hideOnce(b.carryoverFile);
    const scan = await fullScan();
    expect(hide.looks).toBe(0);
    expect(titles(scan.unconfirmed)).toEqual(['B']);
  });

  it('keeps the rows the carryover of a book with a damaged state.json holds', async () => {
    book('A', [row('a')]);
    const b = book('B', null);
    fs.writeFileSync(b.statePath, '{ damaged');
    fs.writeFileSync(b.carryover, JSON.stringify({ characters: [row('b')] }));
    hideOnce(b.carryoverFile);
    const scan = await fullScan();
    expect(hide.looks).toBe(0);
    expect(scan.unreadable[0].rows?.map((r) => r.id)).toEqual(['b']);
  });
});

/* Item 4, the strict walk. */
describe('the strict walk of a series (#6715)', () => {
  const strict = (from: string) => walks.scanSeriesBooksStrict(AUTHOR, SERIES, from);
  const read = (books: Awaited<ReturnType<typeof walks.scanSeriesBooksStrict>>) =>
    books.map((b) => `${b.state.title}/${b.characters.map((c) => c.id).join()}`);

  it('keeps the rows of a book whose cast is hidden for one look, in order', async () => {
    const a = book('A', [row('a')]);
    const b = book('B', [row('b')]);
    book('C', [row('c')]);
    hideOnce(b.castFile);
    expect(read(await strict(a.bookDir))).toEqual(['A/a', 'B/b', 'C/c']);
    expect(hide.looks).toBe(0);
  });

  it('keeps a book whose state.json is hidden for one of its reads', async () => {
    const a = book('A', [row('a')]);
    const b = book('B', [row('b')]);
    Object.assign(hide, { file: b.stateFile, looks: 2 });
    expect(read(await strict(a.bookDir))).toEqual(['A/a', 'B/b']);
    expect(hide.looks).toBe(0);
  });
});

/* Item 8. */
describe('the walk of the link chain (#6715)', () => {
  const chainFrom = (b: ReturnType<typeof book>) => {
    const rows = b.rows();
    return groups.sourceChain({ row: rows[0] as never, bookId: b.bookId, bookDir: b.bookDir, rows: rows as never });
  };
  function seed() {
    const one = book('One', [row('wren')]);
    const two = book('Two', [row('wren', { matchedFrom: { bookId: one.bookId, characterId: 'wren_old' } })]);
    fs.writeFileSync(one.history, JSON.stringify({ schema: 1, supersededBy: { wren_old: 'wren' } }));
    return { one, two };
  }

  it('keeps a linked book whose cast is hidden for one look', async () => {
    const { one, two } = seed();
    hideOnce(one.castFile);
    const chain = await chainFrom(two);
    expect(hide.looks).toBe(0);
    expect(chain.seriesBooks.map((b) => b.dir).sort()).toEqual([one.bookDir, two.bookDir].sort());
    expect(chain.top.book.bookId).toBe(one.bookId);
  });

  it('follows a retired id though the history is hidden for one look', async () => {
    const { one, two } = seed();
    hideOnce(one.historyFile);
    const chain = await chainFrom(two);
    expect(hide.looks).toBe(0);
    expect(chain.top.book.bookId).toBe(one.bookId);
  });
});

/* A library of 30 books of which 10 have no cast yet. */
describe('the waits of one walk (#6715)', () => {
  function library(confirmed: boolean) {
    const books = Array.from({ length: 30 }, (_, i) =>
      i % 3 === 0
        ? book(`Book ${100 + i}`, null, { confirmed })
        : book(`Book ${100 + i}`, [row(`r${i}`)]),
    );
    return books[1];
  }
  async function waits(walk: () => Promise<unknown>): Promise<number> {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await walk();
    const n = timers.mock.calls.filter((c) => c[1] === WAIT).length;
    timers.mockRestore();
    return n;
  }

  for (const confirmed of [false, true]) {
    it(`the full walk, the 10 ${confirmed ? 'confirmed' : 'unconfirmed'}`, async () => {
      library(confirmed);
      const n = await waits(fullScan);
      console.log(`WAITS full ${confirmed}=${n}`);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(2);
    });
  }

  it('the strict walk', async () => {
    const from = library(false);
    const n = await waits(() => walks.scanSeriesBooksStrict(AUTHOR, SERIES, from.bookDir));
    console.log(`WAITS strict=${n}`);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(2);
  });

  it('the walk of the link chain', async () => {
    const from = library(false);
    const rows = from.rows();
    const n = await waits(() =>
      groups.sourceChain({ row: rows[0] as never, bookId: from.bookId, bookDir: from.bookDir, rows: rows as never }),
    );
    console.log(`WAITS chain=${n}`);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(2);
  });
});

/* Items 6 and 7. Book One holds `other`, on the same link id as the row of Book Two. */
describe('the origin’s own cast, hidden for one look (#6715)', () => {
  function seed(other: (two: string) => Row) {
    const twoId = paths.makeBookId(AUTHOR, SERIES, 'Two');
    const one = book('One', [other(twoId)]);
    const two = book('Two', [row('wren', { voiceId: 'v_wren' })]);
    return { one, two };
  }

  it('a stranger stays a stranger', async () => {
    const { one, two } = seed(() => row('marlow', { name: 'Marlow', voiceId: 'v_wren' }));
    hideOnce(two.castFile);
    const stranger = await groups.strangerToOrigin({ bookDir: two.bookDir, characterId: 'wren' });
    expect(hide.looks).toBe(0);
    expect(stranger(one.rows()[0], one.bookDir)).toBe(true);
  });

  it('a row marked "Not the same character" stays apart', async () => {
    const { one, two } = seed((twoId) =>
      row('wren', { voiceId: 'v_wren', notLinkedTo: [{ bookId: twoId, characterId: 'wren' }] }),
    );
    hideOnce(two.castFile);
    const apart = await groups.apartFromOrigin({ bookDir: two.bookDir, characterId: 'wren' });
    expect(hide.looks).toBe(0);
    expect(apart(one.rows()[0], one.bookDir)).toBe(true);
  });
});

/* Items 6 and 7, through a series design of Book Two's row. */
describe('the origin’s own cast, hidden for the whole request (#6715)', () => {
  const designed = {
    voiceId: 'v_wren',
    role: 'supporting',
    color: 'sky',
    voiceStyle: 'a bright voice',
    evidence: [{ quote: '"Hello there."' }],
    gender: 'female',
    ageRange: 'adult',
    overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } },
  };
  const cases = [
    {
      from: 'strangerToOrigin',
      other: () => row('marlow', { ...designed, name: 'Marlow' }),
    },
    {
      from: 'apartFromOrigin',
      other: (twoId: string) =>
        row('wren', { ...designed, notLinkedTo: [{ bookId: twoId, characterId: 'wren' }] }),
    },
  ];
  const voiceFiles = () => fs.readdirSync(dirname(paths.qwenVoicePtPath('x'))).sort();

  for (const { from, other } of cases) {
    it(`${from}: the other row is unchanged and the request can be tried again`, async () => {
      const twoId = paths.makeBookId(AUTHOR, SERIES, 'Two');
      const one = book('One', [other(twoId)]);
      const two = book('Two', [row('wren', designed)]);
      voice('qwen-v_wren');
      const before = one.rows();
      const files = voiceFiles();
      Object.assign(hide, { file: two.castFile, from, looks: Infinity });
      const res = await request(app)
        .post(`/api/books/${two.bookId}/cast/wren/design-voice`)
        .send({ sampleVoiceId: 'v_wren', modelKey: 'qwen3-tts-0.6b' });
      expect(one.rows()).toEqual(before);
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.error).toContain('try again');
      expect(voiceFiles()).toEqual(files);
    });
  }
});

/* The series save of a voice (PUT /override) starts at the open book's row. With that row unread
   nothing would be apart, and a row marked "Not the same character" would take the voice. */
describe('the row a voice save starts at, hidden (#6735)', () => {
  function seed() {
    const twoId = paths.makeBookId(AUTHOR, SERIES, 'Two');
    const kept = { kokoro: { name: 'bm_george' } };
    const one = book('One', [
      row('wren', {
        voiceId: 'v_wren',
        notLinkedTo: [{ bookId: twoId, characterId: 'wren' }],
        overrideTtsVoices: kept,
      }),
    ]);
    const two = book('Two', [row('wren', { voiceId: 'v_wren' })]);
    const save = () =>
      request(app)
        .put('/api/voices/v_wren/override')
        .send({ override: { engine: 'kokoro', name: 'af_heart' }, scope: 'series', bookId: two.bookId, characterId: 'wren' });
    return { one, two, save, kept };
  }

  it('for one look: the other row keeps her voice', async () => {
    const { one, two, save, kept } = seed();
    Object.assign(hide, { file: two.castFile, from: 'overrideOrigin', looks: 1 });
    const res = await save();
    expect(hide.looks).toBe(0);
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    expect(one.rows()[0].overrideTtsVoices).toEqual(kept);
  });

  it('at both looks: refused, and nothing is written', async () => {
    const { one, two, save } = seed();
    const before = [one.rows(), two.rows()];
    Object.assign(hide, { file: two.castFile, from: 'overrideOrigin', looks: 2 });
    const res = await save();
    expect(hide.looks).toBe(0);
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toContain('try again');
    expect([one.rows(), two.rows()]).toEqual(before);
  });

  it('a book waiting for its analysis, with no cast, is not refused', async () => {
    const { one, two, save, kept } = seed();
    fs.rmSync(two.cast);
    const state = JSON.parse(fs.readFileSync(two.statePath, 'utf8'));
    fs.writeFileSync(two.statePath, JSON.stringify({ ...state, castConfirmed: false }));
    const res = await save();
    expect(res.status, JSON.stringify(res.body)).toBe(404); // as before: no row of it to write
    expect(one.rows()[0].overrideTtsVoices).toEqual(kept);
  });
});
