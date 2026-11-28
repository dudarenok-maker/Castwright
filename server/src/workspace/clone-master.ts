/* #4952 — a linked copy of a cloned voice (`clonedFrom`) never had its own
   `master` (the pre-#4954 "Save to my voices" copied only the engine artifacts),
   so every reader of `entry.master` saw "no recording" and refused the copy
   (`no-clip` on a Coqui-routed assign, `missing-master` after a Qwen base-model
   change). The recording that voice was made from is the ORIGINAL clone's, so a
   linked copy borrows it. Type-only imports on purpose: this is read by the
   resolver, which must not import runtime workspace modules (cycle). */

import type { VoiceLibraryEntry } from './voice-library.js';

/* Objects whose `master` was borrowed from the original clone. A WeakSet, not a
   property: a property would be copied by `{ ...entry }` into a `writeEntry`, which
   would persist the clone's recording as the copy's own. This marks the object only. */
const borrowed = new WeakSet<VoiceLibraryEntry>();

/** The entry with the original clone's `master` filled in when it is a linked copy
    without one. READ-ONLY: the result must never reach `writeEntry` (re-read under the
    entry lock to write). Anything else is returned as is. */
export async function withOriginalMaster(
  entry: VoiceLibraryEntry,
  read: (voiceUuid: string) => Promise<VoiceLibraryEntry | null>,
): Promise<VoiceLibraryEntry> {
  if (!entry.clonedFrom || entry.master) return entry;
  const clone = await read(entry.clonedFrom).catch(() => null);
  if (!clone?.master) return entry;
  const withMaster = { ...entry, master: clone.master };
  borrowed.add(withMaster);
  return withMaster;
}

/** Whose folder holds `entry.master`'s clip: the clone's when the master was
    borrowed by `withOriginalMaster`, otherwise the entry's own. */
export function masterOwnerUuid(entry: VoiceLibraryEntry, voiceUuid: string): string {
  return borrowed.has(entry) && entry.clonedFrom ? entry.clonedFrom : voiceUuid;
}
