/* #6243 / #6259 — the steps both Assign flows (copy a designed voice, pin a
   preset voice) run around their one route call. */

import { api } from '../lib/api';
import { renderedChaptersForCharacter } from '../lib/stale-chapters';
import type { TtsEngine } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import { stageBookId } from './book-busy-slice';
import { flushBookPersistence, type BookFlushOutcome } from './persistence-middleware';
import { uiActions } from './ui-slice';
import { voicesActions } from './voices-slice';
import { nextVoicesStamp } from './voices-stamp';

export const SAVE_FAILED_BEFORE_ASSIGN =
  "Couldn't save your latest cast changes, so the voice wasn't assigned. Try again.";

/** A save still queued would land after the assign and undo part of it.
    False when the queued cast save failed. */
export function saveCastBeforeAssign(
  bookId: string,
): (dispatch: AppDispatch) => Promise<boolean> {
  return async (dispatch) => {
    const writes = dispatch(flushBookPersistence(bookId)) as unknown;
    if (!(writes instanceof Promise)) return true;
    const outcome = (await writes) as BookFlushOutcome;
    return !outcome.failedSlices.includes('cast');
  };
}

export function markRenderedChaptersStale(
  characterId: string,
  characterName: string,
): (dispatch: AppDispatch, getState: () => RootState) => void {
  return (dispatch, getState) => {
    const chapterIds = renderedChaptersForCharacter(
      characterId,
      getState().chapters?.chapters ?? [],
    );
    if (chapterIds.length > 0) {
      dispatch(uiActions.setStaleAudio({ characterId, characterName, chapterIds }));
    }
  };
}

export function refreshVoiceCards(
  bookId: string,
  engine: TtsEngine,
): (dispatch: AppDispatch, getState: () => RootState) => Promise<void> {
  return async (dispatch, getState) => {
    try {
      const issuedAt = nextVoicesStamp();
      const res = await api.getVoices({ currentBookId: bookId, engine });
      /* The page, not the cast slice: the cards belong to the book on screen. */
      if (stageBookId(getState()) === bookId) dispatch(voicesActions.hydrate(res, issuedAt));
    } catch (err) {
      console.error('[voices] refresh after assign failed', err);
    }
  };
}
