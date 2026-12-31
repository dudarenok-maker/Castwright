/* #6601 -- one broken book must not stop a series from being re-voiced. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* Lets one test hold a file open against its read, or its write. */
const readFault = vi.hoisted(() => ({ path: '' }));
const writeFault = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = ((path: unknown, ...rest: unknown[]) =>
    readFault.path && path === readFault.path
      ? Promise.reject(Object.assign(new Error(`EBUSY: resource busy, open '${String(path)}'`), { code: 'EBUSY', syscall: 'open', path: String(path) }))
      : (actual.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof actual.readFile;
  const writeFile = ((path: unknown, ...rest: unknown[]) =>
    writeFault.path && path === writeFault.path
      ? Promise.reject(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }))
      : (actual.writeFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof actual.writeFile;
  return { ...actual, default: { ...actual, readFile, writeFile }, readFile, writeFile };
});

/* Lets one test time out a lock acquisition. */
const lockFault = vi.hoisted(() => ({ key: '' }));
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return {
    ...actual,
    withKeyLock: ((key, fn, timeoutMs) =>
      lockFault.key && key === lockFault.key
        ? Promise.reject(new actual.LockAcquisitionTimeoutError(key, 1))
        : actual.withKeyLock(key, fn, timeoutMs)) as typeof actual.withKeyLock,
  };
});

const LOCK_SENTENCE =
  'Timed out waiting for another operation on this book to release its file lock — that is contention, not a problem with this book or with the change you asked for. Reload to see whether the change landed, and retry if it did not.';

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const BROKEN = '{ not json';

type Row = Record<string, any>;

let workspaceRoot: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let qwenVoicePtPath: (name: string) => string;

interface Place {
  author?: string;
  series?: string;
  /* The series folder, when it is not called what the series is. */
  folder?: string;
  standalone?: boolean;
  confirmed?: boolean;
}

const bookDir = (title: string, p: Place = {}) =>
  join(workspaceRoot, 'books', p.author ?? AUTHOR, p.folder ?? p.series ?? SERIES, title);
const stateFile = (title: string, p: Place = {}) => join(bookDir(title, p), '.audiobook', 'state.json');
const castFile = (title: string, p: Place = {}) => join(bookDir(title, p), '.audiobook', 'cast.json');
const bookId = (title: string, p: Place = {}) => makeBookId(p.author ?? AUTHOR, p.series ?? SERIES, title);

const wren = (extra: Row = {}): Row => ({
  id: 'wren',
  name: 'Wren',
  role: 'character',
  color: 'unset',
  ...extra,
});

function writeBook(title: string, p: Place = {}, rows: Row[] = [wren()]) {
  mkdirSync(join(bookDir(title, p), '.audiobook'), { recursive: true });
  writeFileSync(
    stateFile(title, p),
    JSON.stringify({
      bookId: bookId(title, p),
      manuscriptId: `m_${title}`,
      title,
      author: p.author ?? AUTHOR,
      series: p.series ?? SERIES,
      seriesPosition: null,
      isStandalone: p.standalone === true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: p.confirmed !== false,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir(title, p), 'manuscript.txt'), 'placeholder');
  writeFileSync(castFile(title, p), JSON.stringify({ characters: rows }));
}

function twoBooks(p: Place = {}) {
  writeBook('Book One', p);
  writeBook('Book Two', p);
}

const rows = (title: string, p: Place = {}): Row[] => JSON.parse(readFileSync(castFile(title, p), 'utf8')).characters;
const voiceOf = (title: string, p: Place = {}) => rows(title, p)[0].overrideTtsVoices?.qwen?.name;
const bytes = (title: string, p: Place = {}) =>
  [stateFile(title, p), castFile(title, p)].map((f) => readFileSync(f).toString('base64'));

const revoice = (title = 'Book One', p: Place = {}, name = 'wren-designed') =>
  request(app)
    .post(`/api/books/${bookId(title, p)}/cast/wren/voice-override-linked`)
    .send({ override: { engine: 'qwen', name } });

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-broken-book-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  const { voiceOverrideLinkedRouter } = await import('./voice-override-linked.js');
  const { seriesCastRouter } = await import('./series-cast.js');
  const { castAliasesRouter } = await import('./cast-aliases.js');
  ({ makeBookId, qwenVoicePtPath } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  for (const router of [voiceOverrideLinkedRouter, seriesCastRouter, castAliasesRouter])
    app.use('/api/books', router);
});

