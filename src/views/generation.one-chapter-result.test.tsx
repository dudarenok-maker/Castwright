/* #7125 — what the open page holds after a one-chapter analysis (Re-analyse, Include) is the
   saved book, and never the page's old lines with the new ones added after them. The app's own
   store, with every middleware, and the real Generate view, over a model of the book on disk. */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({ fns: new Map<string, (...args: never[]) => unknown>() }));
vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  /* A method no test answers stays open, so mounting a view starts no work of its own. */
  api: new Proxy(
    {},
    { get: (_t, name) => apiMock.fns.get(String(name)) ?? (() => new Promise(() => {})) },
  ),
}));

import { store } from '../store';
import { selectCastReadOnly } from '../store/book-busy-slice';
import { castActions } from '../store/cast-slice';
import { chaptersActions } from '../store/chapters-slice';
import { manuscriptActions } from '../store/manuscript-slice';
import { beginFullRead, learnSliceRevisions } from '../store/persistence-middleware';
import { settingsActions } from '../store/settings-slice';
import { uiActions } from '../store/ui-slice';
import { notificationsActions } from '../store/notifications-slice';
import { createBookStateDisk, type BookStateDisk } from '../test/book-state-disk';
import { useTtsLifecycle } from '../lib/use-tts-lifecycle';
import type { AnalyseOpts } from '../lib/api';
import type { Chapter, Character, PutStateRequest, Sentence } from '../lib/types';
import { GenerationView } from './generation';

const cast = ['narrator', 'wren', 'moss'].map((id) => ({
  id,
  name: id,
  role: 'role',
  color: 'peach',
  voiceState: 'generated',
})) as Character[];

const line = (chapterId: number, id: number, text: string, extra: Partial<Sentence> = {}) =>
  ({ id, chapterId, characterId: 'narrator', text, ...extra }) as Sentence;
const take = (chapterId: number, count: number, name: string, characterId = 'narrator') =>
  Array.from({ length: count }, (_, i) =>
    line(chapterId, i + 1, `${name} ${i + 1}.`, { characterId }),
  );
const OLD = take(1, 5, 'Old line');
/* Another chapter, with a speaker, an emotion and an excluded line the user set. */
const OTHER = [
  line(2, 1, 'Moss speaks.', { characterId: 'moss' }),
  line(2, 2, 'Loudly.', { emotion: 'angry' }),
  line(2, 3, 'Page 7.', { excludeFromSynthesis: true }),
];

let disk: BookStateDisk;
let bookId: string;
let busy: string[];
/* The view's own request first, then the store's second stream on the same run. */
let streams: Array<{ finish: () => void; fail: (err: Error) => void }>;
/* Answers for the next reads of the book, before it reads from disk. */
let reads: Array<() => Promise<unknown>>;
/* Every list of chapter 1 the page held. */
let held: Sentence[][];
let stop: () => void;
/* What the server saved and answers with. */
let result: Sentence[];
let n = 0;

const chapterRows = (excluded: boolean) =>
  [1, 2].map((id) => ({
    id,
    title: `Chapter ${id}`,
    slug: `0${id}`,
    duration: '1:00',
    excluded: (excluded && id === 1) || undefined,
  }));

const readDisk = () => {
  const b = disk.books.get(bookId)!;
  return structuredClone({
    state: b.state,
    cast: b.cast,
    manuscriptEdits: b.manuscript,
    sliceRevisions: disk.revisions(bookId),
  }) as never as {
    state: never;
    cast: { characters: Character[] };
    manuscriptEdits: { sentences: Sentence[]; mergedAwayKeys?: string[] };
    sliceRevisions: never;
  };
};

const page = () => store.getState().manuscript.sentences;
const saved = () => disk.books.get(bookId)!.manuscript!.sentences as Sentence[];
const ofChapter = (list: Sentence[], id: number) => list.filter((s) => s.chapterId === id);
const gated = () => selectCastReadOnly(store.getState(), bookId);
const puts = () => disk.log.filter((p) => p.slice === 'manuscript');

