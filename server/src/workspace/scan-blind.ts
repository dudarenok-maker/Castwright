/* A library walk that must not mistake "could not look" for "nothing there".

   The lenient `listDirs` helpers in this server turn every directory-listing
   error into `[]`, so a book folder the server cannot list (EPERM, a folder
   renamed or pruned mid-walk) silently drops out of the walk. That is fine for
   a result that is only shown to the user. It is NOT fine for a walk whose
   result feeds a delete, an overwrite or an ownership decision (#5426, owner
   decision 2026-12-08: fail closed on writes): such a caller lists with
   `listDirsStrict` and treats a `ScanBlindError` as "I could not see every
   book", refusing the write (or, for #5269's unpin scan, keeping the pin).

   What counts as blind: a folder that cannot be listed for any reason, ENOENT
   included, BELOW the library root (a series folder pruned after its author
   folder was listed hides books the walk was about to see). Only the library
   root itself not existing is an empty library rather than a blind spot.

   The error's `message` is deliberately FIXED and path-free. Several catch-alls
   send `e.message` to the client (HTTP bodies, SSE events), and this app is
   served over LAN HTTPS, so an absolute workspace path must never ride along.
   The folder (or other specifics) goes in `.detail`, for the server log only.
   The message does not claim "nothing was changed": a walk that writes as it
   goes can fail after earlier writes.

   Listing is only half of it: these walks list the author and series levels
   and then READ each listed book's state.json, so a book folder moved between
   the listing and the read (or into a folder the walk already passed, or not
   yet listed) would drop out as "no such book". `beginMoveGuard` and
   `assertBookDirStillThere` close that: the walk fails closed when a book move
   (`moveBookFolder`, the only in-app mover, #5425) is in flight as it starts or
   began while it walked (the two walkers that take each book's book-op inside
   the walk, the cast fan-out `forEachMatchingCastCharacter` and the DELETE's
   `clearLibraryVoiceReferences`, instead re-list after a mid-walk move and
   refuse only for an in-scope, confirmed book no per-book step handled:
   move-relist.ts), and when a listed book folder is
   gone by the time it is read. A folder moved outside the server (Explorer, a sync client) raises
   no epoch and is still not detected.

   A small module: it imports `node:fs`, `./paths.js` and the move counters of
   `./book-op-lock.js` (which imports nothing from here), plus a type-only
   `express` import, erased at build. */

import { existsSync, readdirSync } from 'node:fs';
import type { Response } from 'express';
import { BOOKS_ROOT } from './paths.js';
import { bookMoveState } from './book-op-lock.js';

export const SCAN_BLIND_MESSAGE =
  'The voice library could not be read in full just now. Try again in a moment.';

export class ScanBlindError extends Error {
  /** Server-log-only specifics (e.g. `cannot list <absolute path>`). Never send to a client. */
  readonly detail: string;
  /** The book whose file could not be read, when the walk knows it. A title, safe to send. */
  readonly bookTitle?: string;

  constructor(detail: string, options?: { cause?: unknown; bookTitle?: string }) {
    super(SCAN_BLIND_MESSAGE, options);
    this.name = 'ScanBlindError';
    this.detail = detail;
    this.bookTitle = options?.bookTitle;
  }
}

/* The subdirectory names of `path`. Throws `ScanBlindError` when the folder
   cannot be listed, except for the library root not existing (an empty
   library). */
export function listDirsStrict(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    /* The library root not existing is an empty library, not a blind spot. */
    if (path === BOOKS_ROOT && (e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new ScanBlindError(`cannot list ${path}`, { cause: e });
  }
}

/* Call before a walk starts; call the returned function after it has walked
   everything. Throws `ScanBlindError` when a book move is already in flight, and
   the returned function throws when a move began since (#5425: the epoch rose),
   because a book moved mid-walk may sit in a folder the walk already passed. */
export function beginMoveGuard(): () => void {
  const before = bookMoveState();
  if (before.inFlight > 0) throw new ScanBlindError('a book move is in flight');
  return () => {
    if (bookMoveState().epoch !== before.epoch) throw new ScanBlindError('a book was moved during the scan');
  };
}

/* For a walk that found no readable state.json in a listed book folder: a
   folder that is gone by now was moved or pruned after its parent was listed,
   which is blind, not "not a book". Only a state.json missing inside a folder
   that still exists is a genuine non-book. */
export function assertBookDirStillThere(bookDir: string): void {
  if (!existsSync(bookDir)) throw new ScanBlindError(`${bookDir} vanished mid-scan`);
}

/* The JSON routes' shared refusal (#5426 step 4 on): a `ScanBlindError` is a
   transient "could not see every book", not a server bug, and the request is
   safe to repeat, so the owner's rule answers a retryable 409 with the fixed,
   path-free message and `code: 'scan_blind'`. The folder (`.detail`) goes to
   the server log only. Returns `true` when it answered, so a catch can
   `if (refuseIfScanBlind(e, res)) return;` before its own fallback. */
export function refuseIfScanBlind(e: unknown, res: Response): boolean {
  if (!(e instanceof ScanBlindError)) return false;
  console.error('[scan-blind] refused: a library folder could not be listed', e);
  res.status(409).json({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
  return true;
}
