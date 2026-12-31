/* #3519 — the one record of which book the cast, chapters and manuscript
   slices hold, as one pair. The pair has no actions of its own: it moves only on
   the manuscript slice's identity actions, so it never moves without the
   manuscript hydrate that moves it. The layout dispatches the cast and chapters
   hydrates synchronously after that one, so all of them settle in one tick.

   It describes this tab's in-memory slices, so it is neither persisted (no
   persistReducer wrapper in store/index.ts) nor broadcast cross-tab. */

import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { manuscriptActions } from './manuscript-slice';
import { stageNamesBook } from './open-book';

export interface LoadedBookState {
  loadedBookId: string | null;
  loadedManuscriptId: string | null;
  /** #6857 — the held cast rows may still have a voice that a delete takes off the disk.
      While set, the persistence middleware saves no cast of the held book and its views
      are gated. A full read (any identity action that replaces the rows) clears it. */
  castHeld?: true;
}

const initialState: LoadedBookState = { loadedBookId: null, loadedManuscriptId: null };

export const loadedBookSlice = createSlice({
  name: 'loadedBook',
  initialState,
  reducers: {
    /* Both do nothing when the slices hold another book by then. */
    holdCast: (s, a: PayloadAction<string>) => {
      if (s.loadedBookId === a.payload) s.castHeld = true;
    },
    releaseCast: (s, a: PayloadAction<string>) => {
      if (s.loadedBookId === a.payload) delete s.castHeld;
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(manuscriptActions.hydrateFromBookState, (s, a) => {
        s.loadedBookId = a.payload.state.bookId;
        s.loadedManuscriptId = a.payload.state.manuscriptId;
        delete s.castHeld;
      })
      .addCase(manuscriptActions.hydrateFromAnalysis, (s, a) => {
        if (!a.payload.bookId) return;
        if (a.payload.bookId !== s.loadedBookId) delete s.castHeld;
        s.loadedBookId = a.payload.bookId;
      })
      .addCase(manuscriptActions.resetForBook, (s, a) => {
        s.loadedBookId = a.payload;
        s.loadedManuscriptId = null;
        delete s.castHeld;
      })
      .addCase(manuscriptActions.uploadComplete, (s, a) => {
        /* The upload's manuscript must never sit beside the previous book's id. */
        s.loadedBookId = null;
        s.loadedManuscriptId = a.payload.manuscriptId;
        delete s.castHeld;
      })
      /* Also the re-parse and manuscript-replace path: both library handlers in
         routes/index.tsx dispatch `reset` when the slices hold that book. */
      .addCase(manuscriptActions.reset, () => initialState);
  },
});

export const loadedBookActions = loadedBookSlice.actions;

export const selectLoadedBook = (state: { loadedBook: LoadedBookState }): LoadedBookState =>
  state.loadedBook;

/** #6857 — must `bookId`'s cast stay unsaved until its rows were read again? */
export function selectCastHeld(state: { loadedBook?: LoadedBookState }, bookId: string): boolean {
  return state.loadedBook?.castHeld === true && state.loadedBook.loadedBookId === bookId;
}

/** The held book, still answered after a page reload: redux-persist restores
    `manuscript.bookId` while the pair is empty until a read lands, so that id
    is read when the pair names no book. The pair wins whenever it names one.

    Only for a caller that must keep treating the restored book as held in that
    window: a guard that refuses or drops a write, a reset of what the slices
    remember of a book, and what a view renders from the restored fields. A
    writer asks `selectHoldsBook` (store/open-book.ts), which says "not held"
    there. Tolerates a partial store. */
export function selectHeldBookId(state: {
  loadedBook?: { loadedBookId: string | null };
  manuscript?: { bookId?: string | null };
}): string | null {
  return state.loadedBook?.loadedBookId ?? state.manuscript?.bookId ?? null;
}

/** The book whose chapter rows `chapters.chapters` are: the pair names it AND
    the rows are set for it (`chapters.currentBookId`). `null` when they differ
    or either names none.

    Both are needed. The pair alone is not enough: a full read moves it with the
    manuscript hydrate, before the chapters hydrate replaces the rows, and a
    middleware runs between the two. The rows' record alone is not enough: an
    upload, a re-parse or a manuscript replace clears the pair and leaves the old
    rows and their record behind. Tolerates a partial store. */
export function selectChapterRowsBookId(state: {
  loadedBook?: { loadedBookId: string | null };
  chapters?: { currentBookId: string | null };
}): string | null {
  const held = state.loadedBook?.loadedBookId ?? null;
  return held !== null && state.chapters?.currentBookId === held ? held : null;
}

/** Are the chapter rows `bookId`'s (selectChapterRowsBookId)? Every reader and
    writer of a row that knows its book asks this: chapter ids repeat across
    books. Ask when the answer lands, never when the request is made. */
export function selectHoldsChapterRows(
  state: Parameters<typeof selectChapterRowsBookId>[0],
  bookId: string,
): boolean {
  return selectChapterRowsBookId(state) === bookId;
}

/** Do the slices hold the book the stage names? `null` when it names none. */
export function selectLoadedBookMatchesStage(state: {
  ui: { stage: Parameters<typeof stageNamesBook>[0] };
  loadedBook: LoadedBookState;
}): boolean | null {
  const { loadedBookId, loadedManuscriptId } = state.loadedBook;
  return stageNamesBook(state.ui.stage, {
    bookId: loadedBookId,
    manuscriptId: loadedManuscriptId ?? '',
  });
}

/** Must edits be held back: a Confirm or Ready view over slices that do not
    hold its book, or whose cast rows wait for a read (`castHeld`). Analysing is
    left out, as it starts on empty slices and grows them. */
export function selectEditsGated(
  state: Parameters<typeof selectLoadedBookMatchesStage>[0],
): boolean {
  const { kind } = state.ui.stage;
  return (
    (kind === 'confirm' || kind === 'ready') &&
    (selectLoadedBookMatchesStage(state) === false || state.loadedBook.castHeld === true)
  );
}
