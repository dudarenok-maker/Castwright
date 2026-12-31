/* #6259 — the voice of a cast row, as the server holds it. A row linked to an earlier book takes
   its engine and voice from that book, and only the server can read it: the book read sends the
   rows with that filled in, and every route that saves or changes a voice answers with
   `castVoices`. The screens then read the plain row, and no screen works out for itself what a
   route wrote. */

import type { CastVoice, Character } from './types';

/* The last is the pick of an old cast.json, which `Character` does not declare. The map shows it as a
   borrowed slot, and it stays on the row until the user picks another. */
const VOICE_KEYS = [
  'ttsEngine',
  'overrideTtsVoices',
  'voiceUuid',
  'voiceStyle',
  'overrideTtsVoice',
  'borrowedVoice',
] as const;
/* A link changed meanwhile decides the voice too, so it also keeps the answer off the row. */
const EDIT_KEYS = [...VOICE_KEYS, 'voiceId', 'matchedFrom'] as const;

type Fields = Partial<Record<(typeof EDIT_KEYS)[number], unknown>>;

const sameOn = (keys: readonly (keyof Fields)[], a: Fields, b: Fields): boolean =>
  keys.every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));

/** `now` with the voices in `saved`. `before` is what the request was made from: a row whose voice
    or link changed since then keeps the newer one. The same array when nothing changes. */
export function withSavedVoices(
  now: Character[],
  before: Character[],
  saved: CastVoice[] | undefined,
): Character[] {
  const savedById = new Map(saved?.map((v) => [v.id, v as Fields]));
  const beforeById = new Map(before.map((c) => [c.id, c as Fields]));
  let changed = false;
  const rows = now.map((row) => {
    const voice = savedById.get(row.id);
    const old = beforeById.get(row.id);
    /* #6429 -- an answer with no `voiceId` says nothing about it; null says the row has none. */
    const keys = voice && 'voiceId' in voice ? ([...VOICE_KEYS, 'voiceId'] as const) : VOICE_KEYS;
    if (!voice || !old || !sameOn(EDIT_KEYS, row, old) || sameOn(keys, row, voice)) return row;
    changed = true;
    return { ...row, ...Object.fromEntries(keys.map((k) => [k, voice[k] ?? undefined])) };
  });
  return changed ? rows : now;
}

/** #6886 — the cloned Qwen voice assigned to the row itself, not lent by its link. */
export function ownClone(row: Character | undefined) {
  const slot = row?.borrowedVoice?.overrideTtsVoices?.qwen ? undefined : row?.overrideTtsVoices?.qwen;
  return slot?.provenance === 'cloned' ? slot : undefined;
}

/** The row with its own voice alone: no value that `borrowedVoice` still names. For a write that
    makes what it sends the row's own. A dropped field stays as `undefined`, so that spreading the
    result over the row clears it there too. */
export function withoutBorrowedVoice(row: Character): Character {
  const lent = row.borrowedVoice;
  if (!lent) return row;
  const next: Character = { ...row, borrowedVoice: undefined };
  if (next.ttsEngine === lent.ttsEngine) next.ttsEngine = undefined;
  if (next.voiceUuid === lent.voiceUuid) next.voiceUuid = undefined;
  if (next.voiceStyle === lent.voiceStyle) next.voiceStyle = undefined;
  if (next.overrideTtsVoices && lent.overrideTtsVoices) {
    const own = Object.entries(next.overrideTtsVoices).filter(
      ([engine, slot]) => slot?.name !== lent.overrideTtsVoices?.[engine]?.name,
    );
    next.overrideTtsVoices = own.length > 0 || lent.ownMap ? Object.fromEntries(own) : undefined;
  }
  return next;
}

/** #6891 — the sent rows that lost a deleted voice and, with it, another engine or voice the page
    held: the server keeps what was given since. The deleted voice alone is not one of them. */
export function rowsThatLostSettings(sent: Character[], saved: CastVoice[]): Character[] {
  const savedById = new Map(saved.map((v) => [v.id, v]));
  return sent.filter((row) => {
    const now = savedById.get(row.id);
    if (!now) return false;
    const gone: string[] = [];
    let other = false;
    for (const [engine, slot] of Object.entries(row.overrideTtsVoices ?? {})) {
      if (!slot || row.borrowedVoice?.overrideTtsVoices?.[engine]) continue;
      if (now.overrideTtsVoices?.[engine]?.name === slot.name) continue;
      if (slot.libraryUuid || (engine === 'qwen' && row.voiceUuid && !now.voiceUuid))
        gone.push(engine);
      else other = true;
    }
    if (gone.length === 0) return false;
    const chosen = row.ttsEngine;
    return (
      other ||
      (chosen !== undefined && !gone.includes(chosen as string) && chosen !== (now.ttsEngine ?? null))
    );
  });
}
