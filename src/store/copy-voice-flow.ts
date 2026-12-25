/* #6243 — Assign gives a character its own copy of another character's voice.
   The server writes the voice; this flow saves what is queued, asks for the
   copy, and mirrors the answer into whatever this tab still holds. */

import { api } from '../lib/api';
import { renderedChaptersForCharacter } from '../lib/stale-chapters';
import type { TtsEngine, Voice } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import { stageBookId } from './book-busy-slice';
import { handleCastIdentityBusy } from './cast-gate';
import { castActions } from './cast-slice';
import { notificationsActions } from './notifications-slice';
import { selectHoldsBook } from './open-book';
import { flushBookPersistence, type BookFlushOutcome } from './persistence-middleware';
import { uiActions } from './ui-slice';
import { voicesActions } from './voices-slice';
import { nextVoicesStamp } from './voices-stamp';

export type CopyVoiceOutcome = 'done' | 'voice_exists' | 'failed';

const SAVE_FAILED_BEFORE_COPY =
  "Couldn't save your latest cast changes, so the voice wasn't assigned. Try again.";

export function copyVoiceFlow(args: {
  bookId: string;
  characterId: string;
  owner: NonNullable<Voice['voiceOwner']>;
  engine: TtsEngine;
  replace?: boolean;
}): (dispatch: AppDispatch, getState: () => RootState) => Promise<CopyVoiceOutcome> {
  const { bookId, characterId, owner, engine, replace } = args;
  return async (dispatch, getState) => {
    const fail = (message: string): CopyVoiceOutcome => {
      dispatch(notificationsActions.pushToast({ kind: 'error', message }));
      return 'failed';
    };

    /* A save still queued would land after the copy and undo part of it. */
    const writes = dispatch(flushBookPersistence(bookId)) as unknown;
    if (writes instanceof Promise) {
      const outcome = (await writes) as BookFlushOutcome;
      if (outcome.failedSlices.includes('cast')) return fail(SAVE_FAILED_BEFORE_COPY);
    }

    let answer;
    try {
      answer = await api.copyVoice({
        bookId,
        characterId,
        sourceBookId: owner.bookId,
        sourceCharacterId: owner.characterId,
        replace,
      });
    } catch (err) {
      if ((err as { code?: unknown }).code === 'voice_exists') return 'voice_exists';
      if (dispatch(handleCastIdentityBusy(bookId, err))) return 'failed';
      return fail((err as Error).message);
    }

    /* Another book was loaded while the request ran: its slices are not ours. */
    if (!selectHoldsBook(getState(), bookId)) return 'done';

    dispatch(castActions.mirrorCopiedVoice({ characterId, row: answer.character }));
    if (answer.copied) {
      const chapterIds = renderedChaptersForCharacter(
        characterId,
        getState().chapters?.chapters ?? [],
      );
      if (chapterIds.length > 0) {
        dispatch(
          uiActions.setStaleAudio({
            characterId,
            characterName: answer.character.name,
            chapterIds,
          }),
        );
      }
    }

    try {
      const issuedAt = nextVoicesStamp();
      const res = await api.getVoices({ currentBookId: bookId, engine });
      /* The page, not the cast slice: the cards belong to the book on screen. */
      if (stageBookId(getState()) === bookId) dispatch(voicesActions.hydrate(res, issuedAt));
    } catch (err) {
      console.error('[voices] refresh after copy failed', err);
    }
    return 'done';
  };
}
