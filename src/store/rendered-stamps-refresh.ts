/* #6724 — the "edited" and "reassigned since render" maps come from the book-state read, so a
   chapter whose audio changes while the book is open (re-record, QA repair,
   generation, Reject, restore) has its three maps read again here. Best-effort: a
   failed read leaves them as they were and the next reload reads the truth. */

import { createAction, type Middleware } from '@reduxjs/toolkit';
import { chaptersActions } from './chapters-slice';
import { selectChapterRowsBookId, selectHoldsChapterRows } from './loaded-book-slice';
import { api } from '../lib/api';
import { BOOK_READ_TIMEOUT_MS, within } from '../lib/book-read';

/** For an operation whose success changes a chapter's audio without stamping
    its row (Reject, Accept, restore). */
export const renderedStampsStale = createAction<{ bookId: string; chapterId: number }>(
  'chapters/renderedStampsStale',
);

export const renderedStampsRefreshMiddleware: Middleware = (store) => {
  /* A book has an entry while its reads run. A chapter asked for meanwhile
     waits for the next read, so reads never overlap or land out of order, and
     a burst (the finished chapters replayed on a stream open) costs two. */
  const queued = new Map<string, Set<number>>();
  const held = (bookId: string) => selectHoldsChapterRows(store.getState() as never, bookId);

  const drain = async (bookId: string, ids: Set<number>) => {
    while (ids.size > 0 && held(bookId)) {
      const chapterIds = [...ids];
      ids.clear();
      const ctrl = new AbortController();
      try {
        const res = await within(
          api.getBookState(bookId, ctrl.signal),
          BOOK_READ_TIMEOUT_MS,
          new Set(),
          () => ctrl.abort(),
        );
        /* Asked after the read: chapter ids repeat across books. */
        if (!res || !held(bookId)) continue;
        store.dispatch(
          chaptersActions.setChapterRenderedStamps({
            chapterIds,
            renderedSpeakersByChapter: res.renderedSpeakersByChapter,
            renderedTextByChapter: res.renderedTextByChapter,
            renderedInstructByChapter: res.renderedInstructByChapter,
          }),
        );
      } catch {
        /* non-fatal — see the header */
      }
    }
    queued.delete(bookId);
  };

  const refresh = (bookId: string | null, chapterId: number) => {
    if (!bookId || !held(bookId)) return;
    const running = queued.get(bookId);
    if (running) {
      running.add(chapterId);
      return;
    }
    const ids = new Set([chapterId]);
    queued.set(bookId, ids);
    void drain(bookId, ids);
  };

  return (next) => (action) => {
    const result = next(action);
    const rowsBookId = () => selectChapterRowsBookId(store.getState() as never);
    if (renderedStampsStale.match(action)) {
      refresh(action.payload.bookId, action.payload.chapterId);
    } else if (chaptersActions.markChapterAudioUpdated.match(action)) {
      refresh(rowsBookId(), action.payload.chapterId);
    } else if (
      chaptersActions.applyGenerationTick.match(action) &&
      action.payload?.type === 'chapter_complete' &&
      action.payload.chapterId != null
    ) {
      refresh(rowsBookId(), action.payload.chapterId);
    }
    return result;
  };
};
