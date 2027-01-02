/* #6243 — Assign gives a character its own copy of another character's voice.
   The server writes the voice; this flow saves what is queued, asks for the
   copy, and mirrors the answer into whatever this tab still holds. */

import { api } from '../lib/api';
import type { LastVoice } from '../lib/last-voice-text';
import type { TtsEngine, Voice } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import {
  SAVE_FAILED_BEFORE_ASSIGN,
  markRenderedChaptersStale,
  refreshVoiceCards,
  saveCastBeforeAssign,
} from './assign-voice-shared';
import { handleCastIdentityBusy } from './cast-gate';
import { sayFollowers } from './say-followers';
import { castActions } from './cast-slice';
import { notificationsActions } from './notifications-slice';
import { selectHoldsBook } from './open-book';

/* The object form is `voice_exists` for a replace that also drops a designed voice's last use. */
export type CopyVoiceOutcome = 'done' | 'voice_exists' | 'failed' | { lastVoice: LastVoice };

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

    if (!(await dispatch(saveCastBeforeAssign(bookId)))) return fail(SAVE_FAILED_BEFORE_ASSIGN);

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
      const { code, lastVoice } = err as { code?: unknown; lastVoice?: LastVoice };
      if (code === 'voice_exists') return lastVoice ? { lastVoice } : 'voice_exists';
      if (dispatch(handleCastIdentityBusy(bookId, err))) return 'failed';
      return fail((err as Error).message);
    }

    sayFollowers(dispatch, answer.followers);

    /* Another book was loaded while the request ran: its slices are not ours. */
    if (!selectHoldsBook(getState(), bookId)) return 'done';

    dispatch(castActions.mirrorCopiedVoice({ characterId, row: answer.character }));
    if (answer.copied) {
      dispatch(markRenderedChaptersStale(characterId, answer.character.name));
    }

    await dispatch(refreshVoiceCards(bookId, engine));
    return 'done';
  };
}
