/* fs-2 / fs-32c — never-cross-language enforcement for a reused designed voice.

   A designed Qwen voice bakes its language into the on-disk sidecar manifest at
   design time. When such a voice is reused on a DIFFERENT-language book, reading
   the new book's text through it would produce wrong-language audio. This helper
   walks the (already engine-forced) cast and, for every character carrying a
   designed Qwen voice whose manifest language ≠ the book's expected language,
   clears the override so the voice reads as UNDESIGNED — which the
   `forbidKokoroFallback` gate then blocks (the user re-designs it in the book's
   language).

   Extracted from generation.ts so both the full-chapter generate path AND the
   fs-26 splice re-record path apply the identical re-check (fs-32c). */

import { readJson } from '../workspace/state-io.js';
import { qwenVoiceSidecarPath } from '../workspace/paths.js';
import type { CastCharacter } from './synthesise-chapter.js';
import { qwenStorageKey } from './voice-mapping.js';
import { hasClonedProvenance } from './clone-engines.js';
import { readEntry as readLibraryEntry } from '../workspace/voice-library.js';
import type { VoiceLibraryEntry } from '../workspace/voice-library.js';

/** A character whose designed Qwen voice was cleared because its baked manifest
    language didn't match the book's language. */
export interface ClearedVoice {
  id: string;
  name: string;
  /** The manifest's `language` word, or `'unknown'` when the manifest was missing. */
  designedLanguage: string;
}

/** Clear any reused designed Qwen voice whose baked manifest language doesn't
    match the book's. `expectedLang` is the sidecar language WORD
    (`sidecarLanguageName(bookLanguage)`); `bookLanguage` is the raw BCP-47 tag,
    used only for the warning text. Mutates the cast in place and returns the
    list of characters whose voices were cleared. Returns `[]` when nothing was
    cleared. No-op for English books (callers gate this behind `isNonEnglish`). */
export async function clearMismatchedDesignedVoices(
  cast: CastCharacter[],
  expectedLang: string,
  bookLanguage: string,
  readEntry: (uuid: string) => Promise<VoiceLibraryEntry | null> = readLibraryEntry,
): Promise<ClearedVoice[]> {
  const cleared: ClearedVoice[] = [];
  for (const c of cast) {
    /* fs-38 Wave 3c — a CLONED voice's language is the speaker's own, not a
       baked design language, and its manifest lives under qwen-<libraryUuid>,
       which qwenStorageKey() does not produce. Both facts made this loop
       delete the clone marker on every non-English book, after which
       applyQwenFallback saw an ordinary undesigned character and fs-60's
       Qwen->Coqui branch rendered a catalog speaker for a real person.

       hasClonedProvenance is the FAIL-SAFE test (clone-engines.ts) — it
       deliberately does not require a valid libraryUuid, so a malformed
       cloned slot still survives this guard. Do not swap in
       clonedSlotForEngine here: it validates libraryUuid and would return
       undefined for a malformed cloned slot, letting this loop delete it. */
    if (hasClonedProvenance(c, 'qwen')) continue;
    const designedName = c.overrideTtsVoices?.qwen?.name;
    if (!designedName) continue;
    /* #5766 — a slot still labelled `designed` can point at a library entry the
       #4952 auto-link relabelled `cloned` (cast slots are not rewritten). After
       a revoke its manifest is gone, so the manifest check below would delete
       the slot and the character would render in a fallback voice.
       resolveDesignedVoicesForChapter's revoked check must see it instead. A
       missing or unreadable entry keeps the old behaviour (clear). */
    const linkedUuid = c.overrideTtsVoices?.qwen?.libraryUuid;
    if (typeof linkedUuid === 'string' && linkedUuid) {
      const entry = await readEntry(linkedUuid).catch(() => null);
      if (entry?.provenance === 'cloned') continue;
    }
    const manifest = await readJson<{ language?: string }>(
      qwenVoiceSidecarPath(qwenStorageKey(c, c.id)),
    ).catch(() => null);
    if (!manifest || manifest.language !== expectedLang) {
      if (c.overrideTtsVoices?.qwen) delete c.overrideTtsVoices.qwen;
      console.warn(
        `[generation] ${c.name ?? c.id}: designed Qwen voice "${designedName}" ` +
          `is not ${expectedLang} (manifest: ${manifest?.language ?? 'missing'}) — ` +
          `treating as undesigned, re-design required for this ${bookLanguage} book.`,
      );
      cleared.push({
        id: c.id,
        name: c.name ?? c.id,
        designedLanguage: manifest?.language ?? 'unknown',
      });
    }
  }
  return cleared;
}
