/* #7044 — a chapter change that fails may still be finished by the server's start, an
   export or another change. The page's next sentence save must then carry the tokens it
   read before the change, on the first send, so the server can refuse old chapter ids.

   Real RestructureView + real manuscript reducer + real persistence middleware; the
   panel is a stub with one button per chapter change. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore, Tuple } from '@reduxjs/toolkit';
import { uiSlice, uiActions } from '../store/ui-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { librarySlice } from '../store/library-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { castSlice } from '../store/cast-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { revisionsSlice } from '../store/revisions-slice';
import { settingsSlice } from '../store/settings-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { persistenceMiddleware, beginFullRead, learnSliceRevisions } from '../store/persistence-middleware';

const { holder, apiMock } = vi.hoisted(() => ({
  holder: { store: null as null | { getState: () => unknown; subscribe: (l: () => void) => () => void } },
  apiMock: {
    mergeChapters: vi.fn(),
    splitChapter: vi.fn(),
    reorderChapters: vi.fn(),
    excludeChapters: vi.fn(),
    getBookState: vi.fn(),
    getLibrary: vi.fn(),
    putBookState: vi.fn(),
  },
}));
vi.mock('../lib/api', async (orig) => ({ ...(await orig<typeof import('../lib/api')>()), api: apiMock }));
vi.mock('../store', async () => {
  const rr = await import('react-redux');
  return {
    useAppDispatch: rr.useDispatch,
    useAppSelector: rr.useSelector,
    store: { getState: () => holder.store!.getState(), subscribe: (l: () => void) => holder.store!.subscribe(l) },
  };
});
vi.mock('../components/restructure-chapters-panel', () => ({
  RestructureChaptersPanel: (p: {
    onMerge: (ids: number[]) => Promise<void>;
    onSplit: (id: number, after: number) => Promise<void>;
    onReorder: (order: number[]) => Promise<void>;
    onExclude: (id: number, excluded: boolean) => Promise<void>;
  }) => (
    <>
      <button onClick={() => void p.onMerge([1, 2]).catch(() => {})}>merge</button>
      <button onClick={() => void p.onSplit(1, 1).catch(() => {})}>split</button>
      <button onClick={() => void p.onReorder([2, 1]).catch(() => {})}>reorder</button>
      <button onClick={() => void p.onExclude(2, true).catch(() => {})}>exclude</button>
    </>
  ),
}));

import { RestructureView } from './restructure';

const tok = (rev: string) => ({ sentences: rev, mergedAwayKeys: `${rev}-m` });
const line = (chapterId: number, text: string) => ({ id: 1, chapterId, characterId: 'c', text });
type Sent = { slice: string; baseRevision?: Record<string, string> };

let sent: Sent[];

function makeStore() {
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      chapters: chaptersSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      library: librarySlice.reducer,
      notifications: notificationsSlice.reducer,
      cast: castSlice.reducer,
      revisions: revisionsSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      settings: settingsSlice.reducer,
    },
    preloadedState: { settings: { ...settingsSlice.getInitialState(), autosaveDebounceMs: 20 } },
    middleware: () => new Tuple(persistenceMiddleware),
  });
  holder.store = store;
  store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' } as never));
  store.dispatch(
    manuscriptSlice.actions.hydrateFromBookState({
      state: { bookId: 'b1', manuscriptId: 'm1', title: 'A' } as never,
      sentences: [line(1, 'Alpha.'), line(2, 'Beta.')] as never,
    }),
  );
  store.dispatch(
    learnSliceRevisions(
      'b1',
      { manuscript: tok('rev1') },
      store.dispatch(beginFullRead('b1')) as unknown as number,
    ),
  );
  render(
    <Provider store={store}>
      <RestructureView bookId="b1" />
    </Provider>,
  );
  return store;
}

const edit = (store: ReturnType<typeof makeStore>, text: string) =>
  store.dispatch(manuscriptSlice.actions.setSentenceText({ chapterId: 1, sentenceId: 1, text }));

const MUTATORS = {
  reorder: 'reorderChapters',
  merge: 'mergeChapters',
  split: 'splitChapter',
  exclude: 'excludeChapters',
} as const;

beforeEach(() => {
  sent = [];
  Object.values(apiMock).forEach((f) => f.mockReset());
  apiMock.getLibrary.mockResolvedValue(null);
  apiMock.putBookState.mockImplementation(async (_id: string, w: Sent) => {
    sent.push(w);
  });
});
afterEach(() => vi.restoreAllMocks());

describe('#7044 after a failed chapter change the next sentence save carries its base', () => {
  it.each(['reorder', 'merge', 'split', 'exclude'] as const)('%s fails: the first send carries the old tokens', async (how) => {
    const store = makeStore();
    apiMock[MUTATORS[how]].mockRejectedValue(new Error('It could not be finished.'));
    fireEvent.click(screen.getByText(how));
    expect(await screen.findByText('It could not be finished.')).toBeTruthy();
    edit(store, 'Edited.');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].baseRevision).toEqual(tok('rev1'));
  });

  it('a lost connection counts as a failure', async () => {
    const store = makeStore();
    apiMock.reorderChapters.mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText('Failed to fetch')).toBeTruthy();
    edit(store, 'Edited.');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].baseRevision).toEqual(tok('rev1'));
  });

  /* These two are answered before the route looks at the book's files. */
  it.each(['book_busy', 'analysis_running'])('a %s refusal changed nothing: no base', async (code) => {
    const store = makeStore();
    apiMock.reorderChapters.mockRejectedValue(Object.assign(new Error('Not now.'), { code }));
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText('Not now.')).toBeTruthy();
    edit(store, 'Edited.');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].baseRevision).toBeUndefined();
  });

  /* Any other refusal can come after an earlier stopped change was finished in the same request. */
  it('a refusal given later in the request still counts as a failure', async () => {
    const store = makeStore();
    apiMock.reorderChapters.mockRejectedValue(
      Object.assign(new Error('Repair first.'), { code: 'take_repair_pending' }),
    );
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText('Repair first.')).toBeTruthy();
    edit(store, 'Edited.');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].baseRevision).toEqual(tok('rev1'));
  });

  it('a save that fails before the change is requested leaves the page unmarked', async () => {
    const store = makeStore();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    apiMock.putBookState.mockRejectedValueOnce(new Error('Book state PUT failed (400): no'));
    edit(store, 'Refused.');
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText(/the chapters weren't changed/)).toBeTruthy();
    expect(apiMock.reorderChapters).not.toHaveBeenCalled();
    edit(store, 'Edited.');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].baseRevision).toBeUndefined();
  });

  /* The retry succeeds: the server's sentences are read in full, so the page is current
     again. Remapping the old copy instead would save it against the old tokens, and the
     server would refuse a change that had just worked. */
  it('a later change that succeeds reads the sentences afresh and ends the mark', async () => {
    const store = makeStore();
    const after = [line(1, 'Beta.'), line(2, 'Alpha.')];
    apiMock.reorderChapters.mockRejectedValueOnce(new Error('It could not be finished.')).mockResolvedValue({
      sentenceRemap: [],
      editsRevisionBefore: tok('rev1'),
      warnings: [],
    });
    apiMock.getBookState.mockResolvedValue({
      state: { bookId: 'b1', manuscriptId: 'm1', title: 'A', chapters: [] },
      completedSlugs: [],
      manuscriptEdits: { sentences: after },
      sliceRevisions: { manuscript: tok('rev2') },
    });
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText('It could not be finished.')).toBeTruthy();
    fireEvent.click(screen.getByText('reorder'));
    await waitFor(() => expect(apiMock.getLibrary).toHaveBeenCalled());
    expect(store.getState().manuscript.sentences).toEqual(after);
    edit(store, 'Edited.');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].baseRevision).toBeUndefined();
  });
});
