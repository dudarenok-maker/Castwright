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

   FAIL-CLOSED SCOPE (#5811, plan 271 (h)). A caller on a path that SAVES a copy of
   the voice (the analysis-time series link, the book-state PUT denormalise, the
   manual link-prior, the rows a screen gets and saves back) passes `failClosed`: a slot whose entry cannot be read while
   its voice bytes exist cannot be proven "not a clone", so it is relabelled
   `cloned` too — the same evidence `voice-library.ts`'s save-to-library gate
   refuses on — because a saved copy outlives a transient read error. A slot with
   neither a readable manifest nor bytes has nothing to be a clone of and stays
   `designed`. RENDER-TIME hydration (generation, chapter-splice,
   chapter-qa-repair, the voices listing) is NEVER fail-closed: nothing is saved
   there, and a transient manifest read error must not turn a designed library
   voice into a Kokoro fallback chapter. `createWorkspaceCastLoader` defaults to
   fail-open; a save path opts in with `{ failClosed: true }`. `onUnreadable` lets
   a caller that can refuse (link-prior: a retryable 503) tell that case from a
   real clone. */

import { existsSync } from 'node:fs';
import { qwenVoicePtPath } from '../workspace/paths.js';
import { onRecheck } from '../workspace/rename-optional.js';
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
  /** Called with the library uuid of each slot relabelled ONLY because its entry could not be
      read while its bytes exist (not for a readable cloned entry). */
  onUnreadable?: (uuid: string) => void;
  /** Called, under `failClosed`, with the library uuid of each slot that has neither a readable
      entry nor bytes: nothing was checked, so its bytes must not be copied afterwards (#6677). */
  onNoEntry?: (uuid: string) => void;
  /** Test seam: do the voice's bytes exist? Defaults to the `.pt` on disk. */
  bytesExist?: (uuid: string) => boolean;
}

const ptOnDisk = (uuid: string): boolean => existsSync(qwenVoicePtPath(`qwen-${uuid}`));

export async function markLinkedCloneSlots(
  cast: LinkedCloneSlotHolder[],
  readEntry: (uuid: string) => Promise<VoiceLibraryEntry | null> = readLibraryEntry,
  { failClosed = false, onUnreadable, onNoEntry, bytesExist = ptOnDisk }: MarkLinkedCloneOptions = {},
): Promise<void> {
  /* Slots under `failClosed` whose entry cannot be read: the bytes decide. */
  const unread: Array<{ slot: { provenance?: 'designed' | 'cloned' | 'imported' }; uuid: string }> = [];
  for (const c of cast) {
    const slot = c.overrideTtsVoices?.qwen;
    if (!slot || slot.provenance === 'cloned') continue;
    const uuid = slot.libraryUuid;
    if (typeof uuid !== 'string' || !uuid) continue;
    const entry = await readEntry(uuid).catch(() => null);
    if (entry?.provenance === 'cloned') {
      slot.provenance = 'cloned';
    } else if (failClosed && !entry) {
      unread.push({ slot, uuid });
    }
  }
  /* #6677 -- OneDrive can hide the bytes for a moment; one second look for the whole cast */
  let missing = unread;
  await onRecheck(async () => {
    missing = missing.filter((m) => !bytesExist(m.uuid));
    return missing.length === 0;
  });
  for (const m of unread) {
    if (missing.includes(m)) {
      onNoEntry?.(m.uuid);
    } else {
      m.slot.provenance = 'cloned';
      onUnreadable?.(m.uuid);
    }
  }
}
