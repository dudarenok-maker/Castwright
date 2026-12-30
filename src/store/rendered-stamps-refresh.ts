/* #6724 — the "edited" and "reassigned since render" maps come from the book-state read, so a
   chapter whose audio changes while the book is open (re-record, QA repair,
   generation, Reject, restore) has its three maps, its render stamp and its
   speaker names read again here. Best-effort: a failed read leaves them as they were until the next
   read for the book lands, or a reload. */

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
  /* Each chapter carries whether its render time may move back: true for
     Reject, Accept and restore. The latest request for a chapter decides. */
  const queued = new Map<string, Map<number, boolean>>();
  /* Chapters a failed read still owes; the next read that lands applies them. */
  const owed = new Map<string, Map<number, boolean>>();
  const held = (bookId: string) => selectHoldsChapterRows(store.getState() as never, bookId);

  const drain = async (bookId: string, ids: Map<number, boolean>) => {
    while (ids.size > 0 && held(bookId)) {
      const asked = [...ids];
      ids.clear();
      const ctrl = new AbortController();
      try {
        const res = await within(
          api.getBookState(bookId, ctrl.signal),
          BOOK_READ_TIMEOUT_MS,
          new Set(),
          () => ctrl.abort(),
        );
        if (!res) throw new Error('no book state');
        /* Asked after the read: chapter ids repeat across books. */
        if (!held(bookId)) continue;
        const applied = new Map([...(owed.get(bookId) ?? []), ...asked]);
        const chapterIds = [...applied.keys()];
        owed.delete(bookId);
        store.dispatch(
          chaptersActions.setChapterRenderedStamps({
            chapterIds,
            mayGoBack: chapterIds.filter((id) => applied.get(id)),
            chapterCharacters: res.chapterCharacters,
            renderedSpeakersByChapter: res.renderedSpeakersByChapter,
            renderedTextByChapter: res.renderedTextByChapter,
            renderedInstructByChapter: res.renderedInstructByChapter,
            renderedAtByChapter: Object.fromEntries(
              (res.state?.chapters ?? []).map((c) => [c.id, c.audioRenderedAt]),
            ),
          }),
        );
      } catch {
        /* non-fatal — see the header */
        owed.set(bookId, new Map([...(owed.get(bookId) ?? []), ...asked]));
      }
    }
    queued.delete(bookId);
  };

  const refresh = (bookId: string | null, chapterId: number, mayGoBack = false) => {
    if (!bookId || !held(bookId)) return;
    const running = queued.get(bookId);
    if (running) {
      running.set(chapterId, mayGoBack);
      return;
    }
    const ids = new Map([[chapterId, mayGoBack]]);
    queued.set(bookId, ids);
    void drain(bookId, ids);
  };

  return (next) => (action) => {
    const result = next(action);
    const rowsBookId = () => selectChapterRowsBookId(store.getState() as never);
    if (renderedStampsStale.match(action)) {
      refresh(action.payload.bookId, action.payload.chapterId, true);
    } else if (chaptersActions.markChapterAudioUpdated.match(action)) {
      refresh(rowsBookId(), action.payload.chapterId);
    } else if (
      chaptersActions.applyGenerationTick.match(action) &&
      action.payload?.type === 'chapter_complete' &&
      !action.payload.replayed &&
      action.payload.chapterId != null
    ) {
      refresh(rowsBookId(), action.payload.chapterId);
    }
    return result;
  };
};
