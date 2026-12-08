/* The precise form of "a book move began during my walk" (#5426, PR #5487
   review passes 2-3), shared by the two walkers that take each book's book-op
   inside the walk -- `forEachMatchingCastCharacter` (routes/voices.ts) and
   `clearLibraryVoiceReferences` (voice-library-usage.ts).

   Those walkers cannot refuse on any epoch rise: a rename queued behind one
   book's step lands, by design (#3711), while the walk is still going, and it
   would turn every such interleaving into a 409. What a move can actually do to
   them is hide a book: the walk lists the author and series levels once, so a
   book moved into a folder it already passed is never reached. So when the epoch
   rose, the library is listed again and refused only if a confirmed, in-scope
   folder was left unhandled:
     - `handled` -- folders (resolved) whose book-op step DECIDED them, writing
       the book or re-reading its fresh state and ruling it out of scope; a book
       with no bookId (no route can move it) is added by the walker itself;
     - `handledIds` -- the bookIds a step WROTE, which stay written wherever the
       book moved afterwards. Never used when more than one folder holds the id
       (#3714): the write reached only one twin.
   A move that began while the re-list ran refuses too: it may have landed in a
   folder the re-list had already listed.

   Imports only leaf modules (paths, the move counters, the state reader and the
   scan-blind helpers), so both walkers can depend on it without a cycle. */

import { join, resolve } from 'node:path';
import { BOOKS_ROOT, stateJsonPath } from './paths.js';
import { bookMoveState } from './book-op-lock.js';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { assertBookDirStillThere, listDirsStrict, ScanBlindError } from './scan-blind.js';
import type { BookStateJson } from './scan.js';

export interface WalkTrack {
  handled: Set<string>;
  handledIds: Set<string>;
}

export function newWalkTrack(): WalkTrack {
  return { handled: new Set(), handledIds: new Set() };
}

/* Call after the walk, with the epoch read right after `beginMoveGuard()`.
   `inScope` is the walk's own scope test on a (confirmed) book's state. */
export async function refuseIfMoveHidAnyBook(
  startEpoch: number,
  track: WalkTrack,
  inScope: (state: BookStateJson) => boolean,
): Promise<void> {
  if (bookMoveState().epoch === startEpoch) return;
  const relistEpoch = bookMoveState().epoch;
  const found: Array<{ bookDir: string; state: BookStateJson }> = [];
  const idHolders = new Map<string, number>();
  for (const authorName of listDirsStrict(BOOKS_ROOT)) {
    for (const seriesName of listDirsStrict(join(BOOKS_ROOT, authorName))) {
      for (const titleName of listDirsStrict(join(BOOKS_ROOT, authorName, seriesName))) {
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
        if (!state) {
          if (!track.handled.has(resolve(bookDir))) assertBookDirStillThere(bookDir);
          continue;
        }
        if (state.bookId) idHolders.set(state.bookId, (idHolders.get(state.bookId) ?? 0) + 1);
        found.push({ bookDir, state });
      }
    }
  }
  for (const { bookDir, state } of found) {
    if (track.handled.has(resolve(bookDir)) || !state.castConfirmed) continue;
    if (state.bookId && track.handledIds.has(state.bookId) && idHolders.get(state.bookId) === 1) continue;
    if (!inScope(state)) continue;
    throw new ScanBlindError(`${bookDir} was moved into the walk's blind spot`);
  }
  /* A second move while the re-list looked can land in a folder it had passed. */
  if (bookMoveState().epoch !== relistEpoch) {
    throw new ScanBlindError('a book was moved while the re-list ran');
  }
}
