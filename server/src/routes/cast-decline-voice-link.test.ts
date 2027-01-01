/* #3992 — POST /api/books/:bookId/cast/:characterId/decline-voice-link, the
   only writer of the `declinedVoiceFrom` ("Don't reuse") marker. Since the
   decline-time redesign it also establishes the invariant every design relies
   on: after it succeeds the row is on its own voice that no other book's row
   holds, other than its followers (the whole chain that links down to it),
   which move with it. Real cast.json
   files and real voice files; the manual re-link (cast/link-prior) that clears
   the marker again is covered at the end. Same lazy-import pattern as
   cast-not-linked-to.test.ts so WORKSPACE_DIR is set before paths.ts binds. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* Runs once, just before the separation takes its book-ops: lets a test change a
   book between the lock-free plan and the locked step. */
const beforeLocks = vi.hoisted(() => ({ fn: null as (() => void) | null }));
/* Fails any fs write whose path contains this text (an EBUSY from a scanner). */
const failWriteIn = vi.hoisted(() => ({ text: null as string | null }));
/* Fails the copy of a source whose name ends with this (an EBUSY, not an ENOENT). */
const failCopyOf = vi.hoisted(() => ({ suffix: null as string | null }));
/* Pins the next minted uuid, to land a copy on a destination that already exists. */
const forcedNanoid = vi.hoisted(() => ({ value: null as string | null }));

vi.mock('nanoid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('nanoid')>();
  return { ...actual, nanoid: (...a: Parameters<typeof actual.nanoid>) => forcedNanoid.value ?? actual.nanoid(...a) };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const ebusy = (syscall: string, path: string) =>
    Object.assign(new Error(`EBUSY: resource busy or locked, ${syscall} '${path}'`), { code: 'EBUSY', syscall, path });
  const copyFile = async (src: unknown, dest: unknown, mode?: number) => {
    if (failCopyOf.suffix && String(src).endsWith(failCopyOf.suffix)) throw ebusy('copyfile', String(src));
    return actual.copyFile(src as string, dest as string, mode);
  };
  const writeFile = async (path: unknown, ...rest: unknown[]) => {
    if (failWriteIn.text && String(path).includes(failWriteIn.text)) throw ebusy('open', String(path));
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(path, ...rest);
  };
  return { ...actual, default: { ...actual, copyFile, writeFile }, copyFile, writeFile };
});
vi.mock('../workspace/book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-op-lock.js')>();
  const withBookOps: typeof actual.withBookOps = (ids, fn, opts) => {
    if (beforeLocks.fn) {
      const run = beforeLocks.fn;
      beforeLocks.fn = null;
      run();
    }
    return actual.withBookOps(ids, fn, opts);
  };
  return { ...actual, withBookOps };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const TITLES = ['Book One', 'Book Two', 'Book Three', 'Book Four'] as const;
type Title = (typeof TITLES)[number];

let root: string;
let app: Express;
const ids = {} as Record<Title, string>;
let oneId: string;
let twoId: string;

const dirOf = (title: string) => join(root, 'books', AUTHOR, SERIES, title);
const castFile = (title: string) => join(dirOf(title), '.audiobook', 'cast.json');
const readRows = (title: string): Array<Record<string, any>> =>
  JSON.parse(readFileSync(castFile(title), 'utf8')).characters;
const qwenDir = () => join(root, 'voices', 'qwen');
const voiceFile = (name: string) => join(qwenDir(), name);
const voiceFiles = () => readdirSync(qwenDir()).sort();

