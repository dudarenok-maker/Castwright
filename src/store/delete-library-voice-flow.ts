/* #6857 — delete a My voice. The server decides and writes; this flow saves what is queued,
   asks, and brings the open book's cast up to date from disk, so that a page that was already
   open cannot write the deleted voice back. It never saves a row. */

import type { SerializedError } from '@reduxjs/toolkit';
import { api, type VoiceLibraryUsageEntry } from '../lib/api';
import { engineForModelKey } from '../lib/tts-models';
import type { Character } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import {
  markRenderedChaptersStale,
  refreshVoiceCards,
  saveCastBeforeAssign,
} from './assign-voice-shared';
import { castActions } from './cast-slice';
import { selectHoldsBook } from './open-book';
import { deleteEntry, fetchVoiceLibrary } from './voice-library-slice';

export type DeleteLibraryVoiceOutcome =
  | { kind: 'deleted'; incomplete?: boolean }
  | { kind: 'confirm'; usage: VoiceLibraryUsageEntry[]; usageDigest: string; listChanged?: boolean }
  /* `sent`: a request left, so a yes may have cleared a book before it failed. */
  | { kind: 'failed'; message: string; sent: boolean };

const SAVE_FAILED_BEFORE_DELETE =
  'Your last changes to the cast could not be saved, so the voice was not deleted. Try again.';

/** `usageDigest` set means yes to the list that was answered with it. */
export function deleteLibraryVoiceFlow(args: {
  voiceUuid: string;
  usageDigest?: string;
}): (dispatch: AppDispatch, getState: () => RootState) => Promise<DeleteLibraryVoiceOutcome> {
  const { voiceUuid, usageDigest } = args;
  return async (dispatch, getState) => {
    const held = getState().loadedBook.loadedBookId;
    /* Deleting a clone deletes its saved copies too. Asked now: afterwards they are gone. */
    const copies = getState().voiceLibrary.entries.filter((e) => e.clonedFrom === voiceUuid);
    if (held && !(await dispatch(saveCastBeforeAssign(held)))) {
      return { kind: 'failed', message: SAVE_FAILED_BEFORE_DELETE, sent: false };
    }

    let outcome: DeleteLibraryVoiceOutcome;
    try {
      const yes = usageDigest ? { confirm: true, usageDigest } : {};
      const answer = await dispatch(deleteEntry({ voiceUuid, ...yes })).unwrap();
      if ('usage' in answer) {
        const { usage, usageDigest: digest, listChanged } = answer;
        return { kind: 'confirm', usage, usageDigest: digest, ...(listChanged ? { listChanged } : {}) };
      }
      outcome = { kind: 'deleted', ...(answer.deleted ? {} : { incomplete: true }) };
    } catch (err) {
      /* `unwrap` throws a plain copy of the error: its message and code, not its class. */
      const { code, message } = err as SerializedError;
      if (code === 'not_found') {
        await dispatch(fetchVoiceLibrary());
        outcome = { kind: 'deleted' };
      } else {
        outcome = { kind: 'failed', message: message!, sent: true };
      }
    }

    /* A first ask that failed cleared nothing. A yes that failed may have cleared a book. */
    if (held && (outcome.kind === 'deleted' || usageDigest)) {
      await dispatch(takeOpenCastVoices(held, [voiceUuid, ...copies.map((e) => e.voiceUuid)]));
    }
    return outcome;
  };
}

const voiceOf = (c: Character) =>
  JSON.stringify([c.ttsEngine ?? null, c.voiceUuid ?? null, c.overrideTtsVoices ?? null]);

/* The answer does not name the rows that were cleared, so read them. A row can also differ for
   another reason (changed in another tab): it is taken as it is on disk, but only one that
   played a deleted voice has lost it. */
function takeOpenCastVoices(
  bookId: string,
  deleted: string[],
): (dispatch: AppDispatch, getState: () => RootState) => Promise<void> {
  return async (dispatch, getState) => {
    if (!selectHoldsBook(getState(), bookId)) return;
    let disk: Character[];
    try {
      disk = (await api.getBookState(bookId))?.cast?.characters ?? [];
    } catch (err) {
      console.error('[voices] could not read the cast after delete', err);
      return;
    }
    /* Asked again: the slices may hold another book by now. */
    if (!selectHoldsBook(getState(), bookId)) return;
    const shown = new Map(getState().cast.characters.map((c) => [c.id, voiceOf(c)]));
    const changed = disk.filter((row) => shown.has(row.id) && shown.get(row.id) !== voiceOf(row));
    if (changed.length === 0) return;
    for (const row of changed) {
      dispatch(castActions.mirrorCopiedVoice({ characterId: row.id, row }));
      if (deleted.some((uuid) => shown.get(row.id)!.includes(uuid) && !voiceOf(row).includes(uuid))) {
        dispatch(markRenderedChaptersStale(row.id, row.name, { lostVoice: true }));
      }
    }
    await dispatch(refreshVoiceCards(bookId, engineForModelKey(getState().ui.ttsModelKey)));
  };
}
