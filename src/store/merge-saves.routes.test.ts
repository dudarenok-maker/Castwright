// @vitest-environment node
/* #6866 — the save queue and `mergeKeepingSaves` against the real routes, on a temporary
   workspace: what a mocked disk cannot show is what the server's own handlers write. The
   server modules are imported by name string, so `vitest --changed` does not follow them. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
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
let gate:
  | ((url: string, method: string, go: () => Promise<Response>, body?: string) => Promise<Response>)
  | null = null;
beforeAll(async () => {
  const express = (await import('../../server/node_modules/express/index.js' as string)).default;
  const { bookStateRouter } = await import('../../server/src/routes/book-state' as string);
  const { castMergeRouter } = await import('../../server/src/routes/cast-merge' as string);
  const { castAliasesRouter } = await import('../../server/src/routes/cast-aliases' as string);
  const { castMergeSuggestionsRouter } = await import(
    '../../server/src/routes/cast-merge-suggestions' as string
  );
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', castMergeRouter);
  app.use('/api/books', castAliasesRouter);
  app.use('/api/books', castMergeSuggestionsRouter);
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
    return gate ? gate(url, init?.method ?? 'GET', go, init?.body as string | undefined) : go();
  });
  /* The routes' first import is slow on a loaded machine. */
}, 60_000);
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/* A test that failed must not leave its request hold to the next one. */
afterEach(() => {
  gate = null;
});

let n = 0;

async function book() {
  const { makeBookId } = await import('../../server/src/workspace/paths' as string);
  const title = `Book ${++n}`;
  const bookId = makeBookId('A', 'Standalones', title);
  const dir = join(root, 'books', 'A', 'Standalones', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  const ch = (id: string) => ({ id, name: id, role: '', color: 'narrator', attributes: [id] });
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
    JSON.stringify({ characters: ['amy', 'wren', 'marcus', 'bob'].map(ch) }),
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
      (c: any) => [c.id, c.color, c.voiceStyle ?? ''],
    ),
  });
  const marcus = () =>
    JSON.parse(readFileSync(join(dir, '.audiobook', 'cast.json'), 'utf8')).characters.find(
      (c: any) => c.id === 'marcus',
    );
  /* Another writer: changes one of the book's files behind the page's back. */
  const write = (file: 'cast' | 'manuscript-edits', change: (json: any) => void) => {
    const path = join(dir, '.audiobook', `${file}.json`);
    const json = JSON.parse(readFileSync(path, 'utf8'));
    change(json);
    writeFileSync(path, JSON.stringify(json));
  };
  return { bookId, disk, marcus, write };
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
  const marcus = () =>
    (store.getState() as any).cast.characters.find((c: any) => c.id === 'marcus');
  const merge = (sourceId = 'wren') =>
    d(
      gatem.mergeKeepingSaves(
        bookId,
        () => api.mergeCharacters({ bookId, sourceId, targetId: 'marcus' }),
        (r: any) =>
          d(
            cast.castActions.applyMerge({
              characters: r.characters,
              sourceId,
              targetId: 'marcus',
            }),
          ),
      ),
    ) as Promise<void>;
  /* The cast view's suggestion card: the other route a merge takes. */
  const accept = (sourceId = 'wren') =>
    d(
      gatem.mergeKeepingSaves(
        bookId,
        () => api.acceptMergeSuggestion(bookId, sourceId, 'marcus'),
        (r: any) =>
          d(
            cast.castActions.applyMerge({
              characters: r.characters,
              sourceId,
              targetId: 'marcus',
            }),
          ),
      ),
    ) as Promise<void>;
  return {
    merge,
    accept,
    row: (id: string) => (store.getState() as any).cast.characters.find((c: any) => c.id === id),
    recolour: () => d(cast.castActions.updateCharacter({ ...marcus(), color: 'peach' })),
    emote: () =>
      d(ms.manuscriptActions.setSentenceEmotion({ chapterId: 1, sentenceId: 1, emotion: 'angry' })),
    marks: () => (store.getState() as any).bookMeta.needsFullRead?.[bookId] ?? 0,
    toasts: () => (store.getState() as any).notifications.toasts.length,
    /* What Layout's full read does: stamp, read, learn the revisions, hydrate. */
    async read() {
      const readSeq = d(pm.beginFullRead(bookId));
      const now: any = await api.getBookState(bookId);
      d(pm.learnSliceRevisions(bookId, now.sliceRevisions, readSeq));
      d(
        ms.manuscriptActions.hydrateFromBookState({
          state: now.state,
          sentences: now.manuscriptEdits.sentences,
        }),
      );
      d(cast.castActions.hydrateCharacters(now.cast.characters));
    },
    /* What work already running leaves behind: a line's emotion and a voice field. */
    finish() {
      d(ms.manuscriptActions.setSentenceEmotion({ chapterId: 1, sentenceId: 1, emotion: 'angry' }));
      d(cast.castActions.setVoiceStyle({ characterId: 'marcus', voiceStyle: 'warm' }));
      d(cast.castActions.updateCharacter(marcus()));
    },
    edit() {
      d(ms.manuscriptActions.setSentenceEmotion({ chapterId: 1, sentenceId: 1, emotion: 'angry' }));
      d(cast.castActions.updateCharacter({ ...marcus(), color: 'peach' }));
    },
    dropTrait: (trait: string) =>
      d(
        cast.castActions.updateCharacter({
          ...marcus(),
          attributes: marcus().attributes.filter((a: string) => a !== trait),
        }),
      ),
    /* The alias chip: Wren becomes a character again and takes her line back. */
    async undo() {
      const res = await api.unlinkAlias({ bookId, sourceCharacterId: 'marcus', aliasName: 'wren' });
      d(
        cast.castActions.applyUnlinkAlias({
          sourceCharacterId: 'marcus',
          aliasName: 'wren',
          newCharacter: res.newCharacter,
        }),
      );
      d(
        ms.manuscriptActions.setSentenceCharacter({
          chapterId: 1,
          sentenceId: 2,
          characterId: res.newCharacter.id,
        }),
      );
      return res.newCharacter.id;
    },
    saved: () => d(pm.flushBookPersistence(bookId)) as Promise<unknown>,
  };
}

