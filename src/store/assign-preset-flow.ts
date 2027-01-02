/* #6259 — Assign between preset voices pins exactly the voice named on the card.
   The override route writes that one slot on the target row, and the cast takes
   the result from its answer. The row stays its own character: no
   voiceId, matchedFrom, attributes or voiceState changes. */

import type { PickQuestion, VoiceOverrideScope } from '../lib/api';
import { resolveTtsVoiceForCharacter } from '../lib/tts-voice-mapping';
import type { BaseVoice, Character, TtsEngine, Voice } from '../lib/types';
import type { AppDispatch, RootState } from '.';
import {
  SAVE_FAILED_BEFORE_ASSIGN,
  markRenderedChaptersStale,
  refreshVoiceCards,
  saveCastBeforeAssign,
  saveVoiceOverride,
} from './assign-voice-shared';
import { notificationsActions } from './notifications-slice';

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

/** #6391 — a linked character: nothing was written until "whole series or only this book" is
    answered. The caller shows the question and runs the flow again with `answer`. */
export interface PresetQuestion {
  pick: BaseVoice;
  question: PickQuestion;
}

export function assignPresetFlow(args: {
  bookId: string;
  characterId: string;
  card: Voice;
  projectEngine: TtsEngine;
  /** The engines the book's language allows; all of them when not given. */
  eligibleTtsEngines?: readonly TtsEngine[];
  answer?: Pick<VoiceOverrideScope, 'series' | 'seriesDigest'>;
}): (dispatch: AppDispatch, getState: () => RootState) => Promise<PresetQuestion | void> {
  const { bookId, characterId, card, projectEngine, eligibleTtsEngines, answer } = args;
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
    /* Nothing to do when the row already speaks this voice. Asked after the save: a row just
       linked to an earlier book learns its engine and voice from the save's answer. */
    if (!(await dispatch(saveCastBeforeAssign(bookId)))) return toast(SAVE_FAILED_BEFORE_ASSIGN);
    const saved = findRow() ?? target;
    if (
      (saved.ttsEngine ?? projectEngine) === engine &&
      resolveTtsVoiceForCharacter(saved, engine).name === name
    ) {
      return;
    }

    try {
      const { held, question } = await dispatch(
        saveVoiceOverride(characterId, { engine, name }, { scope: 'book', bookId, ...answer }),
      );
      /* Another book was loaded while the request ran: its slices are not ours. */
      if (!held) return;
      if (question) return { pick: { engine, name }, question };
    } catch (err) {
      return toast((err as Error).message);
    }
    dispatch(markRenderedChaptersStale(characterId, target.name));
    await dispatch(refreshVoiceCards(bookId, projectEngine));
  };
}
