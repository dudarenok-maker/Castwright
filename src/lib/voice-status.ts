/* Shared resolver for a cast member's Status display. Two ORTHOGONAL
   dimensions, kept separate so they can render together (the previous single
   `voiceState`-driven pill collapsed them, so "Reused" hid "Generated"):

     1. `lifecycle` — the primary status pill ("tag"): the engine-aware
        Needs-voice / Designed / Sampled / Generated / Tuned / Locked / Matched
        state.
     2. `reused` — a provenance flag rendered as a small badge beside the
        pill, true whenever this character's voice was matched/reused from a
        prior book in the series.

   Consumed by the cast view's Status column (`StatusPill`) and the profile
   drawer's Voice-profile header so both surfaces agree.

   The caller passes the character's EFFECTIVE engine — its per-character
   `ttsEngine` override folded over the project default (cast view) / the live
   engine-picker choice (drawer). This matters because a DEFAULT-engine
   character on a Qwen project still synthesises via Qwen, so it follows the
   bespoke design → sample → generate lifecycle (Needs voice → Designed →
   Sampled → Generated), not the preset `voiceState` pill — without the effective engine the resolver
   can't tell a Qwen project's undesigned character ("Needs voice") from an
   auto-assigned preset one ("Matched"). The Qwen branch also fires for a row
   with no engine of its own that has a full link to a designed voice (a reused
   character carries its bespoke voice on the matched `Voice`, not its own
   fields) — see `rendersInQwen`. */

import type { Character, Voice, TtsEngine, Sentence } from './types';

export type StatusPillColor = 'success' | 'warning' | 'library' | 'neutral' | 'peach';

export interface VoiceStatusBadges {
  /** Primary status pill, or null when the character has no resolvable state
      yet (e.g. a freshly-added blank row). */
  lifecycle: { label: string; color: StatusPillColor } | null;
  /** True when the voice was reused/matched from a prior book. Keyed off
      `matchedFrom` (not `voiceState === 'reused'`) so the badge survives a
      later tune/lock, which flips `voiceState` away from 'reused' but keeps
      the match provenance. */
  reused: boolean;
  /** fs-25 — true when the character has ≥1 designed Qwen emotion variant.
      Drives the ADDITIVE "Variants" badge (rendered under the Qwen voice
      label) + the "Has emotion variants" cast filter. Orthogonal to
      `lifecycle`/`reused` — it never alters either. */
  hasEmotionVariants: boolean;
  /** Number of designed emotion variants (for the badge count). */
  variantCount: number;
}

/** fs-25 — count a character's designed Qwen emotion variants. */
function countEmotionVariants(c: Character): number {
  return Object.keys(c.overrideTtsVoices?.qwen?.variants ?? {}).length;
}

/** fs-34 — index the distinct non-neutral emotions each character's quotes use,
    across the whole book. Built ONCE per cast render and shared across rows so
    the "N tags need a variant" count is O(sentences), not O(chars × sentences). */
export function usedEmotionsByCharacter(sentences: Sentence[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const s of sentences) {
    if (!s.emotion || s.emotion === 'neutral') continue;
    let set = map.get(s.characterId);
    if (!set) {
      set = new Set();
      map.set(s.characterId, set);
    }
    set.add(s.emotion);
  }
  return map;
}

/** fs-34 — how many distinct emotions this character's quotes use that DON'T yet
    have a designed Qwen variant. `usedEmotions` comes from
    `usedEmotionsByCharacter`. Engine-agnostic (the caller gates rendering to
    Qwen characters, where a missing variant actually changes the audio). */
export function countMissingVariants(
  c: Character,
  usedEmotions: Set<string> | undefined,
): number {
  if (!usedEmotions || usedEmotions.size === 0 || onMyVoice(c)) return 0;
  const designed = new Set(Object.keys(c.overrideTtsVoices?.qwen?.variants ?? {}));
  let n = 0;
  for (const e of usedEmotions) if (!designed.has(e)) n += 1;
  return n;
}

/** #4948: a voice from My voices, on which the server refuses emotion variants, also when a link
    gave it to the row (#6867). */
export const onMyVoice = (c: Character): boolean => !!c.overrideTtsVoices?.qwen?.libraryUuid;

export const hasOwnDesign = (c: Character): boolean =>
  !!(c.overrideTtsVoices?.qwen?.name || c.overrideTtsVoices?.qwen?.libraryUuid);

/** The server's `hasSlot`: a Qwen slot in the new format or the old singular one. Unlike
    `hasOwnDesign`, which is what the pill and the drawer read. `Character` does not declare
    the old field, but a row read from an old cast.json still carries it. */
