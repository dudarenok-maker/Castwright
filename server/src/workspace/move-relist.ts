/* The precise form of "a book move began during my walk" (#5426, PR #5487
   review passes 2-3), shared by the two walkers that take each book's book-op
   inside the walk -- `forEachMatchingCastCharacter` (routes/voices.ts) and
   `clearLibraryVoiceReferences` (voice-library-usage.ts).

   Those walkers cannot refuse on any epoch rise: a rename queued behind one
   book's step lands, by design (#3711), while the walk is still going, and it
   would turn every such interleaving into a 409. What a move can actually do to
   them is hide a book: the walk lists the author and series levels once, so a
   book moved into a folder it already passed is never reached. So when the epoch
   rose, the library is listed again and refused only if an in-scope folder was
   left unhandled. An unconfirmed book is out of scope, unless the walker passes
   `includeUnconfirmed` (the voice-library clearing does):
     - `handled` -- folder (resolved) -> the bookId whose book-op step DECIDED it
       there (null: a book with no bookId, which no route can move and the walker
       adds itself), by writing the book or re-reading its fresh state and ruling
       it out of scope. A folder counts as handled only for THAT book: a path
       changes hands when one book is renamed away and another onto it;
     - `handledIds` -- the bookIds a step WROTE, which stay written wherever the
       book moved afterwards. Never used when more than one folder holds the id
       (#3714): the write reached only one twin.
   A walk that touched a known-duplicate id, or whose duplicate count was uncertain,
   refuses on ANY epoch rise (#5552): the folder-keyed skips cannot tell twins apart
   (one twin cleared and deleted, then the other renamed onto its folder).
   A move that began while the re-list ran refuses too: it may have landed in a
   folder the re-list had already listed. So does a move still in flight when the
   re-list would start, so the re-list first waits (bounded) for those to land --
   the counter's contract is the same epoch AND `inFlight` 0 at both ends. The
   wait holds no book-op or other lock of ours (the walk has released its last
   step), so a move can always finish; if one does not within the bound the walk
   refuses.

   Imports only leaf modules (paths, the move counters, the state reader and the
   scan-blind helpers), so both walkers can depend on it without a cycle. */

import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BOOKS_ROOT, stateJsonPath } from './paths.js';
import { bookMoveState, isKnownDuplicateBookId } from './book-op-lock.js';
import { readJsonWithRecovery } from './state-io.js';
import { readStateJsonWithRecovery, STATE_RECOVERY_READ } from './state-migrate.js';
import { assertBookDirStillThere, listDirsStrict, ScanBlindError } from './scan-blind.js';
import type { BookStateJson } from './scan.js';

export interface WalkTrack {
  handled: Map<string, string | null>;
  handledIds: Set<string>;
  /* bookIds held by more than one folder (#5552), filled by `markDuplicateBookIds`. */
  duplicated: Set<string>;
  /* A step ran for an id in `duplicated`. */
  touchedDuplicate: boolean;
  /* The holder count could not rule out a twin (#5552): a state.json it could not resolve
     (a read that threw, or every backup slot corrupt). Refuses like `touchedDuplicate`. */
  countUncertain: boolean;
}

/* How long the duplicate-id count and the re-list each wait for moves counted in flight to land.
   Mutable for tests. */
export const relistSettleBudget = { ms: 5000, pollMs: 10 };

async function waitForMovesToSettle(phase: 'count' | 're-list'): Promise<void> {
  const deadline = Date.now() + relistSettleBudget.ms;
  while (bookMoveState().inFlight > 0) {
    if (Date.now() >= deadline) throw new ScanBlindError(`a book move did not finish before the ${phase}`);
    await new Promise((r) => setTimeout(r, relistSettleBudget.pollMs));
  }
}

export function newWalkTrack(): WalkTrack {
  return { handled: new Map(), handledIds: new Set(), duplicated: new Set(), touchedDuplicate: false, countUncertain: false };
}

/* `listDirsStrict`'s contract, but async (fs/promises): the count pass must not go through
   the sync `readdirSync` the walk's own listings are observed on, or it would consume
   tests' one-shot "after the Nth listing" hooks meant for the walk. */
