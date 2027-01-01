/* #5034 / #4320 — a render, splice or QA repair whose new take is live but whose
   details are still owed ends with a `chapter_failed` frame carrying this code. */

import type { NotAChapterFailure } from './types';

export const TAKE_DETAILS_PENDING = 'take_details_pending';

/* #3436, #6598 — a `chapter_failed` that says nothing about the chapter: its start was refused, or the
   connection was lost. The queue dispatcher puts the row and the entry back. */
export function isNotAChapterFailure(
  errorCode: string | undefined,
): errorCode is NotAChapterFailure {
  return (
    errorCode === 'book-busy' || errorCode === 'queue-paused' || errorCode === 'connection-lost'
  );
}

export function isTakeDetailsPending(ev: { code?: string }): boolean {
  return ev.code === TAKE_DETAILS_PENDING;
}