/* What Layout's full read does. */
function open(excluded: boolean, old: Sentence[]) {
  const rows = chapterRows(excluded);
  const state = { bookId, manuscriptId: `m-${bookId}`, title: 'Book', castConfirmed: true, chapters: rows };
  disk.seed(bookId, {
    state,
    cast: { characters: cast },
    /* A joined line: its number must not come back. */
    manuscript: { sentences: [...old, ...OTHER], mergedAwayKeys: ['1:6'] },
  });
  store.dispatch(
    uiActions.hydrateFromUrl({
      kind: 'ready',
      bookId,
      view: 'generate',
      currentChapterId: 1,
      openProfileId: null,
    } as never),
  );
  const seq = store.dispatch(beginFullRead(bookId)) as unknown as number;
  const res = readDisk();
  store.dispatch(learnSliceRevisions(bookId, res.sliceRevisions, seq));
  store.dispatch(
    manuscriptActions.hydrateFromBookState({
      state: res.state,
      sentences: res.manuscriptEdits.sentences,
      mergedAwayKeys: res.manuscriptEdits.mergedAwayKeys,
    }),
  );
  store.dispatch(castActions.hydrateCharacters(res.cast.characters));
  store.dispatch(
    chaptersActions.hydrateFromBookState({
      bookId,
      chapters: rows,
      completedSlugs: [],
      characters: cast,
    } as never),
  );
}

function Hosted({ excluded }: { excluded: boolean }) {
  const ttsLifecycle = useTtsLifecycle();
  const context = {
    showInfo: () => {},
    showError: () => {},
    pushToast: () => {},
    ttsLifecycle,
    priorRoster: [],
    openFixCharacterAudio: () => {},
  };
  const chapters = chapterRows(excluded).map((c) => ({
    ...c,
    state: excluded ? 'queued' : 'done',
    progress: 1,
    characters: {},
  })) as unknown as Chapter[];
  const props = {
    chapters,
    characters: cast,
    paused: true,
    title: 'Book',
    bookId,
    modelKey: 'coqui-xtts-v2',
    onRegenerate: () => {},
    onRegenerateBook: () => {},
    onRegenerateCharacterInChapter: () => {},
    onPreview: () => {},
  } as unknown as ComponentProps<typeof GenerationView>;
  return (
    <Routes>
      <Route element={<Outlet context={context} />}>
        <Route path="*" element={<GenerationView {...props} />} />
      </Route>
    </Routes>
  );
}

type Start = 'Re-analyse' | 'Include';

/* Open the book on the Generate view and start the one-chapter analysis there. */
async function start(how: Start, old = OLD) {
  const excluded = how === 'Include';
  open(excluded, old);
  held = [ofChapter(page(), 1)];
  stop = store.subscribe(() => {
    const now = ofChapter(page(), 1);
    if (JSON.stringify(now) !== JSON.stringify(held.at(-1))) held.push(now);
  });
  render(
    <Provider store={store}>
      <MemoryRouter>
        <Hosted excluded={excluded} />
      </MemoryRouter>
    </Provider>,
  );
  if (excluded) {
    fireEvent.click(await screen.findByRole('button', { name: /\+ Include in book/i }));
  } else {
    fireEvent.click(screen.getByTestId('chapter-row-1-reanalyse'));
    fireEvent.click(await screen.findByRole('button', { name: /Re-analyse chapter/i }));
  }
  await waitFor(() => expect(streams).toHaveLength(2));
  expect(gated()).toBe(true);
}

/* The server's end of the run: it has saved the new take, then answers. */
async function end(fresh: Sentence[], answered = streams) {
  result = [...fresh, ...OTHER];
  disk.write(bookId, 'manuscript', { sentences: result, mergedAwayKeys: [] });
  busy = [];
  await act(async () => answered.forEach((st) => st.finish()));
}

