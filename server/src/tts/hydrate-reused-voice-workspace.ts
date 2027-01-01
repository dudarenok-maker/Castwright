/* Workspace-backed wiring for hydrate-reused-voice. Keeps the pure resolver
   (hydrate-reused-voice.ts) free of filesystem/workspace imports so it stays
   unit-testable, while giving generation + the voices API a one-call helper
   that reads sibling books' cast.json on demand.

   The per-request loader memoises each source book's cast so hydrating a whole
   cast (many reused characters often share one source book) reads each
   cast.json at most once. */

import { stat } from 'node:fs/promises';
import { findBookByBookId } from '../workspace/scan.js';
import { BookLookupHeldError } from '../workspace/book-state-unreadable.js';
import { castJsonPath, qwenVoicePtPath } from '../workspace/paths.js';
import { voiceFileGone } from '../workspace/borrowed-voice-link.js';
import { isRowDesigning } from './design-lock.js';
import { previewVoiceIdFor } from './preview-voice-id.js';
import { qwenStorageKey } from './voice-mapping.js';
import { readJson } from '../workspace/state-io.js';
import {
  hydrateCharacterVoice,
  resolveReusedVoiceFields,
  type CastLoader,
  type ReuseHydratable,
} from './hydrate-reused-voice.js';
import { markLinkedCloneSlots } from './mark-linked-clone-slots.js';

/** A memoised CastLoader over the workspace: bookId → that book's characters.
    `failClosed` is for the paths that SAVE a copy of the voice; render-time
    hydration keeps the fail-open default (see mark-linked-clone-slots.ts). */
export function createWorkspaceCastLoader({
  failClosed = false,
}: { failClosed?: boolean } = {}): CastLoader {
  /* The running read, not its result: a cast's rows are hydrated side by side (#6259). */
  const cache = new Map<string, Promise<ReuseHydratable[] | null>>();
  const read = async (bookId: string) => {
    let chars: ReuseHydratable[] | null = null;
    try {
      const bookDir = await findBookByBookId(bookId).then(
        (located) => located?.bookDir,
        (err: unknown) => {
          if (!(err instanceof BookLookupHeldError)) throw err;
          /* #6919 -- only state.json is held: the cast beside it still gives the row its voice. */
          return err.bookDir;
        },
      );
      if (bookDir) {
        const cast = await readJson<{ characters?: ReuseHydratable[] }>(castJsonPath(bookDir));
        chars = cast?.characters ?? null;
        /* #5811 — relabel a linked copy of a cloned voice (#5766) on the SOURCE
           characters before they are memoised, so the resolver's terminal-source
           clone guard (#1885 Property 1) refuses it. In memory only, never
           persisted; the routes' own relabel runs after hydration and cannot
           reach the source. With `failClosed` (the save paths), an entry that
           cannot be read while its voice bytes exist counts as a clone here,
           since a saved copy outlives the transient read error. */
        if (chars) await markLinkedCloneSlots(chars, undefined, { failClosed });
      }
    } catch {
      chars = null;
    }
    return chars;
  };
  return (bookId: string) => {
    let running = cache.get(bookId);
    if (!running) cache.set(bookId, (running = read(bookId)));
    return running;
  };
}

/* #6304 — is a design of this row running, or one of its previews waiting for Keep? */
async function designPending(bookId: string, c: ReuseHydratable): Promise<boolean> {
  if (isRowDesigning(bookId, c.id)) return true;
  try {
    await stat(qwenVoicePtPath(previewVoiceIdFor(qwenStorageKey(c, c.id), bookId, c.id)));
    return true;
  } catch {
    return false; // no preview, or a voice id that cannot name a file
  }
}

/* Plan 317 — did this uuid come through the row's link: the linked row's, the one further up the
   chain that a render takes, or the mark's? */
async function lentUuid(c: ReuseHydratable, load: CastLoader): Promise<boolean> {
  const { bookId, characterId } = c.matchedFrom ?? {};
  if (!bookId || !characterId) return false;
  const mark = (c as { linkedVoice?: { from?: ReuseHydratable['matchedFrom']; voiceUuid?: string } })
    .linkedVoice;
  if (
    mark?.from?.bookId === bookId &&
    mark.from.characterId === characterId &&
    mark.voiceUuid === c.voiceUuid
  ) {
    return true;
  }
  const linked = (await load(bookId))?.find((r) => r.id === characterId);
  if (linked?.voiceUuid === c.voiceUuid) return true;
  return (await resolveReusedVoiceFields(c, load))?.voiceUuid === c.voiceUuid;
}

/** #6821 — is there a voice file for this key? "Cannot tell" counts as yes. */
export const voiceFileThere = async (key: string): Promise<boolean> => !(await voiceFileGone(key));

/** Hydrate every reused character in a cast against the workspace, sharing one
    memoised loader across the batch. Characters that already own a bespoke
    voice (or aren't reuses) pass through untouched.

    #6304 — a row with no slot can still have a voice of its own (designed, not
    yet Saved). Its uuid stands while a file exists for it. A caller that SAVES
    the result names its book: a row whose design is pending is then left as it
    is, so that the save does not move it off the key the design will land on.
    So is a row whose own uuid has no file just now (plan 317): saving the linked
    uuid over it would lose her voice for good. */
export async function hydrateCastReusedVoices<T extends ReuseHydratable>(
  characters: T[],
  load: CastLoader = createWorkspaceCastLoader(),
  savingBookId?: string,
): Promise<T[]> {
  return Promise.all(
    characters.map(async (c) => {
      /* Only a linked row with no qwen slot can be moved; spare the others the disk. */
      if (!c.matchedFrom || c.overrideTtsVoices?.qwen) return hydrateCharacterVoice(c, load);
      const ownsUuid = !!c.voiceUuid && (await voiceFileThere(`qwen-${c.voiceUuid}`));
      if (!ownsUuid && savingBookId) {
        if (await designPending(savingBookId, c)) return c;
        if (c.voiceUuid && !(await lentUuid(c, load))) return c;
      }
      return hydrateCharacterVoice(c, load, ownsUuid, voiceFileThere);
    }),
  );
}
