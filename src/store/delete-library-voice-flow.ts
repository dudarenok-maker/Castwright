/* #6857 — delete a My voice. The server decides and writes; this flow saves what is queued,
   asks, and brings the open book's cast up to date from disk, holding cast saves meanwhile (a
   save that gets past the hold: the server drops a deleted voice that was not cloned, and
   refuses the whole save with a 409 for a cloned one). It never saves a row. */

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
import { bookMetaActions } from './book-meta-slice';
import { castActions } from './cast-slice';
import { loadedBookActions, selectCastHeld } from './loaded-book-slice';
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

    /* Holds this page's cast saves from the yes until the rows are known to be without the voice.
       A full read lifts the hold, also while a yes is out or the server is still working, so an
       edit can get past it: the server then drops a deleted voice that was not cloned, and
       refuses the whole save with a 409 for a cloned one. */
    const heldBefore = !!held && selectCastHeld(getState(), held);
    if (held && usageDigest) dispatch(loadedBookActions.holdCast(held));

    let outcome: DeleteLibraryVoiceOutcome;
    try {
      const yes = usageDigest ? { confirm: true, usageDigest } : {};
      const answer = await dispatch(deleteEntry({ voiceUuid, ...yes })).unwrap();
      if ('usage' in answer) {
        const { usage, usageDigest: digest, listChanged } = answer;
        if (held && !heldBefore) dispatch(loadedBookActions.releaseCast(held));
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
      const read = await dispatch(
        takeOpenCastVoices(held, [voiceUuid, ...copies.map((e) => e.voiceUuid)]),
      );
      if (read && outcome.kind === 'deleted') {
        dispatch(loadedBookActions.releaseCast(held));
      } else {
        /* The rows are old, or a yes without an answer may still land after the read. Held until
           Layout has read the book in full, as after a merge without an answer (#5609). */
        dispatch(loadedBookActions.holdCast(held));
        dispatch(bookMetaActions.markNeedsFullRead({ bookId: held }));
      }
    }
    return outcome;
  };
}

const voiceOf = (c: Character) =>
  JSON.stringify([c.ttsEngine ?? null, c.voiceUuid ?? null, c.overrideTtsVoices ?? null]);

/* The answer does not name the rows that were cleared, so read them. A row can also differ for
   another reason (changed in another tab): it is taken as it is on disk, but only one that is
   rendered with a deleted voice has lost it. False when the rows could not be read. */
function takeOpenCastVoices(
  bookId: string,
  deleted: string[],
): (dispatch: AppDispatch, getState: () => RootState) => Promise<boolean> {
  return async (dispatch, getState) => {
    if (!selectHoldsBook(getState(), bookId)) return true;
    let disk: Character[];
    try {
      disk = (await api.getBookState(bookId))?.cast?.characters ?? [];
    } catch (err) {
      console.error('[voices] could not read the cast after delete', err);
      return false;
    }
    /* Asked again: the slices may hold another book by now. */
    if (!selectHoldsBook(getState(), bookId)) return true;
    const shown = new Map(getState().cast.characters.map((c) => [c.id, c]));
    const changed = disk.filter(
      (row) => shown.has(row.id) && voiceOf(shown.get(row.id)!) !== voiceOf(row),
    );
    if (changed.length === 0) return true;
    const projectEngine = engineForModelKey(getState().ui.ttsModelKey);
    for (const row of changed) {
      const before = shown.get(row.id)!;
      const engine = before.ttsEngine ?? projectEngine;
      dispatch(castActions.mirrorCopiedVoice({ characterId: row.id, row }));
      const lostSlot = before.overrideTtsVoices?.[engine] && !row.overrideTtsVoices?.[engine];
      if (
        lostSlot &&
        deleted.some((uuid) => voiceOf(before).includes(uuid) && !voiceOf(row).includes(uuid))
      ) {
        dispatch(markRenderedChaptersStale(row.id, row.name, { lostVoice: true }));
      }
    }
    await dispatch(refreshVoiceCards(bookId, projectEngine));
    return true;
  };
}
