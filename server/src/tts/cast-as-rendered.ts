/* #6259 — a cast as a render sees it: the rows and voices the server sends to the screens. */

import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import { dropStaleVariants } from '../workspace/variant-base-rev.js';
import { createWorkspaceCastLoader, hydrateCastReusedVoices } from './hydrate-reused-voice-workspace.js';
import type { CastLoader } from './hydrate-reused-voice.js';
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

/** #6259 — a book's rows with the voice a render gives them: no slot whose voice file is gone
    (#6243), a linked row's engine and voice from its source book, the old singular pick folded
    in, no stale emotion variant (#4040). Every screen reads these rows, so its labels and Play
    follow the render. The client saves them back, so an unreadable library entry fails closed,
    as on the save path. */
export async function castAsRendered<T extends CastCharacter>(
  rows: T[],
  load: CastLoader = createWorkspaceCastLoader({ failClosed: true }),
): Promise<T[]> {
  const hydrated = await hydrateCastReusedVoices(await withoutDeadSlots(rows), load);
  return dropStaleVariants(hydrated.map(normaliseCastCharacter));
}

/** #6259 — the voice part of those rows: what a route that saved or changed a voice answers with,
    so that the client copies the result instead of working it out (src/lib/saved-voices.ts). */
export async function castVoicesOf(rows: unknown) {
  if (!Array.isArray(rows)) return undefined;
  return (await castAsRendered(rows as CastCharacter[])).map(
    ({ id, ttsEngine, overrideTtsVoices, voiceUuid, voiceStyle }) => ({
      id,
      ttsEngine,
      overrideTtsVoices,
      voiceUuid,
      voiceStyle,
    }),
  );
}