export const hasSlot = (c: Character): boolean => {
  const old = (c as { overrideTtsVoice?: { engine?: string; name?: string } | null })
    .overrideTtsVoice;
  return hasOwnDesign(c) || (old?.engine === 'qwen' && !!old.name);
};

/** #6283: the row as a series rebaseline reads it, where its own-voice mark does not count. The
    same function as the server's. */
export function asRejoining(c: Character): Character {
  return c.ownVoiceId ? { ...c, ownVoiceId: undefined } : c;
}

/** Does this row carry a link that is not its voice? True while its own-voice mark names its
    link id (#6283). Otherwise: does it only borrow its link (#6243: an old Assign put another
    character's `voiceId` on it, or a `matchedFrom` that names no book)? Never true for a row
    whose link id is its own, or whose shared-voice mark names its link id. The same rule as the
    server's `borrowsVoiceLink` (server/src/workspace/borrowed-voice-link.ts). */
export function borrowsVoiceLink(c: Character, cast: Character[]): boolean {
  if ((c.voiceId ?? c.id) === c.id) return false;
  if (c.ownVoiceId === c.voiceId) return true;
  if (c.sharedVoiceId === c.voiceId || c.matchedFrom?.bookId) return false;
  if (c.matchedFrom) return true;
  return cast.some(
    (o) =>
      o.id !== c.id &&
      (o.id === c.voiceId ||
        (o.voiceId === c.voiceId &&
          (!!o.matchedFrom?.bookId ||
            (hasSlot(o) && (!hasSlot(c) || (!!o.voiceUuid && slotOnLinkFile(c))))))),
  );
}

/** A character who is not `c` and has `id`, in the open cast (`c`'s book) or on the voice cards. A
    card names a character as the owner of its voice, and by its key when the row has no `voiceId`. */
const namesAnotherCharacter = (
  id: string,
  c: Character,
  bookId: string,
  cast: Character[],
  cards: Voice[],
): boolean =>
  cast.some((o) => o.id === id && o.id !== c.id) ||
  cards.some((card) => {
    const owner = card.voiceOwner;
    if (owner?.characterId === id) return !(owner.bookId === bookId && owner.characterId === c.id);
    return card.id === id && card.familyKey === `${card.bookId}::${id}` && id !== c.id;
  });

/** Plan 317 -- must an Auto name her own row (`scope: 'book'`) and not go by voice id? It must when
    the id can be somebody else's, or when the server gives her, alone, another voice back. An id that
    names no other character (old casts with `v_wren` in every book) is a shared id: such a row keeps
    the series write. `borrowsLink` is the drawer's, which also remembers the row as it opened. */
export function autoNamesOwnRow(
  c: Character,
  opts: { bookId: string; borrowsLink: boolean; cast: Character[]; cards: Voice[] },
): boolean {
  if (opts.borrowsLink || c.matchedFrom?.bookId) return true;
  /* A kept voice. With no voice left on the row the mark is spent, and she goes with the series. */
  const old = (c as { overrideTtsVoice?: { name?: string } | null }).overrideTtsVoice;
  const onRow =
    !!c.voiceUuid ||
    !!old?.name ||
    Object.values(c.overrideTtsVoices ?? {}).some((s) => !!(s?.name || s?.libraryUuid));
  if (c.ownVoiceId && c.ownVoiceId === c.voiceId && onRow) return true;
  if (!c.voiceId || c.voiceId === c.id || c.sharedVoiceId === c.voiceId) return false;
  return namesAnotherCharacter(c.voiceId, c, opts.bookId, opts.cast, opts.cards);
}

/** A designed slot with no uuid: the row renders from the file under `voiceId`. */
const slotOnLinkFile = (c: Character): boolean => {
  const slot = c.overrideTtsVoices?.qwen;
  return hasSlot(c) && !c.voiceUuid && !slot?.libraryUuid && slot?.provenance !== 'cloned';
};

/** A full link to a designed voice. A bare voiceId is not one, and the card's ttsVoice comes from the first row scanned. */
function followsDesignedVoice(c: Character, voice: Voice | undefined): boolean {
  const card = voice?.overrideTtsVoices?.qwen;
  return (
    !!c.matchedFrom?.bookId &&
    !!c.matchedFrom.characterId &&
    !!(voice?.voiceOwner || card?.name || card?.libraryUuid) &&
    card?.provenance !== 'cloned' // the render follows no link to a clone
  );
}

/** True when the render would find a Qwen voice for this row: its own design or a followed link. */
export const hasDesignedVoice = (c: Character, voice: Voice | undefined): boolean =>
  hasOwnDesign(c) || followsDesignedVoice(c, voice);

