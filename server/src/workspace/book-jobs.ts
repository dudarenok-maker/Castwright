/* #3711 — the long-job busy registry. A LEAF: imports nothing from `routes/`.
   Design of record: docs/features/288-book-op-lock.md "Busy registry".

   A long job (render, audio-fix, scoring, analysis, design, script-review, export) holds NO
   book-op while it runs; it registers a token keyed by bookId and a folder
   move/delete is REFUSED (BookBusyError -> 409 `book_busy`) while any token is
   held. `runBookJob` is the ONLY way to register, so there is no separate
   `release()` to forget: the token is released in a `finally` around the whole
   job promise, on every exit path (sync throw, early return, rejection, resolve).

   The token storage lives in book-op-lock.ts (so the movers can read it without
   an import cycle); this module owns the registration entry point.

   NO TTL, deliberately: a TTL would release the token under a live job. A hung
   sidecar keeps the job registered until its calls hit their own timeouts; a
   server restart clears the in-memory registry. The 409 names the kind.

   NEVER call `runBookJob` while holding book-op -- it takes book-op itself.

   #7044 -- every other registration first finishes a pending journal that moves no line.

   #3506 pass 3 -- an `analysis` registration first consumes the book's pending
   restructure edits journal, in the same book-op span as the token add
   (`consumeRestructureEditsJournal`), so no analysis run ever writes the cache
   while a journal is pending. */
import {
  consumeRestructureEditsJournal,
  finishPendingRestructure,
} from './restructure-edits-journal.js';
import {
  BOOK_GONE,
  __addBookJobToken,
  bookJobKinds,
  withBookOpRetry,
  type BookJobKind,
} from './book-op-lock.js';
import type { BookStateJson } from './scan.js';

export type { BookJobKind };
export { bookJobKinds };

/** What a registered job's `fn` receives. */
export interface BookJobLease {
  bookId: string;
  bookDir: string;
  state: BookStateJson;
}

/** Register a long job for `bookId` and run `fn(lease)` exactly once.
 *
 *  1. Under `withBookOp`, adds a unique token for `(bookId, kind)` (for `analysis`,
 *     once a pending restructure journal is consumed; a failure to consume rejects).
 *     A pre-entry acquisition timeout is retried (`withBookOpRetry`, #4320 R4-10).
 *  2. Releases book-op.
 *  3. Invokes `fn(lease)` inside an `async` wrapper whose `finally` releases the
 *     token -- so a SYNCHRONOUS throw or an early return is still released.
 *  4. Resolves to `{ done }` as soon as `fn` has been invoked; `done` settles when
 *     `fn`'s promise settles and the token has been released.
 *
 *  A gone book resolves to `BOOK_GONE` (fn never called, nothing registered). A
 *  registration that times out three times rethrows the curated contention error.
 *  `done` already has a no-op catch attached, so an un-awaited rejection is not
 *  "unhandled".
 *
 *  `refuseIfLive` (#3436): when a job of that kind (of any kind in a list, #7130) is already registered for the book, nothing
 *  is registered, `fn` never runs, and the result is `{ busy }` carrying the kinds then
 *  registered. The check runs inside the same `withBookOp` span as the token add, so it cannot
 *  race a registration. The result type only gains `busy` when this option is passed. */
export async function runBookJob<
  T,
  R extends BookJobKind | readonly BookJobKind[] | undefined = undefined,
>(
  bookId: string,
  kind: BookJobKind,
  fn: (lease: BookJobLease) => Promise<T>,
  opts: { hintDir?: string; timeoutMs?: number; refuseIfLive?: R } = {},
): Promise<typeof BOOK_GONE | { done: Promise<T> } | (R extends undefined ? never : { busy: BookJobKind[] })> {
  const { refuseIfLive, ...lockOpts } = opts;
  const registered = await withBookOpRetry(
    bookId,
    async (book) => {
      const live = bookJobKinds(bookId);
      const refused: readonly BookJobKind[] = refuseIfLive ? [refuseIfLive].flat() : [];
      if (refused.some((k) => live.includes(k))) return { busy: live };
      if (kind === 'analysis') {
        /* #6856 -- the way out of a kept journal: a run writes new edits. */
        await consumeRestructureEditsJournal(book, { discardMissing: true });
      } else {
        /* #7044 -- every sentence save is refused while a journal is pending, and these jobs are
           long. A change that moves no line is finished first; otherwise the job starts as before. */
        await finishPendingRestructure(book, { onlyUnmoved: true }).catch((e) =>
          console.warn('[book-jobs] a pending chapter change stays for later:', e),
        );
      }
      return {
        release: __addBookJobToken(bookId, kind),
        lease: { bookId, bookDir: book.bookDir, state: book.state } satisfies BookJobLease,
      };
    },
    lockOpts,
  );
  if (registered === BOOK_GONE) return BOOK_GONE;
  if ('busy' in registered) return registered as Awaited<ReturnType<typeof runBookJob<T, R>>>;
  const run = async (): Promise<T> => {
    try {
      return await fn(registered.lease);
    } finally {
      registered.release();
    }
  };
  const done = run();
  /* `done` carries a no-op catch so a caller that fires the job and never awaits
     `done` cannot crash the process with an unhandled rejection. A caller that
     DOES await it still sees the rejection (this attaches a handler to `done`,
     it does not swallow it). */
  done.catch(() => undefined);
  return { done } as Awaited<ReturnType<typeof runBookJob<T, R>>>;
}