/* `peach`: the user's edit before the merge. `warm`: what running work left. */
const want = (color: string, voiceStyle: string) => ({
  lines: [
    ['amy', 'angry'],
    ['marcus', ''],
  ],
  cast: [
    ['amy', 'narrator', ''],
    ['marcus', color, voiceStyle],
    ['bob', 'narrator', ''],
  ],
});

const latch = () => {
  let open!: () => void;
  const passed = new Promise<void>((r) => (open = r));
  return { open, passed };
};
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });

it.each(['at the click', 'before the server merged', 'after the server merged'])(
  'real routes: a change saved %s is on disk with the new id, and the old id is gone',
  async (stage) => {
    const b = await book();
    const page = await open(b.bookId, 1);
    const answer = latch();
    let arrived = false;
    gate = async (url, method, go) => {
      if (method !== 'POST' || !url.endsWith('/cast/merge')) return go();
      if (stage === 'after the server merged') {
        const res = await go();
        arrived = true;
        await answer.passed;
        return res;
      }
      arrived = true;
      await answer.passed;
      return go();
    };
    const clicked = stage === 'at the click';
    if (clicked) page.edit();
    const merging = page.merge();
    await until(() => expect(arrived).toBe(true));
    if (!clicked) page.finish();
    answer.open();
    await merging;
    await until(() =>
      expect(b.disk()).toEqual(clicked ? want('peach', '') : want('narrator', 'warm')),
    );
    gate = null;
  },
  30_000,
);

it('real routes: a second merge into the same character waits, and keeps the first', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  const first = page.merge('wren');
  await page.merge('bob'); // refused: one merge at a time
  await first;
  await page.merge('bob');
  page.edit();
  await page.saved();

  expect(b.marcus().attributes).toEqual(['marcus', 'wren', 'bob']);
  expect(b.disk().cast).toEqual([
    ['amy', 'narrator', ''],
    ['marcus', 'peach', ''],
  ]);
}, 30_000);

it('real routes: a trait taken off after the answer stays off', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  await page.merge();
  page.dropTrait('wren');
  await page.saved();

  expect(b.marcus().attributes).toEqual(['marcus']);
}, 30_000);

it('real routes: a merge undone after the answer stays undone', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  page.edit();
  await page.merge();
  const restored = await page.undo();
  await page.saved();

  expect(b.disk().lines).toEqual([
    ['amy', 'angry'],
    [restored, ''],
  ]);
  expect(b.disk().cast.map(([id]: string[]) => id)).toContain(restored);
}, 30_000);