/** The render gives a linked row with no engine of its own the engine of its source, on a preset project too. */
export const rendersInQwen = (
  c: Character,
  voice: Voice | undefined,
  effectiveEngine: TtsEngine,
): boolean =>
  effectiveEngine === 'qwen' ||
  (!c.ttsEngine && !hasOwnDesign(c) && followsDesignedVoice(c, voice));

function resolveLifecyclePill(
  c: Character,
  voice: Voice | undefined,
  effectiveEngine: TtsEngine,
  renderedFallbackEngine?: string | null,
): { label: string; color: StatusPillColor } | null {
  /* Qwen lifecycle when the render uses Qwen for this row: its effective engine
     (own override OR project default), or a followed link to a designed voice. */
  if (rendersInQwen(c, voice, effectiveEngine)) {
    /* Render-time fact wins: if this character's last render actually fell back
       to Kokoro or Coqui (no designed voice, or Qwen was unavailable), say so —
       it outranks the design-lifecycle labels because it's what the listener
       hears right now. */
    if (renderedFallbackEngine === 'kokoro') {
      return { label: 'Fallback (Kokoro)', color: 'warning' };
    }
    if (renderedFallbackEngine === 'coqui') {
      return { label: 'Fallback (Coqui)', color: 'warning' };
    }
    /* "Has a voice" means the render would find one: the row's own design, or a
       full link (`matchedFrom` book + character) to a designed voice that is not
       a clone. A bare `voiceId` match is not a link (fe-48 #1359, #6243), so it
       reads "Needs voice", matching the row's "No voice designed yet" sub-line. */
    const hasVoice = hasDesignedVoice(c, voice);
    if (!hasVoice) return { label: 'Needs voice', color: 'warning' };
    if (voice?.generated) return { label: 'Generated', color: 'success' };
    /* A synthesised 12s audition sits between bare design and rendered
       chapter audio. `generated` (rendered) outranks `sampled` above. */
    if (voice?.sampled) return { label: 'Sampled', color: 'peach' };
    return { label: 'Designed', color: 'library' };
  }
  switch (c.voiceState) {
    case 'generated':
      return { label: 'Matched', color: 'success' };
    case 'tuned':
      return { label: 'Tuned', color: 'warning' };
    case 'reused':
      /* Provenance now lives on the Reused badge; the lifecycle for a reused
         preset voice is "matched to a library voice" = ready. */
      return { label: 'Matched', color: 'success' };
    case 'locked':
      return { label: 'Locked', color: 'neutral' };
    default:
      return null;
  }
}

export function resolveVoiceStatus(
  c: Character,
  voice: Voice | undefined,
  effectiveEngine: TtsEngine,
  /** Engine this character ACTUALLY rendered in last generation, when it
      differs from its configured engine (from the segments/characterSnapshots
      `renderedFallbackEngine`). `'kokoro'` surfaces the "Fallback (Kokoro)"
      pill; `'coqui'` surfaces the "Fallback (Coqui)" pill. Omit when no render
      metadata is available — the design-lifecycle pill renders as before. */
  renderedFallbackEngine?: string | null,
): VoiceStatusBadges {
  const variantCount = countEmotionVariants(c);
  return {
    lifecycle: resolveLifecyclePill(c, voice, effectiveEngine, renderedFallbackEngine),
    reused: !!c.matchedFrom,
    hasEmotionVariants: variantCount > 0,
    variantCount,
  };
}

/** The status-filter keys a character matches, for the cast view's status
    filter (cast.tsx). Derives from the same `resolveVoiceStatus` the row pills
    use so the chips and the rows can never diverge: the lifecycle label (or
    'Unset' for a character with no resolvable lifecycle yet), plus 'Reused'
    when the voice was matched from a prior book. A character matches a chip if
    ANY of its keys is selected (OR semantics). */
export function statusFilterKeys(
  c: Character,
  voice: Voice | undefined,
  effectiveEngine: TtsEngine,
  /** fs-34 — the character's in-use non-neutral emotions
      (`usedEmotionsByCharacter(...).get(c.id)`). When provided, a Qwen-effective
      character with ≥1 in-use emotion lacking a designed variant also matches
      the "Needs variants" chip. Optional so existing callers keep compiling. */
  usedEmotions?: Set<string>,
): string[] {
  const { lifecycle, reused, hasEmotionVariants } = resolveVoiceStatus(c, voice, effectiveEngine);
  const keys = [lifecycle?.label ?? 'Unset'];
  if (reused) keys.push('Reused');
  if (hasEmotionVariants) keys.push('Variants');
  const isQwen = rendersInQwen(c, voice, effectiveEngine);
  if (isQwen && countMissingVariants(c, usedEmotions) > 0) keys.push('Needs variants');
  return keys;
}
