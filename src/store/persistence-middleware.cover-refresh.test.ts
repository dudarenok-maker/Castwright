/* #4013 (plan 302 Task 8) — the server re-renders a designed cover when a field
   drawn on it changes, so a details save that carried one re-reads the cover URL
   into the library (the new `?v=` reaches the card and Listen without a reload). */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import type { LibraryBook, LibraryResponse, PutStateRequest } from '../lib/types';

const { putBookState, getCoverMeta } = vi.hoisted(() => ({
  putBookState: vi.fn(async (_bookId: string, _req: PutStateRequest) => {}),
  getCoverMeta: vi.fn(async (_bookId: string) => ({
    coverImageUrl: '/api/books/A/cover?v=2',
    source: 'designed',
    searching: false,
  })),
}));
vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  api: { putBookState, getCoverMeta },
}));

import { persistenceMiddleware, flushBookPersistence } from './persistence-middleware';
import { bookMetaActions, bookMetaSlice, type EditableBookMetaField } from './book-meta-slice';
import { librarySlice, libraryActions } from './library-slice';
import { uiSlice, uiActions } from './ui-slice';
import { manuscriptSlice } from './manuscript-slice';
import { castSlice } from './cast-slice';
import { changeLogSlice } from './change-log-slice';
import { notificationsSlice } from './notifications-slice';

const OLD_URL = '/api/books/A/cover?v=1';

function makeStore() {
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      library: librarySlice.reducer,
      manuscript: manuscriptSlice.reducer,
      cast: castSlice.reducer,
      changeLog: changeLogSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    middleware: (g) => g().concat(persistenceMiddleware),
  });
  const book = { bookId: 'A', title: 'A title', coverImageUrl: OLD_URL } as LibraryBook;
  store.dispatch(
    libraryActions.hydrate({
      authors: [{ name: 'An Author', series: [{ name: 'Saga', books: [book] }] }],
    } as unknown as LibraryResponse),
  );
  store.dispatch(
    bookMetaActions.hydrateFromBookState({ bookId: 'A', state: { title: 'A title', author: '', series: '' } }),
  );
  store.dispatch(uiActions.openBook({ id: 'A', status: 'complete' }));
  return store;
}

async function save(field: EditableBookMetaField, value: string) {
  const store = makeStore();
  store.dispatch(bookMetaActions.setDraftField({ field, value }));
  store.dispatch(bookMetaActions.commitDraft({ bookId: 'A' }));
  await store.dispatch(flushBookPersistence('A') as never);
  return store;
}

describe('persistenceMiddleware — cover URL refresh after a metadata save', () => {
  beforeEach(() => {
    putBookState.mockClear();
    getCoverMeta.mockClear();
  });

  it('refreshes coverImageUrl from getCoverMeta after a rendered field was saved', async () => {
    const store = await save('title', 'New title');
    await vi.waitFor(() => {
      const { books, authors } = store.getState().library;
      expect(books[0].coverImageUrl).toBe('/api/books/A/cover?v=2');
      expect(authors[0].series[0].books[0].coverImageUrl).toBe('/api/books/A/cover?v=2');
    });
    expect(getCoverMeta).toHaveBeenCalledWith('A');
  });

  it('does not ask after a save with no rendered field', async () => {
    const store = await save('notes', 'a note');
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(getCoverMeta).not.toHaveBeenCalled();
    expect(store.getState().library.books[0].coverImageUrl).toBe(OLD_URL);
  });
});
