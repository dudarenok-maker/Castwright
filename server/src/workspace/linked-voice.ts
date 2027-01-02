/* Plan 317 part 2: which voice values on a cast row came through its link (`matchedFrom`), and what
   a new link does to them. A value the mark does not name is the row's own. Pure: every function
   returns a new row, changes nothing it was given and reads no file. */
import {
  characterHasClonedSlot,
  hasClonedProvenance,
  nonEnglishEngineFor,
} from '../tts/clone-engines.js';
import { isNonEnglish, resolveEligibleEngines } from '../tts/language.js';
import { ALL_TTS_ENGINES, type TtsEngine } from '../tts/model-keys.js';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import { qwenFallbackEngine, resolveCharacterEngine } from '../tts/per-character-engine.js';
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

/** A cloned slot counts even when it names no file, so that no link writes over it. */
const hasVoice = (slot: Slot | undefined): slot is Slot =>
  !!(slot?.name || slot?.libraryUuid) || slot?.provenance === 'cloned';

const slotMark = ({ name, libraryUuid }: Slot): SlotMark => ({
  ...(name === undefined ? {} : { name }),
  ...(libraryUuid === undefined ? {} : { libraryUuid }),
});

/** The row's mark. A damaged one (cast.json is not validated when it is read) counts as none. */
const markOf = (row: Row): LinkedVoice | undefined =>
  row.linkedVoice?.from?.bookId && row.linkedVoice.from.characterId ? row.linkedVoice : undefined;

/** Was the row judged under the link it has now? */
export function markedForItsLink(row: Row): boolean {
  const mark = markOf(row);
  const link = row.matchedFrom;
  return !!mark && mark.from.bookId === link?.bookId && mark.from.characterId === link?.characterId;
}

/** Which values are lent. `voiceUuid` belongs to the Qwen slot: 'qwen' in `slots` covers both.
    Emotion variants are not compared. A cloned voice is never lent. */
export function lentOf(row: Row): { slots: TtsEngine[]; ttsEngine: boolean; voiceStyle: boolean } {
  if (!markedForItsLink(row)) return { slots: [], ttsEngine: false, voiceStyle: false };
  const mark = row.linkedVoice!;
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
  return {
    slots,
    ttsEngine: !!row.ttsEngine && row.ttsEngine === mark.ttsEngine,
    voiceStyle: !!row.voiceStyle && row.voiceStyle === mark.voiceStyle,
  };
}

/** Is the row's `voiceUuid` lent? It goes with the Qwen slot; with no slot the mark's decides. */
export function lentUuidOf(row: Row): boolean {
  if (!row.voiceUuid || !markedForItsLink(row)) return false;
  return hasVoice(normaliseCastCharacter(row).overrideTtsVoices?.qwen)
    ? lentOf(row).slots.includes('qwen')
    : row.linkedVoice!.voiceUuid === row.voiceUuid;
}

/** The row with a persona the app wrote itself. On a row whose persona is lent or empty the new
    one is lent too; over a persona of her own, and on a row with no mark for its link, the mark
    is left as it is. */
export function withGeneratedPersona<T extends Row>(row: T, persona: string): T {
  const next: T = { ...row, voiceStyle: persona };
  if (!markedForItsLink(row) || (row.voiceStyle && !lentOf(row).voiceStyle)) return next;
  return { ...next, linkedVoice: { ...row.linkedVoice!, voiceStyle: persona } };
}

/** What decides which voice a render of her book plays. */
export interface RenderContext {
  /** The project's default engine. */
  engine: TtsEngine;
  /** The language of her book. */
  language: string;
  /** Her row as a render sees it before the new link, with what comes through the old one
      (`castAsRendered`). */
  shown: Row;
}

/** The engine whose stored voice a render plays for `row`, a row as a render sees it. None when it
    plays an automatic voice. A row with a clone on another engine is refused by the render; its
    engine is answered all the same. */
export function playingEngine(
  row: Row,
  { engine, language }: Pick<RenderContext, 'engine' | 'language'>,
): TtsEngine | undefined {
  const { overrideTtsVoices: slots } = normaliseCastCharacter(row);
  const eligible = resolveEligibleEngines(language, ALL_TTS_ENGINES);
  const foreign = isNonEnglish(language);
  let playing: TtsEngine | undefined = foreign
    ? nonEnglishEngineFor(row, eligible, engine)
    : resolveCharacterEngine(row, engine);
  if (playing === 'qwen' && !hasVoice(slots?.qwen)) {
    playing = qwenFallbackEngine(foreign, eligible.includes('coqui'));
  }
  return playing && hasVoice(slots?.[playing]) ? playing : undefined;
}

