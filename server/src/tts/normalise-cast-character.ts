/* The old single voice pick of a cast row, folded into the map. A module of its own: both
   `cast-as-rendered.ts` and `linked-voice.ts` need it, and the first imports the second. */
import type { CastCharacter } from './synthesise-chapter.js';

/* Read-time migration. Older cast.json files (pre-Kokoro) stored a
   singular `overrideTtsVoice: { engine, name }`. The plural map is
   strictly more expressive — fold the legacy field into the right slot
   and drop it. New writes always emit `overrideTtsVoices`; the singular
   field is removed once a cast is normalised so we don't carry both. */
export function normaliseCastCharacter<T extends CastCharacter>(c: T): T {
  const legacy = c.overrideTtsVoice;
  if (!legacy || !legacy.name || !legacy.engine) return c;
  const existing = c.overrideTtsVoices ?? {};
  /* Don't clobber an explicit map entry — if the new field already names
     a voice for the legacy field's engine, that's the authoritative one
     (newer-format-wins). The legacy field is only load-bearing when the
     new map has no slot for its engine. */
  const merged = { ...existing };
  if (!merged[legacy.engine]?.name) {
    merged[legacy.engine] = { name: legacy.name };
  }
  return { ...c, overrideTtsVoices: merged, overrideTtsVoice: null };
}
