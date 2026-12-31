/** A book's state.json could not be READ (EBUSY / EPERM / EIO ...). That says
 *  nothing about whose book the folder holds, so it is never read as "not this
 *  book" or "id free": the operation fails instead. The raw error (whose message
 *  embeds the absolute path) goes to the log; this message carries no path.
 *  Its own module because `scan.ts` throws it and cannot import `book-op-lock.ts`. */
export class BookStateUnreadableError extends Error {
  constructor() {
    super("The book's state file could not be read right now (it may be open in another program). Retry in a moment.");
    this.name = 'BookStateUnreadableError';
  }
}

/** Thrown by the lookup by id (`findBookBy`): no folder matched and one could not
 *  be read. The only case a route answers 503 "in use"; a read that fails after
 *  the book was found keeps that route's own answer. */
export class BookLookupHeldError extends BookStateUnreadableError {}