/** The row with the voice of the character `from`, whose row is `voice`, as a render sees it
    (`castAsRendered`), so that a voice `from` has through a link of its own counts too. `row` is
    the stored row, with its old `matchedFrom`, because the old link decides what was lent. The
    caller sets the new `matchedFrom`, and then the new `voiceId` with `withLinkId`: this function
    leaves `voiceId` alone. A lent value is replaced, or removed when
    `voice` has none; a missing one is filled; an own one stays.

    A voice of her own that plays before the link plays after it. Otherwise she plays what `from`
    plays, or another voice the link gave her. The engine that does it is stored, also where she had
    none: a render fills a missing engine from the link. After a change of the project's default
    engine she therefore stays on it.

    A cloned voice is never copied: the row then keeps everything as its own, and stores what it
    had only through the old link, a My voice too. Not a clone, nor a designed Qwen voice with no
    uuid: she can lose those. The caller relabels linked copies of a clone first
    (`markLinkedCloneSlots`). */
export function takeFromLink<T extends Row>(
  row: T,
  voice: Row,
  from: Source,
  context: RenderContext,
): T {
  const next: Row = structuredClone(normaliseCastCharacter(row));
  const mark: LinkedVoice = { from: { bookId: from.bookId, characterId: from.characterId } };
  next.linkedVoice = mark;
  const source = structuredClone(normaliseCastCharacter(voice));
  const slots = { ...next.overrideTtsVoices };
  const before = playingEngine(context.shown, context);
  if (characterHasClonedSlot(source)) {
    const shown = structuredClone(normaliseCastCharacter(context.shown));
    for (const engine of Object.keys(shown.overrideTtsVoices ?? {}) as TtsEngine[]) {
      const slot = shown.overrideTtsVoices?.[engine];
      if (hasVoice(slots[engine]) || !hasVoice(slot)) continue;
      if (slot.provenance === 'cloned') continue;
      if (engine === 'qwen') {
        // With no uuid a designed file goes by `voiceId`, which the new link changes. A My voice
        // goes by its `libraryUuid`.
        if (!shown.voiceUuid && !slot.libraryUuid) continue;
        if (shown.voiceUuid) next.voiceUuid = shown.voiceUuid;
        if (shown.voiceStyle) next.voiceStyle = shown.voiceStyle;
      }
      slots[engine] = slot;
      next.overrideTtsVoices = slots;
    }
    if (before && hasVoice(slots[before])) next.ttsEngine = before;
    return next as T;
  }

  const lent = lentOf(row);
  /* Nobody else's voice is put beside a clone: no gap is filled and no engine of his set. What
     came through the old link is still replaced or removed, and a voice of her own that plays keeps
     its engine. */
  const holdsClone = (Object.keys(slots) as TtsEngine[]).some(
    (e) =>
      hasVoice(slots[e]) && (hasClonedProvenance(next, e) || hasClonedProvenance(context.shown, e)),
  );
  const engines = new Set([
    ...Object.keys(slots),
    ...Object.keys(source.overrideTtsVoices ?? {}),
  ] as TtsEngine[]);
  const own = [...engines].filter((e) => hasVoice(slots[e]) && !lent.slots.includes(e));
  for (const engine of engines) {
    const wasLent = lent.slots.includes(engine);
    if (own.includes(engine) || (holdsClone && !wasLent)) continue;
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
    /* A My voice goes by its `libraryUuid`: a uuid stays only when a designed voice needs it, or
       when it is the entry's own, which names the same file. */
    if (hasVoice(taken) && source.voiceUuid && (!taken.libraryUuid || taken.libraryUuid === source.voiceUuid)) {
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

  if (before && own.includes(before)) {
    next.ttsEngine = before;
  } else if (holdsClone) {
    if (lent.ttsEngine && source.ttsEngine) next.ttsEngine = mark.ttsEngine = source.ttsEngine;
    else if (lent.ttsEngine) delete next.ttsEngine;
  } else {
    const theirs = playingEngine(source, context);
    const eligible = resolveEligibleEngines(context.language, ALL_TTS_ENGINES);
    const given = (Object.keys(mark.slots ?? {}) as TtsEngine[]).filter((e) =>
      eligible.includes(e),
    );
    const engine =
      [theirs, 'qwen' as const, ...given].find((e) => e && given.includes(e)) ??
      theirs ??
      (lent.ttsEngine || !next.ttsEngine ? source.ttsEngine : undefined);
    if (engine) next.ttsEngine = mark.ttsEngine = engine;
    else if (lent.ttsEngine) delete next.ttsEngine;
  }
  if (lent.voiceStyle || (!next.voiceStyle && !holdsClone)) {
    if (source.voiceStyle) next.voiceStyle = mark.voiceStyle = source.voiceStyle;
    else if (lent.voiceStyle) delete next.voiceStyle;
  }
  return next as T;
}

/** `next`, the row `takeFromLink` made from `before`, under the link id `voiceId`. An own-voice mark
    that was valid on `before` and is still on `next` moves along: otherwise the link would end her
    protection from the file she shared. */
export function withLinkId<T extends Row>(before: Row, next: T, voiceId: string): T {
  const valid = !!before.ownVoiceId && before.ownVoiceId === before.voiceId;
  return { ...next, voiceId, ...(valid && next.ownVoiceId ? { ownVoiceId: voiceId } : {}) };
}

/** The row a save writes, `filled`, with every value that was empty on `before` in the mark of its
    present link. Never a clone. `lenderUuid`: the uuid of the character she is linked to. A row that
    had another uuid, not the lender's or the mark's, and keeps it has a voice designed for her and
    never saved: the Qwen slot put beside it is not lent. */
export function markFilled<T extends Row>(before: Row, filled: T, lenderUuid?: string): T {
  const { bookId, characterId } = filled.matchedFrom ?? {};
  if (!bookId || !characterId) return filled;
  const old = markOf(before);
  const present =
    old?.from.bookId === bookId && old.from.characterId === characterId ? old : undefined;
  const mark: LinkedVoice = structuredClone(present ?? { from: { bookId, characterId } });
  const held = normaliseCastCharacter(before);
  const got = normaliseCastCharacter(filled);
  const keptOwnUuid =
    !!before.voiceUuid &&
    before.voiceUuid === filled.voiceUuid &&
    before.voiceUuid !== lenderUuid &&
    before.voiceUuid !== present?.voiceUuid;
  let added = false;
  for (const engine of Object.keys(got.overrideTtsVoices ?? {}) as TtsEngine[]) {
    const slot = got.overrideTtsVoices?.[engine];
    if (hasVoice(held.overrideTtsVoices?.[engine]) || !hasVoice(slot)) continue;
    if (hasClonedProvenance(got, engine)) continue;
    if (engine === 'qwen') {
      if (keptOwnUuid && !slot.libraryUuid) continue;
      if (filled.voiceUuid) mark.voiceUuid = filled.voiceUuid;
      else delete mark.voiceUuid;
    }
    (mark.slots ??= {})[engine] = slotMark(slot);
    added = true;
  }
  if (!before.ttsEngine && filled.ttsEngine && !hasClonedProvenance(got, filled.ttsEngine)) {
    mark.ttsEngine = filled.ttsEngine;
    added = true;
  }
  if (!before.voiceStyle && filled.voiceStyle) {
    mark.voiceStyle = filled.voiceStyle;
    added = true;
  }
  return added ? { ...filled, linkedVoice: mark } : filled;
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
  /* A lent uuid with no slot beside it moves too, or it would read as a design of her own. */
  if (!lent.slots.includes('qwen') && lentUuidOf(before)) {
    if (next.voiceUuid) mark.voiceUuid = next.voiceUuid;
    else delete mark.voiceUuid;
  }
  return { ...next, linkedVoice: mark };
}

/** `row`, a linked row that was given the designed voice `uuid` together with the character she
    follows, or with another row: the uuid and the Qwen slot are lent. The slot is named even when it
    is not on the row yet, because the drawer's Save puts it there. A link's first mark also sets the
    link as made by hand. A row with no link is returned as it is. `source`: the row she is linked
    to. A first mark then also names every ready-made or My voice she has equal to that one: a mark
    without it would make it her own (plan 317 step 24b). */
export function lendDesign<T extends Row>(row: T, uuid: string, source?: Row): T {
  const { bookId, characterId } = row.matchedFrom ?? {};
  if (!bookId || !characterId) return row;
  const present = markedForItsLink(row);
  const mark: LinkedVoice = present
    ? structuredClone(row.linkedVoice!)
    : { from: { bookId, characterId } };
  if (!present && source && !(row.ownVoiceId && row.ownVoiceId === row.voiceId)) {
    const { qwen: _, ...equal } = markOfEqual(row, source, mark.from).slots ?? {};
    mark.slots = equal;
  }
  mark.voiceUuid = uuid;
  (mark.slots ??= {}).qwen = { name: `qwen-${uuid}` };
  if (present) return { ...row, linkedVoice: mark };
  return { ...row, linkedVoice: mark, matchedFrom: { ...row.matchedFrom, byHand: true } };
}

/** A designed voice on Qwen: not a clone and not a My voice. */
const designedQwen = (row: Row): Slot | undefined => {
  const slot = row.overrideTtsVoices?.qwen;
  return slot?.name && !slot.libraryUuid && !hasClonedProvenance(row, 'qwen') ? slot : undefined;
};

/** The row with the slots of `engines` lent, for a hand link about to be made. The mark needs a
    link to hang on: a declined row has none, so `from` stands in until the caller writes the new
    one. */
function lend<T extends Row>(row: T, from: Source, engines: TtsEngine[]): T {
  const linked = row.matchedFrom?.bookId && row.matchedFrom.characterId;
  const next: T = linked ? { ...row } : { ...row, matchedFrom: { ...from } };
  const mark: LinkedVoice = markedForItsLink(next)
    ? structuredClone(next.linkedVoice!)
    : { from: { bookId: next.matchedFrom!.bookId!, characterId: next.matchedFrom!.characterId! } };
  const slots = normaliseCastCharacter(next).overrideTtsVoices ?? {};
  for (const engine of engines) {
    (mark.slots ??= {})[engine] = slotMark(slots[engine]!);
    if (engine !== 'qwen') continue;
    if (next.voiceUuid) mark.voiceUuid = next.voiceUuid;
    else delete mark.voiceUuid;
  }
  return { ...next, linkedVoice: mark };
}

/** Plan 317 decision 18: a hand link back to the book the row declined. Her designed Qwen voice
    counts as lent, also one designed after "Don't reuse". A My voice and a clone stay hers. */
export function lendDeclined<T extends Row>(row: T, from: Source): T {
  return designedQwen(row) ? lend(row, from, ['qwen']) : row;
}

/** Plan 317 decision 19: a hand link of a row that still plays the untouched copy "Don't reuse"
    made. `copy.designed`: the copied Qwen file is there, unchanged, so her designed Qwen voice is
    lent. So is a ready-made or My voice that still has the name in `copy.slots`. A clone stays
    hers. */
export function lendCopy<T extends Row>(
  row: T,
  from: Source,
  copy: { designed: boolean; slots: Partial<Record<string, string>> },
): T {
  const slots = normaliseCastCharacter(row).overrideTtsVoices ?? {};
  const designedHere = !!designedQwen(normaliseCastCharacter(row));
  const engines = (Object.keys(slots) as TtsEngine[]).filter((engine) => {
    if (!hasVoice(slots[engine]) || hasClonedProvenance(row, engine)) return false;
    if (engine === 'qwen' && designedHere) return copy.designed;
    return !!slots[engine]!.name && slots[engine]!.name === copy.slots[engine];
  });
  return engines.length ? lend(row, from, engines) : row;
}

/** Plan 317 decision 19: the ready-made and My voice slots, by name, that a row being declined has
    only through the link: lent by its mark, or by `oldLent` against `source` for a row with no
    mark, or filled in from the link (on `filled`, not on the stored `row`). */
export function linkOnlySlots(
  row: Row,
  filled: Row,
  source?: Row,
): Partial<Record<TtsEngine, string>> {
  const stored = normaliseCastCharacter(row).overrideTtsVoices ?? {};
  const held = normaliseCastCharacter(filled);
  const old = source ? oldLent(row, source) : undefined;
  const lent = old ? (Object.keys(old.slots ?? {}) as TtsEngine[]) : lentOf(row).slots;
  const out: Partial<Record<TtsEngine, string>> = {};
  for (const engine of Object.keys(held.overrideTtsVoices ?? {}) as TtsEngine[]) {
    const slot = held.overrideTtsVoices![engine];
    if (!hasVoice(slot) || !slot.name || hasClonedProvenance(held, engine)) continue;
    if (engine === 'qwen' && !slot.libraryUuid) continue; // the copied file's hash covers it
    if (!hasVoice(stored[engine]) || lent.includes(engine)) out[engine] = slot.name;
  }
  return out;
}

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
  if (!designedQwen(held) || !designedQwen(lender)) return undefined;
  if (qwenStorageKey(row, row.id) !== qwenStorageKey(source, source.id)) return undefined;
  return markOfEqual(row, source, { bookId, characterId });
}

/** The file a row's Qwen slot plays. */
export const qwenSlotFile = (row: Row): string => {
  const entry = row.overrideTtsVoices?.qwen?.libraryUuid;
  return entry ? `qwen-${entry}` : qwenStorageKey(row, row.id);
};

/** `row` with the Qwen voice it had before an action: the file `key`, or none. For judging only:
    nothing the caller saves is taken from it. */
export function withQwenBefore<T extends Row>(row: T, key: string | null): T {
  const held = normaliseCastCharacter(row);
  const slots = { ...held.overrideTtsVoices };
  if (key) slots.qwen = { name: key };
  else delete slots.qwen;
  return { ...held, voiceUuid: key?.slice('qwen-'.length), overrideTtsVoices: slots } as T;
}

/* Does `row` hold, for `engine`, the voice `source` has: the same Qwen file, or the same name and
   `libraryUuid`? Never a clone. Both rows normalised. */
function sameSlot(row: Row, source: Row, engine: TtsEngine): boolean {
  const slot = row.overrideTtsVoices?.[engine];
  const theirs = source.overrideTtsVoices?.[engine];
  if (!hasVoice(slot) || !hasVoice(theirs)) return false;
  if (hasClonedProvenance(row, engine) || hasClonedProvenance(source, engine)) return false;
  if (engine === 'qwen') return qwenSlotFile(row) === qwenSlotFile(source);
  return slot.name === theirs.name && slot.libraryUuid === theirs.libraryUuid;
}

/* The mark that names every value on `row` that is equal on `source`. */
function markOfEqual(row: Row, source: Row, from: Source): LinkedVoice {
  const held = normaliseCastCharacter(row);
  const lender = normaliseCastCharacter(source);
  const slots: Partial<Record<TtsEngine, SlotMark>> = {};
  for (const engine of Object.keys(held.overrideTtsVoices ?? {}) as TtsEngine[]) {
    if (sameSlot(held, lender, engine)) slots[engine] = slotMark(held.overrideTtsVoices![engine]!);
  }
  const uuidLent = !!row.voiceUuid && (!!slots.qwen || row.voiceUuid === source.voiceUuid);
  return {
    from,
    ...(uuidLent ? { voiceUuid: row.voiceUuid! } : {}),
    ...(row.ttsEngine && row.ttsEngine === source.ttsEngine ? { ttsEngine: row.ttsEngine } : {}),
    ...(row.voiceStyle && row.voiceStyle === source.voiceStyle
      ? { voiceStyle: row.voiceStyle }
      : {}),
    slots,
  };
}

/** `oldLent`, and beyond it for the reach of a write and the follow step: is the voice a linked row
    with no mark plays lent, or her own? `source` is the row she is linked to, as it was before the
    action. Lent when `oldLent` proves it, or when `source` has the same voice for that engine; the
    mark then also names every other equal value. Nothing answered: what she has is her own, and a
    row that plays no stored voice has none. `slot`: ask about this engine's voice, not the one she
    plays. Not for a hand link, a cast save or the match, where an equal voice proves nothing. */
export function lentByPlay(
  row: Row,
  source: Row,
  context: RenderContext & { slot?: TtsEngine },
): LinkedVoice | undefined {
  const proven = oldLent(row, source);
  if (proven) return proven;
  const { bookId, characterId } = row.matchedFrom ?? {};
  if (markOf(row) || !bookId || !characterId) return undefined;
  if (row.ownVoiceId && row.ownVoiceId === row.voiceId) return undefined;
  const engine = context.slot ?? playingEngine(context.shown, context);
  const held = normaliseCastCharacter(row);
  if (!engine || !sameSlot(held, normaliseCastCharacter(source), engine)) return undefined;
  return markOfEqual(row, source, { bookId, characterId });
}

/** Does the row hold a voice that did not come through its link (plan 317, "a voice of her own")?
    A linked row without a mark for its present link counts as holding none. `lenderUuid`: the uuid
    of the row it is linked to, which a designed voice not saved yet may have come from. With `engine`,
    only that engine's slot is asked. */
export function holdsOwnVoice(row: Row, lenderUuid?: string, engine?: TtsEngine): boolean {
  if (!markedForItsLink(row)) return false;
  const mark = row.linkedVoice!;
  const lent = lentOf(row).slots;
  const slots = normaliseCastCharacter(row).overrideTtsVoices ?? {};
  const own = (e: TtsEngine) => hasVoice(slots[e]) && !lent.includes(e);
  if (engine) return own(engine);
  const unsaved =
    !!row.voiceUuid &&
    !hasVoice(slots.qwen) &&
    row.voiceUuid !== mark.voiceUuid &&
    row.voiceUuid !== lenderUuid;
  return unsaved || (Object.keys(slots) as TtsEngine[]).some(own);
}

/** Is there any voice on the row: a slot of any engine, or a designed voice not saved yet? */
export const hasAnyVoice = (row: Row): boolean =>
  !!row.voiceUuid || Object.values(normaliseCastCharacter(row).overrideTtsVoices ?? {}).some(hasVoice);

/** A row with an own-voice mark (plan 317), for a voice of any engine. */
export const hasOwnVoiceMark = (row: Row): boolean =>
  !!row.ownVoiceId && row.ownVoiceId === row.voiceId && hasAnyVoice(row);

/** The link goes and the voice stays the row's own, under her own id: a mark on the other
    character's id would read as "she left a share with them" (`samePerson`). The `linkedVoice`
    mark is deleted, so that it cannot come back to life with a later link. `matchedFrom` is not
    touched: the caller removes it. `sharedVoiceId` is left alone. */
export function dropLink<T extends Row>(row: T): T {
  const next: T = { ...row, voiceId: row.id, ownVoiceId: row.id };
  delete next.linkedVoice;
  return next;
}

/** The row a series write, or a pick, made of `before` by writing a ready-made voice on `engine`,
    with its mark (plan 317, "Series writes", rule 2). `lenderWritten`: the character she is linked
    to was written as well, so what was written is lent. Otherwise what changed is her own: the
    voice she already had stays as it was. A row with no mark for its link gets one from `judged`,
    what was lent before the write, and counts as linked by hand. A row with no link is returned as
    it is. */
export function markWritten<T extends Row>(
  before: Row,
  next: T,
  engine: TtsEngine,
  lenderWritten: boolean,
  judged?: LinkedVoice,
): T {
  const { bookId, characterId } = next.matchedFrom ?? {};
  if (!bookId || !characterId) return next;
  const present = markedForItsLink(before);
  const mark: LinkedVoice = structuredClone(
    present ? before.linkedVoice! : (judged ?? { from: { bookId, characterId } }),
  );
  let out: T = { ...next, linkedVoice: mark };
  const had = normaliseCastCharacter(before).overrideTtsVoices?.[engine];
  const slot = next.overrideTtsVoices?.[engine];
  if (lenderWritten) {
    if (hasVoice(slot)) (mark.slots ??= {})[engine] = slotMark(slot);
    if (next.ttsEngine === engine) mark.ttsEngine = engine;
    /* The uuid goes with the Qwen slot. */
    if (engine === 'qwen' && next.voiceUuid) mark.voiceUuid = next.voiceUuid;
    else if (engine === 'qwen') delete mark.voiceUuid;
  } else {
    const changed = had?.name !== slot?.name || had?.libraryUuid !== slot?.libraryUuid;
    if (changed) out = ownValue(out, engine);
    if (changed || before.ttsEngine !== next.ttsEngine) delete out.linkedVoice!.ttsEngine;
  }
  if (!present) out = { ...out, matchedFrom: { ...out.matchedFrom, byHand: true } };
  return out;
}

/** This engine's voice is the row's own now: it leaves the mark. The row's values do not change. */
export function ownValue<T extends Row>(row: T, engine: TtsEngine): T {
  if (!row.linkedVoice) return { ...row };
  const mark = structuredClone(row.linkedVoice);
  delete mark.slots?.[engine];
  if (engine === 'qwen') delete mark.voiceUuid;
  return { ...row, linkedVoice: mark };
}