function writeBook(title: string, id: string, characters: object[]) {
  const dir = dirOf(title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_${id}`,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
}
const book = (t: Title, characters: object[]) => writeBook(t, ids[t], characters);

const wren = (extra: Record<string, unknown> = {}) => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  ...extra,
});
const linkTo = (t: Title) => ({ matchedFrom: { bookId: ids[t], characterId: 'wren', bookTitle: t, confidence: 1 } });
const slot = (u: string, variants: string[] = []) => ({
  overrideTtsVoices: {
    qwen: {
      name: `qwen-${u}`,
      ...(variants.length ? { variants: Object.fromEntries(variants.map((e) => [e, { name: `qwen-${u}__${e}` }])) } : {}),
    },
  },
});

/* Book One's designed voice family, and a check that every file of it is byte-identical. */
const FAMILY: Record<string, Buffer> = {
  'qwen-u_shared.pt': Buffer.from('ONE-PT'),
  'qwen-u_shared.json': Buffer.from('{"instruct":"book one"}'),
  'qwen-u_shared__1.7b.pt': Buffer.from('ONE-1.7B'),
  'qwen-u_shared__master.wav': Buffer.from('ONE-MASTER'),
  'qwen-u_shared__angry.pt': Buffer.from('ONE-ANGRY'),
};
const writeFamily = () => {
  for (const [n, b] of Object.entries(FAMILY)) writeFileSync(voiceFile(n), b);
};
const familyIntact = () => {
  for (const [n, b] of Object.entries(FAMILY)) expect(readFileSync(voiceFile(n)).equals(b), n).toBe(true);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-decline-voice-link-'));
  process.env.WORKSPACE_DIR = root;
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  const { castLinkPriorRouter } = await import('./cast-link-prior.js');
  const { makeBookId } = await import('../workspace/paths.js');
  for (const t of TITLES) ids[t] = makeBookId(AUTHOR, SERIES, t);
  oneId = ids['Book One'];
  twoId = ids['Book Two'];
  app = express();
  app.use(express.json());
  app.use('/api/books', castDeclineVoiceLinkRouter);
  app.use('/api/books', castLinkPriorRouter);
});

beforeEach(() => {
  beforeLocks.fn = null;
  failWriteIn.text = null;
  failCopyOf.suffix = null;
  forcedNanoid.value = null;
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(root, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(qwenDir(), { recursive: true });
  writeBook('Book One', oneId, [wren({ voiceUuid: 'u_one' })]);
  writeBook('Book Two', twoId, [wren({ voiceUuid: 'u_two' }), { id: 'other', name: 'Other', role: 'supporting', color: 'sky' }]);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

const decline = (bookId: string, characterId: string, body: object) =>
  request(app).post(`/api/books/${bookId}/cast/${characterId}/decline-voice-link`).send(body);

/* The shared shape: Book Two linked to Book One, both on u_shared, One designed. */
function seedShared(twoExtra: Record<string, unknown> = {}) {
  book('Book One', [wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) })]);
  book('Book Two', [wren({ voiceUuid: 'u_shared', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_shared', ['angry']), ...twoExtra })]);
  writeFamily();
}

describe('the marker', () => {
  it('records the declined book on the row, and only that row', async () => {
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ declinedVoiceFrom: [oneId], declinedVoiceUuids: [], voiceUuid: 'u_two', separated: false, movedCharacterIds: [], castVoices: expect.any(Array) });
    const rows = readRows('Book Two');
    expect(rows[0].declinedVoiceFrom).toEqual([oneId]);
    expect(rows[1].declinedVoiceFrom).toBeUndefined();
    expect(readRows('Book One')[0].declinedVoiceFrom).toBeUndefined();
  });

  it('clears matchedFrom on disk in the same write, mirroring the reducer', async () => {
    const mf = { bookId: oneId, characterId: 'wren', bookTitle: 'Book One', confidence: 0.9 };
    writeBook('Book Two', twoId, [wren({ voiceUuid: 'u_two', voiceState: 'reused', matchedFrom: mf })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const row = readRows('Book Two')[0];
    expect('matchedFrom' in row).toBe(false);
    expect(row.voiceState).toBe('generated');
    expect(row.declinedVoiceFrom).toEqual([oneId]);
  });

  it('keeps a locked or tuned voiceState when it clears the link', async () => {
    const mf = { bookId: oneId, characterId: 'wren', bookTitle: 'Book One', confidence: 0.9 };
    writeBook('Book Two', twoId, [wren({ voiceUuid: 'u_two', voiceState: 'tuned', matchedFrom: mf })]);
    await decline(twoId, 'wren', { fromBookId: oneId });
    const row = readRows('Book Two')[0];
    expect('matchedFrom' in row).toBe(false);
    expect(row.voiceState).toBe('tuned');
  });

  it('leaves a link to a DIFFERENT book alone (the disk moved on since the client read it)', async () => {
    const mf = { bookId: 'another-book', characterId: 'wren', bookTitle: 'Other', confidence: 0.9 };
    writeBook('Book Two', twoId, [wren({ voiceUuid: 'u_two', voiceState: 'reused', matchedFrom: mf })]);
    await decline(twoId, 'wren', { fromBookId: oneId });
    const row = readRows('Book Two')[0];
    expect(row.matchedFrom).toEqual(mf);
    expect(row.declinedVoiceFrom).toEqual([oneId]);
  });

  it('is idempotent, accumulates distinct books, and a repeat does not rewrite the file', async () => {
    await decline(twoId, 'wren', { fromBookId: oneId });
    const before = readFileSync(castFile('Book Two'), 'utf8');
    await decline(twoId, 'wren', { fromBookId: oneId });
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(before);
    const res = await decline(twoId, 'wren', { fromBookId: 'a-deleted-book' });
    expect(res.body.declinedVoiceFrom).toEqual([oneId, 'a-deleted-book']);
  });

  it('keeps every other field of the cast file', async () => {
    writeBook('Book Two', twoId, [wren({ voiceUuid: 'u_x', voiceState: 'generated', aliases: ['W'] })]);
    await decline(twoId, 'wren', { fromBookId: oneId });
    expect(readRows('Book Two')[0]).toMatchObject({ voiceUuid: 'u_x', voiceState: 'generated', aliases: ['W'] });
  });
});

describe('the separation: after a decline the row is on a voice no other book holds', () => {
  it('a voice the earlier book holds: a fresh uuid, the voice copied with its emotions, Book One byte-identical', async () => {
    seedShared();
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    const two = readRows('Book Two')[0];
    const fresh = two.voiceUuid as string;
    expect(fresh).not.toBe('u_shared');
    expect(res.body).toEqual({ declinedVoiceFrom: [oneId], declinedVoiceUuids: ['u_shared'], voiceUuid: fresh, separated: true, movedCharacterIds: [], castVoices: expect.any(Array) });
    expect(two.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `qwen-${fresh}__angry` } }); // #6867
    for (const base of ['.pt', '.json', '__1.7b.pt', '__master.wav', '__angry.pt']) {
      expect(readFileSync(voiceFile(`qwen-${fresh}${base}`)).equals(FAMILY[`qwen-u_shared${base}`])).toBe(true);
    }
    familyIntact();
    expect(readRows('Book One')[0]).toEqual(wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) }));
  });

  it('a row whose voice nobody designed yet just gets a fresh uuid: nothing to copy', async () => {
    book('Book One', [wren({ voiceUuid: 'u_shared' })]);
    book('Book Two', [wren({ voiceUuid: 'u_shared', ...linkTo('Book One') })]);
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).not.toBe('u_shared');
    expect(voiceFiles()).toEqual([]);
    expect(readRows('Book One')[0].voiceUuid).toBe('u_shared');
  });

  it('a row with no uuid always gets one (a series mint would move the earlier legacy key), copying the legacy family', async () => {
    book('Book One', [wren({ overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } } })]);
    book('Book Two', [wren({ ...linkTo('Book One'), overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } } })]);
    writeFileSync(voiceFile('qwen-v_wren.pt'), Buffer.from('LEGACY-PT'));
    writeFileSync(voiceFile('qwen-v_wren.json'), Buffer.from('LEGACY-JSON'));
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    const fresh = readRows('Book Two')[0].voiceUuid as string;
    expect(fresh).toBeTruthy();
    expect(res.body.declinedVoiceUuids).toEqual([]); // it held no uuid to name
    expect(readFileSync(voiceFile(`qwen-${fresh}.pt`)).toString()).toBe('LEGACY-PT');
    expect(readRows('Book One')[0].voiceUuid).toBeUndefined(); // the earlier book keeps its legacy key
    expect(readFileSync(voiceFile('qwen-v_wren.pt')).toString()).toBe('LEGACY-PT');
    // ...and a legacy row nobody shares a key with gets one too (the "no voice yet" shape)
    writeBook('Book Two', twoId, [wren()]);
    expect((await decline(twoId, 'wren', { fromBookId: 'a-deleted-book' })).body.voiceUuid).toBeTruthy();
  });

  it('the whole chain moves with it and keeps its variants (Three links Two, Four links Three); a stranger stays', async () => {
    seedShared();
    book('Book Three', [
      wren({ voiceUuid: 'u_shared', ...linkTo('Book Two'), ...slot('u_shared', ['angry']) }),
      { ...wren({ id: 'wren_b', voiceUuid: 'u_shared' }) }, // same voiceId in the follower's book: follows it
      { ...wren({ id: 'stranger', voiceId: 'v_other', voiceUuid: 'u_shared' }) }, // another voice: stays
    ]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three'), ...slot('u_shared', ['angry']) })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const fresh = readRows('Book Two')[0].voiceUuid;
    expect(fresh).not.toBe('u_shared');
    const three = readRows('Book Three');
    expect(three[0].voiceUuid).toBe(fresh);
    expect(three[0].overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `qwen-${fresh}__angry` } });
    expect(three[0].matchedFrom.bookId).toBe(twoId); // the link itself is kept
    expect(three[1].voiceUuid).toBe(fresh);
    expect(three[2].voiceUuid).toBe('u_shared');
    const four = readRows('Book Four')[0];
    expect(four.voiceUuid).toBe(fresh);
    expect(four.overrideTtsVoices.qwen.variants).toEqual({ angry: { name: `qwen-${fresh}__angry` } });
    expect(four.matchedFrom.bookId).toBe(ids['Book Three']);
    expect(readRows('Book One')[0]).toEqual(wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) }));
    familyIntact();
  });

  it('#4067: every moved row\'s stored qwen name follows its uuid to the new key; Book One and a stranger keep theirs', async () => {
    seedShared();
    book('Book Three', [
      wren({ voiceUuid: 'u_shared', ...linkTo('Book Two'), ...slot('u_shared') }),
      wren({ id: 'stranger', voiceId: 'v_other', voiceUuid: 'u_shared', ...slot('u_shared') }), // another voice: stays
    ]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three'), ...slot('u_shared') })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const fresh = readRows('Book Two')[0].voiceUuid as string;
    expect(readRows('Book Two')[0].overrideTtsVoices.qwen.name).toBe(`qwen-${fresh}`);
    expect(readRows('Book Three')[0].overrideTtsVoices.qwen.name).toBe(`qwen-${fresh}`);
    expect(readRows('Book Four')[0].overrideTtsVoices.qwen.name).toBe(`qwen-${fresh}`);
    expect(readRows('Book Three')[1].overrideTtsVoices.qwen.name).toBe('qwen-u_shared');
    expect(readRows('Book One')[0].overrideTtsVoices.qwen.name).toBe('qwen-u_shared');
  });

  it('#4067: a legacy row (no uuid, name qwen-<voiceId>) is renamed to its new uuid key too', async () => {
    book('Book One', [wren({ overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } } })]);
    book('Book Two', [wren({ ...linkTo('Book One'), overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } } })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const fresh = readRows('Book Two')[0].voiceUuid as string;
    expect(readRows('Book Two')[0].overrideTtsVoices.qwen.name).toBe(`qwen-${fresh}`);
    expect(readRows('Book One')[0].overrideTtsVoices.qwen.name).toBe('qwen-v_wren');
  });

  it('#4067: a library-assigned slot keeps its name on the fork (its key is the libraryUuid, not the row\'s uuid)', async () => {
    seedShared({
      overrideTtsVoices: { qwen: { name: 'qwen-u_shared', libraryUuid: 'lib_1', variants: { angry: { name: 'qwen-u_shared__angry' } } } },
    });
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const row = readRows('Book Two')[0];
    expect(row.voiceUuid).not.toBe('u_shared');
    expect(row.overrideTtsVoices.qwen.name).toBe('qwen-u_shared');
    expect(row.overrideTtsVoices.qwen.libraryUuid).toBe('lib_1');
    expect(row.overrideTtsVoices.qwen.variants).toBeUndefined();
  });

  it('#6867: a library-assigned slot keeps an emotion that has a file under the library key', async () => {
    seedShared({
      overrideTtsVoices: { qwen: { name: 'qwen-lib_1', libraryUuid: 'lib_1', variants: { angry: { name: 'qwen-lib_1__angry' } } } },
    });
    writeFileSync(voiceFile('qwen-lib_1__angry.pt'), Buffer.from('LIB-ANGRY'));
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).body.separated).toBe(true);
    expect(readRows('Book Two')[0].overrideTtsVoices.qwen.variants).toEqual({ angry: { name: 'qwen-lib_1__angry' } });
  });

  it('a branch: two rows linking to Two both move, and what links to either', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const fresh = readRows('Book Two')[0].voiceUuid;
    expect(fresh).not.toBe('u_shared');
    expect(readRows('Book Three')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book Four')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book One')[0].voiceUuid).toBe('u_shared');
    familyIntact();
  });

  it('a cycle terminates: Two (whose own link names Four) <- Three <- Four all move once, One untouched', async () => {
    seedShared({ matchedFrom: { bookId: ids['Book Four'], characterId: 'wren', bookTitle: 'Book Four', confidence: 1 } });
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    book('Book Four', [
      wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') }),
      // names its own book with no characterId: it names itself
      wren({ id: 'wren_self', voiceId: 'v_self', voiceUuid: 'u_shared', matchedFrom: { bookId: ids['Book Four'], bookTitle: 'Book Four', confidence: 1 } }),
    ]);
    const started = Date.now();
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
    const fresh = readRows('Book Two')[0].voiceUuid;
    expect(fresh).not.toBe('u_shared');
    expect(readRows('Book Three')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book Four').map((r) => r.voiceUuid)).toEqual([fresh, 'u_shared']);
    expect(readRows('Book One')[0].voiceUuid).toBe('u_shared');
    familyIntact();
  });

  it('a row in the chain that already left the voice stays put, and so does what links to it', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_three', ...linkTo('Book Two') })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Two')[0].voiceUuid).not.toBe('u_shared');
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_three');
    expect(readRows('Book Four')[0].voiceUuid).toBe('u_shared');
    familyIntact();
  });

  it('same-book rows on its voice move with it; another voice in the book does not', async () => {
    seedShared();
    const rows = readRows('Book Two');
    writeFileSync(
      castFile('Book Two'),
      JSON.stringify({ characters: [rows[0], { ...rows[0], id: 'wren_b', matchedFrom: undefined }, wren({ id: 'x', voiceId: 'v_x', voiceUuid: 'u_shared' })] }),
    );
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    const after = readRows('Book Two');
    expect(after[1].voiceUuid).toBe(after[0].voiceUuid);
    expect(after[2].voiceUuid).toBe('u_shared');
    /* The client mirrors the same-book rows that moved (pass 10): only wren_b. */
    expect(res.body.movedCharacterIds).toEqual(['wren_b']);
  });

  it('only its followers (or nobody) hold the voice: no separation, the marker alone is recorded', async () => {
    book('Book Two', [wren({ voiceUuid: 'u_two', ...slot('u_two', ['angry']) })]);
    book('Book Three', [wren({ voiceUuid: 'u_two', ...linkTo('Book Two') })]);
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.body).toEqual({ declinedVoiceFrom: [oneId], declinedVoiceUuids: [], voiceUuid: 'u_two', separated: false, movedCharacterIds: [], castVoices: expect.any(Array) });
    expect(Object.keys(readRows('Book Two')[0].overrideTtsVoices.qwen.variants)).toEqual(['angry']);
    expect(voiceFiles()).toEqual([]);
  });

  it('an earlier book that cannot be read still separates (copying writes no other book’s file)', async () => {
    seedShared();
    writeFileSync(castFile('Book One'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).not.toBe('u_shared');
    familyIntact();
    expect(readFileSync(castFile('Book One'), 'utf8')).toBe('{"characters":[');
  });

  it('a repeat decline (double click, stale tab) never separates again, whoever later linked to its voice', async () => {
    seedShared();
    await decline(twoId, 'wren', { fromBookId: oneId });
    const fresh = readRows('Book Two')[0].voiceUuid;
    book('Book Three', [wren({ voiceUuid: fresh, ...linkTo('Book Two') })]);
    book('Book Four', [wren({ voiceUuid: fresh, ...linkTo('Book Three') })]); // a second hop
    writeBook('Book Two', twoId, [{ ...readRows('Book Two')[0], ...slot(fresh, ['angry']) }]);
    writeFileSync(join(root, 'books', AUTHOR, SERIES, 'Book One', '.audiobook', 'cast.json'), '{"characters":['); // and a torn book
    const files = voiceFiles();
    const castTwo = readFileSync(castFile('Book Two'), 'utf8');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBe(fresh);
    expect(Object.keys(readRows('Book Two')[0].overrideTtsVoices.qwen.variants)).toEqual(['angry']);
    expect(readRows('Book Three')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book Four')[0].voiceUuid).toBe(fresh);
    expect(voiceFiles()).toEqual(files);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(castTwo); // not even rewritten
  });

  it('a double press separates once: two concurrent declines answer the same uuid and copy one voice', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    const [a, b] = await Promise.all([
      decline(twoId, 'wren', { fromBookId: oneId }),
      decline(twoId, 'wren', { fromBookId: oneId }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const fresh = readRows('Book Two')[0].voiceUuid;
    expect(fresh).not.toBe('u_shared');
    expect(a.body.voiceUuid).toBe(fresh);
    expect(b.body.voiceUuid).toBe(fresh);
    expect(readRows('Book Three')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book Two')[0].declinedVoiceUuids).toEqual(['u_shared']);
    // Book One's five files plus ONE copy of them, never two
    expect(voiceFiles().filter((f) => !f.startsWith('qwen-u_shared'))).toHaveLength(5);
    familyIntact();
  });
});

describe('the step lands whole or not at all', () => {
  const unchanged = () => {
    expect(readRows('Book Two')[0].voiceUuid).toBe('u_shared');
    expect(readRows('Book Two')[0].matchedFrom.bookId).toBe(oneId);
    expect(readRows('Book Two')[0].declinedVoiceFrom).toBeUndefined();
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort()); // no stray copies
    familyIntact();
  };
  const seedChain = () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
  };

  it('a failed write of the row AFTER its follower moved rolls the follower back and removes the copies; the retry lands', async () => {
    seedChain();
    failWriteIn.text = 'Book Two';
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(root); // path-free
    unchanged();
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
    failWriteIn.text = null;
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Three')[0].voiceUuid).toBe(readRows('Book Two')[0].voiceUuid);
    familyIntact();
  });

  it('a failed write to the follower changes nothing', async () => {
    seedChain();
    failWriteIn.text = 'Book Three';
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(500);
    unchanged();
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
  });

  it('a failed copy (EBUSY, not an absent source) changes nothing and leaves no partial copies', async () => {
    seedShared();
    failCopyOf.suffix = 'qwen-u_shared.json';
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(root);
    unchanged();
  });

  it('never overwrites: a destination that already exists fails the step and is left alone', async () => {
    seedShared();
    forcedNanoid.value = 'u_taken';
    writeFileSync(voiceFile('qwen-u_taken.pt'), Buffer.from('SOMEONE-ELSES'));
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(500);
    expect(readFileSync(voiceFile('qwen-u_taken.pt')).toString()).toBe('SOMEONE-ELSES');
    expect(readRows('Book Two')[0].voiceUuid).toBe('u_shared');
  });

  it('a follower that links in between the plan and the locks fails the step with a retry sentence; the retry carries it', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared' })]);
    beforeLocks.fn = () => book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    unchanged();
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Three')[0].voiceUuid).toBe(readRows('Book Two')[0].voiceUuid);
  });

  it('a follower whose book becomes unreadable in between fails the step, never leaving it behind', async () => {
    seedChain();
    beforeLocks.fn = () => writeFileSync(castFile('Book Three'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    unchanged();
  });

  it('a follower that stops following in between fails the step with a retry sentence; the retry leaves it put', async () => {
    seedChain();
    beforeLocks.fn = () => book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book One') })]);
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    unchanged();
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Two')[0].voiceUuid).not.toBe('u_shared');
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
    familyIntact();
  });

  it('a book two hops down the chain becoming unreadable in between fails the step; nothing is written', async () => {
    seedChain();
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    beforeLocks.fn = () => writeFileSync(castFile('Book Four'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(JSON.stringify(res.body)).not.toContain(root);
    unchanged();
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
    expect(readFileSync(castFile('Book Four'), 'utf8')).toBe('{"characters":[');
  });

  it('a row joining the chain two hops down in between fails the step; the retry carries it', async () => {
    seedChain();
    book('Book Four', [wren({ voiceUuid: 'u_shared' })]);
    beforeLocks.fn = () => book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    unchanged();
    expect(readRows('Book Four')[0].voiceUuid).toBe('u_shared');
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const fresh = readRows('Book Two')[0].voiceUuid;
    expect(readRows('Book Three')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book Four')[0].voiceUuid).toBe(fresh);
  });

  it('a failed write two hops down rolls back every book already written and removes the copies', async () => {
    seedChain();
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    failWriteIn.text = 'Book Four';
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(500);
    unchanged();
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
    expect(readRows('Book Four')[0].voiceUuid).toBe('u_shared');
  });

  it('the row vanishing in between answers 404 and leaves no copies', async () => {
    seedShared();
    beforeLocks.fn = () => book('Book Two', [{ id: 'other', name: 'Other', role: 'supporting', color: 'sky' }]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(404);
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
  });

  it('a cast.json that cannot be read answers a path-free 500 and is left exactly as it was', async () => {
    writeFileSync(castFile('Book Two'), '{"characters":[{"id":');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(root);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe('{"characters":[{"id":');
    rmSync(castFile('Book Two'));
    mkdirSync(castFile('Book Two')); // EISDIR names the path in its message
    const dir = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(dir.status).toBe(500);
    expect(JSON.stringify(dir.body)).not.toContain(root);
  });
});

/* F1 (A120 run 2, owner decision: "refuse while unreadable") — a decline that went
   through with a chain member unreadable left that member (and what links to it) on
   Book One's voice while still linked to Book Two, and a later design of it wrote
   Book One's `.pt`. */
describe('a chain member that cannot be read refuses the decline', () => {
  const unchangedShared = () => {
    expect(readRows('Book Two')[0].voiceUuid).toBe('u_shared');
    expect(readRows('Book Two')[0].matchedFrom.bookId).toBe(oneId);
    expect(readRows('Book Two')[0].declinedVoiceFrom).toBeUndefined();
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
    familyIntact();
  };

  it('Book Three unreadable from the start: the answer names it, nothing changes; the retry once it reads carries Three and Four', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    const three = readFileSync(castFile('Book Three'), 'utf8');
    writeFileSync(castFile('Book Three'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(JSON.stringify(res.body)).not.toContain(root);
    unchangedShared();
    expect(readRows('Book Four')[0].voiceUuid).toBe('u_shared');
    writeFileSync(castFile('Book Three'), three);
    const retry = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(retry.status).toBe(200);
    expect(retry.body.separated).toBe(true);
    const fresh = readRows('Book Two')[0].voiceUuid;
    expect(fresh).not.toBe('u_shared');
    expect(readRows('Book Three')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book Four')[0].voiceUuid).toBe(fresh);
    expect(readRows('Book One')[0].voiceUuid).toBe('u_shared');
    familyIntact();
  });

  it('Book Four (two links down) unreadable from the start refuses the same way', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    writeFileSync(castFile('Book Four'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    unchangedShared();
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
  });

  it('a series book whose state.json cannot be read either (series unknown) refuses too', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared' })]);
    writeFileSync(castFile('Book Three'), '{"characters":[');
    writeFileSync(join(dirOf('Book Three'), '.audiobook', 'state.json'), '{"bookId":');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    unchangedShared();
  });

  /* Review pass 1 — a book whose state.json cannot be read but whose cast.json
     can is judged by its rows, not refused outright. */
  it('state.json unreadable, cast readable, no row linking into the chain: the decline still separates', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book One') })]);
    writeFileSync(join(dirOf('Book Three'), '.audiobook', 'state.json'), '{"bookId":');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body.separated).toBe(true);
    familyIntact();
  });

  it('state.json unreadable, cast readable, a row on the voice linking to the decliner: refuses', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    writeFileSync(join(dirOf('Book Three'), '.audiobook', 'state.json'), '{"bookId":');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    unchangedShared();
  });

  it('an unreadable book of ANOTHER series cannot be in the chain: the decline still separates', async () => {
    seedShared();
    const dir = join(root, 'books', AUTHOR, 'Another Series', 'Elsewhere');
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'state.json'),
      JSON.stringify({ bookId: 'b_elsewhere', title: 'Elsewhere', author: AUTHOR, series: 'Another Series', isStandalone: false, castConfirmed: true, chapters: [] }),
    );
    writeFileSync(join(dir, '.audiobook', 'cast.json'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body.separated).toBe(true);
    familyIntact();
  });

  it("a retry after a decline that left followers behind (before this rule) carries them onto the row's voice", async () => {
    /* The field state F1 left: Two separated onto u_new, Three and Four still on
       Book One's u_shared while linked to Two (and Four to Three). */
    book('Book One', [wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_new', voiceState: 'generated', declinedVoiceFrom: [oneId], declinedVoiceUuids: ['u_shared'], ...slot('u_new') })]);
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two'), ...slot('u_shared', ['angry']) })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three'), ...slot('u_shared', ['angry']) }), { id: 'other', name: 'Other', role: 'supporting', color: 'sky', voiceUuid: 'u_shared', ...linkTo('Book One') }]);
    writeFamily();
    const files = voiceFiles();
    const one = readFileSync(castFile('Book One'), 'utf8');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(res.body.voiceUuid).toBe('u_new');
    expect(res.body.separated).toBe(false);
    for (const t of ['Book Three', 'Book Four'] as const) {
      const row = readRows(t)[0];
      expect(row.voiceUuid, t).toBe('u_new');
      expect(row.overrideTtsVoices.qwen.name, t).toBe('qwen-u_new');
      expect(row.overrideTtsVoices.qwen.variants, t).toBeUndefined();
      expect(row.matchedFrom.bookId, t).toBe(t === 'Book Three' ? twoId : ids['Book Three']);
    }
    expect(readRows('Book Four')[1].voiceUuid).toBe('u_shared'); // links to Book One: not Two's
    expect(readFileSync(castFile('Book One'), 'utf8')).toBe(one);
    expect(voiceFiles()).toEqual(files);
    familyIntact();
  });

  it("#6867: a carried row keeps the emotions that the row's voice has a file for", async () => {
    book('Book One', [wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry', 'sad']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_new', voiceState: 'generated', declinedVoiceFrom: [oneId], declinedVoiceUuids: ['u_shared'], ...slot('u_new', ['angry']) })]);
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two'), ...slot('u_shared', ['angry', 'sad']) })]);
    writeFamily();
    writeFileSync(voiceFile('qwen-u_new__angry.pt'), Buffer.from('NEW-ANGRY'));
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Three')[0].overrideTtsVoices.qwen).toEqual({ name: 'qwen-u_new', variants: { angry: { name: 'qwen-u_new__angry' } } });
  });

  it("a legacy decline's left-behind follower (no uuid, on the legacy key) is carried too", async () => {
    book('Book One', [wren()]);
    book('Book Two', [wren({ voiceUuid: 'u_new', declinedVoiceFrom: [oneId], declinedVoiceUuids: [] })]);
    book('Book Three', [wren({ ...linkTo('Book Two') })]);
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(200);
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_new');
    expect(readRows('Book One')[0].voiceUuid).toBeUndefined();
  });
});

describe('request validation', () => {
  it('400 on a missing or self fromBookId, writing nothing', async () => {
    const before = readFileSync(castFile('Book Two'), 'utf8');
    expect((await decline(twoId, 'wren', {})).status).toBe(400);
    expect((await decline(twoId, 'wren', { fromBookId: '  ' })).status).toBe(400);
    expect((await decline(twoId, 'wren', { fromBookId: 7 })).status).toBe(400);
    expect((await decline(twoId, 'wren', { fromBookId: twoId })).status).toBe(400);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(before);
  });

  it('404 on an unknown character or book, 409 on an empty cast', async () => {
    expect((await decline(twoId, 'nobody', { fromBookId: oneId })).status).toBe(404);
    expect((await decline('no-such-book', 'wren', { fromBookId: oneId })).status).toBe(404);
    writeBook('Book Two', twoId, []);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(409);
  });
});

describe('cast/link-prior clears the marker for the book it links to', () => {
  const link = () =>
    request(app)
      .post(`/api/books/${twoId}/cast/link-prior`)
      .send({ sourceCharacterId: 'wren', targetBookId: oneId, targetCharacterId: 'wren' });

  it('drops only the re-linked book from the marker, forcing the write even when nothing else changed', async () => {
    writeBook('Book Two', twoId, [wren({ declinedVoiceFrom: [oneId, 'another-book'] })]);
    const res = await link();
    expect(res.status).toBe(200);
    expect(readRows('Book Two')[0].declinedVoiceFrom).toEqual(['another-book']);
  });

  it('removes the field entirely when it was the last entry', async () => {
    writeBook('Book Two', twoId, [wren({ declinedVoiceFrom: [oneId] })]);
    expect((await link()).status).toBe(200);
    expect('declinedVoiceFrom' in readRows('Book Two')[0]).toBe(false);
  });

  it('drops the re-linked voice uuid from declinedVoiceUuids too (pass-2 V)', async () => {
    writeBook('Book One', oneId, [wren({ voiceUuid: 'u_shared' })]);
    writeBook('Book Two', twoId, [
      wren({ voiceUuid: 'u_shared', declinedVoiceFrom: [oneId], declinedVoiceUuids: ['u_shared', 'u_keep'] }),
    ]);
    expect((await link()).status).toBe(200);
    expect(readRows('Book Two')[0].declinedVoiceUuids).toEqual(['u_keep']);
    expect('declinedVoiceFrom' in readRows('Book Two')[0]).toBe(false);
  });

  it('leaves a marker that names a different book alone', async () => {
    writeBook('Book Two', twoId, [wren({ declinedVoiceFrom: ['another-book'] })]);
    expect((await link()).status).toBe(200);
    expect(readRows('Book Two')[0].declinedVoiceFrom).toEqual(['another-book']);
  });
  /* F7 (A120 run 2, owner decision: "adopt Book 1's voice") — a relink to the book
     the row declined moved only the marker: the row kept the voice it designed
     after the decline while `matchedFrom` named Book One, so "linked" played a
     different voice. */
  it("a relink to the declined book moves the row back onto Book One's voice (uuid and qwen slot, variants included); the files it leaves stay", async () => {
    seedShared();
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const own = readRows('Book Two')[0].voiceUuid as string;
    expect(own).not.toBe('u_shared');
    const files = voiceFiles();
    const res = await link();
    expect(res.status).toBe(200);
    const two = readRows('Book Two')[0];
    expect(two.voiceUuid).toBe('u_shared');
    expect(two.overrideTtsVoices.qwen).toEqual(readRows('Book One')[0].overrideTtsVoices.qwen);
    expect('declinedVoiceFrom' in two).toBe(false);
    expect('declinedVoiceUuids' in two).toBe(false);
    expect(res.body.castVoices[0].voiceUuid).toBe('u_shared');
    expect(res.body.castVoices[0].overrideTtsVoices.qwen).toEqual(readRows('Book One')[0].overrideTtsVoices.qwen);
    expect(voiceFiles()).toEqual(files); // the copy Two was on is not deleted
    familyIntact();
  });

  it("its followers (rows on its own voice linked to it) move onto Book One's voice with it", async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three') })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const own = readRows('Book Two')[0].voiceUuid;
    expect(readRows('Book Four')[0].voiceUuid).toBe(own);
    expect((await link()).status).toBe(200);
    for (const t of ['Book Two', 'Book Three', 'Book Four'] as const) {
      expect(readRows(t)[0].voiceUuid, t).toBe('u_shared');
      expect(readRows(t)[0].overrideTtsVoices.qwen.name, t).toBe('qwen-u_shared');
    }
    expect(readRows('Book Three')[0].matchedFrom.bookId).toBe(twoId);
  });

  it("a legacy Book One (no uuid): the row drops its own uuid and takes Book One's slot, so it renders the legacy key again", async () => {
    book('Book One', [wren({ overrideTtsVoices: { qwen: { name: 'qwen-v_wren' } } })]);
    book('Book Two', [wren({ voiceUuid: 'u_own', declinedVoiceFrom: [oneId], declinedVoiceUuids: [], ...slot('u_own', ['sad']) })]);
    const res = await link();
    expect(res.status).toBe(200);
    const two = readRows('Book Two')[0];
    expect('voiceUuid' in two).toBe(false);
    expect(two.overrideTtsVoices.qwen).toEqual({ name: 'qwen-v_wren' });
    expect(res.body.castVoices[0].voiceUuid).toBeUndefined();
    expect(res.body.castVoices[0].overrideTtsVoices.qwen).toEqual({ name: 'qwen-v_wren' });
  });

  it("review pass 1: the decline's same-book rows on its voice move back with it, and the response has their voices", async () => {
    seedShared();
    const rows = readRows('Book Two');
    writeFileSync(castFile('Book Two'), JSON.stringify({ characters: [rows[0], { ...rows[0], id: 'wren_b', matchedFrom: undefined }] }));
    const d = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(d.body.movedCharacterIds).toEqual(['wren_b']);
    const res = await link();
    expect(res.status).toBe(200);
    const after = readRows('Book Two');
    for (const r of after) {
      expect(r.voiceUuid, r.id).toBe('u_shared');
      expect(r.overrideTtsVoices.qwen.name, r.id).toBe('qwen-u_shared');
    }
    expect(res.body.castVoices.map((v: { id: string; voiceUuid?: string }) => [v.id, v.voiceUuid])).toEqual([
      ['wren', 'u_shared'],
      ['wren_b', 'u_shared'],
    ]);
  });

  it('review pass 1: a refused relink (its follower set changed) writes nothing, not even the target\'s aliases', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    const two = readRows('Book Two');
    writeFileSync(castFile('Book Two'), JSON.stringify({ characters: [{ ...two[0], name: 'Wren the Younger' }] }));
    const oneBefore = readFileSync(castFile('Book One'), 'utf8');
    const twoBefore = readFileSync(castFile('Book Two'), 'utf8');
    beforeLocks.fn = () => book('Book Four', [wren({ voiceUuid: readRows('Book Two')[0].voiceUuid, ...linkTo('Book Two') })]);
    const res = await link();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    expect(readFileSync(castFile('Book One'), 'utf8')).toBe(oneBefore);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(twoBefore);
  });

  it('plan 317 row 11: a row designed before Confirm (its own uuid, still linked to Book One) keeps its own voice on a hand relink', async () => {
    book('Book One', [wren({ voiceUuid: 'u_one', ...slot('u_one', ['angry']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_own', ...slot('u_own'), voiceState: 'reused', ...linkTo('Book One') })]);
    const res = await link();
    expect(res.status).toBe(200);
    expect(readRows('Book Two')[0].voiceUuid).toBe('u_own');
    expect(readRows('Book Two')[0].overrideTtsVoices.qwen).toEqual(slot('u_own').overrideTtsVoices.qwen);
  });

  it('controls: a link to a book it never declined, and a locked row, keep their own voice', async () => {
    book('Book One', [wren({ voiceUuid: 'u_one', ...slot('u_one') })]);
    book('Book Two', [wren({ voiceUuid: 'u_two', ...slot('u_two'), declinedVoiceFrom: ['another-book'] })]);
    let res = await link();
    expect(res.status).toBe(200);
    expect(readRows('Book Two')[0].voiceUuid).toBe('u_two');
    expect(res.body.castVoices[0].voiceUuid).toBe('u_two');
    book('Book Two', [wren({ voiceUuid: 'u_two', ...slot('u_two'), voiceState: 'locked', declinedVoiceFrom: [oneId] })]);
    res = await link();
    expect(res.status).toBe(200);
    expect(readRows('Book Two')[0].voiceUuid).toBe('u_two');
    expect(readRows('Book Two')[0].overrideTtsVoices.qwen.name).toBe('qwen-u_two');
  });
});

/* Review pass 2 — a hand relink of a row that is merely LINKED to the target book
   (no decline) changes that row (and its same-book siblings) only: no other book's
   row, the target book's own rows included. */
describe('cast/link-prior of a linked row (review pass 2)', () => {
  const linkTo2 = (t: Title, characterId: string) => ({ matchedFrom: { bookId: ids[t], characterId, bookTitle: t, confidence: 1 } });
  const ash = (extra: Record<string, unknown> = {}) => ({ id: 'ash', name: 'Ash', role: 'supporting', color: 'sky', voiceId: 'v_ash', ...extra });
  const linkAsh = () =>
    request(app).post(`/api/books/${twoId}/cast/link-prior`).send({ sourceCharacterId: 'wren', targetBookId: oneId, targetCharacterId: 'ash' });
  const linkWren = () =>
    request(app).post(`/api/books/${twoId}/cast/link-prior`).send({ sourceCharacterId: 'wren', targetBookId: oneId, targetCharacterId: 'wren' });
  const rowOf = (t: Title, id: string) => readRows(t).find((r) => r.id === id)!;

  it('P1: a Confirm back-edge (Book One Wren links to Two) does not make Book One own Wren follow Two onto Ash voice', async () => {
    book('Book One', [
      wren({ voiceUuid: 'u_wren', ...slot('u_wren', ['angry']), ...linkTo2('Book Two', 'wren') }),
      ash({ voiceUuid: 'u_ash', ...slot('u_ash') }),
    ]);
    book('Book Two', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren', ['angry']) })]);
    const oneWren = rowOf('Book One', 'wren');
    const res = await linkAsh();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf('Book One', 'wren')).toEqual(oneWren); // its angry slot included
    expect(rowOf('Book Two', 'wren').voiceUuid).toBe('u_ash');
  });

  it('P2 and the re-point: Two moves onto Ash voice and slot; Book Three (linked to Two) and Book One rows are untouched', async () => {
    book('Book One', [wren({ voiceUuid: 'u_wren', ...slot('u_wren', ['angry']) }), ash({ voiceUuid: 'u_ash', ...slot('u_ash', ['sad']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren', ['angry']) })]);
    book('Book Three', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book Two'), ...slot('u_wren', ['angry']) })]);
    const three = readFileSync(castFile('Book Three'), 'utf8');
    const oneWren = rowOf('Book One', 'wren');
    const oneAsh = rowOf('Book One', 'ash');
    const res = await linkAsh();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readFileSync(castFile('Book Three'), 'utf8')).toBe(three);
    expect(rowOf('Book One', 'wren')).toEqual(oneWren);
    expect(rowOf('Book One', 'ash').voiceUuid).toBe(oneAsh.voiceUuid);
    expect(rowOf('Book One', 'ash').overrideTtsVoices).toEqual(oneAsh.overrideTtsVoices);
    const two = rowOf('Book Two', 'wren');
    expect(two.voiceUuid).toBe('u_ash');
    expect(two.overrideTtsVoices.qwen).toEqual(oneAsh.overrideTtsVoices.qwen);
    expect(res.body.matchedFrom.characterId).toBe('ash');
    expect(res.body.castVoices[0].voiceUuid).toBe('u_ash');
  });

  it('a row that designed its own voice and is re-pointed to another character of the book keeps its own voice (plan 317)', async () => {
    book('Book One', [wren({ voiceUuid: 'u_wren', ...slot('u_wren') }), ash({ voiceUuid: 'u_ash', ...slot('u_ash', ['sad']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_own', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_own', ['angry']) })]);
    const res = await linkAsh();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const two = rowOf('Book Two', 'wren');
    expect(two.voiceUuid).toBe('u_own');
    expect(two.overrideTtsVoices.qwen).toEqual(slot('u_own', ['angry']).overrideTtsVoices.qwen);
    expect(two.matchedFrom.characterId).toBe('ash');
  });

  it('owner decision A: a re-point ALWAYS adopts the new target voice, whoever else holds the old one; only the source book is written', async () => {
    book('Book One', [wren({ voiceUuid: 'u_wren', ...slot('u_wren') }), ash({ voiceUuid: 'u_ash', ...slot('u_ash') })]);
    book('Book Two', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren') })]);
    book('Book Four', [wren({ voiceUuid: 'u_wren', ...slot('u_wren') })]);
    const four = readFileSync(castFile('Book Four'), 'utf8');
    const oneWren = rowOf('Book One', 'wren');
    const res = await linkAsh();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf('Book Two', 'wren').voiceUuid).toBe('u_ash');
    expect(res.body.castVoices[0].voiceUuid).toBe('u_ash');
    expect(readFileSync(castFile('Book Four'), 'utf8')).toBe(four);
    expect(rowOf('Book One', 'wren')).toEqual(oneWren);
  });

  it('Q1: Book Three links straight to Book One/Wren (not via Two); re-pointing Two to Ash still adopts, Three is untouched', async () => {
    book('Book One', [wren({ voiceUuid: 'u_wren', ...slot('u_wren', ['angry']) }), ash({ voiceUuid: 'u_ash', ...slot('u_ash', ['sad']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren', ['angry']) })]);
    book('Book Three', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren', ['angry']) })]);
    const three = readFileSync(castFile('Book Three'), 'utf8');
    const res = await linkAsh();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf('Book Two', 'wren').voiceUuid).toBe('u_ash');
    expect(readFileSync(castFile('Book Three'), 'utf8')).toBe(three);
  });

  it('Q2: a legacy re-point adopts although a uuid-less row of an unrelated series holds the same legacy key', async () => {
    book('Book One', [wren({ ...slot('v_wren') }), ash({ voiceUuid: 'u_ash', ...slot('u_ash') })]);
    book('Book Two', [wren({ voiceState: 'reused', ...linkTo('Book One'), ...slot('v_wren') })]);
    const other = join(root, 'books', 'Someone Else', 'Other Series', 'Other Book');
    mkdirSync(join(other, '.audiobook'), { recursive: true });
    writeFileSync(join(other, '.audiobook', 'state.json'), JSON.stringify({ bookId: 'other-book', title: 'Other Book', author: 'Someone Else', series: 'Other Series', isStandalone: false, castConfirmed: true, chapters: [] }));
    writeFileSync(join(other, '.audiobook', 'cast.json'), JSON.stringify({ characters: [wren({ ...slot('v_wren') })] }));
    const otherBefore = readFileSync(join(other, '.audiobook', 'cast.json'), 'utf8');
    const res = await linkAsh();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf('Book Two', 'wren').voiceUuid).toBe('u_ash');
    expect(readFileSync(join(other, '.audiobook', 'cast.json'), 'utf8')).toBe(otherBefore);
  });

  it('owner decision B / Q4: a re-point moves ONLY the re-pointed row; a same-book sibling still linked to the old character keeps its voice', async () => {
    book('Book One', [wren({ voiceUuid: 'u_wren', ...slot('u_wren', ['angry']) }), ash({ voiceUuid: 'u_ash', ...slot('u_ash', ['sad']) })]);
    const hartley = { id: 'wren_h', name: 'Wren Hartley', role: 'supporting', color: 'sky', voiceId: 'v_wren', voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren', ['angry']) };
    book('Book Two', [wren({ voiceUuid: 'u_wren', voiceState: 'reused', ...linkTo('Book One'), ...slot('u_wren', ['angry']) }), hartley]);
    const sibling = rowOf('Book Two', 'wren');
    const res = await request(app).post(`/api/books/${twoId}/cast/link-prior`).send({ sourceCharacterId: 'wren_h', targetBookId: oneId, targetCharacterId: 'ash' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf('Book Two', 'wren_h').voiceUuid).toBe('u_ash');
    expect(rowOf('Book Two', 'wren')).toEqual(sibling);
    expect(res.body.castVoices.find((v: { id: string }) => v.id === 'wren').voiceUuid).toBe('u_wren');
  });

  it('a library-assigned slot is a deliberate pick: a relink to the book it links to keeps it', async () => {
    book('Book One', [wren({ voiceUuid: 'u_one', ...slot('u_one') })]);
    const lib = { overrideTtsVoices: { qwen: { name: 'qwen-lib_1', libraryUuid: 'lib_1' } } };
    book('Book Two', [wren({ voiceUuid: 'u_two', voiceState: 'reused', ...linkTo('Book One'), ...lib })]);
    const res = await linkWren();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowOf('Book Two', 'wren').voiceUuid).toBe('u_two');
    expect(rowOf('Book Two', 'wren').overrideTtsVoices).toEqual(lib.overrideTtsVoices);
    expect(res.body.castVoices[0].overrideTtsVoices).toEqual(lib.overrideTtsVoices);
  });

  it('a relink that clears a decline refuses while a book of the chain cannot be read, and writes nothing', async () => {
    seedShared();
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    book('Book Four', []);
    writeFileSync(castFile('Book Four'), '{"characters":[');
    const oneBefore = readFileSync(castFile('Book One'), 'utf8');
    const twoBefore = readFileSync(castFile('Book Two'), 'utf8');
    const threeBefore = readFileSync(castFile('Book Three'), 'utf8');
    const res = await linkWren();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(readFileSync(castFile('Book One'), 'utf8')).toBe(oneBefore);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(twoBefore);
    expect(readFileSync(castFile('Book Three'), 'utf8')).toBe(threeBefore);
  });
});

/* Review pass 2 — P4: a repeat "Don't reuse" refuses while a book of the chain it
   would carry cannot be read. */
describe('a repeat decline with an unreadable chain member', () => {
  it('Book Four (two links down, left behind) unreadable: the answer names it, and Book Three is not carried alone', async () => {
    book('Book One', [wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_new', voiceState: 'generated', declinedVoiceFrom: [oneId], declinedVoiceUuids: ['u_shared'], ...slot('u_new') })]);
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two'), ...slot('u_shared', ['angry']) })]);
    book('Book Four', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Three'), ...slot('u_shared', ['angry']) })]);
    writeFamily();
    const four = readFileSync(castFile('Book Four'), 'utf8');
    const three = readFileSync(castFile('Book Three'), 'utf8');
    writeFileSync(castFile('Book Four'), '{"characters":[');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(readFileSync(castFile('Book Three'), 'utf8')).toBe(three);
    writeFileSync(castFile('Book Four'), four);
    const retry = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(retry.status).toBe(200);
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_new');
    expect(readRows('Book Four')[0].voiceUuid).toBe('u_new');
  });

  it('review pass 3, G / Q3: a stranded Book Three whose state.json is torn (cast.json readable) refuses the repeat decline too', async () => {
    book('Book One', [wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) })]);
    book('Book Two', [wren({ voiceUuid: 'u_new', voiceState: 'generated', declinedVoiceFrom: [oneId], declinedVoiceUuids: ['u_shared'], ...slot('u_new') })]);
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two'), ...slot('u_shared', ['angry']) })]);
    writeFamily();
    const statePath = join(dirOf('Book Three'), '.audiobook', 'state.json');
    const state = readFileSync(statePath, 'utf8');
    const twoBefore = readFileSync(castFile('Book Two'), 'utf8');
    writeFileSync(statePath, '{"bookId":');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/: the book ".+" could not be read/);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(twoBefore);
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
    writeFileSync(statePath, state);
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_new');
  });
});

/* #3702 — a RetryableForkError is only ever built with a fixed, path-free sentence and no
   `code`/`syscall`, so the fs seam wrapped around it never curates it: the wrap is inert by
   construction. Pin that the real sentence reaches the client unchanged. */
describe('a RetryableForkError reaches the client unchanged', () => {
  it('answers 500 with its own fixed sentence', async () => {
    const MOVED = "This book moved while \"Don't reuse\" was being saved; try again.";
    const { RetryableForkError } = await import('../workspace/voice-uuid-fork.js');
    beforeLocks.fn = () => {
      throw new RetryableForkError(MOVED);
    };
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe(MOVED);
  });
});

/* Plan 317, step 10: a row with nothing stored speaks through its link, so "Don't reuse" reads the
   linked book, in the plan and again in the locked step. */
describe('a voice the row only has through its link', () => {
  const seedLent = () => {
    book('Book One', [wren({ voiceUuid: 'u_shared', ...slot('u_shared', ['angry']) })]);
    book('Book Two', [wren({ voiceState: 'reused', ...linkTo('Book One') })]);
    /* A follower that holds the lent uuid: it is written before the row itself. */
    book('Book Three', [wren({ voiceUuid: 'u_shared', ...linkTo('Book Two') })]);
    writeFamily();
  };
  const casts = () => TITLES.slice(0, 3).map((t) => readFileSync(castFile(t), 'utf8'));

  it('a linked book that cannot be read: a retry sentence, and every cast as before', async () => {
    seedLent();
    writeFileSync(castFile('Book One'), '{"characters":[');
    const before = casts();
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    expect(JSON.stringify(res.body)).not.toContain(root);
    expect(casts()).toEqual(before);
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
  });

  it('a linked book whose state.json cannot be read refuses the same way', async () => {
    seedLent();
    writeFileSync(join(dirOf('Book One'), '.audiobook', 'state.json'), '{"bookId":');
    const before = casts();
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    expect(casts()).toEqual(before);
  });

  it('a linked book that was deleted does not block the decline', async () => {
    seedLent();
    rmSync(dirOf('Book One'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
    expect(readRows('Book Two')[0].matchedFrom).toBeUndefined();
  });

  it('a failed write of the last cast rolls everything back', async () => {
    seedLent();
    const before = casts();
    failWriteIn.text = 'Book Two';
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    failWriteIn.text = null;
    expect(readRows('Book Three')[0].voiceUuid).toBe('u_shared');
    expect(casts().slice(0, 2)).toEqual(before.slice(0, 2));
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
    expect((await decline(twoId, 'wren', { fromBookId: oneId })).status).toBe(200);
  });

  it('a linked character that changes voice between the plan and the locks fails the step', async () => {
    seedLent();
    book('Book Three', []);
    beforeLocks.fn = () => book('Book One', [wren({ voiceUuid: 'u_other', ...slot('u_other') })]);
    const before = readFileSync(castFile('Book Two'), 'utf8');
    const res = await decline(twoId, 'wren', { fromBookId: oneId });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/try again\.$/);
    expect(readFileSync(castFile('Book Two'), 'utf8')).toBe(before);
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
  });
});
