/* #6724 — a restructure re-hydrates the chapter rows, and renumbers them; the
   three render maps must come back with the server's answer, under its ids. */
import { describe, it, expect, vi } from 'vitest';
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
import { analysisSlice } from '../store/analysis-slice';

const { holder, apiMock } = vi.hoisted(() => ({
  holder: { store: null as null | { getState: () => unknown; subscribe: (l: () => void) => () => void } },
  apiMock: { reorderChapters: vi.fn(), getBookState: vi.fn(), getLibrary: vi.fn() },
}));
vi.mock('../lib/api', async (orig) => ({ ...(await orig<typeof import('../lib/api')>()), api: apiMock }));
vi.mock('../store', async () => {
  const rr = await import('react-redux');
  return { useAppDispatch: rr.useDispatch, useAppSelector: rr.useSelector, store: { getState: () => holder.store!.getState(), subscribe: (l: () => void) => holder.store!.subscribe(l) } };
});
vi.mock('../components/restructure-chapters-panel', () => ({
  RestructureChaptersPanel: (p: { onReorder: (order: number[]) => Promise<void> }) => (
    <button data-testid="act-reorder" onClick={() => void p.onReorder([2, 1])} />
  ),
}));

import { RestructureView } from './restructure';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';

describe('RestructureView - #6724 the re-hydrate keeps the render maps', () => {
  it('takes all three from the fresh read, under the renumbered ids', async () => {
    const store = configureStore({
      reducer: { loadedBook: loadedBookSlice.reducer, ui: uiSlice.reducer, chapters: chaptersSlice.reducer, manuscript: manuscriptSlice.reducer, library: librarySlice.reducer, notifications: notificationsSlice.reducer, cast: castSlice.reducer, revisions: revisionsSlice.reducer, analysis: analysisSlice.reducer, bookMeta: bookMetaSlice.reducer },
      preloadedState: { loadedBook: loadedPair({ bookId: 'b1' }) },
    });
    holder.store = store;
    store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' } as never));
    store.dispatch(
      chaptersSlice.actions.hydrateFromBookState({
        bookId: 'b1',
        chapters: [{ id: 1, title: 'One', slug: 'one' }],
        completedSlugs: ['one'],
        characters: [],
        renderedTextByChapter: { 1: { 1: 'under-the-old-id' } },
      } as never),
    );
    const fresh = {
      renderedSpeakersByChapter: { 2: { 1: 'amy' } },
      renderedTextByChapter: { 2: { 1: 'text' } },
      renderedInstructByChapter: { 2: { 1: 'instruct' } },
    };
    apiMock.reorderChapters.mockResolvedValue({ chapters: [], sentenceRemap: [] });
    apiMock.getBookState.mockResolvedValue({
      state: { chapters: [{ id: 2, title: 'One', slug: 'one' }] },
      completedSlugs: ['one'],
      ...fresh,
    });
    apiMock.getLibrary.mockResolvedValue({ authors: [] });

    render(<Provider store={store}><RestructureView bookId="b1" /></Provider>);
    fireEvent.click(screen.getByTestId('act-reorder'));

    await waitFor(() => expect(store.getState().chapters.chapters[0]?.id).toBe(2));
    const { renderedSpeakersByChapter, renderedTextByChapter, renderedInstructByChapter } =
      store.getState().chapters;
    expect({ renderedSpeakersByChapter, renderedTextByChapter, renderedInstructByChapter }).toEqual(
      fresh,
    );
  });
});
