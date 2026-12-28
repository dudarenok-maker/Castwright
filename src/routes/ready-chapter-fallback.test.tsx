/* #6488: a `#/books/<id>/<view>` URL with no `?chapter=` names no chapter
   (null); a malformed value counts as none. */

import { Suspense } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MemoryRouter, Routes, Route, Outlet, useNavigate } from 'react-router';
import { uiSlice, uiActions } from '../store/ui-slice';
import { store as singleton } from '../store';
import { stageToHash } from '../lib/router';
import type { Stage } from '../lib/types';
import { castSlice } from '../store/cast-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { librarySlice } from '../store/library-slice';
import { queueSlice } from '../store/queue-slice';
import { revisionsSlice } from '../store/revisions-slice';
import { voicesSlice } from '../store/voices-slice';
import { changeLogSlice } from '../store/change-log-slice';
import { accountSlice } from '../store/account-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { persistenceMiddleware } from '../store/persistence-middleware';
import { settingsSlice } from '../store/settings-slice';

vi.mock('../lib/api', () => ({
  api: {
    getBookState: () => Promise.reject(new Error('proxy down')),
    putBookState: vi.fn().mockResolvedValue(undefined),
    matchVoices: () => new Promise(() => {}),
    listBookExports: () => Promise.resolve([]),
  },
  AnalysisError: class extends Error {
    code = 'unknown';
  },
}));
vi.mock('../views/generation', () => ({ GenerationView: () => null }));
vi.mock('../store/exports-thunks', async (orig) => ({
  ...(await orig<object>()),
  hydrateBookExports: () => () => Promise.resolve(),
}));

import { ReadyRoute } from './index';

const nav: { go: (to: string) => void } = { go: () => {} };
function NavCapture() {
  const navigate = useNavigate();
  nav.go = (to) => navigate(to);
  return null;
}

function renderAt(entry: string) {
  const hydrations: Stage[] = [];
  const recorder = () => (next: (a: unknown) => unknown) => (action: unknown) => {
    const a = action as { type?: string; payload?: Stage };
    if (a.type === uiActions.hydrateFromUrl.type && a.payload) hydrations.push(a.payload);
    return next(action);
  };
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      chapters: chaptersSlice.reducer,
      revisions: revisionsSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      library: librarySlice.reducer,
      voices: voicesSlice.reducer,
      changeLog: changeLogSlice.reducer,
      account: accountSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      queue: queueSlice.reducer,
      settings: settingsSlice.reducer,
    },
    middleware: (gDM) =>
      gDM({ serializableCheck: false, immutableCheck: false }).concat(persistenceMiddleware, recorder as unknown as Middleware),
  });
  const ctx = { priorRoster: [], pushToast: vi.fn(), openFixCharacterAudio: vi.fn() };
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[entry]}>
        <NavCapture />
        <Suspense fallback={null}>
          <Routes>
            <Route element={<Outlet context={ctx} />}>
              <Route path="/books/:bookId/:view" element={<ReadyRoute />} />
            </Route>
          </Routes>
        </Suspense>
      </MemoryRouter>
    </Provider>,
  );
  return Object.assign(store, { hydrations });
}

describe('ReadyRoute chapter from the URL', () => {
  it.each([
    ['/books/chain-b2/generate', null, ''],
    ['/books/chain-b2/generate?chapter=abc', null, ''],
    ['/books/chain-b2/generate?chapter=3', 3, '?chapter=3'],
    ['/books/chain-b2/generate?chapter=8', 8, '?chapter=8'],
  ])('%s hydrates currentChapterId %s and round-trips', async (entry, expected, query) => {
    const store = renderAt(entry);
    await waitFor(() => {
      const stage = store.getState().ui.stage;
      expect(stage.kind).toBe('ready');
      expect(stage.kind === 'ready' && stage.currentChapterId).toBe(expected);
    });
    expect(stageToHash(store.getState().ui.stage)).toBe(`#/books/chain-b2/generate${query}`);
  });

  describe('stale persisted stage in the singleton store', () => {
    const seed = (currentChapterId: number | null) =>
      singleton.dispatch(
        uiActions.hydrateFromUrl({
          kind: 'ready',
          bookId: 'chain-b2',
          view: 'generate',
          currentChapterId,
          openProfileId: null,
        }),
      );
    afterEach(() => singleton.dispatch(uiActions.hydrateFromUrl({ kind: 'books' })));

    it.each([
      [3, '/books/chain-b2/generate', null],
      [null, '/books/chain-b2/generate?chapter=3', 3],
    ])('persisted chapter %s + %s hydrates %s', async (persisted, entry, expected) => {
      seed(persisted);
      const store = renderAt(entry);
      await waitFor(() => expect(store.hydrations).toHaveLength(1));
      const stage = store.getState().ui.stage;
      expect(stage.kind === 'ready' && stage.currentChapterId).toBe(expected);
    });
  });

  it('re-render in place between plain and ?chapter=3 makes the chapter follow', async () => {
    const store = renderAt('/books/chain-b2/generate');
    const chapter = () => {
      const stage = store.getState().ui.stage;
      return stage.kind === 'ready' ? stage.currentChapterId : undefined;
    };
    await waitFor(() => expect(chapter()).toBeNull());
    act(() => nav.go('/books/chain-b2/generate?chapter=3'));
    await waitFor(() => expect(chapter()).toBe(3));
    act(() => nav.go('/books/chain-b2/generate'));
    await waitFor(() => expect(chapter()).toBeNull());
  });
});
