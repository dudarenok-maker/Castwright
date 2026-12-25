/* #6259 — Assign between preset voices pins exactly the voice named on the card.
   The override route writes that one slot on the target row; this flow mirrors
   it into whatever this tab still holds. The row stays its own character: no
   voiceId, matchedFrom, attributes or voiceState changes. */

import { api } from '../lib/api';
import type { Character, TtsEngine, Voice } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import {
  SAVE_FAILED_BEFORE_ASSIGN,
  markRenderedChaptersStale,
  refreshVoiceCards,
  saveCastBeforeAssign,
} from './assign-voice-shared';
import { handleCastIdentityBusy } from './cast-gate';
import { castActions } from './cast-slice';
import { notificationsActions } from './notifications-slice';
import { selectHoldsBook } from './open-book';

/** The preset voice the card names. On a Qwen project the card's `ttsVoice` is a
    designed one, so its own slot for the target's preset engine is used. */
function presetVoiceOnCard(
  card: Voice,
  projectEngine: TtsEngine,
  targetEngine: TtsEngine,
): { engine: TtsEngine; name: string } | null {
  const shown = card.ttsVoice;
  if (shown && shown.provider !== 'qwen' && shown.name) {
    return { engine: shown.provider as TtsEngine, name: shown.name };
  }
  if (projectEngine !== 'qwen' || targetEngine === 'qwen') return null;
  const name = card.overrideTtsVoices?.[targetEngine]?.name;
  return name ? { engine: targetEngine, name } : null;
}

export function assignPresetFlow(args: {
  bookId: string;
  characterId: string;
  card: Voice;
  projectEngine: TtsEngine;
}): (dispatch: AppDispatch, getState: () => RootState) => Promise<void> {
  const { bookId, characterId, card, projectEngine } = args;
  return async (dispatch, getState) => {
    const toast = (message: string): void => {
      dispatch(notificationsActions.pushToast({ kind: 'error', message }));
    };
    const findRow = (): Character | undefined =>
      getState().cast.characters.find((c) => c.id === characterId);

    const target = findRow();
    if (!target) return;
    const pick = presetVoiceOnCard(card, projectEngine, target.ttsEngine ?? projectEngine);
    if (!pick) {
      return toast(`${card.character} has no designed voice yet. Design one first, then assign it.`);
    }
    const { engine, name } = pick;
    /* Every slot, not only `engine`'s: cloned and My voices slots exist only on
       the clone-capable engines, whatever engine the card names. */
    const cardSlots = Object.values(card.overrideTtsVoices ?? {});
    if (cardSlots.some((s) => s?.provenance === 'cloned')) {
      return toast('This is a cloned voice, or a copy of one. Assign it from My voices instead.');
    }
    if (cardSlots.some((s) => s?.libraryUuid)) {
      return toast('This voice comes from My voices. Assign it from there instead.');
    }
    /* The route accepts a write beside a clone on the same engine, and the clone
       keeps speaking. */
    if (Object.values(target.overrideTtsVoices ?? {}).some((s) => s?.provenance === 'cloned')) {
      return toast(
        `${target.name} uses a cloned voice. Remove it in the character's profile first, then assign this one.`,
      );
    }
    /* A linked row with no engine of its own may render on its source's engine,
       so only its own `ttsEngine` proves nothing would change. */
    const onEngine = target.ttsEngine
      ? target.ttsEngine === engine
      : !target.matchedFrom?.bookId && projectEngine === engine;
    if (onEngine && target.overrideTtsVoices?.[engine]?.name === name) return;

    if (!(await dispatch(saveCastBeforeAssign(bookId)))) return toast(SAVE_FAILED_BEFORE_ASSIGN);

    try {
      await api.setVoiceOverride(characterId, { engine, name }, { scope: 'book', bookId });
    } catch (err) {
      /* The override client carries a refusal's `code` on `body`. */
      const code = (err as { body?: { code?: unknown } }).body?.code;
      const busy = code ? { code } : err;
      if (dispatch(handleCastIdentityBusy(bookId, busy))) return;
      return toast((err as Error).message);
    }

    /* Another book was loaded while the request ran: its slices are not ours. */
    if (!selectHoldsBook(getState(), bookId)) return;
    const row = findRow();
    if (!row) return;
    dispatch(
      castActions.updateCharacter(
        {
          ...row,
          ttsEngine: engine,
          overrideTtsVoices: { ...row.overrideTtsVoices, [engine]: { name } },
        },
        { routeBacked: true },
      ),
    );
    dispatch(markRenderedChaptersStale(characterId, row.name));
    await dispatch(refreshVoiceCards(bookId, projectEngine));
  };
}
