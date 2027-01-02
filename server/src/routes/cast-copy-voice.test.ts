/* #6243 — POST /api/books/:bookId/cast/:characterId/copy-voice: the character
   gets its own copy of the voice, all or nothing. Driven through the real route
   with a real temp workspace; only the file copy of one source and the write of
   cast.json are made to fail. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const fail = vi.hoisted(() => ({ copySuffix: null as string | null, castWrite: false, fired: false }));
/* #6677 -- the next `times` existsSync calls for a path ending so do not see it. */
const hidden = vi.hoisted(() => ({ suffix: '', times: 0 }));
/* #6859 -- the same for readFile: the next `times` reads of such a path find nothing. */
const unread = vi.hoisted(() => ({ suffix: '', times: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) => {
    if (hidden.times > 0 && String(path).replace(/\\/g, '/').endsWith(hidden.suffix)) {
      hidden.times--;
      return false;
    }
    return actual.existsSync(path);
  };
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const inject = (code: string) => {
    fail.fired = true;
    throw Object.assign(new Error(`${code}: injected failure`), { code });
  };
  const copyFile = async (src: unknown, dest: unknown, mode?: number) => {
    if (fail.copySuffix && String(src).endsWith(fail.copySuffix)) inject('EBUSY');
    return actual.copyFile(src as string, dest as string, mode);
  };
  const writeFile = async (path: unknown, ...rest: unknown[]) => {
    if (fail.castWrite && String(path).includes('cast.json')) inject('EIO');
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(path, ...rest);
  };
  const readFile = async (path: unknown, ...rest: unknown[]) => {
    if (unread.times > 0 && String(path).replace(/\\/g, '/').endsWith(unread.suffix)) {
      unread.times--;
      throw Object.assign(new Error('ENOENT: hidden'), { code: 'ENOENT' });
    }
    return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
  };
  return { ...actual, default: { ...actual, copyFile, writeFile, readFile }, copyFile, writeFile, readFile };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const SRC_KEY = 'qwen-u_src';
const BOB_KEY = 'qwen-u_bob';

let root: string;
let app: Express;
let oneId: string;
let twoId: string;
let threeId: string;
let hydrateCastReusedVoices: typeof import('../tts/hydrate-reused-voice-workspace.js').hydrateCastReusedVoices;
let previewVoiceIdFor: typeof import('./qwen-voice.js').previewVoiceIdFor;
let pickVoiceForEngine: typeof import('../tts/voice-mapping.js').pickVoiceForEngine;
let runBookJob: typeof import('../workspace/book-jobs.js').runBookJob;

const dirOf = (title: string) => join(root, 'books', AUTHOR, SERIES, title);
const castFile = (title: string) => join(dirOf(title), '.audiobook', 'cast.json');
const rows = (title: string): Array<Record<string, any>> =>
  JSON.parse(readFileSync(castFile(title), 'utf8')).characters;
const row = (title: string, id: string) => rows(title).find((c) => c.id === id)!;
const qwenDir = () => join(root, 'voices', 'qwen');
const separated = (): string[] => {
  const dir = join(root, 'voices', 'separated');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};
const voice = (name: string, body = name) => writeFileSync(join(qwenDir(), name), body);

function writeBook(title: string, id: string, characters: object[], language = 'en', castConfirmed = true) {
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
      language: language,
      castConfirmed,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(castFile(title), JSON.stringify({ characters }));
  /* What an analysis leaves too: the proof that this book had a cast. */
  writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: [{ id: 1 }] }));
}

type Extra = Record<string, unknown>;
const character = (id: string, name: string, extra: Extra = {}) => ({
  id,
  name,
  role: 'supporting',
  color: 'sky',
  ...extra,
});
const slot = (key: string, extra: Extra = {}) => ({ qwen: { name: key, ...extra } });
const wren = (extra: Extra = {}) =>
  character('wren', 'Wren', {
    voiceId: 'v_wren',
    voiceUuid: 'u_src',
    voiceState: 'tuned',
    ttsEngine: 'qwen',
    voiceStyle: 'a low, dry voice',
    overrideTtsVoices: slot(SRC_KEY),
    ...extra,
  });
const bob = (extra: Extra = {}) => character('bob', 'Bob', extra);
/* Bob as an old Assign left him: Wren's id and a title-only link, no voice. */
const assignedBob = (extra: Extra = {}) =>
  bob({
    voiceId: 'v_wren',
    voiceState: 'reused',
    matchedFrom: { bookTitle: 'Book One' },
    matchFactors: [],
    ...extra,
  });
