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
     - `handled` -- folder (resolved) -> the bookId whose book-op step DECIDED it
       there (null: a book with no bookId, which no route can move and the walker
       adds itself), by writing the book or re-reading its fresh state and ruling
       it out of scope. A folder counts as handled only for THAT book: a path
       changes hands when one book is renamed away and another onto it;
     - `handledIds` -- the bookIds a step WROTE, which stay written wherever the
       book moved afterwards. Never used when more than one folder holds the id
       (#3714): the write reached only one twin.
   A move that began while the re-list ran refuses too: it may have landed in a
   folder the re-list had already listed. So does a move still in flight when the
   re-list would start, so the re-list first waits (bounded) for those to land --
   the counter's contract is the same epoch AND `inFlight` 0 at both ends. The
   wait holds no book-op or other lock of ours (the walk has released its last
   step), so a move can always finish; if one does not within the bound the walk
   refuses.

   Imports only leaf modules (paths, the move counters, the state reader and the
   scan-blind helpers), so both walkers can depend on it without a cycle. */

import { join, resolve } from 'node:path';
import { BOOKS_ROOT, stateJsonPath } from './paths.js';
import { bookMoveState } from './book-op-lock.js';
import { readStateJsonWithRecovery } from './state-migrate.js';
import { assertBookDirStillThere, listDirsStrict, ScanBlindError } from './scan-blind.js';
import type { BookStateJson } from './scan.js';

export interface WalkTrack {
  handled: Map<string, string | null>;
  handledIds: Set<string>;
}

/* How long the re-list waits for moves counted in flight to land. Mutable for tests. */
export const relistSettleBudget = { ms: 5000, pollMs: 10 };

async function waitForMovesToSettle(): Promise<void> {
  const deadline = Date.now() + relistSettleBudget.ms;
  while (bookMoveState().inFlight > 0) {
    if (Date.now() >= deadline) throw new ScanBlindError('a book move did not finish before the re-list');
    await new Promise((r) => setTimeout(r, relistSettleBudget.pollMs));
  }
}

export function newWalkTrack(): WalkTrack {
  return { handled: new Map(), handledIds: new Set() };
}

/* Call after the walk, with the epoch read right after `beginMoveGuard()`.
   `inScope` is the walk's own scope test on a (confirmed) book: it gets the
   book's state and folder, and may be async. */
export async function refuseIfMoveHidAnyBook(
  startEpoch: number,
  track: WalkTrack,
  inScope: (state: BookStateJson, bookDir: string) => boolean | Promise<boolean>,
): Promise<void> {
  if (bookMoveState().epoch === startEpoch) return;
  await waitForMovesToSettle();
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
    const decidedAt = resolve(bookDir);
    if (track.handled.get(decidedAt) === (state.bookId ?? null) || !state.castConfirmed) continue;
    if (state.bookId && track.handledIds.has(state.bookId) && idHolders.get(state.bookId) === 1) continue;
    if (!(await inScope(state, bookDir))) continue;
    throw new ScanBlindError(`${bookDir} was moved into the walk's blind spot`);
  }
  /* A second move while the re-list looked can land in a folder it had passed. */
  const after = bookMoveState();
  if (after.epoch !== relistEpoch || after.inFlight > 0) {
    throw new ScanBlindError('a book was moved while the re-list ran');
  }
}
