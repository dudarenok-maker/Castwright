/* Plan 102 + plan 111 — queue dispatcher middleware (sole concurrency
 * authority).
 *
 * Drains the workspace queue (queue-slice mirror of <workspace>/.queue.json)
 * with up to N concurrent workers (N = the `generationWorkers` user setting,
 * default 2). The dispatcher is the SOLE stream-opener — the old
 * generation-stream-middleware `hasWork` "generating override" is gone, so
 * every run flows through the persisted queue. One queue worker = one
 * chapter: the within-book server pool was removed, so N workers map to N
 * concurrent chapters uniformly across ALL books, including sibling chapters
 * of the SAME book.
 *
 * Each tick:
 *   1. RECONCILE COMPLETIONS — for every entry we claimed whose CHAPTER no
 *      longer has an open stream, that chapter finished: POST /complete to drop
 *      it from the server queue (status-agnostic — the entry is in_progress by
 *      now, so a user-cancel DELETE would 409). Chapter-level, so an entry
 *      leaves the queue the instant its own chapter completes, independent of
 *      siblings.
 *   2. FILL TO N — claim up to (N − inFlight) queued entries from the flat
 *      queue across books, opening ONE stream per claimed entry (one chapter
 *      each, force:true). On claim, flip the entry to in_progress in this
 *      page's queue so the modal renders it "In flight" (multiple can be in
 *      flight at once); the accepted render marks the persisted .queue.json.
 *      Skip chapters already streaming. For the VIEWED book, flip its rows
 *      (regenerateChapterIds — every entry is a whole-chapter regen) so the
 *      Generate view reflects the run; cross-book opens are direct.
 *
 * Correctness:
 *   - No double-claim: middleware + queueMicrotask run single-threaded; we add
 *     to `inFlight` synchronously before any await, and the runner's
 *     per-chapter singleton is the second guard.
 *   - No regen loop: an entry is DELETEd only AFTER its chapter's stream
 *     closes (the chapter is `done` by then); a done row is never re-claimed
 *     (entry gone) nor re-enqueued (the enqueue-on-work observer only enqueues
 *     queued/in_progress rows).
 *   - Same-book no-abort: each chapter rides its own forced request keyed
 *     `${bookId}::${chapterId}` server-side, so two same-book chapters never
 *     abort each other.
 *
 * srv-11 — consecutive-failure circuit breaker: a per-book in-memory streak
 *   counts back-to-back IDENTICAL chapter-failure reasons; crossing the
 *   threshold (3) pauses the queue + toasts the book + reason so a wedged
 *   sidecar can't burn the whole queue. A differing reason or a success resets
 *   the streak. */

import type { Middleware, MiddlewareAPI } from '@reduxjs/toolkit';
import { chaptersActions, previewChapterComplete, type ChaptersState } from './chapters-slice';
import { queueActions, type QueueEntry, type QueueState } from './queue-slice';
import { completeQueueEntry, loadQueue, setQueuePaused } from './queue-thunks';
import { selectAnalysisRunningForBook } from './analysis-substage-selectors';
import { notificationsActions } from './notifications-slice';
import { savedTitleOf } from './persistence-middleware';
import { uiActions, type UiState } from './ui-slice';
import type { AppDispatch, RootState } from './index';
import type { StreamRunner } from './generation-stream-runner';
import type { Chapter } from '../lib/types';
import { selectHoldsChapterRows, type LoadedBookState } from './loaded-book-slice';
import { refreshChapterAfterPendingTake } from './chapter-take-refresh';
import { TAKE_DETAILS_PENDING, isNotAChapterFailure } from '../lib/take-details-pending';

interface DispatcherRootState {
  ui: UiState;
  chapters: ChaptersState;
  loadedBook?: LoadedBookState;
  queue: QueueState;
  /* Optional so lean test stores without the account slice still work; the
     worker count falls back to the default (2). */
  account?: { generationWorkers?: number };
}

const DEFAULT_WORKERS = 2;

/* srv-11 — consecutive-IDENTICAL-failure circuit breaker. When a single book's
   chapters fail repeatedly with the SAME error reason this many times in a row,
   the dispatcher pauses the queue and surfaces a toast naming the book + the
   repeated error — so a wedged sidecar / bad config can't burn through every
   queued chapter producing the identical failure. A differing reason or a
   success resets the streak. */
const CONSECUTIVE_FAILURE_THRESHOLD = 3;