beforeEach(() => {
  readFault.path = '';
  lockFault.key = '';
  for (const dir of ['books', 'voices'])
    rmSync(join(workspaceRoot, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

function expectBothRevoiced(p: Place = {}) {
  expect(voiceOf('Book One', p)).toBe('wren-designed');
  expect(voiceOf('Book Two', p)).toBe('wren-designed');
}

const elsewhere: Array<[string, Place]> = [
  ['a book by another author', { author: 'Ilse Marrow', series: 'Salt Road' }],
  ['a book in another series of the author', { series: 'A Different Saga' }],
];

describe('a series voice write beside a broken book', () => {
  it.each(elsewhere)('passes over %s and names nobody', async (_what, p) => {
    twoBooks();
    writeBook('Elsewhere', p);
    writeFileSync(stateFile('Elsewhere', p), BROKEN);

    const res = await revoice();

    expect(res.status).toBe(200);
    expect(res.body.unreadableBooks).toEqual([]);
    expectBothRevoiced();
  });

  it('writes the readable books and names the one with a broken state.json', async () => {
    twoBooks();
    writeBook('Book Three');
    writeFileSync(stateFile('Book Three'), BROKEN);
    const before = bytes('Book Three');

    const res = await revoice();

    expect(res.status).toBe(207);
    expect(res.body.failed).toEqual([]);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expectBothRevoiced();
    expect(bytes('Book Three')).toEqual(before);
  });

  it('names a confirmed book of the series with a broken cast.json', async () => {
    twoBooks();
    writeBook('Book Three');
    writeFileSync(castFile('Book Three'), BROKEN);
    const before = bytes('Book Three');

    const res = await revoice();

    expect(res.status).toBe(207);
    expect(res.body.failed).toEqual([]);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expectBothRevoiced();
    expect(bytes('Book Three')).toEqual(before);
  });

  it.each<[string, string | null]>([
    ['is missing', null],
    ['holds null', 'null'],
    ['holds an empty object', '{}'],
  ])('names a confirmed book of the series whose cast.json %s', async (_what, content) => {
    twoBooks();
    writeBook('Book Three');
    /* What an analysis leaves too: the proof that this book had a cast. */
    writeFileSync(join(bookDir('Book Three'), '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: [{ id: 1 }] }));
    if (content === null) rmSync(castFile('Book Three'));
    else writeFileSync(castFile('Book Three'), content);

    const res = await revoice();

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expectBothRevoiced();
  });

  it.each<[string, string | null]>([
    ['holds null', 'null'],
    ['holds an empty object', '{}'],
    ['is missing beside its cast', null],
  ])('names a book in the series folder whose state.json %s', async (_what, content) => {
    twoBooks();
    writeBook('Book Three');
    if (content === null) rmSync(stateFile('Book Three'));
    else writeFileSync(stateFile('Book Three'), content);
    const cast = readFileSync(castFile('Book Three'), 'utf8');

    const res = await revoice();

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expectBothRevoiced();
    expect(readFileSync(castFile('Book Three'), 'utf8')).toBe(cast);
  });

  it('names nobody for a book folder with neither state nor cast yet', async () => {
    twoBooks();
    mkdirSync(join(bookDir('Arriving'), '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir('Arriving'), 'manuscript.txt'), 'placeholder');

    const res = await revoice();

    expect(res.status).toBe(200);
    expect(res.body.unreadableBooks).toEqual([]);
  });

  it('names nobody for an unconfirmed book with no cast', async () => {
    twoBooks();
    writeBook('Book Three', { confirmed: false });
    rmSync(castFile('Book Three'));

    const res = await revoice();

    expect(res.status).toBe(200);
    expect(res.body.unreadableBooks).toEqual([]);
  });

  it.each(elsewhere)('names nobody for a lost state.json of %s', async (_what, p) => {
    twoBooks();
    writeBook('Elsewhere', p);
    rmSync(stateFile('Elsewhere', p));

    const res = await revoice();

    expect(res.status).toBe(200);
    expect(res.body.unreadableBooks).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    [
      'the source cast.json is held open',
      () => {
        readFault.path = castFile('Book One');
      },
      'Files could not be read or written right now. Try again.',
    ],
    [
      "the source book's lock is not free in time",
      () => {
        lockFault.key = 'book-op:' + bookId('Book One');
      },
      LOCK_SENTENCE,
    ],
  ])('says why, without a path, when %s', async (_what, arm, sentence) => {
    twoBooks();
    const before = [bytes('Book One'), bytes('Book Two')];
    arm();

    const res = await revoice();

    expect(res.status).toBe(500);
    expect(res.body.error).toBe(sentence);
    expect(res.text).not.toContain('audiobook-broken-book-');
    expect([bytes('Book One'), bytes('Book Two')]).toEqual(before);
  });

  it('does not name an unconfirmed book with a broken cast.json', async () => {
    twoBooks();
    writeBook('Book Three', { confirmed: false });
    writeFileSync(castFile('Book Three'), BROKEN);

    const res = await revoice();

    expect(res.status).toBe(200);
    expect(res.body.unreadableBooks).toEqual([]);
  });

  it('knows the folder the series lies in when it has another name', async () => {
    const old: Place = { folder: 'The Old Name' };
    twoBooks(old);
    writeBook('Book Three', old);
    writeFileSync(stateFile('Book Three', old), BROKEN);

    const res = await revoice('Book One', old);

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expectBothRevoiced(old);
  });

  it('names a broken book in the folder the series name gives, away from the readable ones', async () => {
    const old: Place = { folder: 'The Old Name' };
    twoBooks(old);
    writeBook('Book Three');
    writeFileSync(stateFile('Book Three'), BROKEN);

    const res = await revoice('Book One', old);

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expectBothRevoiced(old);
  });

  it('names nobody when a standalone is re-voiced', async () => {
    const alone: Place = { series: 'Standalones', standalone: true };
    writeBook('Lone', alone);
    writeBook('Stranger', alone);
    writeFileSync(stateFile('Stranger', alone), BROKEN);

    const res = await revoice('Lone', alone);

    expect(res.status).toBe(200);
    expect(res.body.unreadableBooks).toEqual([]);
    expect(voiceOf('Lone', alone)).toBe('wren-designed');
  });

  it('names a book whose state.json is held open, and sends no path', async () => {
    twoBooks();
    writeBook('Book Three');
    readFault.path = stateFile('Book Three');

    const res = await revoice();

    expect(res.status).toBe(207);
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expect(res.text).not.toContain('EBUSY');
    expect(res.text).not.toContain('audiobook-broken-book-');
    expectBothRevoiced();
  });

  it("refuses, and changes nothing, when the source's own cast.json is broken", async () => {
    twoBooks();
    writeFileSync(castFile('Book One'), BROKEN);
    const before = [bytes('Book One'), bytes('Book Two')];

    const res = await revoice();

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      'The cast of "Book One" could not be read, so nothing was changed. Re-parse that book, or delete it if you have imported a full backup (.zip) of it, then try again.',
    );
    expect([bytes('Book One'), bytes('Book Two')]).toEqual(before);
  });

  it('names the broken book when the voice cannot be copied', async () => {
    const onShared = { voiceUuid: 'shared', overrideTtsVoices: { qwen: { name: 'qwen-shared' } } };
    writeBook('Book One', {}, [wren(onShared), { ...wren(onShared), id: 'bob', name: 'Bob', voiceId: 'bob' }]);
    writeBook('Book Two');
    writeBook('Book Three');
    writeFileSync(stateFile('Book Three'), BROKEN);
    mkdirSync(dirname(qwenVoicePtPath('qwen-shared')), { recursive: true });
    writeFileSync(qwenVoicePtPath('qwen-shared'), 'VOICE');
    /* A folder where a file of the voice should be: the copy fails. */
    mkdirSync(qwenVoicePtPath('qwen-shared').replace(/\.pt$/, '.json'));

    const res = await revoice('Book One', {}, 'qwen-shared');

    expect(res.status).toBe(207);
    expect(res.body.updated).toEqual([]);
    expect(res.body.failed[0].error).toContain('could not be copied');
    expect(res.body.unreadableBooks).toEqual(['Book Three']);
  });
});

describe('the other users of the series walk, beside a broken book', () => {
  const broken: Array<[string, Place]> = [...elsewhere, ['a book of the series', {}]];

  it.each(broken)('GET /series-cast answers with the readable books beside %s', async (_what, p) => {
    twoBooks();
    writeBook('Book Three', p);
    writeFileSync(stateFile('Book Three', p), BROKEN);

    const res = await request(app).get(`/api/books/${bookId('Book One')}/series-cast`);

    expect(res.status).toBe(200);
    expect(res.body.characters.map((c: Row) => c.sourceBookTitle)).toEqual(['Book Two']);
  });

  it('an alias edit goes through', async () => {
    writeBook('Book One', {}, [wren({ aliases: ['Wren Sparrow'] })]);
    writeBook('Book Two');
    writeBook('Book Three');
    writeFileSync(stateFile('Book Three'), BROKEN);

    const res = await request(app)
      .post(`/api/books/${bookId('Book One')}/cast/unlink-alias`)
      .send({ sourceCharacterId: 'wren', aliasName: 'Wren Sparrow' });

    expect(res.status).toBe(200);
    expect(rows('Book One')).toHaveLength(2);
  });
});

/* The run-start name heal is what carries a "Don't reuse" mark from one row to another. A voice
   it lands on must still read as a "Don't reuse" one when the book holding the mark cannot. */
describe('a "Don\'t reuse" mark the analysis heal carried, then its book breaks (#6601)', () => {
  const OWN = { voiceUuid: 'u_three', overrideTtsVoices: { qwen: { name: 'qwen-u_three' } } };

  async function heal(title: string) {
    const { materialisePriorAtRunStart } = await import('../workspace/analysis-cast-io.js');
    await materialisePriorAtRunStart({
      bookDir: bookDir(title),
      bookId: bookId(title),
      staleLinkKeys: new Set(),
      runOwnedIds: new Set(),
      ledger: {},
    });
  }

  /* Book Three's marked duplicate folds onto its voiced row, whose voice is a copy's (an
     unflagged stamp); Book Two follows that row. */
  async function healed() {
    const { recordSeparatedVoice, UNNAMED_OWN_STAMP } = await import('../workspace/separated-voices.js');
    writeBook('Book One');
    writeBook('Book Three', {}, [wren(OWN), wren({ id: 'wren-2', declinedVoiceFrom: [bookId('Book One')] })]);
    writeBook('Book Two', {}, [
      wren({ ...OWN, matchedFrom: { bookId: bookId('Book Three'), characterId: 'wren' } }),
    ]);
    await recordSeparatedVoice('u_three', UNNAMED_OWN_STAMP);
    await heal('Book Three');
    expect(rows('Book Three')).toHaveLength(1);
    expect(rows('Book Three')[0].declinedVoiceFrom).toEqual([bookId('Book One')]);
  }

  it.each([
    ['cast.json', castFile],
    ['state.json', stateFile],
  ] as const)('keeps the follower on its voice with a broken %s', async (_name, file) => {
    await healed();
    writeFileSync(file('Book Three'), BROKEN);

    const res = await revoice();

    expect(res.body.unreadableBooks).toEqual(['Book Three']);
    expect(voiceOf('Book One')).toBe('wren-designed');
    expect(voiceOf('Book Two')).toBe('qwen-u_three');
  });

  it('takes the first flag back when the second cannot be written', async () => {
    const { isDeclineSeparatedVoiceSync, recordSeparatedVoice, UNNAMED_OWN_STAMP } = await import(
      '../workspace/separated-voices.js'
    );
    const { separatedVoicePath } = await import('../workspace/paths.js');
    const pair = (id: string, name: string, voiceUuid: string): Row[] => [
      wren({ id, name, voiceUuid, overrideTtsVoices: { qwen: { name: `qwen-${voiceUuid}` } } }),
      wren({ id: `${id}-2`, name, declinedVoiceFrom: [bookId('Book One')] }),
    ];
    writeBook('Book Three', {}, [...pair('wren', 'Wren', 'u_first'), ...pair('cara', 'Cara', 'u_second')]);
    for (const uuid of ['u_first', 'u_second']) await recordSeparatedVoice(uuid, UNNAMED_OWN_STAMP);
    const flagged = () => ['u_first', 'u_second'].map((uuid) => isDeclineSeparatedVoiceSync(uuid, false));

    writeFault.path = separatedVoicePath('u_second');
    await expect(heal('Book Three')).rejects.toThrow('EBUSY');
    writeFault.path = '';
    expect(rows('Book Three')).toHaveLength(4);
    expect(flagged()).toEqual([false, false]);

    await heal('Book Three');
    expect(flagged()).toEqual([true, true]);
  });

  it('records nothing for an ordinary shared voice', async () => {
    const { isSeparatedVoice } = await import('../workspace/separated-voices.js');
    writeBook('Book Three', {}, [wren({ ...OWN, voiceUuid: 'u_plain' }), wren({ id: 'wren-2', declinedVoiceFrom: ['x'] })]);

    await heal('Book Three');

    expect(rows('Book Three')[0].declinedVoiceFrom).toEqual(['x']);
    expect(await isSeparatedVoice('u_plain')).toBe(false);
  });
});
