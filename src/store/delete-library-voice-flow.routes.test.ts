// @vitest-environment node
/* #6891 — the two ways an edit can get past the hold after a My voice is deleted, through the
   real delete flow, save queue and routes. The server modules are imported by name string, so
   `vitest --changed` does not follow them. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'cw-6891-'));
process.env.WORKSPACE_DIR = root;
process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
writeFileSync(process.env.USER_SETTINGS_FILE, '{}');
vi.stubEnv('VITE_USE_MOCKS', 'false');

const realFetch = globalThis.fetch;
let base = '';
let server: { close: () => void };
let gate: ((url: string, method: string, go: () => Promise<Response>) => Promise<Response>) | null =
  null;
beforeAll(async () => {
  const express = (await import('../../server/node_modules/express/index.js' as string)).default;
  const { bookStateRouter } = await import('../../server/src/routes/book-state' as string);
  const { voiceLibraryRouter } = await import('../../server/src/routes/voice-library' as string);
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/books', bookStateRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
  await new Promise<void>((r) => {
    const s = app.listen(0, () => {
      base = `http://127.0.0.1:${s.address().port}`;
      server = s;
      r();
    });
  });
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = String(input);
    const go = () => realFetch(url.startsWith('/') ? base + url : url, init);
    return gate ? gate(url, init?.method ?? 'GET', go) : go();
  });
  /* The routes' first import is slow on a loaded machine. */
}, 60_000);
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let n = 0;

