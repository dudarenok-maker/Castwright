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

   A leaf module: it imports `node:fs` and `./paths.js` only (plus a
   type-only `express` import, erased at build). */

import { readdirSync } from 'node:fs';
import type { Response } from 'express';
import { BOOKS_ROOT } from './paths.js';

export const SCAN_BLIND_MESSAGE =
  'The voice library could not be read in full just now. Try again in a moment.';

export class ScanBlindError extends Error {
  /** Server-log-only specifics (e.g. `cannot list <absolute path>`). Never send to a client. */
  readonly detail: string;

  constructor(detail: string, options?: { cause?: unknown }) {
    super(SCAN_BLIND_MESSAGE, options);
    this.name = 'ScanBlindError';
    this.detail = detail;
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
