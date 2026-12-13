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
   the slot untouched (the render-time default).

   A caller deciding whether a voice may be COPIED (the hydration source gate,
   #5811; the manual link-prior guard) passes `failClosed`: a slot whose entry
   cannot be read while its voice bytes exist cannot be proven "not a clone", so
   it is relabelled `cloned` too — the same evidence `voice-library.ts`'s
   save-to-library gate refuses on. A slot with neither a readable manifest nor
   bytes has nothing to be a clone of and stays `designed`. */

import { existsSync } from 'node:fs';
import { qwenVoicePtPath } from '../workspace/paths.js';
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

export interface MarkLinkedCloneOptions {
  /** Relabel a slot whose entry can't be read while its voice bytes exist. */
  failClosed?: boolean;
  /** Test seam: do the voice's bytes exist? Defaults to the `.pt` on disk. */
  bytesExist?: (uuid: string) => boolean;
}

const ptOnDisk = (uuid: string): boolean => existsSync(qwenVoicePtPath(`qwen-${uuid}`));

export async function markLinkedCloneSlots(
  cast: LinkedCloneSlotHolder[],
  readEntry: (uuid: string) => Promise<VoiceLibraryEntry | null> = readLibraryEntry,
  { failClosed = false, bytesExist = ptOnDisk }: MarkLinkedCloneOptions = {},
): Promise<void> {
  for (const c of cast) {
    const slot = c.overrideTtsVoices?.qwen;
    if (!slot || slot.provenance === 'cloned') continue;
    const uuid = slot.libraryUuid;
    if (typeof uuid !== 'string' || !uuid) continue;
    const entry = await readEntry(uuid).catch(() => null);
    if (entry?.provenance === 'cloned' || (failClosed && !entry && bytesExist(uuid))) {
      slot.provenance = 'cloned';
    }
  }
}
