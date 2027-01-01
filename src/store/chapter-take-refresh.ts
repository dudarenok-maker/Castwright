/* #5034 — after a `take_details_pending` frame (#4320) the new take is live, so
   re-read the chapter's audio from disk and stamp its row; the mini-player and
   the Listen waveform re-fetch off that stamp. Best-effort: a failed read
   leaves the row as it was and the next reload reads the truth. Answers whether
   the row was stamped. */

import { chaptersActions } from './chapters-slice';
import { selectHoldsChapterRows } from './loaded-book-slice';
import { api } from '../lib/api';
import type { AppDispatch, RootState } from './index';

export function refreshChapterAfterPendingTake(bookId: string, chapterId: number) {
  return async (dispatch: AppDispatch, getState: () => RootState): Promise<boolean> => {
    try {
      const audio = await api.getChapterAudio({ bookId, chapterId });
      /* Asked after the read: chapter ids repeat across books. */
      if (!selectHoldsChapterRows(getState(), bookId)) return false;
      dispatch(
        chaptersActions.markChapterAudioUpdated({
          chapterId,
          durationSec: audio.durationSec,
          renderedAt: new Date().toISOString(),
        }),
      );
      return true;
    } catch {
      /* non-fatal — see the header */
      return false;
    }
  };
}