const SLOW = { timeout: 8000 };
const settled = () => waitFor(() => expect(gated()).toBe(false), SLOW);
/* A queued save goes after the 200 ms the settings allow at least. */
const saveTime = () => act(() => new Promise((r) => setTimeout(r, 400)));

beforeEach(() => {
  disk = createBookStateDisk();
  bookId = `one-chapter-${++n}`;
  busy = [];
  reads = [];
  streams = [];
  const fn = (name: string, f: (...args: never[]) => unknown) => apiMock.fns.set(name, f);
  fn('getBookBusy', async () => busy);
  fn('getBookState', () => reads.shift()?.() ?? Promise.resolve().then(readDisk));
  fn('putBookState', (id: string, req: PutStateRequest) => disk.serve(id, req));
  fn('setChapterExcluded', async () => ({}));
  fn('runAnalysisForChapters', (_m: string, _ids: number[], opts: AnalyseOpts) => {
    busy = ['analysis'];
    return new Promise((resolve, reject) => {
      streams.push({
        fail: reject,
        finish: () =>
          resolve({
            bookId,
            manuscriptId: `m-${bookId}`,
            title: 'Book',
            phaseTimings: [],
            characters: cast,
            chapters: [],
            sentences: structuredClone(result),
            libraryMatches: [],
          }),
      });
      if (streams.length === 1) void Promise.resolve().then(() => opts.onPhase?.({ phaseId: 0, progress: 0.1 }));
    });
  });
  store.dispatch(settingsActions.setAutosaveDebounceMs(200));
});

afterEach(() => {
  stop?.();
  cleanup();
  apiMock.fns.clear();
  store.dispatch(uiActions.goHome());
  for (const t of store.getState().notifications.toasts)
    store.dispatch(notificationsActions.dismissToast(t.id));
});

const shapes: Array<[string, Start, Sentence[]]> = (['Re-analyse', 'Include'] as Start[]).flatMap(
  (how) => [
    ['more', how, take(1, 8, 'New line', 'wren')] as [string, Start, Sentence[]],
    ['fewer', how, take(1, 3, 'New line', 'wren')] as [string, Start, Sentence[]],
    ['as many', how, take(1, 5, 'New line', 'wren')] as [string, Start, Sentence[]],
  ],
);

it.each(shapes)('%s lines after %s: the page is the saved book and saves no old line', async (_n, how, fresh) => {
  await start(how);
  await end(fresh);
  await settled();

  /* Never both takes, not even until the saved lines were read. */
  expect(held).toEqual([OLD, fresh]);
  expect(page()).toEqual(readDisk().manuscriptEdits.sentences);
  expect(ofChapter(page(), 2)).toEqual(OTHER);
  expect(store.getState().manuscript.mergedAwayKeys).toEqual([]);
  expect(
    Object.keys(store.getState().chapters.chapters.find((c) => c.id === 1)!.characters),
  ).toEqual(['wren']);

  act(() => {
    store.dispatch(
      manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId: 2, characterId: 'moss' }),
    );
  });
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0].outcome).toBe('ok');
  expect(saved()).toEqual([
    ...fresh.map((s) => (s.id === 2 ? { ...s, characterId: 'moss' } : s)),
    ...OTHER,
  ]);
});

it('a chapter with no lines yet, excluded at import, gets all its lines with the read after Include', async () => {
  await start('Include', []);
  const fresh = take(1, 8, 'New line', 'wren');
  await end(fresh);
  await settled();
  expect(held).toEqual([[], fresh]);
  expect(page()).toEqual([...fresh, ...OTHER]);
});

const notSaved = () =>
  store.getState().notifications.toasts.filter((t) => t.dedupeKey === 'cast-read-only');