it('real routes: a merge that lands after the 60 s limit is not undone by the next change', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  const answer = latch();
  let arrived = false;
  gate = async (url, method, go) => {
    if (method !== 'POST' || !url.endsWith('/cast/merge')) return go();
    arrived = true;
    await answer.passed;
    return go();
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const failed = expect(page.merge()).rejects.toThrow('The merge got no answer');
  await vi.advanceTimersByTimeAsync(60_000);
  await failed;
  vi.useRealTimers();
  expect(arrived).toBe(true);
  await page.read(); // before the server merged
  answer.open();
  await until(() =>
    expect(b.disk().cast.map(([id]: string[]) => id)).toEqual(['amy', 'marcus', 'bob']),
  );
  /* The page has the late answer once it asks for another read; without that, wait it out. */
  await until(() => expect(page.marks()).toBe(2));
  page.edit();
  await page.saved();

  expect(b.disk()).toEqual({
    lines: [
      ['amy', ''],
      ['marcus', ''],
    ],
    cast: [
      ['amy', 'narrator', ''],
      ['marcus', 'narrator', ''],
      ['bob', 'narrator', ''],
    ],
  });
  expect(page.toasts()).toBeGreaterThan(0);

  await page.read();
  page.edit();
  await page.saved();
  expect(b.disk()).toEqual(want('peach', ''));
  gate = null;
}, 30_000);

/* #6911 — the first save of each slice after this call answers 503; `between` runs before the
   re-send. `reads` counts the book reads answered; `hold` keeps them back until `release`. */
function failFirstSaves({ between = () => {}, hold = false } = {}) {
  const held = latch();
  const failed = new Set<string>();
  const seen = { reads: 0, release: held.open, failed };
  if (!hold) held.open();
  gate = async (url, method, go, body) => {
    if (method === 'GET' && url.endsWith('/state')) {
      await held.passed;
      const res = await go();
      seen.reads += 1;
      return res;
    }
    if (method !== 'PUT' || !url.endsWith('/state')) return go();
    const { slice } = JSON.parse(body!);
    if (failed.has(slice)) return go();
    failed.add(slice);
    between();
    return new Response('{}', { status: 503 });
  };
  return seen;
}
/* The read after the merge has answered and the page has taken it in. */
const readIn = async (seen: { reads: number }, count = 1) => {
  await until(() => expect(seen.reads).toBe(count));
  await new Promise((r) => setTimeout(r, 100));
};

const kept = {
  lines: [
    ['amy', 'angry'],
    ['marcus', ''],
  ],
  cast: [
    ['amy', 'narrator', ''],
    ['marcus', 'peach', ''],
    ['bob', 'narrator', ''],
  ],
};

it.each(['merge', 'accept'] as const)(
  'real routes: after %s, a colour and a line edit whose first save fails are kept',
  async (path) => {
    const b = await book();
    const page = await open(b.bookId, 1);
    const seen = failFirstSaves();
    await page[path]();
    await readIn(seen);
    page.recolour();
    page.emote();
    await page.saved();

    expect([...seen.failed].sort()).toEqual(['cast', 'manuscript']);
    expect(b.disk()).toEqual(kept);
    expect(page.toasts()).toBe(0);
  },
  30_000,
);

it.each(['merge', 'accept'] as const)(
  'real routes: after %s, edits made before the read has answered survive a failed save',
  async (path) => {
    const b = await book();
    const page = await open(b.bookId, 1);
    const seen = failFirstSaves({ hold: true });
    await page[path]();
    page.recolour();
    page.emote();
    await page.saved();

    expect(seen.reads).toBe(0);
    expect(b.disk()).toEqual(kept);
    expect(page.toasts()).toBe(0);
    seen.release();
  },
  30_000,
);

it.each(['merge', 'accept'] as const)(
  'real routes: during %s, held saves whose first try fails are kept',
  async (path) => {
    const b = await book();
    const page = await open(b.bookId, 1);
    failFirstSaves();
    const merging = page[path]();
    page.finish(); // the merge is out: both saves are held until it is over
    await merging;
    await page.saved();

    expect(b.disk()).toEqual(want('narrator', 'warm'));
    expect(page.toasts()).toBe(0);
  },
  30_000,
);

it('real routes: a second merge right after the first, and the edit after it survives', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  const seen = failFirstSaves({ hold: true });
  await page.merge('wren');
  await page.merge('bob');
  page.recolour();
  page.emote();
  await page.saved();

  expect(b.disk()).toEqual({ lines: kept.lines, cast: kept.cast.slice(0, 2) });
  expect(page.toasts()).toBe(0);
  seen.release();
}, 30_000);

