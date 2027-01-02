/* #4948 (plan 312) — assign a My voice to a character from the voice's card. The
   server decides and writes; this flow saves what is queued, asks, and mirrors
   the written row into whatever book this tab still holds. It never saves a row. */

import {
  api,
  type AssignLibraryVoiceConfirm,
  type AssignLibraryVoiceRefusal,
  type AssignLibraryVoiceResult,
} from '../lib/api';
import { engineForModelKey } from '../lib/tts-models';
import type { Character, TtsEngine } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import {
  SAVE_FAILED_BEFORE_ASSIGN,
  markRenderedChaptersStale,
  refreshVoiceCards,
  saveCastBeforeAssign,
} from './assign-voice-shared';
import { castActions } from './cast-slice';
import { selectHoldsBook } from './open-book';
import { sayFollowers } from './say-followers';
import { fetchVoiceLibrary, type VoiceLibraryEntry } from './voice-library-slice';

export type AssignLibraryVoiceOutcome =
  | { kind: 'done'; warning?: string; books?: AssignLibraryVoiceResult['books'] }
  | ({ kind: 'confirm'; message: string } & Pick<
      AssignLibraryVoiceRefusal,
      | 'needs'
      | 'engine'
      | 'seriesBooks'
      | 'seriesDigest'
      | 'listChanged'
      | 'picked'
      | 'lastVoice'
      | 'lastVoiceBySeries'
    >)
  | { kind: 'failed'; message: string };

export function assignLibraryVoiceFlow(args: {
  entry: VoiceLibraryEntry;
  bookId: string;
  characterId: string;
  confirm?: AssignLibraryVoiceConfirm;
}): (dispatch: AppDispatch, getState: () => RootState) => Promise<AssignLibraryVoiceOutcome> {
  const { entry, bookId, characterId, confirm = {} } = args;
  return async (dispatch, getState) => {
    const modelKey = getState().ui.ttsModelKey;
    const engine = engineForModelKey(modelKey);
    const heldAtPress = getState().loadedBook.loadedBookId;
    if (heldAtPress && !(await dispatch(saveCastBeforeAssign(heldAtPress)))) {
      return { kind: 'failed', message: SAVE_FAILED_BEFORE_ASSIGN };
    }

    let answer: AssignLibraryVoiceResult;
    try {
      answer = await api.assignLibraryVoice(entry.voiceUuid, {
        bookId,
        characterId,
        modelKey,
        confirm,
      });
    } catch (err) {
      const refusal = err as Error & Partial<AssignLibraryVoiceRefusal>;
      const { message, needs, seriesBooks, seriesDigest, listChanged, picked } = refusal;
      if (refusal.code !== 'confirm_needed') return { kind: 'failed', message };
      const { lastVoice, lastVoiceBySeries } = refusal;
      return {
        kind: 'confirm',
        message,
        needs,
        engine: refusal.engine,
        seriesBooks,
        seriesDigest,
        listChanged,
        picked,
        lastVoice,
        lastVoiceBySeries,
      };
    }

    sayFollowers(dispatch, answer.followers, { onlyThisBook: confirm.series === 'book' });
    await dispatch(fetchVoiceLibrary());
    const done: AssignLibraryVoiceOutcome = {
      kind: 'done',
      ...(answer.warning ? { warning: answer.warning } : {}),
      ...(answer.books ? { books: answer.books } : {}),
    };

    const row = answer.character as Character | undefined;
    if (!row) return done;
    if (selectHoldsBook(getState(), bookId)) {
      await dispatch(mirrorAssignedRows(bookId, [row], engine));
    } else {
      await dispatch(mirrorHeldSeriesRows(answer, engine));
    }
    return done;
  };
}

function mirrorAssignedRows(
  bookId: string,
  rows: Character[],
  engine: TtsEngine,
  /* False for a row that sounds as it did. Asked before the row is mirrored. */
  audioChanged: (row: Character) => boolean = () => true,
): (dispatch: AppDispatch, getState: () => RootState) => Promise<void> {
  return async (dispatch) => {
    for (const row of rows) {
      const stale = audioChanged(row);
      dispatch(castActions.mirrorCopiedVoice({ characterId: row.id, row }));
      if (stale) dispatch(markRenderedChaptersStale(row.id, row.name));
    }
    await dispatch(refreshVoiceCards(bookId, engine));
  };
}

const voiceOf = (c?: Character) =>
  JSON.stringify([c?.ttsEngine ?? null, c?.voiceUuid ?? null, c?.overrideTtsVoices ?? null]);

/* What a written row is rendered with: a row that already had the voice got new ids only. */
const soundOf = (c?: Character) =>
  JSON.stringify([c?.ttsEngine ?? null, c?.overrideTtsVoices ?? null]);

/* The write reached a book this tab holds that is not the picked one. The answer
   does not name its rows, so read them: written rows carry the picked row's uuid,
   and a row that only follows it is a linked one whose voice reads differently.
   Under "Only this book" there are no `books`: the linked characters are in
   `followers.kept` and sound as before, so nothing is refreshed for them. */
function mirrorHeldSeriesRows(
  answer: AssignLibraryVoiceResult,
  engine: TtsEngine,
): (dispatch: AppDispatch, getState: () => RootState) => Promise<void> {
  return async (dispatch, getState) => {
    const held = getState().loadedBook.loadedBookId;
    const uuid = answer.character?.voiceUuid;
    const outcome = answer.books?.find((b) => b.bookId === held)?.outcome;
    if (!held || !outcome || outcome === 'left_alone') return;
    let rows: Character[];
    try {
      const read = await api.getBookState(held);
      const shown = getState().cast.characters;
      rows = (read?.cast?.characters ?? []).filter((c) =>
        outcome === 'follows'
          ? !!c.matchedFrom && voiceOf(c) !== voiceOf(shown.find((s) => s.id === c.id))
          : !!uuid && c.voiceUuid === uuid,
      );
    } catch (err) {
      console.error('[voices] could not read the cast after assign', err);
      return;
    }
    if (rows.length === 0 || !selectHoldsBook(getState(), held)) return;
    /* A follower was picked because its voice reads differently. Of the written rows, a book can
       hold one that changed beside one that already had the voice. */
    const changed = (row: Character) =>
      outcome === 'follows' ||
      (outcome === 'assigned' &&
        soundOf(row) !== soundOf(getState().cast.characters.find((c) => c.id === row.id)));
    await dispatch(mirrorAssignedRows(held, rows, engine, changed));
  };
}
