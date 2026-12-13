/* #5766 — in-memory relabel of a cast slot the #4952 auto-link pointed at a
   cloned library entry.

   A cast slot still labelled `designed` can reference a library entry whose
   provenance is `cloned` (a copy saved from a clone before #4954; the #4952
   auto-link relabels the ENTRY, never the cast slot — cast.json is not
   rewritten). Every renderer reader asks "is this a clone?" of the SLOT
   (`hasClonedProvenance`: the render's `cloned` flag and so
   `resolveWireLanguage`, `applyQwenFallback`, the cloned pre-pass,
   `nonEnglishEngineFor`, the language pass), so they disagreed with the entry:
   a revoked copy was cleared or swapped for another voice, an unrevoked one
   rendered without the book's language.

   Resolve it ONCE: relabel the in-memory slot `cloned` so every reader agrees.
   Callers run this right after `hydrateCastReusedVoices`, before any engine
   forcing, and never persist the cast. A missing or unreadable entry leaves
   the slot untouched. */

import { readEntry as readLibraryEntry } from '../workspace/voice-library.js';
import type { VoiceLibraryEntry } from '../workspace/voice-library.js';

/** The slice of a cast character this relabel reads and writes. Structural so
    both a server CastCharacter and a hydration `ReuseHydratable` fit (#5811). */
export interface LinkedCloneSlotHolder {
  overrideTtsVoices?: {
    qwen?: {
      libraryUuid?: string;
      provenance?: 'designed' | 'cloned' | 'imported';
    } | null;
  } | null;
}

export async function markLinkedCloneSlots(
  cast: LinkedCloneSlotHolder[],
  readEntry: (uuid: string) => Promise<VoiceLibraryEntry | null> = readLibraryEntry,
): Promise<void> {
  for (const c of cast) {
    const slot = c.overrideTtsVoices?.qwen;
    if (!slot || slot.provenance === 'cloned') continue;
    const uuid = slot.libraryUuid;
    if (typeof uuid !== 'string' || !uuid) continue;
    const entry = await readEntry(uuid).catch(() => null);
    if (entry?.provenance === 'cloned') slot.provenance = 'cloned';
  }
}
