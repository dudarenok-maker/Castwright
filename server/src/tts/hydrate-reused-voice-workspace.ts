/* Workspace-backed wiring for hydrate-reused-voice. Keeps the pure resolver
   (hydrate-reused-voice.ts) free of filesystem/workspace imports so it stays
   unit-testable, while giving generation + the voices API a one-call helper
   that reads sibling books' cast.json on demand.

   The per-request loader memoises each source book's cast so hydrating a whole
   cast (many reused characters often share one source book) reads each
   cast.json at most once. */

import { findBookByBookId } from '../workspace/scan.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson } from '../workspace/state-io.js';
import {
  hydrateCharacterVoice,
  type CastLoader,
  type ReuseHydratable,
} from './hydrate-reused-voice.js';
import { markLinkedCloneSlots } from './mark-linked-clone-slots.js';

/** A memoised CastLoader over the workspace: bookId → that book's characters.
    `failClosed` is for the paths that SAVE a copy of the voice; render-time
    hydration keeps the fail-open default (see mark-linked-clone-slots.ts). */
export function createWorkspaceCastLoader({ failClosed = false }: { failClosed?: boolean } = {}): CastLoader {
  /* The running read, not its result: a cast's rows are hydrated side by side (#6259). */
  const cache = new Map<string, Promise<ReuseHydratable[] | null>>();
  const read = async (bookId: string) => {
    let chars: ReuseHydratable[] | null = null;
    try {
      const located = await findBookByBookId(bookId);
      if (located) {
        const cast = await readJson<{ characters?: ReuseHydratable[] }>(
          castJsonPath(located.bookDir),
        );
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

/** Hydrate every reused character in a cast against the workspace, sharing one
    memoised loader across the batch. Characters that already own a bespoke
    voice (or aren't reuses) pass through untouched. */
export async function hydrateCastReusedVoices<T extends ReuseHydratable>(
  characters: T[],
  load: CastLoader = createWorkspaceCastLoader(),
): Promise<T[]> {
  return Promise.all(characters.map((c) => hydrateCharacterVoice(c, load)));
}