const edit = (chapterId: number) =>
  act(() => {
    store.dispatch(
      manuscriptActions.setSentenceCharacter({ chapterId, sentenceId: 1, characterId: 'moss' }),
    );
    store.dispatch(
      manuscriptActions.setSentenceEmotion({ chapterId, sentenceId: 1, emotion: 'sad' }),
    );
  });

it.each([1, 2])('an edit in chapter %i while the analysis runs is refused out loud, and the page is the saved book after it', async (chapterId) => {
  await start('Re-analyse');
  edit(chapterId);
  expect(notSaved()).toHaveLength(1);
  const fresh = take(1, 8, 'New line');
  await end(fresh);
  await settled();
  await saveTime();
  expect(puts()).toEqual([]);
  expect(page()).toEqual([...fresh, ...OTHER]);
  expect(saved()).toEqual([...fresh, ...OTHER]);
});

it.each([1, 2])('while the saved lines cannot be read, the page keeps its old take, saves no edit in chapter %i, and reads again', async (chapterId) => {
  let answer!: () => void;
  const failed = () => Promise.reject(new Error('Book state GET failed (503)'));
  reads = [failed, failed, () => new Promise<void>((r) => (answer = r)).then(readDisk)];
  await start('Re-analyse');
  const fresh = take(1, 8, 'New line');
  await end(fresh);
  await waitFor(() => expect(reads).toHaveLength(2), SLOW);
  expect(ofChapter(page(), 1)).toEqual(OLD);
  edit(chapterId);
  await saveTime();
  expect(notSaved()).toHaveLength(1);
  /* A slow read, with an edit made while it is out. */
  await waitFor(() => expect(answer).toBeDefined(), SLOW);
  edit(chapterId);
  await saveTime();
  expect(puts()).toEqual([]);
  expect(gated()).toBe(true);

  await act(async () => answer());
  await settled();
  await saveTime();
  expect(puts()).toEqual([]);
  expect(page()).toEqual([...fresh, ...OTHER]);
  expect(saved()).toEqual([...fresh, ...OTHER]);
}, 20_000);

it('the book left before its analysis ended is read when it is opened again', async () => {
  await start('Re-analyse');
  act(() => {
    store.dispatch(uiActions.openVoices());
  });
  const fresh = take(1, 8, 'New line');
  await end(fresh);
  await saveTime();
  expect(ofChapter(page(), 1)).toEqual(OLD);
  act(() => {
    store.dispatch(
      uiActions.hydrateFromUrl({
        kind: 'ready',
        bookId,
        view: 'manuscript',
        currentChapterId: 1,
        openProfileId: null,
      } as never),
    );
  });
  /* At once, before the read: nothing may be saved from the old take. */
  edit(1);
  await settled();
  await saveTime();
  expect(puts()).toEqual([]);
  expect(held.at(-1)).toEqual(fresh);
  expect(page()).toEqual([...fresh, ...OTHER]);
});

it('an edit made after the page read the new take is kept when the answer to the view comes late', async () => {
  await start('Re-analyse');
  const fresh = take(1, 8, 'New line');
  await end(fresh, streams.slice(1));
  await settled();
  expect(held).toEqual([OLD, fresh]);
  edit(1);
  await act(async () => streams[0].finish());
  await settled();
  await saveTime();
  const edited = fresh.map((x) => (x.id === 1 ? { ...x, characterId: 'moss', emotion: 'sad' } : x));
  expect(saved()).toEqual([...edited, ...OTHER]);
  expect(page()).toEqual(saved());
  expect(notSaved()).toEqual([]);
});

it.each([
  ['cancelled', Object.assign(new Error('aborted'), { name: 'AbortError' })],
  ['failed', new Error('analyzer offline')],
])('a %s analysis leaves the saved lines on the page', async (_n, err) => {
  await start('Re-analyse');
  busy = [];
  await act(async () => streams.forEach((st) => st.fail(err)));
  await settled();
  expect(held).toEqual([OLD]);
  expect(page()).toEqual([...OLD, ...OTHER]);
});
