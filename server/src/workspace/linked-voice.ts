/* Plan 317 part 2: which voice values on a cast row came through its link (`matchedFrom`), and what
   a new link does to them. A value the mark does not name is the row's own. Pure: every function
   returns a new row, changes nothing it was given and reads no file. */
import { normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import { characterHasClonedSlot, hasClonedProvenance } from '../tts/clone-engines.js';
import type { TtsEngine } from '../tts/model-keys.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';

type Slot = NonNullable<NonNullable<CastCharacter['overrideTtsVoices']>[TtsEngine]>;
type SlotMark = { name?: string; libraryUuid?: string };
type Source = { bookId: string; characterId: string };

/** The mark on a cast row: the lent values, as they were when the link gave them. `{ from }` alone
    means "judged, and nothing is lent"; no mark at all means the row was never judged. */
export interface LinkedVoice {
  from: Source;
  voiceUuid?: string;
  ttsEngine?: TtsEngine;
  voiceStyle?: string;
  slots?: Partial<Record<TtsEngine, SlotMark>>;
}

type Row = CastCharacter & {
  matchedFrom?: { bookId?: string; characterId?: string } | null;
  linkedVoice?: LinkedVoice;
  voiceState?: string;
};

const canPlay = (slot: Slot | undefined): boolean => !!(slot?.name || slot?.libraryUuid);

/** A cloned slot counts even when it names no file, so that no link writes over it. */
const hasVoice = (slot: Slot | undefined): slot is Slot =>
  canPlay(slot) || slot?.provenance === 'cloned';

const slotMark = ({ name, libraryUuid }: Slot): SlotMark => ({
  ...(name === undefined ? {} : { name }),
  ...(libraryUuid === undefined ? {} : { libraryUuid }),
});

/** The row's mark. A damaged one (cast.json is not validated when it is read) counts as none. */
const markOf = (row: Row): LinkedVoice | undefined =>
  row.linkedVoice?.from?.bookId && row.linkedVoice.from.characterId ? row.linkedVoice : undefined;

/** Which values are lent. `voiceUuid` belongs to the Qwen slot: 'qwen' in `slots` covers both.
    Emotion variants are not compared. A cloned voice is never lent. The engine is not lent while
    it plays a voice of the row's own. */
export function lentOf(row: Row): { slots: TtsEngine[]; ttsEngine: boolean; voiceStyle: boolean } {
  const mark = markOf(row);
  const link = row.matchedFrom;
  if (!mark || mark.from.bookId !== link?.bookId || mark.from.characterId !== link?.characterId) {
    return { slots: [], ttsEngine: false, voiceStyle: false };
  }
  const held = normaliseCastCharacter(row);
  const slots = (Object.keys(held.overrideTtsVoices ?? {}) as TtsEngine[]).filter((engine) => {
    const slot = held.overrideTtsVoices?.[engine];
    const marked = mark.slots?.[engine];
    return (
      hasVoice(slot) &&
      !!marked &&
      slot.name === marked.name &&
      slot.libraryUuid === marked.libraryUuid &&
      (engine !== 'qwen' || row.voiceUuid === mark.voiceUuid) &&
      !hasClonedProvenance(held, engine)
    );
  });
  const engine = row.ttsEngine;
  return {
    slots,
    ttsEngine:
      !!engine &&
      engine === mark.ttsEngine &&
      (slots.includes(engine) || !hasVoice(held.overrideTtsVoices?.[engine])),
    voiceStyle: !!row.voiceStyle && row.voiceStyle === mark.voiceStyle,
  };
}

/** The row with the voice of the character `from`, whose row is `voice`. `row` is the row as it was,
    with its old `matchedFrom`, because the old link decides what was lent. The caller sets the new
    `matchedFrom` and `voiceId`. A lent value is replaced, or removed when `voice` has none; a
    missing one is filled; an own one stays. A missing engine is not filled on a row with a voice
    of its own, which could stop playing. An engine left without a voice follows the link.
    A cloned voice is never copied: the row then keeps everything as its own. The caller relabels
    linked copies of a clone first (`markLinkedCloneSlots`). */
export function takeFromLink<T extends Row>(row: T, voice: Row, from: Source): T {
  const next: Row = structuredClone(normaliseCastCharacter(row));
  const mark: LinkedVoice = { from: { bookId: from.bookId, characterId: from.characterId } };
  next.linkedVoice = mark;
  const source = structuredClone(normaliseCastCharacter(voice));
  if (characterHasClonedSlot(source)) return next as T;

  const lent = lentOf(row);
  const slots = { ...next.overrideTtsVoices };
  const engines = new Set([
    ...Object.keys(slots),
    ...Object.keys(source.overrideTtsVoices ?? {}),
  ] as TtsEngine[]);
  const own = [...engines].filter((e) => hasVoice(slots[e]) && !lent.slots.includes(e));
  /* On Qwen with no Qwen voice she plays her own Kokoro or Coqui voice as the fallback, and a Qwen
     voice from the link would silence it. The project's default engine is not known here, so she
     counts as on Qwen when she has no engine, also where that voice does not play today. */
  const onFallback =
    (next.ttsEngine ?? 'qwen') === 'qwen' &&
    !hasVoice(slots.qwen) &&
    (['kokoro', 'coqui'] as const).some((e) => own.includes(e) && canPlay(slots[e]));
  for (const engine of engines) {
    const wasLent = lent.slots.includes(engine);
    if (own.includes(engine)) continue;
    // With several own voices the project decides which one plays: no engine is right for all.
    if (engine === 'qwen' && onFallback && own.length > 1) continue;
    const taken = source.overrideTtsVoices?.[engine];
    if (hasVoice(taken)) {
      slots[engine] = taken;
      (mark.slots ??= {})[engine] = slotMark(taken);
    } else if (wasLent) {
      delete slots[engine];
    } else {
      continue;
    }
    if (engine !== 'qwen') continue;
    if (hasVoice(taken) && source.voiceUuid) {
      next.voiceUuid = mark.voiceUuid = source.voiceUuid;
    } else {
      delete next.voiceUuid;
    }
  }
  if (!own.includes('qwen')) {
    delete next.ownVoiceId;
    if (next.sharedVoiceId !== from.characterId) delete next.sharedVoiceId;
  }
  if (next.overrideTtsVoices || Object.keys(slots).length) next.overrideTtsVoices = slots;

  const given = Object.keys(mark.slots ?? {}) as TtsEngine[];
  const engineEmpty = !!next.ttsEngine && !!given.length && !hasVoice(slots[next.ttsEngine]);
  if (onFallback) {
    if (given.includes('qwen')) next.ttsEngine = own[0];
  } else if (lent.ttsEngine || engineEmpty || (!next.ttsEngine && !own.length)) {
    // An engine of the source that has no voice here would play an automatic one.
    const theirs = source.ttsEngine;
    const playing = theirs && hasVoice(slots[theirs]) ? theirs : undefined;
    const engine = playing ?? (given.includes('qwen') ? 'qwen' : given[0]) ?? theirs;
    if (engine) next.ttsEngine = mark.ttsEngine = engine;
    else if (lent.ttsEngine) delete next.ttsEngine;
  }
  if (lent.voiceStyle || !next.voiceStyle) {
    if (source.voiceStyle) next.voiceStyle = mark.voiceStyle = source.voiceStyle;
    else if (lent.voiceStyle) delete next.voiceStyle;
  }
  return next as T;
}

/** `next` with its mark moved along: what was lent on `before` and has another value on `next` stays
    lent. What was own on `before` stays own. */
export function carryLent<T extends Row>(before: Row, next: T): T {
  const old = next.linkedVoice ?? before.linkedVoice;
  if (!old) return { ...next };
  const mark = structuredClone(old);
  const lent = lentOf(before);
  const held = normaliseCastCharacter(next);
  for (const engine of lent.slots) {
    const slot = held.overrideTtsVoices?.[engine];
    if (!hasVoice(slot)) continue;
    (mark.slots ??= {})[engine] = slotMark(slot);
    if (engine !== 'qwen') continue;
    if (next.voiceUuid) mark.voiceUuid = next.voiceUuid;
    else delete mark.voiceUuid;
  }
  if (lent.ttsEngine && next.ttsEngine) mark.ttsEngine = next.ttsEngine;
  if (lent.voiceStyle && next.voiceStyle) mark.voiceStyle = next.voiceStyle;
  return { ...next, linkedVoice: mark };
}

/** A designed voice on Qwen: not a clone and not a My voice. */
const designedQwen = (row: Row): Slot | undefined => {
  const slot = row.overrideTtsVoices?.qwen;
  return slot?.name && !slot.libraryUuid && !hasClonedProvenance(row, 'qwen') ? slot : undefined;
};

/** The mark for a row saved before the mark existed, or `undefined`. `source` is the row of the
    character it is linked to. Only one designed file rendered by both rows proves that the link
    copied the voice; then every other value equal to the source's came with it. A locked row and a
    row with the own-voice mark get none. */
export function oldLent(row: Row, source: Row): LinkedVoice | undefined {
  const { bookId, characterId } = row.matchedFrom ?? {};
  if (markOf(row) || !bookId || !characterId) return undefined;
  if (row.voiceState === 'locked' || (row.ownVoiceId && row.ownVoiceId === row.voiceId)) {
    return undefined;
  }
  const held = normaliseCastCharacter(row);
  const lender = normaliseCastCharacter(source);
  const qwen = designedQwen(held);
  if (!qwen || !designedQwen(lender)) return undefined;
  if (qwenStorageKey(row, row.id) !== qwenStorageKey(source, source.id)) return undefined;

  const slots: Partial<Record<TtsEngine, SlotMark>> = { qwen: slotMark(qwen) };
  for (const engine of Object.keys(held.overrideTtsVoices ?? {}) as TtsEngine[]) {
    const slot = held.overrideTtsVoices?.[engine];
    const theirs = lender.overrideTtsVoices?.[engine];
    if (
      engine !== 'qwen' &&
      hasVoice(slot) &&
      slot.name === theirs?.name &&
      slot.libraryUuid === theirs?.libraryUuid &&
      !hasClonedProvenance(held, engine) &&
      !hasClonedProvenance(lender, engine)
    ) {
      slots[engine] = slotMark(slot);
    }
  }
  return {
    from: { bookId, characterId },
    ...(row.voiceUuid ? { voiceUuid: row.voiceUuid } : {}),
    ...(row.ttsEngine && row.ttsEngine === source.ttsEngine ? { ttsEngine: row.ttsEngine } : {}),
    ...(row.voiceStyle && row.voiceStyle === source.voiceStyle
      ? { voiceStyle: row.voiceStyle }
      : {}),
    slots,
  };
}

/** The link goes and the voice stays the row's own. The mark is deleted, so that it cannot come
    back to life with a later link. `matchedFrom` is not touched: the caller removes it.
    `sharedVoiceId` is left alone. */
export function dropLink<T extends Row>(row: T): T {
  const voiceId = row.voiceId ?? row.id;
  const next: T = { ...row, voiceId, ownVoiceId: voiceId };
  delete next.linkedVoice;
  return next;
}

/** This engine's voice is the row's own now: it leaves the mark. The row's values do not change. */
export function ownValue<T extends Row>(row: T, engine: TtsEngine): T {
  if (!row.linkedVoice) return { ...row };
  const mark = structuredClone(row.linkedVoice);
  delete mark.slots?.[engine];
  if (engine === 'qwen') delete mark.voiceUuid;
  return { ...row, linkedVoice: mark };
}
