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
  bookId = paths.makeBookId(AUTHOR, 'Standalones', TITLE);
  const bookDir = join(root, 'books', AUTHOR, 'Standalones', TITLE);
  castPath = paths.castJsonPath(bookDir);
  ptPath = paths.qwenVoicePtPath;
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

async function assign(characterId: string) {
  const res = await request(app)
    .post('/api/voice-library/lib-1/assign')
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

/* The suite shortens the wait before the second look; these run it as production does. */
describe('a voice out of sight for 75 ms', () => {
  const holder = globalThis as { castwrightDeletedVoiceRecheckMs?: number };
  const suiteWait = holder.castwrightDeletedVoiceRecheckMs;

  beforeEach(async () => {
    delete holder.castwrightDeletedVoiceRecheckMs;
    vi.resetModules();
    const { bookStateRouter } = await import('./book-state.js');
    app = express();
    app.use(express.json());
    app.use('/api/books', bookStateRouter);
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
