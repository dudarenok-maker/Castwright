/* #7120 -- a chapter change moves the saved script-review suggestions on the server, so the open
   page must drop its copy and read the list again. Real RestructureView and review store; the
   panel is a stub. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { uiSlice, uiActions } from '../store/ui-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { librarySlice } from '../store/library-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { castSlice } from '../store/cast-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { revisionsSlice } from '../store/revisions-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { scriptReviewSlice, scriptReviewActions } from '../store/script-review-slice';

const { holder, apiMock } = vi.hoisted(() => ({
  holder: { store: null as null | { getState: () => unknown; subscribe: (l: () => void) => () => void } },
  apiMock: {
    reorderChapters: vi.fn(),
    getBookState: vi.fn(),
    getLibrary: vi.fn(),
    getScriptReviewState: vi.fn(),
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
  RestructureChaptersPanel: (p: { onReorder: (order: number[]) => Promise<void> }) => (
    <button onClick={() => void p.onReorder([2, 1]).catch(() => {})}>reorder</button>
  ),
}));

import { RestructureView } from './restructure';

const line = (chapterId: number, text: string) => ({ id: 1, chapterId, characterId: 'c', text });
const strip = (id: number) => ({ id, op: 'strip_tag' as const, newText: 'x', rationale: 'r' });
const entry = (version: number) => ({
  manuscriptId: 'm1',
  version,
  ops: [strip(1)],
  selected: {},
  completedAt: '2027-01-01T00:00:00.000Z',
});

function setup(visible: boolean) {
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
      scriptReview: scriptReviewSlice.reducer,
    },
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
    scriptReviewActions.setReview({
      bookId: 'b1',
      ops: [{ ...strip(1), chapterId: 1 }],
      unappliable: [],
      manuscriptId: 'm1',
      versionByChapter: { 1: 1 },
    }),
  );
  if (!visible) store.dispatch(scriptReviewActions.hideReview({ bookId: 'b1' }));
  render(
    <Provider store={store}>
      <RestructureView bookId="b1" />
    </Provider>,
  );
  return store;
}
const bucketOf = (store: ReturnType<typeof setup>) => store.getState().scriptReview.byBook.b1;
const chaptersOf = (store: ReturnType<typeof setup>) => bucketOf(store)?.ops.map((o) => o.chapterId) ?? [];

beforeEach(() => {
  Object.values(apiMock).forEach((f) => f.mockReset());
  apiMock.getLibrary.mockResolvedValue(null);
});

describe('#7120 the page reads the saved suggestions again after a chapter change', () => {
  it.each([true, false])('a finished change (window visible: %s)', async (visible) => {
    const store = setup(visible);
    apiMock.reorderChapters.mockResolvedValue({
      chapters: [],
      sentenceRemap: [
        { oldChapterId: 2, oldSentenceId: 1, newChapterId: 1, newSentenceId: 1 },
        { oldChapterId: 1, oldSentenceId: 1, newChapterId: 2, newSentenceId: 1 },
      ],
    });
    apiMock.getBookState.mockResolvedValue({
      state: { bookId: 'b1', manuscriptId: 'm1', title: 'A', chapters: [] },
      completedSlugs: [],
      manuscriptEdits: { sentences: [line(1, 'Beta.'), line(2, 'Alpha.')] },
    });
    apiMock.getScriptReviewState.mockResolvedValue({ kind: 'ledger', entries: { '2': entry(5) } });
    fireEvent.click(screen.getByText('reorder'));
    await waitFor(() => expect(chaptersOf(store)).toEqual([2]));
    expect(bucketOf(store)!.versionByChapter).toEqual({ 2: 5 });
    expect(bucketOf(store)!.visible).toBe(visible);
  });

  it('a change that failed half-way', async () => {
    const store = setup(true);
    apiMock.reorderChapters.mockRejectedValue(new Error('Half-way.'));
    apiMock.getScriptReviewState.mockResolvedValue({ kind: 'ledger', entries: { '2': entry(5) } });
    fireEvent.click(screen.getByText('reorder'));
    await waitFor(() => expect(chaptersOf(store)).toEqual([2]));
  });

  it('nothing saved any more: the old copy is gone', async () => {
    const store = setup(true);
    apiMock.reorderChapters.mockRejectedValue(new Error('Half-way.'));
    apiMock.getScriptReviewState.mockResolvedValue({ kind: 'ledger', entries: {} });
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText('Half-way.')).toBeTruthy();
    expect(bucketOf(store)).toBeUndefined();
  });

  it('the list cannot be read: the old copy is gone all the same', async () => {
    const store = setup(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    apiMock.reorderChapters.mockRejectedValue(new Error('Half-way.'));
    apiMock.getScriptReviewState.mockRejectedValue(new Error('offline'));
    fireEvent.click(screen.getByText('reorder'));
    expect(await screen.findByText('Half-way.')).toBeTruthy();
    expect(bucketOf(store)).toBeUndefined();
  });
});