/** A book whose Wren has been given a My voice the normal way. */
async function book() {
  const { makeBookId, qwenVoicePtPath } = await import('../../server/src/workspace/paths' as string);
  const { writeEntry } = await import('../../server/src/workspace/voice-library' as string);
  const title = `Book ${++n}`;
  const voiceUuid = `lib-${n}`;
  const bookId = makeBookId('A', 'Standalones', title);
  const dir = join(root, 'books', 'A', 'Standalones', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m${n}`,
      title,
      author: 'A',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'x');
  const castPath = join(dir, '.audiobook', 'cast.json');
  writeFileSync(
    castPath,
    JSON.stringify({
      characters: [
        { id: 'wren', name: 'wren', role: '', color: 'narrator', attributes: [], ttsEngine: 'qwen' },
      ],
    }),
  );
  writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), '{"sentences":[]}');
  await writeEntry({
    voiceUuid,
    name: 'Library Voice',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const pt = qwenVoicePtPath(`qwen-${voiceUuid}`);
  mkdirSync(dirname(pt), { recursive: true });
  writeFileSync(pt, 'VOICE');
  const assigned = await fetch(`/api/voice-library/${voiceUuid}/assign`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bookId, characterId: 'wren' }),
  });
  expect(assigned.status).toBe(200);
  const wren = () => JSON.parse(readFileSync(castPath, 'utf8')).characters[0];
  expect(wren().overrideTtsVoices.qwen.libraryUuid).toBe(voiceUuid);
  return { bookId, voiceUuid, wren };
}

async function open(bookId: string) {
  const [{ api }, ui, cast, ms, ch, cl, bm, no, lb, vl, vs, pm, flow] = await Promise.all([
    import('../lib/api'),
    import('./ui-slice'),
    import('./cast-slice'),
    import('./manuscript-slice'),
    import('./chapters-slice'),
    import('./change-log-slice'),
    import('./book-meta-slice'),
    import('./notifications-slice'),
    import('./loaded-book-slice'),
    import('./voice-library-slice'),
    import('./voices-slice'),
    import('./persistence-middleware'),
    import('./delete-library-voice-flow'),
  ]);
  const store = configureStore({
    reducer: combineReducers({
      settings: () => ({ autosaveDebounceMs: 1 }),
      ui: ui.uiSlice.reducer,
      cast: cast.castSlice.reducer,
      manuscript: ms.manuscriptSlice.reducer,
      chapters: ch.chaptersSlice.reducer,
      changeLog: cl.changeLogSlice.reducer,
      bookMeta: bm.bookMetaSlice.reducer,
      notifications: no.notificationsSlice.reducer,
      loadedBook: lb.loadedBookSlice.reducer,
      voiceLibrary: vl.voiceLibrarySlice.reducer,
      voices: vs.voicesSlice.reducer,
    }),
    middleware: (g) => g({ serializableCheck: false }).concat(pm.persistenceMiddleware),
  });
  const d = store.dispatch as (a: unknown) => any;
  d(ui.uiSlice.actions.openBook({ id: bookId, status: 'cast_pending' }));
  d(ms.manuscriptActions.resetForBook(bookId));
  /* What Layout's full read does: stamp, read, learn the revisions, hydrate. */
  async function read() {
    const seq = d(pm.beginFullRead(bookId));
    const res: any = await api.getBookState(bookId);
    d(pm.learnSliceRevisions(bookId, res.sliceRevisions, seq));
    d(
      ms.manuscriptActions.hydrateFromBookState({
        state: res.state,
        sentences: res.manuscriptEdits.sentences,
      }),
    );
    d(cast.castActions.hydrateCharacters(res.cast.characters));
  }
  await read();
  const wren = () => (store.getState() as any).cast.characters[0];
  return {
    read,
    wren,
    held: () => lb.selectCastHeld(store.getState() as any, bookId),
    del: (voiceUuid: string, usageDigest?: string) =>
      d(flow.deleteLibraryVoiceFlow({ voiceUuid, usageDigest })) as Promise<any>,
    async editAndSave() {
      d(cast.castActions.updateCharacter({ ...wren(), color: 'peach' }));
      await (d(pm.flushBookPersistence(bookId)) as Promise<unknown>);
    },
  };
}

const latch = () => {
  let open!: () => void;
  const passed = new Promise<void>((r) => (open = r));
  return { open, passed };
};
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
const isYes = (url: string, method: string) => method === 'DELETE' && url.includes('confirm');

function expectEditedAndVoiceless(row: any) {
  expect(row.color).toBe('peach');
  expect(row.voiceUuid).toBeUndefined();
  expect(row.overrideTtsVoices?.qwen).toBeUndefined();
}

it('real routes: an edit saved after a second yes, past a full read, does not bring the voice back', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const b = await book();
  const page = await open(b.bookId);
  const { usageDigest } = await page.del(b.voiceUuid);

  gate = async (url, method, go) => {
    if (!isYes(url, method)) return go();
    throw new TypeError('Failed to fetch');
  };
  expect((await page.del(b.voiceUuid, usageDigest)).kind).toBe('failed');

  const send = latch();
  const answer = latch();
  let arrived = false;
  let cleared = false;
  gate = async (url, method, go) => {
    if (!isYes(url, method)) return go();
    arrived = true;
    await send.passed;
    const res = await go();
    cleared = true;
    await answer.passed;
    return res;
  };
  const again = page.del(b.voiceUuid, usageDigest);
  await until(() => expect(arrived).toBe(true));
  await page.read(); // the user goes back to the book, before the server cleared it
  expect(page.held()).toBe(false);
  send.open();
  await until(() => expect(cleared).toBe(true));

  await page.editAndSave();

  expectEditedAndVoiceless(b.wren());
  expectEditedAndVoiceless(page.wren());
  answer.open();
  expect((await again).kind).toBe('deleted');
  gate = null;
}, 30_000);

it('real routes: an edit saved after a yes lost its answer and the server then finished', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const b = await book();
  const page = await open(b.bookId);
  const { usageDigest } = await page.del(b.voiceUuid);

  let finish: (() => Promise<Response>) | undefined;
  gate = async (url, method, go) => {
    if (!isYes(url, method)) return go();
    finish = go;
    throw new TypeError('Failed to fetch');
  };
  expect((await page.del(b.voiceUuid, usageDigest)).kind).toBe('failed');
  await page.read(); // the full read lands before the server's clear
  expect(page.held()).toBe(false);
  gate = null;
  expect((await finish!()).status).toBe(200);
  expect(page.wren().overrideTtsVoices.qwen.libraryUuid).toBe(b.voiceUuid);

  await page.editAndSave();

  expectEditedAndVoiceless(b.wren());
  expectEditedAndVoiceless(page.wren());
}, 30_000);
