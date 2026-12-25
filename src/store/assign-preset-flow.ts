/* #6259 — Assign between preset voices pins exactly the voice named on the card.
   The override route writes that one slot on the target row; this flow mirrors
   it into whatever this tab still holds. The row stays its own character: no
   voiceId, matchedFrom, attributes or voiceState changes. */

import { api } from '../lib/api';
import { resolveTtsVoiceForCharacter } from '../lib/tts-voice-mapping';
import type { Character, TtsEngine, Voice } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import {
  SAVE_FAILED_BEFORE_ASSIGN,
  markRenderedChaptersStale,
  refreshVoiceCards,
  saveCastBeforeAssign,
} from './assign-voice-shared';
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

/** Why a card may not be assigned by name, or null. Every slot, not only the chosen
    engine's: cloned and My voices slots exist only on the clone-capable engines. */
export function cardRefusal(card: Voice): string | null {
  const slots = Object.values(card.overrideTtsVoices ?? {});
  if (slots.some((s) => s?.provenance === 'cloned')) {
    return 'This is a cloned voice, or a copy of one. Assign it from My voices instead.';
  }
  if (slots.some((s) => s?.libraryUuid)) {
    return 'This voice comes from My voices. Assign it from there instead.';
  }
  return null;
}

export function assignPresetFlow(args: {
  bookId: string;
  characterId: string;
  card: Voice;
  projectEngine: TtsEngine;
  /** The engines the book's language allows; all of them when not given. */
  eligibleTtsEngines?: readonly TtsEngine[];
}): (dispatch: AppDispatch, getState: () => RootState) => Promise<void> {
  const { bookId, characterId, card, projectEngine, eligibleTtsEngines } = args;
  return async (dispatch, getState) => {
    const toast = (message: string): void => {
      dispatch(notificationsActions.pushToast({ kind: 'error', message }));
    };
    const findRow = (): Character | undefined =>
      getState().cast.characters.find((c) => c.id === characterId);

    const target = findRow();
    if (!target) return;
    const refusal = cardRefusal(card);
    if (refusal) return toast(refusal);
    const pick = presetVoiceOnCard(card, projectEngine, target.ttsEngine ?? projectEngine);
    if (!pick) {
      return toast(`${card.character} has no designed voice yet. Design one first, then assign it.`);
    }
    const { engine, name } = pick;
    if (eligibleTtsEngines && !eligibleTtsEngines.includes(engine)) {
      const label = engine.charAt(0).toUpperCase() + engine.slice(1);
      return toast(
        `This book's language can't use ${label} voices. Pick a voice from another engine.`,
      );
    }
    /* The route accepts a write beside a clone on the same engine, and the clone
       keeps speaking. */
    if (Object.values(target.overrideTtsVoices ?? {}).some((s) => s?.provenance === 'cloned')) {
      return toast(
        `${target.name} uses a cloned voice. Remove it in the character's profile first, then assign this one.`,
      );
    }
    /* Nothing to do when the row already speaks this voice. A linked row may take its
       engine and picks from its source book, so only its own values prove that. */
    const linked = !!target.matchedFrom?.bookId;
    const onEngine = (target.ttsEngine ?? (linked ? undefined : projectEngine)) === engine;
    const speaks = resolveTtsVoiceForCharacter(target, engine).name === name;
    if (onEngine && speaks && (!linked || !!target.overrideTtsVoices?.[engine]?.name)) return;

    if (!(await dispatch(saveCastBeforeAssign(bookId)))) return toast(SAVE_FAILED_BEFORE_ASSIGN);

    try {
      await api.setVoiceOverride(characterId, { engine, name }, { scope: 'book', bookId });
    } catch (err) {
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