const designedBob = (extra: Extra = {}) =>
  bob({ voiceUuid: 'u_bob', voiceStyle: 'bright', overrideTtsVoices: slot(BOB_KEY), ...extra });
const linkTo = (bookId: string, characterId: string) => ({
  matchedFrom: { bookId, characterId, bookTitle: 'x', confidence: 1 },
});
const clonedSlot = { qwen: { name: 'qwen-u_clone', provenance: 'cloned' } };

const books = (one: object[], two: object[]) => {
  writeBook('Book One', oneId, one);
  writeBook('Book Two', twoId, two);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-copy-voice-'));
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  const { castCopyVoiceRouter } = await import('./cast-copy-voice.js');
  const { voicesRouter } = await import('./voices.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { castDesignRouter } = await import('./cast-design.js');
  ({ hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js'));
  ({ previewVoiceIdFor } = await import('./qwen-voice.js'));
  ({ pickVoiceForEngine } = await import('../tts/voice-mapping.js'));
  const { makeBookId } = await import('../workspace/paths.js');
  oneId = makeBookId(AUTHOR, SERIES, 'Book One');
  twoId = makeBookId(AUTHOR, SERIES, 'Book Two');
  threeId = makeBookId(AUTHOR, SERIES, 'Book Three');
  ({ runBookJob } = await import('../workspace/book-jobs.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', castCopyVoiceRouter);
  app.use('/api/voices', voicesRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', castDesignRouter);
});

beforeEach(() => {
  Object.assign(fail, { copySuffix: null, castWrite: false, fired: false });
  Object.assign(hidden, { suffix: '', times: 0 });
  Object.assign(unread, { suffix: '', times: 0 });
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(root, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(join(root, 'voice-library'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(qwenDir(), { recursive: true });
  voice(`${SRC_KEY}.pt`);
  voice(`${SRC_KEY}.json`, '{"rev":"r1"}');
  voice(`${SRC_KEY}__angry.pt`);
  voice(`${SRC_KEY}__angry.json`, '{"baseRev":"r1"}');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

const copy = (body: Extra = {}, targetBook = twoId, target = 'bob') =>
  request(app)
    .post(`/api/books/${targetBook}/cast/${target}/copy-voice`)
    .send({ sourceBookId: oneId, sourceCharacterId: 'wren', ...body });

/* Everything a refused request must leave as it was. */
const snapshot = () => ({
  casts: ['Book One', 'Book Two'].map((t) => readFileSync(castFile(t), 'utf8')),
  files: readdirSync(qwenDir())
    .sort()
    .map((n) => [n, readFileSync(join(qwenDir(), n), 'utf8')]),
  separated: separated(),
});

async function expectRefused(
  send: () => request.Test,
  status: number,
  body: { error: string; code?: string },
) {
  const before = snapshot();
  const res = await send();
  expect(res.status).toBe(status);
  expect(res.body).toEqual(body);
  expect(res.text).not.toContain(root);
  expect(res.text).not.toContain(root.replace(/\\/g, '\\\\'));
  expect(snapshot()).toEqual(before);
}

const VOICE_EXISTS = { error: 'Bob already has a designed voice.', code: 'voice_exists' };
const NOT_ASSIGNED = { error: "The voice wasn't assigned. Try again." };
const CLONED = {
  error: 'This is a cloned voice, or a copy of one. Assign it from My voices instead.',
  code: 'cloned_voice',
};

describe('POST copy-voice', () => {
  it('T1 copies base and variant onto the target under a new uuid', async () => {
    books([wren({ overrideTtsVoices: slot(SRC_KEY, { variants: { angry: { name: `${SRC_KEY}__angry` } } }) })], [assignedBob()]);
    const sourceCast = readFileSync(castFile('Book One'), 'utf8');
    const res = await copy();
    expect(res.status).toBe(200);
    expect(res.body.copied).toBe(true);
    const after = row('Book Two', 'bob');
    expect(res.body.character).toEqual(after);
    const uuid = after.voiceUuid as string;
    expect(uuid).toBeTruthy();
    expect(uuid).not.toBe('u_src');
    expect(after).not.toHaveProperty('voiceId');
    expect(after).not.toHaveProperty('matchedFrom');
    expect(after).not.toHaveProperty('matchFactors');
    expect(after).toMatchObject({ ttsEngine: 'qwen', voiceState: 'tuned', voiceStyle: 'a low, dry voice' });
    expect(after.overrideTtsVoices).toEqual(
      slot(`qwen-${uuid}`, { variants: { angry: { name: `qwen-${uuid}__angry` } } }),
    );
    for (const s of ['.pt', '__angry.pt', '__angry.json']) {
      expect(readFileSync(join(qwenDir(), `qwen-${uuid}${s}`), 'utf8')).toBe(
        readFileSync(join(qwenDir(), `${SRC_KEY}${s}`), 'utf8'),
      );
    }
    expect(readFileSync(join(qwenDir(), `${SRC_KEY}.pt`), 'utf8')).toBe(`${SRC_KEY}.pt`);
    expect(readFileSync(castFile('Book One'), 'utf8')).toBe(sourceCast);
    expect(separated()).toEqual([uuid]);
    const voices = await request(app).get('/api/voices?engine=qwen');
    expect(voices.body.voices).toEqual(
      expect.arrayContaining([expect.objectContaining({ character: 'Bob', bookId: twoId })]),
    );
  });

  it('keeps a locked row locked and the slots of other engines', async () => {
    books([wren()], [bob({ voiceState: 'locked', overrideTtsVoices: { kokoro: { name: 'af_sky' } } })]);
    expect((await copy()).status).toBe(200);
    expect(row('Book Two', 'bob').voiceState).toBe('locked');
    expect(row('Book Two', 'bob').overrideTtsVoices.kokoro).toEqual({ name: 'af_sky' });
  });

  it('T2 asks before replacing an own voice, and replaces it on yes', async () => {
    books([wren()], [designedBob()]);
    voice(`${BOB_KEY}.pt`);
    await expectRefused(() => copy(), 409, { ...VOICE_EXISTS, lastVoice: { books: 1 } } as typeof VOICE_EXISTS);
    const res = await copy({ replace: true });
    expect(res.status).toBe(200);
    expect(row('Book Two', 'bob').voiceUuid).not.toBe('u_bob');
    expect(existsSync(join(qwenDir(), `${BOB_KEY}.pt`))).toBe(true);
  });

  it('T3 a failed cast.json write answers 500 and leaves no copy', async () => {
    books([wren()], [bob()]);
    fail.castWrite = true;
    await expectRefused(() => copy(), 500, NOT_ASSIGNED);
    expect(fail.fired).toBe(true);
  });

  it('T4 a failed variant copy answers 500 and leaves no copy', async () => {
    books([wren({ overrideTtsVoices: slot(SRC_KEY, { variants: { angry: { name: `${SRC_KEY}__angry` } } }) })], [bob()]);
    fail.copySuffix = '__angry.pt';
    await expectRefused(() => copy(), 500, NOT_ASSIGNED);
    expect(fail.fired).toBe(true);
  });

  it('T5 a source with no base file answers voice_files_missing', async () => {
    books([wren()], [bob()]);
    rmSync(join(qwenDir(), `${SRC_KEY}.pt`));
    await expectRefused(() => copy(), 409, {
      error: "Wren's voice file is missing. Design the voice again, then assign it.",
      code: 'voice_files_missing',
    });
  });

  it('T6 a full series link becomes a "Don\'t reuse" mark and the voiceId stays', async () => {
    books([wren()], [bob({ voiceId: 'v_bob', voiceState: 'reused', ...linkTo(oneId, 'gone') })]);
    expect((await copy()).status).toBe(200);
    const after = row('Book Two', 'bob');
    expect(after).not.toHaveProperty('matchedFrom');
    expect(after.declinedVoiceFrom).toEqual([oneId]);
    expect(after.voiceId).toBe('v_bob');
  });

  it('T7 a borrowed link is dropped on a row with "Don\'t reuse" marks, which stay', async () => {
    books([wren()], [assignedBob({ declinedVoiceFrom: ['other-book'], declinedVoiceUuids: ['u_old'] })]);
    expect((await copy()).status).toBe(200);
    const after = row('Book Two', 'bob');
    expect(after).not.toHaveProperty('voiceId');
    expect(after).not.toHaveProperty('matchedFrom');
    expect(after.declinedVoiceFrom).toEqual(['other-book']);
    expect(after.declinedVoiceUuids).toEqual(['u_old']);
  });

  it('T8 changes nothing for a target already linked to that voice', async () => {
    books([wren()], [bob({ voiceId: 'v_wren', ...linkTo(oneId, 'wren') })]);
    const before = snapshot();
    const res = await copy();
    expect(res.status).toBe(200);
    expect(res.body.copied).toBe(false);
    expect(res.body.character.id).toBe('bob');
    expect(snapshot()).toEqual(before);
  });

  it("T8 a borrowed row on the source's own slot and uuid gets its own copy, with no question", async () => {
    books([wren()], [assignedBob({ voiceUuid: 'u_src', overrideTtsVoices: slot(SRC_KEY) })]);
    const res = await copy();
    expect(res.status).toBe(200);
    expect(res.body.copied).toBe(true);
    expect(row('Book Two', 'bob').voiceUuid).not.toBe('u_src');
  });

  it('T9 leaves a stale source variant out of the new row', async () => {
    voice(`${SRC_KEY}__sad.pt`);
    voice(`${SRC_KEY}__sad.json`, '{"baseRev":"r0"}');
    books(
      [
        wren({
          overrideTtsVoices: slot(SRC_KEY, {
            variants: { angry: { name: `${SRC_KEY}__angry` }, sad: { name: `${SRC_KEY}__sad` } },
          }),
        }),
      ],
      [bob()],
    );
    expect((await copy()).status).toBe(200);
    expect(Object.keys(row('Book Two', 'bob').overrideTtsVoices.qwen.variants)).toEqual(['angry']);
  });

  it('T10 drops the voiceId of an old Assign inside one book', async () => {
    books([wren(), assignedBob()], [character('other', 'Other')]);
    const res = await copy({}, oneId);
    expect(res.status).toBe(200);
    expect(row('Book One', 'bob')).not.toHaveProperty('voiceId');
    expect(row('Book One', 'bob').voiceUuid).toBeTruthy();
    expect(row('Book One', 'wren')).toEqual(wren());
  });

  it('T11 refuses a cloned source', async () => {
    books([wren({ overrideTtsVoices: clonedSlot })], [bob()]);
    await expectRefused(() => copy(), 409, CLONED);
  });

  it('T11 refuses a source linked to a clone', async () => {
    books(
      [
        character('wren', 'Wren', linkTo(oneId, 'clone')),
        character('clone', 'Clone', { overrideTtsVoices: clonedSlot }),
      ],
      [bob()],
    );
    await expectRefused(() => copy(), 409, CLONED);
  });

  it('T11 refuses a source two links from a clone', async () => {
    books(
      [
        character('wren', 'Wren', linkTo(oneId, 'mid')),
        character('mid', 'Mid', linkTo(oneId, 'clone')),
        character('clone', 'Clone', { overrideTtsVoices: clonedSlot }),
      ],
      [bob()],
    );
    await expectRefused(() => copy(), 409, CLONED);
  });

  it("T12 removes the target's old voiceStyle when the source has none", async () => {
    books([wren({ voiceStyle: undefined })], [designedBob()]);
    expect((await copy({ replace: true })).status).toBe(200);
    expect(row('Book Two', 'bob')).not.toHaveProperty('voiceStyle');
  });

  it('T13 copies the voice and voiceStyle a source reaches through a full link', async () => {
    books(
      [
        character('wren', 'Wren', linkTo(oneId, 'origin')),
        character('origin', 'Origin', {
          voiceUuid: 'u_src',
          voiceStyle: 'far away',
          overrideTtsVoices: slot(SRC_KEY),
        }),
      ],
      [bob()],
    );
    expect((await copy()).status).toBe(200);
    const after = row('Book Two', 'bob');
    expect(after.voiceStyle).toBe('far away');
    expect(readFileSync(join(qwenDir(), `qwen-${after.voiceUuid}.pt`), 'utf8')).toBe(`${SRC_KEY}.pt`);
  });

  const legacy = (name: string) => ({ overrideTtsVoice: { engine: 'qwen', name } });

  it('T14 asks before replacing a voice held in the old format', async () => {
    books([wren()], [bob({ voiceUuid: 'u_bob', ...legacy(BOB_KEY) })]);
    await expectRefused(() => copy(), 409, { ...VOICE_EXISTS, lastVoice: { books: 1 } } as typeof VOICE_EXISTS);
    expect((await copy({ replace: true })).status).toBe(200);
    expect(row('Book Two', 'bob')).not.toHaveProperty('overrideTtsVoice');
  });

  it('T14 copies a source whose voice is in the old format, also through a link', async () => {
    const old = { voiceUuid: 'u_src', ...legacy(SRC_KEY) };
    books([character('wren', 'Wren', old)], [bob()]);
    expect((await copy()).status).toBe(200);
    books(
      [character('wren', 'Wren', linkTo(oneId, 'origin')), character('origin', 'Origin', old)],
      [bob()],
    );
    expect((await copy()).status).toBe(200);
  });

  it('answers the other refusals', async () => {
    books([wren(), character('mute', 'Mute')], [bob(), designedBob({ id: 'own', name: 'Own', overrideTtsVoices: clonedSlot })]);
    await expectRefused(() => copy({ sourceCharacterId: ' ' }), 400, {
      error: 'sourceBookId and sourceCharacterId are required.',
    });
    await expectRefused(() => copy({}, oneId, 'wren'), 400, {
      error: "A character can't be given a copy of its own voice.",
    });
    await expectRefused(() => copy({}, twoId, 'nobody'), 404, {
      error: "That character isn't in this book any more. Reload the page and try again.",
    });
    await expectRefused(() => copy({ sourceCharacterId: 'nobody' }), 404, {
      error: "That voice's character isn't in its book any more. Reload the page and try again.",
    });
    await expectRefused(() => copy({ sourceBookId: 'no-such-book' }), 404, { error: 'Book not found.' });
    await expectRefused(() => copy({ sourceCharacterId: 'mute' }), 409, {
      error: 'Wren has no designed voice yet. Design one first, then assign it.'.replace('Wren', 'Mute'),
      code: 'no_voice',
    });
    await expectRefused(() => copy({}, twoId, 'own'), 409, {
      error: "Own uses a cloned voice. Remove it in the character's profile first, then assign this one.",
      code: 'target_cloned',
    });
  });

  /* A library voice on a cast slot, labelled designed, whatever its entry says. */
  const libSlot = { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' };
  function libraryVoice(manifest: string) {
    mkdirSync(join(root, 'voice-library', 'lib'), { recursive: true });
    writeFileSync(join(root, 'voice-library', 'lib', 'voice.json'), manifest);
    voice('qwen-lib.pt');
  }
  const entry = (provenance: string) => JSON.stringify({ voiceUuid: 'lib', name: 'Library', provenance });

  it('R1 refuses a library copy of a clone, direct and through a link', async () => {
    libraryVoice(entry('cloned'));
    books([wren({ overrideTtsVoices: { qwen: libSlot } })], [bob()]);
    await expectRefused(() => copy(), 409, CLONED);
    books(
      [
        character('wren', 'Wren', linkTo(oneId, 'origin')),
        character('origin', 'Origin', { overrideTtsVoices: { qwen: libSlot } }),
      ],
      [bob()],
    );
    await expectRefused(() => copy(), 409, CLONED);
  });

  it.each([
    ['once: refused as unreadable', 1, 503],
    ['through the recheck: never copied', 2, 409],
  ])('R1 a library .pt hidden %s (#6677)', async (_what, times, status) => {
    libraryVoice('{ damaged');
    books([wren({ overrideTtsVoices: { qwen: libSlot } })], [bob()]);
    const before = snapshot();
    Object.assign(hidden, { suffix: 'voices/qwen/qwen-lib.pt', times });
    const res = await copy();
    expect(hidden.times).toBe(0); // the fault fired
    expect(res.status).toBe(status);
    expect(snapshot()).toEqual(before);
  });

  it('asks before replacing a linked voice whose book’s cast is hidden for one look (#6677)', async () => {
    books([wren()], [bob(linkTo(threeId, 'far'))]);
    writeBook('Book Three', threeId, [character('far', 'Far', { overrideTtsVoices: slot(BOB_KEY) })]);
    voice(`${BOB_KEY}.pt`);
    Object.assign(hidden, { suffix: 'Book Three/.audiobook/cast.json', times: 1 });
    await expectRefused(() => copy(), 409, VOICE_EXISTS);
    expect(hidden.times).toBe(0); // the fault fired
  });

  /* #6859 -- bob has a voice only through his link to Book Three. */
  const linkedBob = () => {
    books([wren()], [bob(linkTo(threeId, 'far'))]);
    writeBook('Book Three', threeId, [character('far', 'Far', { overrideTtsVoices: slot(BOB_KEY) })]);
    voice(`${BOB_KEY}.pt`);
  };
  const hide = (file: string) => {
    const path = join(dirOf('Book Three'), '.audiobook', file);
    renameSync(path, `${path}.away`);
  };

  it('asks before replacing a linked voice whose book’s cast is hidden at both looks (#6859)', async () => {
    linkedBob();
    Object.assign(unread, { suffix: 'Book Three/.audiobook/cast.json', times: 2 });
    await expectRefused(() => copy(), 409, VOICE_EXISTS);
    expect(unread.times).toBe(0); // the fault fired
  });

  it.each(['cast.json', 'state.json'])(
    'asks, and replaces on yes, while the linked book’s %s stays hidden (#6859)',
    async (file) => {
      linkedBob();
      hide(file);
      await expectRefused(() => copy(), 409, VOICE_EXISTS);
      const res = await copy({ replace: true });
      expect(res.status, res.text).toBe(200);
      expect(res.body.copied).toBe(true);
      const after = row('Book Two', 'bob');
      expect(after).not.toHaveProperty('matchedFrom');
      expect(after.declinedVoiceFrom).toEqual([threeId]);
      expect(existsSync(join(qwenDir(), `${BOB_KEY}.pt`))).toBe(true);
    },
  );

  /* #6735 -- the lookup by state.json and the one by folder can both miss a book whose state.json
     comes back in between. */
  it('never drops the link unasked, however many looks at the linked book’s state.json miss', async () => {
    for (let times = 1; times <= 24; times++) {
      linkedBob();
      Object.assign(unread, { suffix: 'Book Three/.audiobook/state.json', times });
      const res = await copy();
      unread.times = 0;
      /* The voice's own book is looked for in the same walk: 503 when that lookup misses. */
      expect([times, res.status >= 400]).toEqual([times, true]);
      expect(row('Book Two', 'bob').matchedFrom.bookId).toBe(threeId);
    }
  });

  it('copies without asking onto a row linked to a book from an old backup, which has no cast (#6735)', async () => {
    linkedBob();
    rmSync(castFile('Book Three'));
    rmSync(join(dirOf('Book Three'), '.audiobook', 'manuscript-edits.json'));
    const res = await copy();
    expect(res.status, res.text).toBe(200);
    expect(res.body.copied).toBe(true);
  });

  it('asks when the library voice at the end of the link cannot be read (#6859)', async () => {
    libraryVoice('{ damaged');
    books([wren()], [bob(linkTo(threeId, 'far'))]);
    writeBook('Book Three', threeId, [character('far', 'Far', { overrideTtsVoices: { qwen: libSlot } })]);
    await expectRefused(() => copy(), 409, VOICE_EXISTS);
  });

  it('copies without asking onto a row linked to a re-parsed book with no cast yet (#6859)', async () => {
    books([wren()], [bob(linkTo(threeId, 'far'))]);
    writeBook('Book Three', threeId, [], 'en', false);
    rmSync(castFile('Book Three'));
    const res = await copy();
    expect(res.status, res.text).toBe(200);
    expect(res.body.copied).toBe(true);
  });

  it('R1 refuses a cloned target even with replace: true', async () => {
    books([wren()], [bob({ overrideTtsVoices: clonedSlot })]);
    await expectRefused(() => copy({ replace: true }), 409, {
      error: "Bob uses a cloned voice. Remove it in the character's profile first, then assign this one.",
      code: 'target_cloned',
    });
  });

  it('R1 copies onto a target that is only linked to a clone', async () => {
    books([wren(), character('clone', 'Clone', { overrideTtsVoices: clonedSlot })], [bob(linkTo(oneId, 'clone'))]);
    const res = await copy();
    expect(res.status).toBe(200);
    expect(res.body.copied).toBe(true);
  });

  const UNREADABLE = {
    error: "Couldn't read this voice's details just now, so it wasn't assigned. Try again in a moment.",
  };
  const damage = (title: string, file: string) => writeFileSync(join(dirOf(title), '.audiobook', file), '{ damaged');

  it.each(['source', 'target'])('R2 answers 503 for a damaged library entry of the %s', async (side) => {
    libraryVoice('{ damaged');
    const lib = { overrideTtsVoices: { qwen: libSlot } };
    books([wren(side === 'source' ? lib : {})], [bob(side === 'target' ? lib : {})]);
    await expectRefused(() => copy(), 503, UNREADABLE);
  });

  it.each([
    ['source', 'cast.json'],
    ['source', 'state.json'],
    ['target', 'cast.json'],
    ['target', 'state.json'],
  ])('R2 answers 503 when the book the %s links to has a damaged %s', async (side, file) => {
    const link = linkTo(threeId, 'far');
    books(
      [side === 'source' ? character('wren', 'Wren', link) : wren()],
      [bob(side === 'target' ? link : {})],
    );
    writeBook('Book Three', threeId, [character('far', 'Far', { overrideTtsVoices: slot(SRC_KEY) })]);
    damage('Book Three', file);
    await expectRefused(() => copy(), 503, UNREADABLE);
  });

  it("R2 answers 503 when the source book's own cast.json is damaged", async () => {
    books([wren()], [bob()]);
    damage('Book One', 'cast.json');
    await expectRefused(() => copy(), 503, UNREADABLE);
  });

  const recordedAs = (language: string) => voice(`${SRC_KEY}.json`, JSON.stringify({ rev: 'r1', language }));
  const booksWithTargetIn = (language: string) => {
    writeBook('Book One', oneId, [wren()]);
    writeBook('Book Two', twoId, [bob()], language);
  };

  it('R3 refuses a voice recorded in another language than a non-English book', async () => {
    recordedAs('English');
    booksWithTargetIn('ru');
    await expectRefused(() => copy(), 409, {
      error:
        "This voice was designed for another language, so it can't read this book. Design a voice for Bob instead.",
      code: 'wrong_language',
    });
  });

  it.each([
    ['ru', 'Russian'],
    ['en', 'Russian'],
  ])('R3 copies onto a %s book a voice recorded as %s', async (bookLanguage, recorded) => {
    recordedAs(recorded);
    booksWithTargetIn(bookLanguage);
    expect((await copy()).status).toBe(200);
  });

  it('R4 asks before replacing a designed Coqui library voice, and keeps its slot', async () => {
    const coqui = { name: 'xtts-lib', libraryUuid: 'lib-coqui', provenance: 'designed' };
    books([wren()], [bob({ overrideTtsVoices: { coqui } })]);
    await expectRefused(() => copy(), 409, VOICE_EXISTS);
    expect((await copy({ replace: true })).status).toBe(200);
    expect(row('Book Two', 'bob').overrideTtsVoices.coqui).toEqual(coqui);
    expect(row('Book Two', 'bob').overrideTtsVoices.qwen.name).toBeTruthy();
  });

  it('R5 refuses while an analysis holds the target book', async () => {
    books([wren()], [bob()]);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const job = (await runBookJob(twoId, 'analysis', () => gate)) as { done: Promise<void> };
    try {
      await expectRefused(() => copy(), 409, {
        error: expect.stringContaining('Its cast is read-only until the analysis finishes'),
        code: 'book_busy',
      });
    } finally {
      finish();
      await job.done;
    }
  });

  it('S1 a linked row of a later book follows the copy, before and after its cast is saved', async () => {
    const maerin = character('maerin', 'Maerin', { voiceId: 'maerin' });
    writeBook('Book One', oneId, [wren(), maerin], 'en');
    writeBook('Book Two', twoId, [{ ...maerin, voiceState: 'reused', ...linkTo(oneId, 'maerin') }], 'en');
    expect((await copy({}, oneId, 'maerin')).status).toBe(200);
    const key = `qwen-${row('Book One', 'maerin').voiceUuid}`;
    expect(existsSync(join(qwenDir(), `${key}.pt`))).toBe(true);
    const rendersAs = async () => {
      const [c] = await hydrateCastReusedVoices([row('Book Two', 'maerin') as never]);
      return pickVoiceForEngine('qwen', c as never);
    };
    expect(await rendersAs()).toBe(key);

    const saved = await request(app)
      .put(`/api/books/${twoId}/state`)
      .send({ slice: 'cast', patch: { characters: rows('Book Two') } });
    expect(saved.status, saved.text).toBeLessThan(300);
    expect(row('Book Two', 'maerin').overrideTtsVoices.qwen.name).toBe(key);
    expect(row('Book Two', 'maerin').voiceUuid).toBe(row('Book One', 'maerin').voiceUuid);
    expect(await rendersAs()).toBe(key);

    const design = await request(app)
      .post(`/api/books/${twoId}/cast/design`)
      .send({ characterIds: ['maerin'], modelKey: 'qwen3-tts-0.6b' });
    expect(design.text).toContain('character_skipped');
    expect(await rendersAs()).toBe(key);
  });

  it('S2 separates two rows that share one voice file with no link, and leaves the file to the other', async () => {
    voice(`${SRC_KEY}__sad.pt`);
    voice(`${SRC_KEY}__sad.json`, '{"baseRev":"r1"}');
    const shared = { voiceUuid: 'u_src', overrideTtsVoices: slot(SRC_KEY, { variants: { sad: { name: `${SRC_KEY}__sad` } } }) };
    books([wren(), bob(shared)], [character('other', 'Other')]);
    const before = snapshot();
    const res = await copy({}, oneId);
    expect(res.status).toBe(200);
    expect(res.body.copied).toBe(true);
    const after = row('Book One', 'bob');
    expect(after.voiceUuid).not.toBe('u_src');
    /* The voice is the same one, so nothing Bob had is lost: his own variant comes along. */
    expect(after.overrideTtsVoices).toEqual(
      slot(`qwen-${after.voiceUuid}`, { variants: { sad: { name: `qwen-${after.voiceUuid}__sad` } } }),
    );
    expect(row('Book One', 'wren')).toEqual(wren());
    expect(snapshot().files.filter(([n]) => n.startsWith(SRC_KEY))).toEqual(before.files);
  });

  it('drops a bare voiceId of the source in another book', async () => {
    books([wren()], [bob({ voiceId: 'v_wren' })]);
    expect((await copy()).status).toBe(200);
    expect(row('Book Two', 'bob')).not.toHaveProperty('voiceId');
  });

  it('drops a link borrowed from a character that is not the source', async () => {
    books([wren()], [bob({ voiceId: 'v_else', matchedFrom: { bookTitle: 'Book One' } })]);
    expect((await copy()).status).toBe(200);
    expect(row('Book Two', 'bob')).not.toHaveProperty('voiceId');
    expect(row('Book Two', 'bob')).not.toHaveProperty('matchedFrom');
  });

  it.each([
    ['with', true],
    ['without', false],
  ])(
    "another character's voice on a marked row drops its shared link, %s a row of that id (#6283)",
    async (_w, holder) => {
      const wrenTwo = character('wren', 'Wren', { voiceId: 'wren' });
      const sparrow = character('wren-sparrow', 'Wren Sparrow', { voiceId: 'wren', sharedVoiceId: 'wren' });
      books([designedBob()], [...(holder ? [wrenTwo] : []), sparrow]);
      voice(`${BOB_KEY}.pt`);
      const res = await copy({ sourceCharacterId: 'bob' }, twoId, 'wren-sparrow');
      expect(res.status).toBe(200);
      expect(row('Book Two', 'wren-sparrow')).not.toHaveProperty('voiceId');
      expect(row('Book Two', 'wren-sparrow')).not.toHaveProperty('sharedVoiceId');
      if (holder) expect(row('Book Two', 'wren')).toEqual(wrenTwo);
    },
  );

  it('drops a matchedFrom that names no book from a row under its own id', async () => {
    books([wren()], [bob({ voiceId: 'bob', matchedFrom: { bookTitle: 'Book One' } })]);
    expect((await copy()).status).toBe(200);
    expect(row('Book Two', 'bob')).not.toHaveProperty('matchedFrom');
  });

  it("removes the target's staged preview of the voice it leaves, and no other row's", async () => {
    books([wren()], [designedBob()]);
    voice(`${BOB_KEY}.pt`);
    const mine = `${previewVoiceIdFor(BOB_KEY, twoId, 'bob')}.pt`;
    const theirs = `${previewVoiceIdFor(BOB_KEY, twoId, 'cal')}.pt`;
    voice(mine);
    voice(theirs);
    expect((await copy({ replace: true })).status).toBe(200);
    expect(existsSync(join(qwenDir(), mine))).toBe(false);
    expect(existsSync(join(qwenDir(), theirs))).toBe(true);
  });

  it('asks nothing about a borrowed slot whose voice file is gone', async () => {
    books([wren(), bob({ voiceId: 'wren', overrideTtsVoices: slot(SRC_KEY) })], [character('other', 'Other')]);
    const res = await copy({}, oneId);
    expect(res.status).toBe(200);
    expect(row('Book One', 'bob').overrideTtsVoices).toEqual(slot(`qwen-${row('Book One', 'bob').voiceUuid}`));
    expect(row('Book One', 'wren')).toEqual(wren());
  });
});
