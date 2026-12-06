/* #5034 / #4320 — the code on a `chapter_failed` frame whose new take is live. */

import { describe, expect, it } from 'vitest';
import type { QaRepairTick, SpliceTick } from './api';
import { isTakeDetailsPending, TAKE_DETAILS_PENDING } from './take-details-pending';

describe('isTakeDetailsPending', () => {
  it('is true for the take_details_pending code', () => {
    expect(TAKE_DETAILS_PENDING).toBe('take_details_pending');
    expect(isTakeDetailsPending({ code: 'take_details_pending' })).toBe(true);
  });

  it('is false for another code or none', () => {
    expect(isTakeDetailsPending({ code: 'take_repair_pending' })).toBe(false);
    expect(isTakeDetailsPending({ code: undefined })).toBe(false);
    expect(isTakeDetailsPending({})).toBe(false);
  });

  /* Type-level: `npm run typecheck` fails here if either arm loses `code`. */
  it('accepts code on the splice and QA repair chapter_failed arms', () => {
    const splice = {
      type: 'chapter_failed',
      errorReason: 'saved',
      code: TAKE_DETAILS_PENDING,
    } satisfies SpliceTick;
    const repair = {
      type: 'chapter_failed',
      errorReason: 'saved',
      code: TAKE_DETAILS_PENDING,
    } satisfies QaRepairTick;
    expect(isTakeDetailsPending(splice)).toBe(true);
    expect(isTakeDetailsPending(repair)).toBe(true);
  });
});
