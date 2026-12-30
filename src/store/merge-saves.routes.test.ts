// @vitest-environment node
/* #6866 — the save queue and `mergeKeepingSaves` against the real routes, on a temporary
   workspace: what a mocked disk cannot show is what the server's own handlers write. The
   server modules are imported by name string, so `vitest --changed` does not follow them. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'cw-6866-'));
process.env.WORKSPACE_DIR = root;
process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
vi.stubEnv('VITE_USE_MOCKS', 'false');

const realFetch = globalThis.fetch;
let base = '';
let server: { close: () => void };
let gate: ((url: string, method: string, go: () => Promise<Response>) => Promise<Response>) | null =
  null;
beforeAll(async () => {
  const express = (await import('../../server/node_modules/express/index.js' as string)).default;
  const { bookStateRouter } = await import('../../server/src/routes/book-state' as string);
  const { castMergeRouter } = await import('../../server/src/routes/cast-merge' as string);
  const { castCreateRouter } = await import('../../server/src/routes/cast-create' as string);
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', castMergeRouter);
  app.use('/api/books', castCreateRouter);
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
});
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let n = 0;

async function book() {
  const { makeBookId } = await import('../../server/src/workspace/paths' as string);
  const title = `Book ${++n}`;
  const bookId = makeBookId('A', 'Standalones', title);
  const dir = join(root, 'books', 'A', 'Standalones', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  const ch = (id: string) => ({ id, name: id, role: '', color: 'narrator' });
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
      chapters: [{ id: 1, title: 'One', slug: '01-one' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'x');
  writeFileSync(
    join(dir, '.audiobook', 'cast.json'),
    JSON.stringify({ characters: ['amy', 'wren', 'marcus'].map(ch) }),
  );
  writeFileSync(
    join(dir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({
      sentences: [
        { id: 1, chapterId: 1, characterId: 'amy', text: 'a' },
        { id: 2, chapterId: 1, characterId: 'wren', text: 'b' },
      ],
    }),
  );
  const disk = () => ({
    lines: JSON.parse(
      readFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), 'utf8'),
    ).sentences.map((s: any) => [s.characterId, s.emotion ?? '']),
    cast: JSON.parse(readFileSync(join(dir, '.audiobook', 'cast.json'), 'utf8')).characters.map(
      (c: any) => [c.id, c.color],
    ),
  });
  return { bookId, disk };
}

async function open(bookId: string, autosaveDebounceMs: number) {
  const [{ api }, ui, cast, ms, ch, cl, bm, no, lb, pm, gatem] = await Promise.all([
    import('../lib/api'),
    import('./ui-slice'),
    import('./cast-slice'),
    import('./manuscript-slice'),
    import('./chapters-slice'),
    import('./change-log-slice'),
    import('./book-meta-slice'),
    import('./notifications-slice'),
    import('./loaded-book-slice'),
    import('./persistence-middleware'),
    import('./cast-gate'),
  ]);
  const store = configureStore({
    reducer: combineReducers({
      settings: () => ({ autosaveDebounceMs }),
      ui: ui.uiSlice.reducer,
      cast: cast.castSlice.reducer,
      manuscript: ms.manuscriptSlice.reducer,
      chapters: ch.chaptersSlice.reducer,
      changeLog: cl.changeLogSlice.reducer,
      bookMeta: bm.bookMetaSlice.reducer,
      notifications: no.notificationsSlice.reducer,
      loadedBook: lb.loadedBookSlice.reducer,
    }),
    middleware: (g) => g({ serializableCheck: false }).concat(pm.persistenceMiddleware),
  });
  const d = store.dispatch as (a: unknown) => any;
  d(ui.uiSlice.actions.openBook({ id: bookId, status: 'cast_pending' }));
  const seq = d(pm.beginFullRead(bookId));
  const res: any = await api.getBookState(bookId);
  d(pm.learnSliceRevisions(bookId, res.sliceRevisions, seq));
  d(ms.manuscriptActions.resetForBook(bookId));
  d(
    ms.manuscriptActions.hydrateFromBookState({
      state: res.state,
      sentences: res.manuscriptEdits.sentences,
    }),
  );
  d(cast.castActions.hydrateCharacters(res.cast.characters));
  return {
    merge: () =>
      d(
        gatem.mergeKeepingSaves(
          bookId,
          { sourceId: 'wren', targetId: 'marcus' },
          () => api.mergeCharacters({ bookId, sourceId: 'wren', targetId: 'marcus' }),
          (r: any) => r.characters,
        ),
      ) as Promise<void>,
    edit() {
      d(ms.manuscriptActions.setSentenceEmotion({ chapterId: 1, sentenceId: 1, emotion: 'angry' }));
      const m = (store.getState() as any).cast.characters.find((c: any) => c.id === 'marcus');
      d(cast.castActions.updateCharacter({ ...m, color: 'peach' }));
    },
  };
}

const WANT = {
  lines: [
    ['amy', 'angry'],
    ['marcus', ''],
  ],
  cast: [
    ['amy', 'narrator'],
    ['marcus', 'peach'],
  ],
};

const latch = () => {
  let open!: () => void;
  const passed = new Promise<void>((r) => (open = r));
  return { open, passed };
};
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });

it.each([
  'queued',
  'saved before the server merged',
  'saved after the server merged',
  'in transit',
  'saved, then a character created on the server',
])(
  'real routes: an edit %s',
  async (stage) => {
    const b = await book();
    /* A queued edit is still waiting out its delay when the answer lands. */
    const page = await open(b.bookId, stage === 'queued' ? 60_000 : 1);
    const answer = latch();
    const puts = latch();
    let arrived = false;
    let started = 0;
    let landed = 0;
    const creates = stage === 'saved, then a character created on the server';
    gate = async (url, method, go) => {
      if (method === 'POST' && url.endsWith('/cast/merge')) {
        const before = stage === 'saved before the server merged';
        if (!before) {
          const res = await go();
          arrived = true;
          await answer.passed;
          return res;
        }
        arrived = true;
        await answer.passed;
        return go();
      }
      if (method === 'PUT') {
        started++;
        if (stage === 'in transit') await puts.passed;
        const res = await go();
        landed++;
        return res;
      }
      return go();
    };
    const merging = page.merge();
    await until(() => expect(arrived).toBe(true));
    page.edit();
    if (stage === 'in transit') await until(() => expect(started).toBeGreaterThan(0));
    else if (stage !== 'queued') await until(() => expect(landed).toBe(2));
    const want = structuredClone(WANT);
    if (creates) {
      await realFetch(`${base}/api/books/${b.bookId}/cast/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Zed' }),
      });
      want.cast.push(['zed', expect.anything() as never]);
    }
    answer.open();
    puts.open();
    await merging;
    await until(() => expect(b.disk()).toEqual(want));
    gate = null;
  },
  30_000,
);
