/* #6715 -- a series re-voicing must not take a voice record or a linked book that is hidden for a
   moment (OneDrive, an antivirus scan) for one that is not there. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* A wait no other timer uses, so that the recheck waits can be counted. */
const WAIT = vi.hoisted(() => {
  (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs = 7;
  return 7;
});

/* `file` (a path suffix) is missing for `looks` looks, counting only those made under `from` and
   not under `notFrom`, when set. */
const hide = vi.hoisted(() => {
  const h = {
    file: '',
    from: '',
    notFrom: '',
    looks: 0,
    now(path: unknown): boolean {
      if (!h.file || h.looks <= 0 || !String(path).endsWith(h.file)) return false;
      if (h.from || h.notFrom) {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 40;
        const stack = new Error().stack!;
        Error.stackTraceLimit = limit;
        if ((h.from && !stack.includes(h.from)) || (h.notFrom && stack.includes(h.notFrom))) return false;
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

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';

let app: Express;
let paths: typeof import('../workspace/paths.js');
let records: typeof import('../workspace/separated-voices.js');
let groups: typeof import('../workspace/series-voice-group.js');
let castIo: typeof import('../workspace/analysis-cast-io.js');
let copies: typeof import('../tts/resolve-voice-for-copy.js');

beforeAll(async () => {
  paths = await import('../workspace/paths.js');
  records = await import('../workspace/separated-voices.js');
  groups = await import('../workspace/series-voice-group.js');
  castIo = await import('../workspace/analysis-cast-io.js');
  copies = await import('../tts/resolve-voice-for-copy.js');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', voiceOverrideLinkedRouter);
});

beforeEach(() => {
  for (const dir of [paths.BOOKS_ROOT, dirname(paths.qwenVoicePtPath('x')), dirname(paths.separatedVoicePath('x'))]) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
afterEach(() => {
  Object.assign(hide, { file: '', from: '', notFrom: '', looks: 0 });
  vi.restoreAllMocks();
});

interface Row {
  id: string;
  name?: string;
  voiceId?: string;
  voiceUuid?: string;
  declinedVoiceFrom?: string[];
  matchedFrom?: { bookId: string; characterId: string };
  overrideTtsVoices?: { qwen?: { name: string } };
}

const row = (id: string, more: Partial<Row> = {}): Row => ({ id, name: 'Wren', ...more });
const slot = (key: string) => ({ overrideTtsVoices: { qwen: { name: key } } });

function book(title: string, characters: Row[], series = SERIES) {
  const bookDir = join(paths.BOOKS_ROOT, AUTHOR, series, title);
  const bookId = paths.makeBookId(AUTHOR, series, title);
  fs.mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const state = {
    bookId,
    manuscriptId: `m_${bookId}`,
    title,
    author: AUTHOR,
    series,
    seriesPosition: null,
    isStandalone: false,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: true,
    chapters: [],
    coverGradient: ['#000', '#fff'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(join(bookDir, '.audiobook', 'state.json'), JSON.stringify(state));
  fs.writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  const cast = paths.castJsonPath(bookDir);
  fs.writeFileSync(cast, JSON.stringify({ characters }));
  /* What an analysis leaves too: the proof that this book had a cast. */
  fs.writeFileSync(paths.manuscriptEditsJsonPath(bookDir), JSON.stringify({ sentences: [{ id: 1 }] }));
  return {
    bookDir,
    bookId,
    /* The end of the path that names this book's cast and no other's. */
    castFile: join(title, '.audiobook', 'cast.json'),
    rows: (): Row[] => (JSON.parse(fs.readFileSync(cast, 'utf8')) as { characters: Row[] }).characters,
  };
}

function voice(key: string, json: object = {}) {
  fs.mkdirSync(dirname(paths.qwenVoicePtPath(key)), { recursive: true });
  fs.writeFileSync(paths.qwenVoicePtPath(key), key);
  fs.writeFileSync(paths.qwenVoiceSidecarPath(key), JSON.stringify({ voiceId: key, ...json }));
}

const revoice = (bookId: string, override: { engine: string; name: string }) =>
  request(app).post(`/api/books/${bookId}/cast/wren/voice-override-linked`).send({ override });

/* 1 -- the row was moved from `qwen-old` onto its own copy; the window still asks for the old key. */
describe('the record of where a row’s voice was copied from (#6715)', () => {
  function seed() {
    voice('qwen-old');
    voice('qwen-moved', { copiedFrom: ['qwen-old'] });
    return book('One', [row('wren', { voiceUuid: 'moved', ...slot('qwen-moved') })]);
  }
  const askForOld = (bookId: string) => revoice(bookId, { engine: 'qwen', name: 'qwen-old' });

  it('hidden for one look: the row stays on the key it was moved to', async () => {
    const one = seed();
    Object.assign(hide, { file: 'qwen-moved.json', from: 'readCopiedFrom', looks: 1 });
    const res = await askForOld(one.bookId);
    expect(res.status).toBe(200);
    expect(hide.looks).toBe(0);
    expect(one.rows()[0].overrideTtsVoices?.qwen?.name).toBe('qwen-moved');
  });

  it('hidden for the whole request: refused, and nothing is written', async () => {
    const one = seed();
    const before = one.rows();
    Object.assign(hide, { file: 'qwen-moved.json', looks: Infinity });
    const res = await askForOld(one.bookId);
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed[0].error).toContain('cannot be used');
    expect(one.rows()).toEqual(before);
  });
});

/* 2 */
describe('the flag on a carried "Don\'t reuse" mark (#6715)', () => {
  it('is set though the record is hidden for one look', async () => {
    await records.recordSeparatedVoice('own', { bookId: 'b', editEpoch: 'e' });
    Object.assign(hide, { file: paths.separatedVoicePath('own'), looks: 1 });
    await castIo.flagCarriedDeclines(
      [{ id: 'wren', voiceUuid: 'own' }] as never,
      [{ id: 'wren', voiceUuid: 'own', declinedVoiceFrom: ['other'] }] as never,
      [],
    );
    expect(hide.looks).toBe(0);
    expect(records.isDeclineSeparatedVoiceSync('own', false)).toBe(true);
  });
});

/* 3 */
describe('a "Don\'t reuse" record in the series group (#6715)', () => {
  async function seed() {
    await records.recordSeparatedVoice('declined');
    const one = book('One', [row('wren', { voiceUuid: 'mine' })]);
    const two = book('Two', [row('wren', { voiceUuid: 'declined' })]);
    return { one, two };
  }
  const hidden = () => Object.assign(hide, { file: paths.separatedVoicePath('declined'), looks: 1 });

  it('a write keeps the row apart though the record is hidden for one look', async () => {
    const { one, two } = await seed();
    hidden();
    const apart = await groups.apartFromOrigin({ bookDir: one.bookDir, characterId: 'wren' });
    expect(apart(two.rows()[0] as never, two.bookDir)).toBe(true);
    expect(hide.looks).toBe(0);
  });

  it('a write keeps the row apart though the record is hidden after the first look', async () => {
    const { one, two } = await seed();
    const apart = await groups.apartFromOrigin({ bookDir: one.bookDir, characterId: 'wren' });
    hidden();
    expect(apart(two.rows()[0] as never, two.bookDir)).toBe(true);
    expect(hide.looks).toBe(0);
  });

  it('a write keeps the row apart though the record is hidden at the first look and at the write', async () => {
    const { one, two } = await seed();
    hidden();
    const apart = await groups.apartFromOrigin({ bookDir: one.bookDir, characterId: 'wren' });
    hidden();
    expect(apart(two.rows()[0] as never, two.bookDir)).toBe(true);
  });

  it('Assign sees the row as kept apart though the record is hidden for one look', async () => {
    const { one, two } = await seed();
    const books = [one, two].map((b) => ({ dir: b.bookDir, bookId: b.bookId, rows: b.rows() as never[] }));
    hidden();
    const person = await groups.assignGroup(books, one.bookDir, 'wren', () => [] as never);
    expect(person.keepsItselfApart(books[1].rows[0])).toBe(true);
    expect(hide.looks).toBe(0);
  });

  it('the copy a re-voicing makes stays a "Don\'t reuse" voice', async () => {
    voice('qwen-shared');
    await records.recordSeparatedVoice('shared');
    const one = book('One', [row('wren', { voiceUuid: 'shared', declinedVoiceFrom: ['gone'], ...slot('qwen-shared') })]);
    book('Elsewhere', [row('other', { name: 'Marlow', voiceUuid: 'shared', ...slot('qwen-shared') })], 'Another Saga');
    Object.assign(hide, { file: paths.separatedVoicePath('shared'), from: 'Decline', looks: 1 });
    const res = await revoice(one.bookId, { engine: 'qwen', name: 'qwen-shared' });
    expect(res.status).toBe(200);
    expect(hide.looks).toBe(0);
    const copy = one.rows()[0].voiceUuid!;
    expect(copy).not.toBe('shared');
    expect(fs.existsSync(paths.separatedVoicePath(copy))).toBe(true);
    expect(records.isDeclineSeparatedVoiceSync(copy, false)).toBe(true);
  });

  it('20 rows with no records make at most two waits, not one per row', async () => {
    voice('qwen-mine');
    const one = book('One', [row('wren', { voiceUuid: 'mine', ...slot('qwen-mine') })]);
    const two = book(
      'Two',
      Array.from({ length: 20 }, (_, i) => row(`wren-${i}`, { voiceUuid: `u${i}` })),
    );
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const res = await revoice(one.bookId, { engine: 'qwen', name: 'qwen-mine' });
    const waits = timers.mock.calls.filter((c) => c[1] === WAIT).length;
    expect(res.status).toBe(200);
    expect(two.rows().every((r) => r.voiceUuid === 'mine')).toBe(true);
    expect(waits).toBeGreaterThanOrEqual(1);
    expect(waits).toBeLessThanOrEqual(2);
  });
});

/* 5 */
describe('a mood left behind by a voice whose base file is gone (#6715)', () => {
  it('is still seen when hidden for one look, and nothing is written', async () => {
    voice('qwen-gone__angry');
    const one = book('One', [row('wren', { voiceUuid: 'gone', ...slot('qwen-gone') })]);
    book('Elsewhere', [row('other', { name: 'Marlow', voiceUuid: 'gone', ...slot('qwen-gone') })], 'Another Saga');
    const before = one.rows();
    Object.assign(hide, { file: 'qwen-gone__angry.pt', from: 'voiceToLeaveWith', notFrom: 'mintVoiceCopy', looks: 1 });
    const res = await revoice(one.bookId, { engine: 'coqui', name: 'Claribel Dervla' });
    expect(hide.looks).toBe(0);
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(one.rows()).toEqual(before);
  });
});

/* The lender: a confirmed book of another series. */
function lender() {
  voice('qwen-lent');
  return book('Lender', [row('lwren', { voiceUuid: 'lent', ...slot('qwen-lent') })], 'Another Saga');
}

/* 10 -- the source asks for a voice whose file is gone; a row of Book Two has one through its link. */
describe('a row with a voice through its link, asked onto a gone file (#6715)', () => {
  function seed() {
    const from = lender();
    const one = book('One', [row('wren', { voiceUuid: 'dead', ...slot('qwen-dead') })]);
    const two = book('Two', [row('wren', { matchedFrom: { bookId: from.bookId, characterId: 'lwren' } })]);
    return { from, one, two };
  }

  async function refused(seeded: ReturnType<typeof seed>) {
    const before = [seeded.one.rows(), seeded.two.rows()];
    const res = await revoice(seeded.one.bookId, { engine: 'qwen', name: 'qwen-dead' });
    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect([seeded.one.rows(), seeded.two.rows()]).toEqual(before);
  }

  it('is refused with the lender’s cast hidden for the render’s one look', async () => {
    const seeded = seed();
    Object.assign(hide, { file: seeded.from.castFile, from: 'hydrate-reused-voice-workspace', looks: 1 });
    await refused(seeded);
    expect(hide.looks).toBe(0);
  });

  it('is refused with the lender’s confirmed cast hidden for the whole request', async () => {
    const seeded = seed();
    Object.assign(hide, { file: seeded.from.castFile, looks: Infinity });
    await refused(seeded);
  });
});

describe('the linked book a voice is copied from (#6715)', () => {
  it('is found though its state.json is hidden for one lookup', async () => {
    const from = lender();
    /* One lookup reads the file twice with no wait between, so both are one short hide. */
    Object.assign(hide, { file: join('Lender', '.audiobook', 'state.json'), looks: 2 });
    const copy = await copies.resolveVoiceForCopy({ id: 'wren', matchedFrom: { bookId: from.bookId, characterId: 'lwren' } });
    expect(hide.looks).toBe(0);
    expect(copy.kind).toBe('voice');
  });
});

/* 11 */
describe('a linked row’s own ids in a write that names no Qwen voice (#6715)', () => {
  it.each([0, 1])('are kept with the lender’s cast hidden for %i looks', async (looks) => {
    const from = lender();
    const matchedFrom = { bookId: from.bookId, characterId: 'lwren' };
    const one = book('One', [row('wren', { matchedFrom })]);
    Object.assign(hide, { file: from.castFile, from: 'hydrate-reused-voice-workspace', looks });
    const res = await revoice(one.bookId, { engine: 'coqui', name: 'Claribel Dervla' });
    expect(res.status).toBe(200);
    expect(hide.looks).toBe(0);
    expect(one.rows()[0].matchedFrom).toEqual({ ...matchedFrom, byHand: true }); // its first mark
    expect(one.rows()[0].voiceId).toBeUndefined();
  });
});
