/* #5145 — every RestructureView action that the server can refuse with `chapter_analysis_mismatch`
   puts the server's sentence on the named chapter's Generate row. The panel is stubbed so each
   handler is driven directly; deleting any `noteMismatchedChapter` call turns its case red. */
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
import { analysisSlice } from '../store/analysis-slice';

const { holder, apiMock } = vi.hoisted(() => ({
  holder: { store: null as null | { getState: () => unknown; subscribe: (l: () => void) => () => void } },
  apiMock: {
    mergeChapters: vi.fn(),
    splitChapter: vi.fn(),
    reorderChapters: vi.fn(),
    excludeChapters: vi.fn(),
    refreshChapterTitles: vi.fn(),
    getBookState: vi.fn(),
    getLibrary: vi.fn(),
    putBookState: vi.fn(),
  },
}));
vi.mock('../lib/api', async (orig) => ({ ...(await orig<typeof import('../lib/api')>()), api: apiMock }));
vi.mock('../store', async () => {
  const rr = await import('react-redux');
  return { useAppDispatch: rr.useDispatch, useAppSelector: rr.useSelector, store: { getState: () => holder.store!.getState(), subscribe: (l: () => void) => holder.store!.subscribe(l) } };
});
vi.mock('../components/restructure-chapters-panel', () => ({
  RestructureChaptersPanel: (p: {
    onMerge: (ids: number[]) => Promise<void>;
    onSplit: (id: number, after: number) => Promise<void>;
    onReorder: (order: number[]) => Promise<void>;
    onExclude: (id: number, excluded: boolean) => Promise<void>;
    onRefreshTitles: () => Promise<void>;
  }) => (
    <div>
      <button data-testid="act-merge" onClick={() => void p.onMerge([1, 2]).catch(() => undefined)} />
      <button data-testid="act-split" onClick={() => void p.onSplit(1, 5).catch(() => undefined)} />
      <button data-testid="act-reorder" onClick={() => void p.onReorder([2, 1]).catch(() => undefined)} />
      <button data-testid="act-exclude" onClick={() => void p.onExclude(1, true).catch(() => undefined)} />
      <button data-testid="act-refresh" onClick={() => void p.onRefreshTitles().catch(() => undefined)} />
    </div>
  ),
}));

import { RestructureView } from './restructure';
import { AnalysisError } from '../lib/api';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';

function makeStore() {
  const store = configureStore({
    reducer: { loadedBook: loadedBookSlice.reducer, ui: uiSlice.reducer, chapters: chaptersSlice.reducer, manuscript: manuscriptSlice.reducer, library: librarySlice.reducer, notifications: notificationsSlice.reducer, cast: castSlice.reducer, revisions: revisionsSlice.reducer, analysis: analysisSlice.reducer, bookMeta: bookMetaSlice.reducer },
    preloadedState: { loadedBook: loadedPair({ bookId: 'b1' }) },
  });
  holder.store = store;
  store.dispatch(uiActions.openBook({ id: 'b1', status: 'complete' } as never));
  store.dispatch(
    chaptersSlice.actions.hydrateFromBookState({
      bookId: 'b1',
      chapters: [{ id: 1, title: 'One' }, { id: 2, title: 'Two' }],
      completedSlugs: [],
      characters: [],
    } as never),
  );
  return store;
}

const SENTENCE = "Chapter 2's saved analysis does not match its text. Re-analyse that chapter from the Generate screen to rebuild it.";

beforeEach(() => {
  for (const fn of Object.values(apiMock)) fn.mockReset();
});

describe('RestructureView - #5145 every refusable action notes the mismatched chapter', () => {
  it.each([
    ['merge', 'act-merge', 'mergeChapters'],
    ['split', 'act-split', 'splitChapter'],
    ['reorder', 'act-reorder', 'reorderChapters'],
    ['exclude', 'act-exclude', 'excludeChapters'],
  ] as const)('%s: the refusal puts the gap note on the named chapter', async (_name, testId, method) => {
    const store = makeStore();
    apiMock[method].mockRejectedValue(Object.assign(new AnalysisError(SENTENCE, 'chapter_analysis_mismatch'), { chapterId: 2 }));
    render(<Provider store={store}><RestructureView bookId="b1" /></Provider>);
    fireEvent.click(screen.getByTestId(testId));
    await waitFor(() => expect(apiMock[method]).toHaveBeenCalled());
    await waitFor(() => expect(store.getState().chapters.analysisGapById).toEqual({ 2: { message: SENTENCE } }));
    expect((await screen.findAllByText(SENTENCE)).length).toBeGreaterThan(0);
  });
});
