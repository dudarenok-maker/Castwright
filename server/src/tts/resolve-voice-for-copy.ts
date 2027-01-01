/* #6243: the voice a cast row renders with, for a route that is about to copy it. The render's resolver
   (hydrate-reused-voice.ts) answers null for "a clone", "could not be read" and "no voice" alike. */

import { existsSync } from 'node:fs';
import { normaliseCastCharacter } from '../routes/voices.js';
import { castJsonPath, stateJsonPath } from '../workspace/paths.js';
import { hadCast } from '../workspace/had-cast.js';
import { readSavedVoices } from '../workspace/saved-voices.js';
import { waitingVoicesHidden } from '../workspace/voices-waiting.js';
import { onRecheck } from '../workspace/rename-optional.js';
import { findBookByBookId, findStatelessBookDirByBookId } from '../workspace/scan.js';
import { readJson } from '../workspace/state-io.js';
import { characterHasClonedSlot } from './clone-engines.js';
import type { ReuseHydratable } from './hydrate-reused-voice.js';
import { markLinkedCloneSlots } from './mark-linked-clone-slots.js';
import type { CastCharacter } from './synthesise-chapter.js';

export type VoiceForCopy<T> =
  | { kind: 'voice'; row: T; noFile?: boolean } // noFile: nothing was there to check, so copy nothing
  | { kind: 'cloned'; own: boolean } // own: on the row itself, not at the end of its link
  | { kind: 'unreadable'; linked?: boolean } // linked: the row itself was read, its link could not be
  | { kind: 'none' };

const MAX_HOPS = 8;


export async function resolveVoiceForCopy<T extends ReuseHydratable>(start: T): Promise<VoiceForCopy<T>> {
  let row = start;
  const seen = new Set<string>();
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    const copy = structuredClone(row);
    let unreadable = false;
    let noFile = false;
    await markLinkedCloneSlots([copy], undefined, {
      failClosed: true,
      onUnreadable: () => {
        unreadable = true;
      },
      onNoEntry: () => {
        noFile = true;
      },
    });
    if (unreadable) return { kind: 'unreadable', linked: hop > 0 };
    if (characterHasClonedSlot(copy)) return { kind: 'cloned', own: hop === 0 };
    const slot = row.overrideTtsVoices?.qwen;
    if (slot?.name || slot?.libraryUuid) return { kind: 'voice', row, noFile };

    const { bookId, characterId } = row.matchedFrom ?? {};
    if (!bookId || !characterId || seen.has(`${bookId}::${characterId}`)) return { kind: 'none' };
    seen.add(`${bookId}::${characterId}`);
    let rows: T[] | undefined;
    try {
      let located = await onRecheck(() => findBookByBookId(bookId)); // #6715
      if (!located) {
        const stateless = await findStatelessBookDirByBookId(bookId);
        /* #6859 -- a state file that is there but does not parse is damage, not a hidden file. */
        if (stateless) return { kind: 'unreadable', linked: !existsSync(stateJsonPath(stateless)) };
        /* Its state.json may have come back between the two walks, which then both miss the book. */
        located = await findBookByBookId(bookId);
        if (!located) return { kind: 'none' };
      }
      const path = castJsonPath(located.bookDir);
      const cast = await onRecheck(() => readJson<{ characters?: T[] }>(path)); // #6677
      /* #6715 -- a confirmed book that had a cast: missing at both looks is not "no voice". */
      if (!cast && located.state.castConfirmed && (await hadCast(located.bookDir))) return { kind: 'unreadable', linked: true };
      /* #7007 -- nor is a book whose noted waiting voices are out of sight. */
      if (!cast?.characters?.length && located.state.voicesWaiting) {
        if (waitingVoicesHidden(located.state, cast, await readSavedVoices<{ characters?: T[] }>(located.bookDir))) {
          return { kind: 'unreadable', linked: true };
        }
      }
      rows = cast?.characters;
    } catch (e) {
      console.warn('[copy-voice] a linked book could not be read', e);
      return { kind: 'unreadable' };
    }
    const next = rows?.find((c) => c.id === characterId);
    if (!next) return { kind: 'none' };
    row = normaliseCastCharacter(next as T & CastCharacter);
  }
  return { kind: 'none' };
}
