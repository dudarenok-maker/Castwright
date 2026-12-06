/* #5034 / #4320 — a render, splice or QA repair whose new take is live but whose
   details are still owed ends with a `chapter_failed` frame carrying this code. */

export const TAKE_DETAILS_PENDING = 'take_details_pending';

export function isTakeDetailsPending(ev: { code?: string }): boolean {
  return ev.code === TAKE_DETAILS_PENDING;
}