async function listDirsStrictAsync(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    if (path === BOOKS_ROOT && (e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new ScanBlindError(`cannot list ${path}`, { cause: e });
  }
}

async function countBookIdHolders(): Promise<{ holders: Map<string, number>; uncertain: boolean }> {
  const holders = new Map<string, number>();
  let uncertain = false;
  for (const authorName of await listDirsStrictAsync(BOOKS_ROOT)) {
    for (const seriesName of await listDirsStrictAsync(join(BOOKS_ROOT, authorName))) {
      for (const titleName of await listDirsStrictAsync(join(BOOKS_ROOT, authorName, seriesName))) {
        /* The recovering read the walk, the resolver and the move use, so a twin they would restore
           from any backup slot counts as a holder here too. It only reads (state-io.ts's
           readJsonWithRecovery waits on markers and logs; it never writes), and takes STATE_RECOVERY_READ
           rather than going through readStateJsonWithRecovery, whose calls the tests time as the walk's.
           A state it cannot resolve at all (a read that throws, every slot corrupt) is a book this
           count cannot see: it marks the count uncertain, which refuses like a touched duplicate. */
        const bookDir = join(BOOKS_ROOT, authorName, seriesName, titleName);
        const path = stateJsonPath(bookDir);
        let state: BookStateJson | null = null;
        try {
          state = await readJsonWithRecovery<BookStateJson>(path, STATE_RECOVERY_READ);
        } catch {
          uncertain = true;
        }
        if (state?.bookId) holders.set(state.bookId, (holders.get(state.bookId) ?? 0) + 1);
      }
    }
  }
  return { holders, uncertain };
}

/* Call before the walk lists the library (#5552). Puts every bookId held by more
   than one folder, plus every seen id the resolver already knows as a duplicate,
   into `track.duplicated`. A move during the count may have hidden a twin, so the
   count repeats once; a second failure throws (retryable). A reading counts only when it
   started with no move in flight and ended with the same epoch and none in flight: an
   epoch rise alone is not enough, since a move that began during an earlier attempt can
   land its rename during this one (the counter's contract is epoch AND `inFlight` 0 at
   both ends). Each attempt therefore first waits (bounded) for moves in flight to land;
   that wait throws when one does not. A folder whose state the count cannot resolve with the
   recovering read (it throws, or every backup slot is corrupt) sets `track.countUncertain`.
   Lock-free, write-free reads only. */
export async function markDuplicateBookIds(track: WalkTrack): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    await waitForMovesToSettle('count');
    const before = bookMoveState();
    const { holders, uncertain } = await countBookIdHolders();
    const after = bookMoveState();
    if (before.inFlight === 0 && after.epoch === before.epoch && after.inFlight === 0) {
      track.countUncertain = uncertain;
      for (const [id, n] of holders) if (n > 1 || isKnownDuplicateBookId(id)) track.duplicated.add(id);
      return;
    }
  }
  throw new ScanBlindError('a book move kept the duplicate-id count from settling');
}

/* Call after the walk, with the epoch read right after `beginMoveGuard()`.
   `inScope` is the walk's own scope test on a book: it gets the book's state and
   folder, and may be async. It sees unconfirmed books only with
   `includeUnconfirmed`. */
export async function refuseIfMoveHidAnyBook(
  startEpoch: number,
  track: WalkTrack,
  inScope: (state: BookStateJson, bookDir: string) => boolean | Promise<boolean>,
  { includeUnconfirmed = false }: { includeUnconfirmed?: boolean } = {},
): Promise<void> {
  if (bookMoveState().epoch === startEpoch) return;
  if (track.touchedDuplicate || track.countUncertain) {
    throw new ScanBlindError('a book move began during a walk that touched a duplicate bookId or could not count them');
  }
  await waitForMovesToSettle('re-list');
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
    if (track.handled.get(decidedAt) === (state.bookId ?? null)) continue;
    if (!includeUnconfirmed && !state.castConfirmed) continue;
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