/* #3436 -- after the server refuses a render with 409 `book_busy` (an analysis the dispatcher
   could not see at claim time: a paused run still draining, one started from another device, or one
   this tab's single snapshot slot does not hold; another tab's run IS synced here by
   broadcast-middleware), the book's queued
   entries are not re-claimed for this long. Without it the requeued entry would be re-claimed on
   the next tick and refused again, in a tight loop. */
const BOOK_BUSY_HOLD_MS = 5000;

/* #6598 -- when the requeue after a refusal fails, the page re-reads the queue after each of these
   waits until one read succeeds, then stops: the server has put the entry back itself, but this page
   still shows its old entries and the pause mark. */
const REFUSAL_RELOAD_DELAYS_MS = [0, 2000, 10000];

/* #6598 -- how long the page waits before it asks what became of a render whose connection was lost,
   and between two such questions. */
const LOST_RENDER_ASK_MS = 2000;

export function queueDispatcherMiddleware(getRunner: () => StreamRunner): Middleware {
  return (storeApi: MiddlewareAPI) => {
    /* Entries the dispatcher has opened a stream for, mapped to their
       (bookId, chapterId). An entry is removed when its CHAPTER's stream
       closes (that chapter finished). The mapping survives the entry leaving
       the queue snapshot, so we can still DELETE it + reconcile per chapter. */
    const inFlight = new Map<string, { bookId: string; chapterId: number; review: boolean }>();

    /* Entries we've fired a DELETE for but haven't yet seen leave the queue
       snapshot (the server round-trip is async). They must NOT be re-claimed
       in the same/next tick — that's the infinite-regen trap: a `done`
       chapter's entry, still present in the snapshot, would otherwise be
       picked up and re-generated. Pruned once the snapshot catches up. */
    const completed = new Set<string>();

    /* srv-11 — per-book consecutive-IDENTICAL-failure streak. `count` only
       grows while the SAME error reason repeats back-to-back for a book; a
       differing reason resets it to 1 (and records the new reason), and a
       success clears the book's entry entirely. Crossing
       CONSECUTIVE_FAILURE_THRESHOLD pauses the queue + toasts once. In-memory
       by design: a reload naturally resets the streak (and failed entries
       already persist as `failed`+`errorReason`), so there's nothing worth
       surviving a restart. */
    const failureStreakByBook = new Map<string, { reason: string; count: number }>();

    /* #3436 -- per-book "refused as busy, do not claim before" timestamps (see BOOK_BUSY_HOLD_MS). */
    const busyHoldUntil = new Map<string, number>();

    /* #3436 -- the viewed book's chapter row as it was BEFORE a claim flipped it to in_progress, so a
       `book_busy` or `queue_paused` refusal can hand it back unchanged. Keyed by entry id. */
    const priorRows = new Map<string, { row: Chapter; lastError: string | null }>();

    const dispatch = storeApi.dispatch as AppDispatch;

    const reloadAfterRefusal = async (): Promise<void> => {
      for (const delay of REFUSAL_RELOAD_DELAYS_MS) {
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        try {
          await dispatch(loadQueue());
          return;
        } catch {
          /* server still unreachable: the next wait, or the queue panel's own read */
        }
      }
    };

    /* #6598 -- entries whose render request got no answer, and the server cannot be asked yet. While
       there is one, nothing is claimed: the next request would most likely be lost too. */
    const unanswered = new Set<string>();

    /* #6598 -- the server may never have seen the request, or it renders the chapter, or has rendered
       it. `requeued` puts the entry back only if nothing renders it, so ask until the entry is no
       longer rendered: then it is `queued` and claimed again, or gone. */
    const settleLostRender = async (
      entryId: string,
      bookId: string,
      chapterId: number,
      review: boolean,
    ): Promise<void> => {
      unanswered.add(entryId);
      for (;;) {
        await new Promise((r) => setTimeout(r, LOST_RENDER_ASK_MS));
        /* claimed again meanwhile: the new stream reports */
        if (inFlight.has(entryId)) return;
        let entry: QueueEntry | undefined;
        try {
          const { entries } = await dispatch(completeQueueEntry(entryId, { outcome: 'requeued' }));
          entry = entries.find((e) => e.id === entryId);
        } catch {
          continue; // still unreachable
        }
        if (unanswered.delete(entryId)) tick();
        if (entry?.status === 'in_progress') continue;
        /* Rendered, or removed by the user: only a chapter with audio is shown as done. */
        if (!entry && (await dispatch(refreshChapterAfterPendingTake(bookId, chapterId)))) {
          dispatch(
            chaptersActions.applyGenerationTick({
              type: 'chapter_failed',
              chapterId,
              code: TAKE_DETAILS_PENDING,
            }),
          );
        }
        /* A preview waits for a completion that was lost: look for its take, or end it. */
        if (!entry && review) dispatch(previewChapterComplete({ bookId, chapterId }));
        return;
      }
    };

    const tick = (): void => {
      const state = storeApi.getState() as DispatcherRootState;
      const { queue, chapters, ui } = state;
      const runner = getRunner();

      /* Cold-boot gate — wait for the initial GET /api/queue. */
      if (!queue.loaded) return;

      /* Prune the pending-deletion set once the snapshot no longer lists an
         entry — the server DELETE landed, so it's safe to forget. */
      if (completed.size > 0) {
        const live = new Set(queue.entries.map((e) => e.id));
        for (const id of [...completed]) if (!live.has(id)) completed.delete(id);
      }

      /* STEP 1 — reconcile completions. An entry whose CHAPTER has no open
         stream finished (or was torn down). DELETE it and remember it as
         pending so STEP 2 can't re-claim it before the snapshot catches up.
         Chapter-level: completing ch3's stream DELETEs ch3's entry without
         waiting on a sibling ch4 of the same book. */
      for (const [entryId, { bookId, chapterId, review }] of [...inFlight.entries()]) {
        if (!runner.hasOpenStreamForChapter(bookId, chapterId)) {
          inFlight.delete(entryId);
          const priorRow = priorRows.get(entryId);
          priorRows.delete(entryId);
          /* Loud-fallback gate: the worker PARKED this chapter (entry flipped to
             `awaiting_confirm`) and closed its stream without completing. Free
             the slot but do NOT /complete it and do NOT add it to `completed` —
             it must stay re-claimable once the user confirms it back to
             `queued`. (A /complete would be a server no-op anyway, but adding it
             to `completed` would wedge the confirmed re-dispatch.)

             Asked of the RUNNER, not the queue slice's `status` field (#1284):
             nothing dispatches a queue-snapshot update off the park tick, so
             `queue.entries` here can still show the entry's pre-park status
             (`in_progress`) — reading that stale value routed a park down the
             "real completion" branch below, /completed it (a server no-op, but
             `completed.add(entryId)` isn't undone by that no-op), and
             permanently blacklisted the entry from STEP 2's re-claim once the
             user confirmed it back to `queued`. */
          if (runner.takeChapterAwaitingConfirm(bookId, chapterId)) {
            dispatch(queueActions.forgetClaim(entryId));
            continue;
          }
          /* Did this chapter FAIL? If so, complete it as `failed` so the entry
             LINGERS in the queue (rendered "Failed · <reason>" with a Retry
             control) instead of being done-pruned. Crucially we do NOT add a
             failed entry to `completed` — a later Retry flips it back to
             `queued`, and STEP 2 must be free to re-claim it then. */
          const failure = runner.takeChapterFailure(bookId, chapterId);
          if (failure != null) {
            /* #3436 -- a 409 `book_busy` refusal is not a failure of the chapter: the server
               requeues the entry (`outcome: 'requeued'`, in_progress -> queued in one atomic step, so
               `failed` is never written) and the book is held off for a while. It is exempt from the
               streak below, so a race with an analysis can never pause the queue for every book.
               #6598 -- a 409 `queue_paused` is the same, without the hold-off: the runner has marked
               the queue paused, and Resume must start the chapter at once.
               #6598 -- nor is a lost connection, and there the page must ask what happened. */
            const bookBusy = failure.errorCode === 'book-busy';
            const connectionLost = failure.errorCode === 'connection-lost';
            const refused = isNotAChapterFailure(failure.errorCode);
            if (refused && priorRow && selectHoldsChapterRows(storeApi.getState() as DispatcherRootState, bookId)) {
              dispatch(chaptersActions.restoreChapterRow(priorRow));
            }
            if (bookBusy) {
              busyHoldUntil.set(bookId, Date.now() + BOOK_BUSY_HOLD_MS);
              setTimeout(tick, BOOK_BUSY_HOLD_MS + 50);
            }
            if (connectionLost) {
              void settleLostRender(entryId, bookId, chapterId, review);
              dispatch(queueActions.releaseClaim(entryId));
              continue;
            }
            void dispatch(
              completeQueueEntry(
                entryId,
                refused ? { outcome: 'requeued' } : { outcome: 'failed', errorReason: failure.reason },
              ),
            )
              .catch(() => {
                /* Best-effort — the next snapshot reconciles; after a refusal, ask for it. */
                if (refused) void reloadAfterRefusal();
              })
              /* #6598 -- not before the server has `failed`: a render that never reached it is still
                 `queued` there, and STEP 2 would start it again. */
              .finally(() => dispatch(queueActions.releaseClaim(entryId)));

            /* srv-11 — track the consecutive-IDENTICAL-failure streak for this
               book. Only a repeated identical reason trips the breaker; a
               differing reason resets the count to 1 + records the new reason.
               voice-not-designed is exempt: it was the #1263 fail-fast's
               deterministic per-book cast-config error code. That fail-fast
               was removed from generation.ts by #3059 as provably
               unreachable — no server path currently emits this code — but
               the exemption is kept deliberately rather than deleted: #3059's
               own review named a live scenario where the fail-fast gets
               restored (see engine-language-coverage.guard.test.ts's header),
               and re-adding the exemption later would only re-litigate this
               same "not the systemically-wrong signal the breaker exists to
               catch" reasoning. The awaiting_confirm park is ALSO exempt from
               this streak, for the same reason — neither should pause
               unrelated books' queues. */
            /* #6420 -- recycle-storm is exempt too: the server has already paused the queue
               for it, so a trip would only raise a second "paused" toast. */
            if (
              !refused &&
              failure.errorCode !== 'recycle-storm' &&
              failure.errorCode !== 'voice-not-designed' &&
              failure.errorCode !== 'language-unset'
            ) {
              const streak = failureStreakByBook.get(bookId);
              if (streak && streak.reason === failure.reason) {
                streak.count += 1;
              } else {
                failureStreakByBook.set(bookId, { reason: failure.reason, count: 1 });
              }
              const current = failureStreakByBook.get(bookId)!;
              if (current.count >= CONSECUTIVE_FAILURE_THRESHOLD) {
                /* Trip: pause the queue (no per-book pause exists — the queue
                   pause flag is global) and toast naming the book + the repeated
                   error so the user knows which run wedged and why. Reset the
                   streak so a Resume doesn't immediately re-trip on the same
                   already-counted failures. */
                failureStreakByBook.delete(bookId);
                const title =
                  savedTitleOf(storeApi.getState() as unknown as RootState, bookId) || bookId;
                void dispatch(setQueuePaused(true)).catch(() => {
                  /* Best-effort — the toast still surfaces the problem. */
                });
                dispatch(
                  notificationsActions.pushToast({
                    kind: 'error',
                    message: `Paused the queue — book "${title}" failed ${CONSECUTIVE_FAILURE_THRESHOLD} times in a row: ${failure.reason}`,
                    dedupeKey: `queue-failure-breaker:${bookId}`,
                  }),
                );
              }
            }
          } else {
            /* Completion removal, NOT a user cancel: the entry is in_progress
               by now (the accepted render marked it), so DELETE would 409.
               /complete done-prunes it. Remember it as pending so STEP 2 can't
               re-claim it before the snapshot catches up. Idempotent for an
               already-gone id; the next /api/queue snapshot reconciles. */
            completed.add(entryId);
            /* #3919 — the preview's own entry (only it carries `review`; an ordinary
               entry for the same chapter must not cancel it) is done-pruned but no review
               completion ever armed it (the chapter was excluded elsewhere, or
               an Include was rolled back): the rest would never fan out, and
               nothing says so. Drop it and tell the user. */
            const pv = (storeApi.getState() as DispatcherRootState).ui.previewRegen;
            if (review && pv && pv.bookId === bookId && pv.previewChapterId === chapterId && pv.completed === undefined) {
              dispatch(uiActions.clearPreviewForBook(bookId));
              dispatch(
                notificationsActions.pushToast({
                  kind: 'warn',
                  message: 'The preview chapter stopped before producing a new take, so the preview was cancelled.',
                  dedupeKey: `preview-never-rendered:${bookId}`,
                }),
              );
            }
            /* srv-11 — a successful chapter resets the book's failure streak. */
            failureStreakByBook.delete(bookId);
            void dispatch(completeQueueEntry(entryId)).catch(() => {
              /* Best-effort — the next snapshot reconciles. */
            });
          }
        }
      }

      /* Queue-global pause or sidecar-recycling stops NEW fills at the next
         boundary (in-flight streams finish via their own idle teardown /
         server readiness gate). */
      if (queue.paused || queue.recycling || unanswered.size > 0) return;

      /* STEP 2 — fill up to N workers (chapters). Flat per-entry claim: one
         stream per claimed entry, one chapter each. Skip chapters already
         streaming and entries already in flight / pending-delete. */
      const workers = state.account?.generationWorkers ?? DEFAULT_WORKERS;
      let slots = workers - inFlight.size;
      if (slots <= 0) return;

      for (const e of queue.entries) {
        if (slots <= 0) break;
        if (e.status !== 'queued') continue;
        if (inFlight.has(e.id)) continue;
        if (completed.has(e.id)) continue;
        if (runner.hasOpenStreamForChapter(e.bookId, e.chapterId)) continue;
        /* A book with an open language guard must not have its remaining
           queued chapters drained into `failed` before the user can act on
           the modal — skip it for the discipline's TTL (Task 6, #2515). */
        if (runner.hasPendingLanguageGuard(e.bookId)) continue;
        /* #3436 -- the server refuses a render while the book is being analysed, so its queued
           chapters stay queued (not failed) until the analysis ends; other books keep rendering.
           The analysis' end is an `analysis/*` action, which re-ticks (see the trigger below). */
        if (selectAnalysisRunningForBook(state as unknown as RootState, e.bookId)) continue;
        if ((busyHoldUntil.get(e.bookId) ?? 0) > Date.now()) continue;

        /* Claim synchronously before any await so a back-to-back snapshot
           tick can't double-claim. */
        inFlight.set(e.id, { bookId: e.bookId, chapterId: e.chapterId, review: e.review != null });
        slots--;

        /* Show the entry in_progress at the moment of claim — one entry =
           one chapter actively starting, so claim == in_progress (no need to
           wait for the first progress tick). The modal then renders this row
           as "In flight" instead of "Queued". Only in this page: the server
           marks the entry when it accepts the render (#6598), and the runner
           reads that back with /start on the stream's first tick. */
        dispatch(queueActions.markClaimed(e.id));

        /* VIEWED book — flip rows so the Generate view shows the run. This
           dispatch no longer triggers an open (the override is gone); it only
           updates slice rows. Every entry is a whole-chapter regen now (the
           per-character scope path was removed — see plan
           docs/features/archive/114-profile-regen-preview.md), so a tolerated-but-
           unused `scope:'character'` on an old .queue.json row maps to the
           same chapter regen. */
        if (selectHoldsChapterRows(state, e.bookId)) {
          const prior = chapters.chapters.find((c) => c.id === e.chapterId);
          if (prior) priorRows.set(e.id, { row: prior, lastError: chapters.lastError });
          dispatch(chaptersActions.regenerateChapterIds({ chapterIds: [e.chapterId] }));
        }

        /* Open ONE stream for this chapter, keyed `${bookId}::${chapterId}`
           server-side (force:true). queueEntryId + chapterId correlate ticks
           and key the runner handle. */
        runner.open(
          e.bookId,
          /* Per-entry model override (a regenerate requested at a chosen quality
             tier, e.g. Qwen 1.7B); absent → the session default. */
          e.modelKey ?? ui.ttsModelKey,
          { chapterIds: [e.chapterId], force: true },
          {
            queueEntryId: e.id,
            chapterId: e.chapterId,
            /* Loud-fallback gate: a confirmed entry renders straight through —
               tell the worker so it doesn't re-park on the same undesigned
               voices. */
            ...(e.fallbackConfirmed ? { fallbackConfirmed: true } : {}),
            /* Plan 285 — carry the entry's A/B review intent to the server. */
            ...(e.review ? { review: e.review } : {}),
          },
        );
      }
    };

    return (next) => (action) => {
      const result = next(action);
      const a = action as { type?: string };
      const type = a?.type;
      /* React to anything that could change the dispatcher's decision:
         - queue/setSnapshot — entries or paused flag changed.
         - queue/releaseClaim — a claimed entry may be `queued` again (#6598).
         - chapters/setActiveStream + clearActiveStream — a stream opened/closed.
         - chapters/setCurrentBookId + hydrateFromBookState — the viewed book
           changed (affects which claims flip rows).
         - analysis/* — a run of a book started or ended (#3436). */
      if (
        type === queueActions.setSnapshot.type ||
        type === queueActions.releaseClaim.type ||
        type === 'chapters/setActiveStream' ||
        type === 'chapters/clearActiveStream' ||
        type === 'chapters/setCurrentBookId' ||
        type === 'chapters/hydrateFromBookState' ||
        /* #3436 -- an analysis ending (or pausing) releases the book's held-back entries. */
        type?.startsWith('analysis/')
      ) {
        /* Defer to a microtask so the runner's setActiveStream / clear lands
           before we re-read the open-stream set. */
        queueMicrotask(() => tick());
      }
      return result;
    };
  };
}
