/* #4320 (spec 1503-1526) -- what a quick op answers when settling a chapter's
   take journals fails. Accept, Reject and restore-unrecorded replay them through
   `reconcileSlug`; exclude (#4324) classifies what `dropAllTakes` throws.
   Every sentence here is fixed or fs-curated and path-free; the raw error goes
   to the log. */

import {
  TAKE_JOURNAL_CONFLICT_ERROR,
  TAKE_REPAIR_PENDING_BOOK_ERROR,
  TAKE_REPAIR_PENDING_ERROR,
  classifyReplayFailure,
  listTakeJournals,
  reconcileBook,
  reconcileSlug,
} from '../workspace/chapter-take.js';
import { FS_FAILURE_REQUEST_ERROR, requestFailureMessageFs } from '../workspace/file-lock.js';

export class TakeEntryRefusal extends Error {
  constructor(
    readonly status: 409 | 500,
    /** The response sentence. */
    readonly sentence: string,
    cause: unknown,
  ) {
    super(sentence, { cause });
    this.name = 'TakeEntryRefusal';
  }
}

/** `bookWide`: the operation settles the whole book (R9-8), so a move step answers the book sentence. */
export function takeEntryRefusalOf(err: unknown, opts: { bookWide?: boolean } = {}): TakeEntryRefusal {
  switch (classifyReplayFailure(err)) {
    case 'move':
      return new TakeEntryRefusal(
        409,
        opts.bookWide ? TAKE_REPAIR_PENDING_BOOK_ERROR : TAKE_REPAIR_PENDING_ERROR,
        err,
      );
    case 'conflict':
      return new TakeEntryRefusal(500, TAKE_JOURNAL_CONFLICT_ERROR, err);
    default:
      return new TakeEntryRefusal(500, requestFailureMessageFs(err, FS_FAILURE_REQUEST_ERROR), err);
  }
}

/** The book journals that name `slug` (R5-3), attempted before the slug's own: a relabel journal
    still stuck on a move step answers `take_repair_pending` here (#4324 step 14). A failure is
    thrown as a `TakeEntryRefusal`. */
export async function reconcileBookForEntry(
  handle: Parameters<typeof reconcileBook>[0],
  slug: string,
): Promise<void> {
  try {
    await reconcileBook(handle, await listTakeJournals(handle), { touches: [slug] });
  } catch (err) {
    console.warn(`[take] ${slug}: the book's journals could not be settled:`, err);
    throw takeEntryRefusalOf(err);
  }
}

/** `reconcileSlug` for a route: a failure is thrown as a `TakeEntryRefusal`. */
export async function reconcileSlugForEntry(
  ...args: Parameters<typeof reconcileSlug>
): ReturnType<typeof reconcileSlug> {
  try {
    return await reconcileSlug(...args);
  } catch (err) {
    console.warn(`[take] ${args[1]}: the chapter's take could not be settled:`, err);
    throw takeEntryRefusalOf(err);
  }
}

/** `reconcileSlugForEntry` for a book-wide operation (a restructure, R9-8): a move step answers the book sentence. */
export async function reconcileSlugForBookWideEntry(
  ...args: Parameters<typeof reconcileSlug>
): ReturnType<typeof reconcileSlug> {
  try {
    return await reconcileSlug(...args);
  } catch (err) {
    console.warn(`[take] ${args[1]}: the chapter's take could not be settled:`, err);
    throw takeEntryRefusalOf(err, { bookWide: true });
  }
}
