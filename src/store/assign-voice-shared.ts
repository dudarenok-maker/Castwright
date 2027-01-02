/* #6243 / #6259 — the steps both Assign flows (copy a designed voice, pin a
   preset voice) run around their one route call. */

import type { LastVoice } from '../lib/last-voice-text';
import { api, type PickQuestion, type VoiceOverrideScope } from '../lib/api';
import { renderedChaptersForCharacter } from '../lib/stale-chapters';
import type { BaseVoice, TtsEngine } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import { stageBookId } from './book-busy-slice';
import { castActions } from './cast-slice';
import { takeCastVoices } from './take-cast-voices';
import { sayFollowers } from './say-followers';
import { selectHoldsBook } from './open-book';
import { flushBookPersistence, type BookFlushOutcome } from './persistence-middleware';
import { uiActions } from './ui-slice';
import { voicesActions } from './voices-slice';
import { nextVoicesStamp } from './voices-stamp';

export const SAVE_FAILED_BEFORE_ASSIGN =
  "Couldn't save your latest cast changes, so the voice wasn't assigned. Try again.";

export const SAVE_FAILED_BEFORE_KEEP =
  "Couldn't save your latest cast changes, so the voice wasn't kept. Try again.";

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

/** #6259 — write a pick (null: Auto) and take the rows' voices from the answer: which rows the
    write reached, and what each now renders with, only the server knows. Rejects when the route
    refuses. `held` is false when the tab holds another book by then (#3519). `question` (#6391):
    nothing was written; send the request again with `series` and `seriesDigest`. */
export function saveVoiceOverride(
  voiceId: string,
  override: BaseVoice | null,
  opts: Pick<VoiceOverrideScope, 'series' | 'seriesDigest' | 'confirmLastVoice'> & {
    bookId: string;
    scope?: 'book';
    characterId?: string;
  },
): (
  dispatch: AppDispatch,
  getState: () => RootState,
) => Promise<{ held: boolean; question?: PickQuestion; lastVoice?: LastVoice }> {
  return async (dispatch, getState) => {
    if (!(await dispatch(saveCastBeforeAssign(opts.bookId)))) {
      throw new Error(SAVE_FAILED_BEFORE_ASSIGN);
    }
    const before = getState().cast.characters;
    const { castVoices, question, lastVoice, followers } = await api.setVoiceOverride(
      voiceId,
      override,
      opts,
    );
    /* Before the held check: the write is made, whichever book the tab shows now. */
    sayFollowers(dispatch, followers, { onlyThisBook: opts.series === 'book' });
    if (!selectHoldsBook(getState(), opts.bookId)) return { held: false };
    if (question) return { held: true, question };
    if (lastVoice) return { held: true, lastVoice };
    /* #6283 — `scope: 'book'` writes one row, named by its own id, and takes it off a share.
       Not "whole series" (#6391): that writes the linked group. */
    if (opts.scope === 'book' && opts.series !== 'all') {
      dispatch(castActions.markOwnVoice({ characterId: voiceId }));
    }
    dispatch(takeCastVoices(before, castVoices));
    return { held: true };
  };
}

export function markRenderedChaptersStale(
  characterId: string,
  characterName: string,
  opts?: { lostVoice?: boolean },
): (dispatch: AppDispatch, getState: () => RootState) => void {
  return (dispatch, getState) => {
    const chapterIds = renderedChaptersForCharacter(
      characterId,
      getState().chapters?.chapters ?? [],
    );
    if (chapterIds.length > 0) {
      const bookId = getState().loadedBook?.loadedBookId ?? undefined;
      dispatch(uiActions.setStaleAudio({ characterId, characterName, chapterIds, bookId, ...opts }));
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