it.each(['after', 'before'])(
  'real routes: a cast another writer changed %s the read answered is not overwritten',
  async (when) => {
    const b = await book();
    const page = await open(b.bookId, 1);
    const seen = failFirstSaves({
      hold: when === 'before',
      between: () => {
        b.write('cast', (j) => (j.characters.find((c: any) => c.id === 'bob').color = 'teal'));
        seen.release();
      },
    });
    await page.merge();
    if (when === 'after') await readIn(seen);
    page.recolour();
    await page.saved();

    expect(b.disk().cast).toEqual([
      ['amy', 'narrator', ''],
      ['marcus', 'narrator', ''],
      ['bob', 'teal', ''],
    ]);
    expect(page.toasts()).toBeGreaterThan(0);
  },
  30_000,
);

it('real routes: a cast another writer changed before the read saw it is not overwritten', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  const seen = failFirstSaves({ hold: true });
  await page.merge();
  b.write('cast', (j) => (j.characters.find((c: any) => c.id === 'bob').color = 'teal'));
  seen.release(); // the read now answers with that writer's cast
  await readIn(seen);
  page.recolour();
  await page.saved();

  expect(b.disk().cast).toEqual([
    ['amy', 'narrator', ''],
    ['marcus', 'narrator', ''],
    ['bob', 'teal', ''],
  ]);
  expect(page.toasts()).toBeGreaterThan(0);
}, 30_000);

const otherLine = (j: any) => (j.sentences[0].emotion = 'sad');
const othersLines = [
  ['amy', 'sad'],
  ['marcus', ''],
];

it('real routes: lines another writer changed after the merge are not overwritten', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  const seen = failFirstSaves({ between: () => b.write('manuscript-edits', otherLine) });
  await page.merge();
  await readIn(seen);
  page.emote();
  await page.saved();

  expect(b.disk().lines).toEqual(othersLines);
  expect(page.toasts()).toBeGreaterThan(0);
}, 30_000);

it('real routes: lines another writer changed before the merge are not overwritten', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  b.write('manuscript-edits', otherLine); // the page never reads this
  const seen = failFirstSaves({ hold: true });
  await page.merge();
  page.emote();
  await page.saved();

  expect(b.disk().lines).toEqual(othersLines);
  expect(page.toasts()).toBeGreaterThan(0);
  seen.release();
}, 30_000);

it('real routes: a change from elsewhere that the merge brought to the page does not block the next edit', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  b.write('cast', (j) => (j.characters.find((c: any) => c.id === 'bob').color = 'teal'));
  const seen = failFirstSaves();
  await page.merge();
  await readIn(seen);
  page.recolour();
  await page.saved();

  expect(b.disk().cast).toEqual([
    ['amy', 'narrator', ''],
    ['marcus', 'peach', ''],
    ['bob', 'teal', ''],
  ]);
  expect(page.toasts()).toBe(0);
}, 30_000);

it('real routes: an empty list another writer left does not block the next edit', async () => {
  const b = await book();
  const page = await open(b.bookId, 1);
  /* The merge answer carries it to the page, which holds an empty list as none. */
  b.write('cast', (j) => (j.characters.find((c: any) => c.id === 'bob').aliases = []));
  const seen = failFirstSaves();
  await page.merge();
  await readIn(seen);
  page.recolour();
  await page.saved();

  expect(b.disk()).toEqual({
    lines: [
      ['amy', ''],
      ['marcus', ''],
    ],
    cast: kept.cast,
  });
  expect(page.toasts()).toBe(0);
}, 30_000);

/* #6259 — `bob` shows the voice of a linked book's row. */
it('real routes: another writer pinning a borrowed engine on the row is not overwritten', async () => {
  const source = await book();
  source.write('cast', (j) =>
    Object.assign(j.characters[0], {
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-src' } },
    }),
  );
  const b = await book();
  b.write('cast', (j) =>
    Object.assign(j.characters[3], {
      matchedFrom: { bookId: source.bookId, characterId: 'amy' },
    }),
  );
  const page = await open(b.bookId, 1);
  expect(page.row('bob').borrowedVoice?.ttsEngine).toBe('qwen');
  const seen = failFirstSaves({ hold: true });
  await page.merge();
  b.write('cast', (j) => (j.characters.find((c: any) => c.id === 'bob').ttsEngine = 'qwen'));
  seen.release(); // the read now answers with the row's own engine
  await readIn(seen);
  page.recolour();
  await page.saved();

  expect(b.disk().cast).toEqual([
    ['amy', 'narrator', ''],
    ['marcus', 'narrator', ''],
    ['bob', 'narrator', ''],
  ]);
  expect(page.toasts()).toBeGreaterThan(0);
}, 30_000);
