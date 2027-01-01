/* #6919 -- a book whose state.json is held is "in use, try again", never "not found". */

import type { NextFunction, Request, Response } from 'express';
import { BookLookupHeldError } from '../workspace/book-state-unreadable.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';

/** Answer `err` with 503 when the lookup by id found the book's file held; false for any other,
 *  and once the response has started. `key` is the route's own error field. */
export function answerBookInUse(
  res: Pick<Response, 'headersSent' | 'status'>,
  err: unknown,
  key: 'error' | 'message' = 'error',
): boolean {
  if (!(err instanceof BookLookupHeldError) || res.headersSent) return false;
  /* The seam keeps this sentence as it is; the 5xx guard (#3702) wants every message through it. */
  res.status(503).json({ [key]: requestFailureMessageFs(err, err.message) });
  return true;
}

/** The same answer for a handler with no catch of its own: a router's last layer. */
export function bookInUseHandler(key: 'error' | 'message' = 'error') {
  return (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
    if (!answerBookInUse(res, err, key)) next(err);
  };
}
