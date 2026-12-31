/* #6891 — a cast save from a page opened before a My voice was deleted must not bring the
   voice back, and must not be refused for it either. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* Every stat of a voice path is recorded. A path ending in `hidden` is absent for its first look
   only (OneDrive); one ending in `locked` answers EBUSY (another program). The path `away` is
   really renamed away for 75 ms from its first look. */
const fsFault = vi.hoisted(() => ({
  hidden: '',
  locked: '',
  away: '',
  looks: [] as string[],
  back: Promise.resolve(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (...args: Parameters<typeof actual.stat>) => {
    const path = String(args[0]);
    if (/[\\/](voice-library|voices)[\\/]/.test(path)) fsFault.looks.push(path);
    if (fsFault.hidden && path.endsWith(fsFault.hidden)) {
      fsFault.hidden = '';
      throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    }
    if (fsFault.away === path) {
      fsFault.away = '';
      renameSync(path, `${path}.away`);
      fsFault.back = new Promise((done) =>
        setTimeout(() => {
          renameSync(`${path}.away`, path);
          done();
        }, 75),
      );
    }
    if (fsFault.locked && path.endsWith(fsFault.locked)) {
      throw Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' });
    }
    return actual.stat(...args);
  };
  return { ...actual, default: { ...actual, stat }, stat };
});

type Row = Record<string, unknown> & {
  id: string;
  voiceUuid?: string;
  overrideTtsVoices?: Record<string, Record<string, unknown> | undefined>;
};

const AUTHOR = 'Gone Author';
const TITLE = 'Gone Book';
const moods = { angry: { name: 'qwen-lib-1__angry' } };
const libSlot = (engine: 'qwen' | 'coqui', provenance = 'designed', uuid = 'lib-1') => ({
  name: `${engine === 'qwen' ? 'qwen' : 'xtts'}-${uuid}`,
  libraryUuid: uuid,
  provenance,
});
const row = (id: string, extra: Record<string, unknown> = {}): Row => ({
  id,
  name: id,
  role: 'minor',
  color: '#abc',
  ttsEngine: 'qwen',
  ...extra,
});
/** A row on disk with no uuid, as the page holds it with one. */
const named = (extra: Record<string, unknown> = {}): Row =>
  row('wren', { voiceUuid: 'gone', overrideTtsVoices: { qwen: { name: 'qwen-gone' } }, ...extra });

let root: string;
let app: Express;
let bookId: string;
let castPath: string;
let ptPath: (name: string) => string;
let xttsPath: (name: string) => string;
let writeEntry: (uuid: string) => Promise<void>;
let entryPath: (uuid: string) => string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cast-save-deleted-voice-'));
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  writeFileSync(process.env.USER_SETTINGS_FILE, '{}');
  Object.assign(fsFault, { hidden: '', locked: '', away: '', looks: [] });
  vi.resetModules();

  const { bookStateRouter } = await import('./book-state.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const paths = await import('../workspace/paths.js');
  const library = await import('../workspace/voice-library.js');
  const { voicesRouter } = await import('./voices.js');
  bookId = paths.makeBookId(AUTHOR, 'Standalones', TITLE);
  const bookDir = join(root, 'books', AUTHOR, 'Standalones', TITLE);
  castPath = paths.castJsonPath(bookDir);
  ptPath = paths.qwenVoicePtPath;
  xttsPath = paths.xttsVoiceLatentsPath;
  entryPath = library.entryDir;
  writeEntry = async (voiceUuid) => {
    await library.writeEntry({
      voiceUuid,
      name: 'Library Voice',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  };

  mkdirSync(dirname(castPath), { recursive: true });
  writeFileSync(
    join(dirname(castPath), 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_gone',
      title: TITLE,
      author: AUTHOR,
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
  app.use('/api/voices', voicesRouter);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

const writeCast = (...characters: Row[]) => writeFileSync(castPath, JSON.stringify({ characters }));
const disk = (): Row[] => JSON.parse(readFileSync(castPath, 'utf8')).characters;
const writePt = (name: string) => {
  mkdirSync(dirname(ptPath(name)), { recursive: true });
  writeFileSync(ptPath(name), 'VOICE');
};
const save = (...characters: Row[]) =>
  request(app).put(`/api/books/${bookId}/state`).send({ slice: 'cast', patch: { characters } });
const page = async (): Promise<Row[]> =>
  (await request(app).get(`/api/books/${bookId}/state`)).body.cast.characters;

async function assign(characterId: string, uuid = 'lib-1') {
  const res = await request(app)
    .post(`/api/voice-library/${uuid}/assign`)
    .send({ bookId, characterId });
  expect(res.body).not.toHaveProperty('error');
  expect(res.status).toBe(200);
}
async function deleteVoice() {
  const asked = await request(app).delete('/api/voice-library/lib-1');
  const res = await request(app).delete(
    `/api/voice-library/lib-1?confirm=1&usageDigest=${asked.body.usageDigest}`,
  );
  expect(res.status).toBe(200);
}
/** Assign, open the old page, delete, then save the old page with one other change. */
async function staleSave(ids: string[], extra: Record<string, unknown> = {}, mood = false) {
  await writeEntry('lib-1');
  writePt('qwen-lib-1');
  writeCast(...ids.map((id) => row(id, extra)));
  for (const id of ids) await assign(id);
  if (mood) {
    writeCast(
      ...disk().map((c) => ({
        ...c,
        overrideTtsVoices: { qwen: { ...c.overrideTtsVoices?.qwen, variants: moods } },
      })),
    );
  }
  const old = await page();
  expect(old.map((c) => c.overrideTtsVoices?.qwen?.libraryUuid)).toEqual(ids.map(() => 'lib-1'));
  await deleteVoice();
  return save(...old.map((c) => ({ ...c, role: 'major' })));
}
/** The PUT the profile drawer's Save sends before the cast save. */
const override = (
  engine: string,
  name: string,
  extra: Record<string, unknown> = { scope: 'series', bookId, characterId: 'wren' },
) =>
  request(app)
    .put('/api/voices/wren/override')
    .send({ override: { engine, name }, ...extra });
/** Assign, open the old page, delete. */
async function oldPageOfADeletedVoice(): Promise<Row[]> {
  await writeEntry('lib-1');
  writePt('qwen-lib-1');
  writeCast(row('wren'), row('bob'));
  await assign('wren');
  const old = await page();
  await deleteVoice();
  return old;
}
/** The old page saves a change to Bob only. */
async function saveBobOnly(old: Row[]) {
  const res = await save(...old.map((c) => (c.id === 'bob' ? { ...c, role: 'major' } : c)));
  expect(res.body).not.toHaveProperty('error');
  expect(res.status).toBe(200);
  expect(disk().find((c) => c.id === 'bob')!.role).toBe('major');
  return disk().find((c) => c.id === 'wren')!;
}
function expectVoiceless(res: request.Response, ids: string[]) {
  expect(res.body).not.toHaveProperty('error');
  expect(res.status).toBe(200);
  for (const id of ids) {
    const stored = disk().find((c) => c.id === id)!;
    expect(stored.role).toBe('major');
    expect(stored.voiceUuid).toBeUndefined();
    expect(stored.overrideTtsVoices?.qwen).toBeUndefined();
    const answered = res.body.castVoices.find((c: Row) => c.id === id);
    expect(answered.voiceUuid).toBeUndefined();
    expect(answered.overrideTtsVoices?.qwen).toBeUndefined();
  }
}

describe('cast save from a page opened before a My voice was deleted (#6891)', () => {
  it('keeps the rest of the save and leaves the character without the voice', async () => {
    expectVoiceless(await staleSave(['wren']), ['wren']);
  });

  it('does the same with a voiceId on the row', async () => {
    expectVoiceless(await staleSave(['wren'], { voiceId: 'wren' }), ['wren']);
    expect(disk()[0].voiceId).toBe('wren');
  });

  it('does the same with a mood variant', async () => {
    expectVoiceless(await staleSave(['wren'], {}, true), ['wren']);
  });

  it('does the same for two characters that shared the voice', async () => {
    expectVoiceless(await staleSave(['wren', 'bob']), ['wren', 'bob']);
  });

  it('drops the Coqui slot of the deleted voice too', async () => {
    writeCast(row('wren'));
    const res = await save(
      row('wren', {
        role: 'major',
        overrideTtsVoices: { qwen: libSlot('qwen'), coqui: libSlot('coqui') },
      }),
    );
    expectVoiceless(res, ['wren']);
    expect(disk()[0].overrideTtsVoices).toEqual({});
  });

  it('"Only this book": keeps the voiceUuid the row has on disk', async () => {
    writeCast(row('wren', { voiceUuid: 'own', overrideTtsVoices: {} }));
    const res = await save(
      row('wren', { voiceUuid: 'own', overrideTtsVoices: { qwen: libSlot('qwen') } }),
    );
    expect(res.status).toBe(200);
    expect(disk()[0].voiceUuid).toBe('own');
    expect(disk()[0].overrideTtsVoices).toEqual({});
  });

  /* No route creates such a row, so it is seeded. */
  it('drops a new voiceUuid and its name-only Qwen slot, moods included', async () => {
    writeCast(row('wren'));
    const res = await save(
      named({ role: 'major', overrideTtsVoices: { qwen: { name: 'qwen-gone', variants: moods } } }),
    );
    expectVoiceless(res, ['wren']);
  });

  it("puts the row's stored Qwen slot back", async () => {
    writeCast(row('wren', { overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }));
    const res = await save(named());
    expect(res.status).toBe(200);
    expect(disk()[0].voiceUuid).toBeUndefined();
    expect(disk()[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-wren' } });
  });
});

describe('a voice that may still exist is saved as sent', () => {
  async function expectAsSent() {
    writeCast(row('wren'));
    expect((await save(named())).status).toBe(200);
    expect(disk()[0].voiceUuid).toBe('gone');
    expect(disk()[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-gone' } });
  }

  it('only the voice file exists', async () => {
    writePt('qwen-gone');
    await expectAsSent();
  });

  it('only the My voices entry exists', async () => {
    await writeEntry('gone');
    await expectAsSent();
  });

  it('the voice file is hidden for the first look only', async () => {
    writePt('qwen-gone');
    fsFault.hidden = 'qwen-gone.pt';
    await expectAsSent();
    expect(fsFault.hidden).toBe('');
  });

  it('the entry is hidden for the first look only', async () => {
    await writeEntry('gone');
    fsFault.hidden = entryPath('gone');
    await expectAsSent();
    expect(fsFault.hidden).toBe('');
  });

  it('the voice file is locked by another program', async () => {
    fsFault.locked = 'qwen-gone.pt';
    await expectAsSent();
  });

  it('the entry is locked by another program', async () => {
    fsFault.locked = entryPath('gone');
    await expectAsSent();
  });

  it('a row that is not on disk yet (first save of a new cast)', async () => {
    expect((await save(named())).status).toBe(200);
    expect(disk()[0].voiceUuid).toBe('gone');
  });
});

describe('a voice given after the delete survives a save from the old page', () => {
  it.each([
    ['kokoro', 'af_heart'],
    ['coqui', 'Ana Florence'],
    ['gemini', 'Kore'],
  ])('%s catalogue voice', async (engine, name) => {
    const old = await oldPageOfADeletedVoice();
    expect((await override(engine, name)).body).not.toHaveProperty('error');
    const wren = await saveBobOnly(old);
    expect(wren.ttsEngine).toBe(engine);
    expect(wren.overrideTtsVoices).toEqual({ [engine]: { name } });
  });

  it('another My voice', async () => {
    const old = await oldPageOfADeletedVoice();
    await writeEntry('lib-2');
    writePt('qwen-lib-2');
    await assign('wren', 'lib-2');
    const before = disk().find((c) => c.id === 'wren')!;
    const wren = await saveBobOnly(old);
    expect(wren.ttsEngine).toBe(before.ttsEngine);
    expect(wren.overrideTtsVoices).toEqual(before.overrideTtsVoices);
    expect(wren.overrideTtsVoices?.qwen?.libraryUuid).toBe('lib-2');
  });

  it('a new design', async () => {
    const old = await oldPageOfADeletedVoice();
    writePt('qwen-new');
    const designed = { voiceUuid: 'new', overrideTtsVoices: { qwen: { name: 'qwen-new' } } };
    writeCast(...disk().map((c) => (c.id === 'wren' ? { ...c, ...designed } : c)));
    expect(await saveBobOnly(old)).toMatchObject(designed);
  });

  it('keeps Kokoro as the engine when a design came before it', async () => {
    const old = await oldPageOfADeletedVoice();
    writePt('qwen-new');
    const overrideTtsVoices = { qwen: { name: 'qwen-new' }, kokoro: { name: 'af_heart' } };
    const given = { voiceUuid: 'new', ttsEngine: 'kokoro', overrideTtsVoices };
    writeCast(...disk().map((c) => (c.id === 'wren' ? { ...c, ...given } : c)));
    expect(await saveBobOnly(old)).toMatchObject(given);
  });

  it('an engine picked since, with the voice on Auto', async () => {
    const old = await oldPageOfADeletedVoice();
    const other = (await page()).map((c) =>
      c.id === 'wren' ? { ...c, ttsEngine: 'coqui' } : c,
    ) as Row[];
    expect((await save(...other)).body).not.toHaveProperty('error');
    expect(disk().find((c) => c.id === 'wren')!.ttsEngine).toBe('coqui');
    const asOld = old.map((c) => (c.id === 'wren' ? { ...c, ttsEngine: null } : c)) as Row[];
    expect((await saveBobOnly(asOld)).ttsEngine).toBe('coqui');
  });

  it('"Default" and a new voice, the old page holding Kokoro', async () => {
    await writeEntry('lib-1');
    writePt('qwen-lib-1');
    const kokoro = { name: 'af_heart' };
    writeCast(
      row('wren', { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro } }),
      row('bob'),
    );
    await assign('wren');
    const old = await page();
    expect(old.find((c) => c.id === 'wren')!.ttsEngine).toBe('kokoro');
    await deleteVoice();
    await writeEntry('lib-2');
    writePt('qwen-lib-2');
    await assign('wren', 'lib-2');
    writeCast(...disk().map((c) => (c.id === 'wren' ? { ...c, ttsEngine: undefined } : c)));
    const wren = await saveBobOnly(old);
    expect(wren.ttsEngine).toBeUndefined();
    expect(wren.overrideTtsVoices?.qwen?.libraryUuid).toBe('lib-2');
  });

  it('saves an engine picked in the old page on the second try', async () => {
    const old = await oldPageOfADeletedVoice();
    const picked = (rows: Row[]) =>
      rows.map((c) => (c.id === 'wren' ? { ...c, ttsEngine: 'coqui' } : c)) as Row[];
    expect((await save(...picked(old))).status).toBe(200);
    expect(disk().find((c) => c.id === 'wren')!.ttsEngine).toBe('qwen');
    expect((await save(...picked(await page()))).status).toBe(200);
    expect(disk().find((c) => c.id === 'wren')!.ttsEngine).toBe('coqui');
  });

  it('keeps a Kokoro voice picked in the old page itself', async () => {
    const old = await oldPageOfADeletedVoice();
    const picked = { kokoro: { name: 'af_bella' } };
    /* The picker writes it to disk before the page saves. */
    expect((await override('kokoro', 'af_bella')).body).not.toHaveProperty('error');
    const res = await save(
      ...old.map((c) =>
        c.id === 'wren'
          ? { ...c, ttsEngine: 'kokoro', overrideTtsVoices: { ...c.overrideTtsVoices, ...picked } }
          : c,
      ),
    );
    expect(res.status).toBe(200);
    const wren = disk().find((c) => c.id === 'wren')!;
    expect(wren.ttsEngine).toBe('kokoro');
    expect(wren.overrideTtsVoices).toEqual(picked);
  });

  it('does not bring back a slot the page removed, on a row with nothing to drop', async () => {
    const kokoro = { name: 'af_heart' };
    writeCast(row('wren', { overrideTtsVoices: { kokoro, gemini: { name: 'Kore' } } }));
    expect((await save(row('wren', { overrideTtsVoices: { kokoro } }))).status).toBe(200);
    expect(disk()[0].overrideTtsVoices).toEqual({ kokoro });
  });
});

describe('a save drops only what was deleted', () => {
  const coqui = { name: 'Ana Florence' };

  it('keeps a Coqui catalogue slot on a row whose new voiceUuid is gone', async () => {
    writeCast(row('wren'));
    const res = await save(named({ overrideTtsVoices: { qwen: { name: 'qwen-gone' }, coqui } }));
    expect(res.status).toBe(200);
    expect(disk()[0].overrideTtsVoices).toEqual({ coqui });
  });

  it('keeps the engine of a row that is not on disk yet', async () => {
    const res = await save(row('wren', { overrideTtsVoices: { qwen: libSlot('qwen') } }));
    expect(res.status).toBe(200);
    expect(disk()[0].ttsEngine).toBe('qwen');
    expect(disk()[0].overrideTtsVoices).toEqual({});
  });

  it('keeps a voiceUuid no path can be built from', async () => {
    writeCast(row('wren'));
    expect((await save(named({ voiceUuid: '..' }))).status).toBe(200);
    expect(disk()[0].voiceUuid).toBe('..');
  });

  it('keeps a voiceUuid that has only its Coqui voice file', async () => {
    const xtts = xttsPath('xtts-gone');
    mkdirSync(dirname(xtts), { recursive: true });
    writeFileSync(xtts, 'VOICE');
    writeCast(row('wren'));
    expect((await save(named())).status).toBe(200);
    expect(disk()[0].voiceUuid).toBe('gone');
  });
});

describe("the drawer's Save on an old page (PUT /override)", () => {
  async function expectNotWritten(res: request.Response, before: string) {
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('voice_deleted');
    expect(res.body.error).toBe('That voice was deleted, so it was not saved.');
    expect(readFileSync(castPath, 'utf8')).toBe(before);
  }

  it.each([
    ['series', () => ({ scope: 'series', bookId, characterId: 'wren' })],
    ['book', () => ({ scope: 'book', bookId })],
    ['workspace, no book named', () => ({})],
  ])('writes nothing for a deleted voice (scope %s)', async (_name, extra) => {
    await oldPageOfADeletedVoice();
    const before = readFileSync(castPath, 'utf8');
    await expectNotWritten(await override('qwen', 'qwen-lib-1', extra()), before);
  });

  it('leaves the character voiceless when the cast save comes first', async () => {
    const old = await oldPageOfADeletedVoice();
    await saveBobOnly(old);
    const before = readFileSync(castPath, 'utf8');
    await expectNotWritten(await override('qwen', 'qwen-lib-1'), before);
  });

  /** A second confirmed book beside the fixture's; returns its id and cast path. */
  async function otherBook(series: string, title: string, rows: Row[]) {
    const paths = await import('../workspace/paths.js');
    const state = JSON.parse(readFileSync(join(dirname(castPath), 'state.json'), 'utf8'));
    const dir = join(root, 'books', AUTHOR, series, title);
    const id = paths.makeBookId(AUTHOR, series, title);
    mkdirSync(dirname(paths.castJsonPath(dir)), { recursive: true });
    writeFileSync(
      paths.stateJsonPath(dir),
      JSON.stringify({
        ...state,
        bookId: id,
        title,
        series,
        isStandalone: series === 'Standalones',
      }),
    );
    writeFileSync(paths.castJsonPath(dir), JSON.stringify({ characters: rows }));
    return { id, cast: paths.castJsonPath(dir) };
  }

  it('writes nothing on a series mate either', async () => {
    const home = await otherBook('Saga', 'Home', [row('wren')]);
    const mate = await otherBook('Saga', 'Mate', [row('wren')]);
    const read = () => [home, mate].map((b) => readFileSync(b.cast, 'utf8'));
    const before = read();
    const res = await override('qwen', 'qwen-lib-1', {
      scope: 'series',
      bookId: home.id,
      characterId: 'wren',
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('voice_deleted');
    expect(read()).toEqual(before);
  });

  it('answers with success when the name is the own key of one row and not of another', async () => {
    writeCast(row('wren'));
    const mate = await otherBook('Standalones', 'Mate', [row('wren', { voiceUuid: 'u-mate' })]);
    const before = readFileSync(mate.cast, 'utf8');
    const res = await override('qwen', 'qwen-wren', {});
    expect(res.status).toBe(204);
    expect(disk()[0].overrideTtsVoices?.qwen?.name).toBe('qwen-wren');
    expect(readFileSync(mate.cast, 'utf8')).toBe(before);
  });

  async function expectWritten(name: string) {
    const res = await override('qwen', name);
    expect(res.body).not.toHaveProperty('error');
    expect(res.status).toBe(204);
    expect(disk()[0].overrideTtsVoices?.qwen?.name).toBe(name);
  }

  it('writes a voice that has only its My voices entry', async () => {
    await writeEntry('lib-1');
    writeCast(row('wren'));
    await expectWritten('qwen-lib-1');
  });

  it.each([
    ['only its voice file', () => {}],
    ['a file hidden for the first look only', () => void (fsFault.hidden = 'qwen-other.pt')],
    ['a file locked by another program', () => void (fsFault.locked = 'qwen-other.pt')],
  ])('writes a voice with %s', async (_name, fault) => {
    writePt('qwen-other');
    writeCast(row('wren'));
    fault();
    await expectWritten('qwen-other');
  });

  it("writes the row's own key with no file and no entry", async () => {
    writeCast(row('wren'));
    await expectWritten('qwen-wren');
  });

  it('writes the name the row already has, with no file and no entry', async () => {
    writeCast(row('wren', { overrideTtsVoices: { qwen: { name: 'qwen-Old Wren' } } }));
    await expectWritten('qwen-Old Wren');
  });
});

/* The old page holds an engine and earlier slots of its own; the voice given since must stand. */
describe('the voice given since the delete stands, whatever the old page holds', () => {
  const EARLIER: Record<string, string> = {
    kokoro: 'af_heart',
    coqui: 'Claribel Dervla',
    gemini: 'Puck',
  };
  const GIVEN: Record<string, string> = { kokoro: 'am_adam', coqui: 'Ana Florence', gemini: 'Kore' };
  const wrenOnDisk = () => disk().find((c) => c.id === 'wren')!;

  /** A row with `start`, assigned a My voice, then deleted. `pageEngine` is what the page holds. */
  async function oldPage(start: Record<string, unknown>, pageEngine: string | null) {
    await writeEntry('lib-1');
    writePt('qwen-lib-1');
    writeCast(row('wren', start), row('bob'));
    await assign('wren');
    const old = await page();
    await deleteVoice();
    return old.map((c) => (c.id === 'wren' ? { ...c, ttsEngine: pageEngine } : c)) as Row[];
  }
  async function expectStands(old: Row[]) {
    const { ttsEngine, overrideTtsVoices } = wrenOnDisk();
    await saveBobOnly(old);
    expect({
      ttsEngine: wrenOnDisk().ttsEngine,
      overrideTtsVoices: wrenOnDisk().overrideTtsVoices,
    }).toEqual({ ttsEngine, overrideTtsVoices });
  }

  const catalogue = ['kokoro', 'coqui', 'gemini'].flatMap((engine) =>
    ['qwen', null, engine].flatMap((pageEngine) =>
      [false, true].map((earlier) => [engine, String(pageEngine), earlier] as const),
    ),
  );
  it.each(catalogue)('%s, page engine %s, an earlier one: %s', async (engine, held, earlier) => {
    const pageEngine = held === 'null' ? null : held;
    const start = earlier ? { overrideTtsVoices: { [engine]: { name: EARLIER[engine] } } } : {};
    const old = await oldPage({ ttsEngine: pageEngine, ...start }, pageEngine);
    expect((await override(engine, GIVEN[engine])).body).not.toHaveProperty('error');
    expect(wrenOnDisk().overrideTtsVoices?.[engine]?.name).toBe(GIVEN[engine]);
    await expectStands(old);
  });

  it.each(['qwen', 'null', 'kokoro'])('a new design, page engine %s', async (held) => {
    const old = await oldPage({}, held === 'null' ? null : held);
    writePt('qwen-new');
    const given = {
      voiceUuid: 'new',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-new' } },
    };
    writeCast(...disk().map((c) => (c.id === 'wren' ? { ...c, ...given } : c)));
    await expectStands(old);
  });

  it.each(['qwen', 'null'])('a new My voice, page engine %s', async (held) => {
    const old = await oldPage({}, held === 'null' ? null : held);
    await writeEntry('lib-2');
    writePt('qwen-lib-2');
    await assign('wren', 'lib-2');
    await expectStands(old);
  });
});

/* Every cell of the rule, on the function. `lib` is the deleted My voice: the page's slot that is
   dropped. K, K2: two Kokoro voices; Q: a Qwen design given since; X: an XTTS slot of the deleted
   voice; C: a Coqui catalogue voice. */
describe('which engine and slot a row that lost a voice ends up with', () => {
  const lib = libSlot('qwen');
  const V = {
    lib,
    X: libSlot('coqui'),
    K: { name: 'af_heart' },
    K2: { name: 'am_adam' },
    Q: { name: 'qwen-wren' },
    C: { name: 'Ana Florence' },
  };
  type Cell = [
    stored: string | null | undefined,
    storedSlots: (keyof typeof V)[],
    page: string | null | undefined,
    pageSlots: (keyof typeof V)[],
    wantEngine: string | null | undefined,
    wantSlots: (keyof typeof V)[],
  ];
  const ENGINE = { lib: 'qwen', X: 'coqui', K: 'kokoro', K2: 'kokoro', Q: 'qwen', C: 'coqui' };
  const map = (keys: (keyof typeof V)[]) => Object.fromEntries(keys.map((k) => [ENGINE[k], V[k]]));

  const cells: Cell[] = [
    // the row is on disk: the stored engine stands, a stored none included
    [undefined, [], undefined, ['lib'], undefined, []],
    [undefined, [], null, ['lib'], undefined, []],
    [undefined, [], 'qwen', ['lib'], undefined, []],
    [undefined, [], 'kokoro', ['lib'], undefined, []],
    [null, [], 'qwen', ['lib'], null, []],
    ['qwen', [], 'qwen', ['lib'], 'qwen', []],
    ['qwen', [], null, ['lib'], 'qwen', []],
    ['qwen', [], 'kokoro', ['lib'], 'qwen', []],
    ['kokoro', [], 'qwen', ['lib'], 'kokoro', []],
    ['kokoro', [], null, ['lib'], 'kokoro', []],
    // stored slots stand too
    ['kokoro', ['K2'], 'qwen', ['lib'], 'kokoro', ['K2']],
    ['kokoro', ['K2'], null, ['lib'], 'kokoro', ['K2']],
    ['kokoro', ['K2'], undefined, ['lib'], 'kokoro', ['K2']],
    ['kokoro', ['K2'], 'kokoro', ['lib', 'K'], 'kokoro', ['K2']],
    ['kokoro', ['K2'], 'qwen', ['lib', 'K'], 'kokoro', ['K2']],
    ['kokoro', ['K2'], null, ['lib', 'K'], 'kokoro', ['K2']],
    ['kokoro', ['K2'], 'coqui', ['lib', 'K', 'C'], 'kokoro', ['K2', 'C']],
    ['qwen', ['Q'], 'qwen', ['lib'], 'qwen', ['Q']],
    ['qwen', ['Q'], null, ['lib'], 'qwen', ['Q']],
    ['qwen', ['Q'], 'kokoro', ['lib', 'K'], 'qwen', ['Q', 'K']],
    // a stored slot of another engine stays
    ['qwen', ['K2'], null, ['lib'], 'qwen', ['K2']],
    ['qwen', ['K2'], 'kokoro', ['lib', 'K'], 'qwen', ['K2']],
    [null, ['K2'], 'kokoro', ['lib', 'K'], null, ['K2']],
    [undefined, ['K2'], null, ['lib'], undefined, ['K2']],
    ['coqui', ['Q'], 'kokoro', ['lib'], 'coqui', ['Q']],
    // the page's own slot, one disk does not have, is added
    ['qwen', [], 'kokoro', ['lib', 'K'], 'qwen', ['K']],
    // both clone engines of the deleted voice
    ['kokoro', ['K2'], 'coqui', ['lib', 'X'], 'kokoro', ['K2']],
    [undefined, [], 'coqui', ['lib', 'X'], undefined, []],
  ];

  it.each(cells)(
    'stored %s %j, page %s %j',
    async (stored, storedSlots, pageEngine, pageSlots, wantEngine, wantSlots) => {
      const { dropDeletedVoicesOnCastWrite } = await import('../workspace/preserve-cast-voices.js');
      const old = row('wren', { ttsEngine: stored, overrideTtsVoices: map(storedSlots) });
      const inc = row('wren', { ttsEngine: pageEngine, overrideTtsVoices: map(pageSlots) });
      const [out] = await dropDeletedVoicesOnCastWrite([old], [inc]);
      expect({ ttsEngine: out.ttsEngine, slots: out.overrideTtsVoices }).toEqual({
        ttsEngine: wantEngine,
        slots: map(wantSlots),
      });
    },
  );
});

describe('looking for a voice', () => {
  it('stops at the first place found, without a second look', async () => {
    const { voiceIsGone } = await import('../workspace/preserve-cast-voices.js');
    writePt('qwen-other');
    fsFault.looks.length = 0;
    expect(await voiceIsGone('other')).toBe(false);
    expect(fsFault.looks).toEqual([entryPath('other'), ptPath('qwen-other')]);
  });

  it('looks at every place twice before it says gone', async () => {
    const { voiceIsGone } = await import('../workspace/preserve-cast-voices.js');
    fsFault.looks.length = 0;
    expect(await voiceIsGone('other')).toBe(true);
    const places = [entryPath('other'), ptPath('qwen-other'), xttsPath('xtts-other')];
    expect(fsFault.looks).toEqual([...places, ...places]);
  });
});

/* The suite shortens the wait before the second look; these run it as production does. */
describe('a voice out of sight for 75 ms', () => {
  const holder = globalThis as { castwrightDeletedVoiceRecheckMs?: number };
  const suiteWait = holder.castwrightDeletedVoiceRecheckMs;

  beforeEach(async () => {
    delete holder.castwrightDeletedVoiceRecheckMs;
    vi.resetModules();
    const { bookStateRouter } = await import('./book-state.js');
    const { voicesRouter } = await import('./voices.js');
    app = express();
    app.use(express.json());
    app.use('/api/books', bookStateRouter);
    app.use('/api/voices', voicesRouter);
  });
  afterEach(async () => {
    await fsFault.back;
    holder.castwrightDeletedVoiceRecheckMs = suiteWait;
  });

  it('keeps a voiceUuid whose voice file is renamed away', async () => {
    writePt('qwen-gone');
    writeCast(row('wren'));
    fsFault.away = ptPath('qwen-gone');
    expect((await save(named())).status).toBe(200);
    expect(fsFault.away).toBe('');
    expect(disk()[0].voiceUuid).toBe('gone');
    expect(disk()[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-gone' } });
  });

  it('writes an override whose voice file is renamed away', async () => {
    writePt('qwen-other');
    writeCast(row('wren'));
    fsFault.away = ptPath('qwen-other');
    expect((await override('qwen', 'qwen-other')).status).toBe(204);
    expect(fsFault.away).toBe('');
    expect(disk()[0].overrideTtsVoices?.qwen?.name).toBe('qwen-other');
  });

  it('still refuses a libraryUuid slot whose entry folder is renamed away', async () => {
    await writeEntry('lib-1');
    writeCast(row('wren'));
    const before = readFileSync(castPath, 'utf8');
    fsFault.away = entryPath('lib-1');
    const res = await save(row('wren', { overrideTtsVoices: { qwen: libSlot('qwen') } }));
    expect(fsFault.away).toBe('');
    expect(res.status).toBe(409);
    expect(readFileSync(castPath, 'utf8')).toBe(before);
  });
});

describe('what the cast save still refuses', () => {
  async function expectRefused(slot: ReturnType<typeof libSlot>) {
    writeCast(row('wren'), row('bob', { overrideTtsVoices: { qwen: libSlot('qwen') } }));
    const before = readFileSync(castPath, 'utf8');
    const res = await save(row('wren', { overrideTtsVoices: { qwen: slot } }), disk()[1]);
    expect(res.status).toBe(409);
    expect(readFileSync(castPath, 'utf8')).toBe(before);
  }

  it("somebody else's existing voice", async () => {
    await writeEntry('lib-1');
    writePt('qwen-lib-1');
    await expectRefused(libSlot('qwen'));
  });

  it('a voice with a file and no entry', async () => {
    writePt('qwen-lib-1');
    await expectRefused(libSlot('qwen'));
    expect(existsSync(entryPath('lib-1'))).toBe(false);
  });

  it('a voice with an entry and no file', async () => {
    await writeEntry('lib-1');
    await expectRefused(libSlot('qwen'));
  });

  it('a voice it cannot look at', async () => {
    fsFault.locked = entryPath('lib-1');
    await expectRefused(libSlot('qwen'));
  });

  it('a deleted cloned voice (known limit)', async () => {
    await expectRefused(libSlot('qwen', 'cloned'));
  });
});

describe('a normal save', () => {
  it('looks no voice up when no row gains a voiceUuid or a library slot', async () => {
    const rows = [
      row('wren', { voiceUuid: 'u-wren', overrideTtsVoices: { qwen: { name: 'qwen-u-wren' } } }),
      row('bob', { overrideTtsVoices: { qwen: libSlot('qwen') } }),
      row('ann'),
    ];
    writeCast(...rows);
    fsFault.looks.length = 0;
    expect((await save(...rows.map((c) => ({ ...c, role: 'major' })))).status).toBe(200);
    expect(fsFault.looks.filter((p) => /lib-1|u-wren/.test(p))).toEqual([]);
  });
});
