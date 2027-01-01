/* Generation-stream runner — owns the single SSE handle and its lifecycle.

   Extracted from generation-stream-middleware (plan 102 Should #6) so the
   queue dispatcher can open a CROSS-BOOK stream through the exact same
   lifecycle the same-book reconcile path uses: one handle, one
   `chapters.activeStream` snapshot, one per-run rollup, one idle teardown.

   A single shared instance is created in `src/store/index.ts` and injected
   into BOTH `generation-stream-middleware` (same-book, reconcile-driven
   opens) and `queue-dispatcher-middleware` (cross-book, dispatch-driven
   opens). Because the handle lives here and not in either middleware, the
   "only one SSE at a time" invariant is structural rather than conventional,
   and the per-tick side-effects (snapshot refresh, rollup, completion /
   failure events, idle close) fire for cross-book streams too — the
   generation-stream-middleware still observes every `applyGenerationTick`
   and delegates to `runner.handleTick`, regardless of which middleware
   opened the stream. */

import type { AppDispatch } from './index';
import { api } from '../lib/api';
import { emitLanguageGuard } from '../lib/language-guard-bus';
import {
  buildGenerationStartedEvent,
  buildGenerationRunCompleteEvent,
  buildChapterFailedEvent,
  buildScoringStartedEvent,
  buildScoringCompleteEvent,
} from '../lib/change-log';
import { chaptersActions, previewChapterComplete } from './chapters-slice';
import { changeLogActions } from './change-log-slice';
import { notificationsActions } from './notifications-slice';
import { retryQueueEntry, startQueueEntry } from './queue-thunks';
import { nextQueueSeq, queueActions } from './queue-slice';
import { bookMetaActions } from './book-meta-slice';
import { refreshChapterAfterPendingTake } from './chapter-take-refresh';
import { isNotAChapterFailure, isTakeDetailsPending } from '../lib/take-details-pending';
import type { ActiveStreamSnapshot, ChaptersState } from './chapters-slice';
import { selectHoldsChapterRows, type LoadedBookState } from './loaded-book-slice';
import type { GenerationTick, TtsModelKey } from '../lib/types';
import type { ReviewRequest } from '../lib/types';

/** What the stream should render. Mirrors the old `chapters.pendingRegen`
    shape (`{ chapterIds, force }`) so the same-book reconcile path can pass
    its spec through unchanged; the cross-book dispatch path constructs one
    from the head queue entry. */
export interface StreamSpec {
  chapterIds?: number[];
  force?: boolean;
}

export interface StreamOpenOpts {
  /** Queue entry this stream fulfils. Threaded to the server so per-chapter
      ticks correlate to the right queue row when entries from different
      books interleave. */
  queueEntryId?: string;
  /** The single chapter this stream renders (queue-sole concurrency: one
      queue worker = one chapter). Used to key the handle map so two
      same-book chapters open independent concurrent streams instead of one
      aborting the other. Absent only on the legacy/back-compat open path
      (no specific chapter), which keys by `${bookId}::*`. */
  chapterId?: number;
  /** Loud-fallback gate — set when re-dispatching an entry the user has
      confirmed for Qwen→Kokoro fallback. Threaded to the server so the worker
      renders straight through instead of re-parking the chapter. */
  fallbackConfirmed?: boolean;
  /** Plan 285 — the entry's A/B review intent, forwarded to the server. */
  review?: ReviewRequest;
}

/** Composite handle key — `${bookId}::${chapterId}` (or `${bookId}::*` when
    no chapter is named). The singleton guard now guards the CHAPTER, so two
    chapters of the same book stream concurrently. */
function streamKey(bookId: string, chapterId: number | undefined): string {
  return `${bookId}::${chapterId == null ? '*' : chapterId}`;
}

/** `chapter_failed` error codes that are deterministic per-book config issues
    rather than stochastic infra failures, so they toast immediately instead
    of waiting for the srv-11 streak breaker to trip (see the `chapter_failed`
    handler below for the rationale on each). */
const IMMEDIATE_TOAST_ERROR_CODES = new Set(['voice-not-designed', 'cloned-voice-broken']);

/** Minimal store surface the runner needs. Satisfied by the configured RTK
    store; kept narrow (`chapters`, and the loaded-book pair that says whose rows
    they are) so the runner doesn't import the store's circular `RootState` and
    stays usable from lean test stores. */
export interface StreamRunnerStore {
  dispatch: AppDispatch;
  getState: () => { chapters: ChaptersState; loadedBook?: LoadedBookState };
}

interface OpenHandle {
  cancel: () => void;
  bookId: string;
  /** The composite key this handle is stored under (`${bookId}::${chapterId}`
      or `${bookId}::*`). Carried so close() can clear the right
      activeStreams entry. */
  key: string;
  /** The single chapter this stream renders, when known. Null on the
      back-compat `*` open. */
  chapterId: number | null;
  /** The queue entry this stream fulfils, when opened by the dispatcher.
      Null for the legacy back-compat open. Lets the language guard's
      onRetry call retryQueueEntry without duplicating the dispatcher's
      own open logic. */
  queueEntryId: string | null;
  /** #6598 -- `nextQueueSeq` stamp of this stream's latest request. */
  requestSeq: () => number;
  modelKey: TtsModelKey;
  /** Chapter ids this stream is rendering (the spec's chapterIds). Lets the
      dispatcher answer "is chapter X already being generated?" so two workers
      never claim the same chapter. */
  chapterIds: number[];
  /* Per-run rollup accumulator. Every chapter_complete tick pushes its
     chapterId here; on run end (close) we emit one generation_run_complete
     event with the full list — keeps the activity feed from drowning in
     per-chapter audit rows on long runs. */
  completedChapterIds: number[];
  /** #6420 -- ids the latest `resume_from` named: already on disk and not rendered by this stream,
      so their replayed chapter_complete stays out of the rollup. */
  resumedChapterIds: Set<number>;
  /** #6724 -- the resumed ids whose replayed chapter_complete has not arrived yet. */
  replayPending: Set<number>;
  /** #3436 -- the "generation started" log line is held until the server accepts the stream (its first
      tick), so a 409 `book_busy` or `queue_paused` refusal, which ran nothing, leaves no line. */
  startedPending: boolean;
  /** #5034 -- this stream renders an A/B review entry (the preview chapter), so a
      `take_details_pending` end counts as its review completion. */
  review: boolean;
}

export interface StreamRunner {
  /** Open an SSE for `bookId` with the given spec. No-ops if a stream is
      already open FOR THE SAME CHAPTER (the per-chapter singleton). Under
      queue-sole concurrency the server keys jobs by `${bookId}::${chapterId}`,
      so two chapters of the SAME book open independent concurrent streams —
      they no longer abort each other. Pass `opts.chapterId` so the handle is
      keyed per chapter; absent → the back-compat `${bookId}::*` key. */
  open(bookId: string, modelKey: TtsModelKey, spec: StreamSpec | null, opts?: StreamOpenOpts): void;
  /** Tear down ONE stream by its composite key (`${bookId}::${chapterId}`),
      flushing its run rollup and clearing that stream's snapshot. No-op when
      nothing is open for the key. */
  close(key: string): void;
  /** Tear down every open stream — store teardown / hard reset. */
  closeAll(): void;
  /** Number of streams currently open (the dispatcher's N-slot gate is now
      chapter-level, so this counts chapters). */
  openBookCount(): number;
  /** DISTINCT book ids across all open streams — used by the halt path to
      pause each book once. */
  openBookIds(): string[];
  /** Is a stream open for this specific (book, chapter)? — the per-chapter
      singleton check the dispatcher uses to fill + reconcile per chapter. */
  hasOpenStreamForChapter(bookId: string, chapterId: number): boolean;
  /** Is ANY stream open for this book? — kept for the halt path. */
  hasOpenStreamForBook(bookId: string): boolean;
  /** Is a language guard currently open (or recently opened) for this
      book? The dispatcher's STEP 2 claim loop skips a book while this is
      true, bounding the same-tick refill an unset-language book would
      otherwise drain into `failed` chapter by chapter. */
  hasPendingLanguageGuard(bookId: string): boolean;
  /** Union of chapter ids across all open streams — so the dispatcher never
      claims a chapter that's already rendering. */
  openChapterIds(): number[];
  /** Return + CLEAR the recorded synthesis-failure reason (+ optional fs-19
      errorCode) for a (book, chapter), or null if it didn't fail. The
      dispatcher calls this during reconcile to decide whether the entry is
      marked `failed` (lingers for retry) or done-pruned. One-shot so a later
      success can't read a stale failure. */
  takeChapterFailure(
    bookId: string,
    chapterId: number,
  ): { reason: string; errorCode?: GenerationTick['errorCode'] } | null;
  /** Did this (book, chapter)'s stream just close because the worker PARKED
      it on the loud-fallback gate (`chapter_awaiting_fallback_confirm`), as
      opposed to a real completion or failure? The dispatcher's reconcile
      calls this during STEP 1 instead of reading the queue slice's `status`
      field — that Redux copy is NOT guaranteed to have caught up to
      `awaiting_confirm` yet (nothing dispatches a queue-snapshot update off
      this tick; the frontend only sees the flip via a later thunk's
      response), so checking it here raced the reconcile into treating a park
      as a completion (#1284). One-shot so a later real completion of a
      re-claimed, re-confirmed entry can't misread a stale park flag. */
  takeChapterAwaitingConfirm(bookId: string, chapterId: number): boolean;
}

function snapshotFromChapters(
  streamKey: string,
  bookId: string,
  chapterId: number | null,
  modelKey: TtsModelKey,
  state: ChaptersState,
): ActiveStreamSnapshot {
  /* Counters mirror the active-subset filter used in the Generate view
     (`activeChapters` in src/views/generation.tsx): excluded chapters
     never queue or synthesise, so they must not inflate `total` or
     stall the cross-book top-bar pill's done/total readout. */
  const active = state.chapters.filter((c) => !c.excluded);
  return {
    streamKey,
    bookId,
    chapterId,
    modelKey,
    done: active.filter((c) => c.state === 'done').length,
    total: active.length,
    inProgress: active.filter((c) => c.state === 'in_progress').length,
    lastTickAt: state.lastTickAt,
    halted: state.lastError != null,
  };
}

export function createStreamRunner(store: StreamRunnerStore): StreamRunner {
  /* Queue-sole concurrency — one handle per CHAPTER, keyed
     `${bookId}::${chapterId}`. The server keys jobs by the same composite, so
     two chapters of the same book stream concurrently without aborting each
     other; the dispatcher's N-slot gate counts chapters. */
  const handles = new Map<string, OpenHandle>();
  /* Per-chapter synthesis failures, keyed `${bookId}::${chapterId}`, recorded
     on a `chapter_failed` tick and read+cleared by the dispatcher during
     reconcile (`takeChapterFailure`) so the queue entry is marked `failed`
     (lingers for retry) instead of done-pruned. Outlives the stream close that
     `idle` triggers — close() removes the handle, not this map. */
  const chapterFailures = new Map<string, { reason: string; errorCode?: GenerationTick['errorCode'] }>();
  /* Per-chapter loud-fallback-gate parks, keyed `${bookId}::${chapterId}`,
     recorded on a `chapter_awaiting_fallback_confirm` tick and read+cleared
     by the dispatcher (`takeChapterAwaitingConfirm`) during the reconcile
     that follows the park's synchronous `close(key)` — see that method's
     doc comment for why this can't be read off the queue slice instead. */
  const chapterAwaitingConfirm = new Set<string>();
  /* Per-book language-guard suppression, TTL-bounded. Maps bookId → the
     timestamp its guard was opened. N concurrent workers of the same
     book hitting language-unset emit the guard exactly once while an
     entry is fresh here. The TTL (not a plain Set cleared only by
     onRetry/onDismiss) exists because use-language-guard.tsx has a
     single app-wide modal slot: a second emitLanguageGuard call from ANY
     of the nine guard-emitting call sites while one is pending silently
     overwrites it, dropping this book's callbacks with no signal. An
     unbounded Set would then leave hasPendingLanguageGuard true forever,
     permanently excluding the book from dispatcher STEP 2 claims
     (see queue-dispatcher-middleware.ts). The TTL bounds that exposure. */
  const LANGUAGE_GUARD_TTL_MS = 2 * 60 * 1000;
  const languageGuardPending = new Map<string, number>();

  const isLanguageGuardPending = (bookId: string): boolean => {
    const addedAt = languageGuardPending.get(bookId);
    if (addedAt == null) return false;
    if (Date.now() - addedAt > LANGUAGE_GUARD_TTL_MS) {
      languageGuardPending.delete(bookId);
      return false;
    }
    return true;
  };
  const dispatch = store.dispatch;

  const close = (key: string): void => {
    const handle = handles.get(key);
    if (!handle) return;
    /* Flush the per-run rollup before tearing down. Empty runs (pause before
       any chapter finished, queue drained immediately) write nothing. A run closed
       before its first tick (a pause while the POST is in flight) has no
       generation_started anchor either: that line waits for the first tick. */
    if (handle.completedChapterIds.length > 0) {
      dispatch(
        changeLogActions.appendLogEvent(
          buildGenerationRunCompleteEvent({ chapterIds: handle.completedChapterIds }),
        ),
      );
    }
    handle.cancel();
    handles.delete(key);
    /* Per-stream snapshot key — each chapter stream owns its own
       activeStreams entry, so clearing one leaves a sibling chapter's pill
       alive. */
    dispatch(chaptersActions.clearActiveStream(key));
  };

  const closeAll = (): void => {
    for (const key of [...handles.keys()]) close(key);
  };

  const open = (
    bookId: string,
    modelKey: TtsModelKey,
    spec: StreamSpec | null,
    opts: StreamOpenOpts = {},
  ): void => {
    const key = streamKey(bookId, opts.chapterId);
    /* Per-chapter singleton — never stack a second stream for the SAME
       chapter (the server would abort its prior run). Sibling chapters of the
       same book, and different books, open concurrently. */
    if (handles.has(key)) return;

    const after = store.getState();

    /* Emit a system-level "generation started" event so the activity feed has
       a beat for the user's Regenerate click (or Resume). The chapterIds
       reflect either the regen spec or the broader queued/in-progress set
       the server will resume against. For a cross-book open the slice holds a
       DIFFERENT book's rows, so fall back only when the spec is empty AND the
       slice is on this book. */
    const sliceOnThisBook = selectHoldsChapterRows(after, bookId);
    const ids =
      spec?.chapterIds && spec.chapterIds.length > 0
        ? spec.chapterIds
        : sliceOnThisBook
          ? after.chapters.chapters
              .filter((c) => c.state === 'in_progress' || c.state === 'queued')
              .map((c) => c.id)
          : [];
    const chapterId = opts.chapterId ?? null;

    /* Seed this stream's snapshot, keyed by the composite stream key so two
       same-book chapters get independent entries. Same-book: derive from the
       slice's rows (it IS this book's data right now). Cross-book: the slice
       holds the wrong book, so seed a minimal placeholder; the first tick's
       run* aggregates refresh it via updateActiveStreamProgress. */
    const seed: ActiveStreamSnapshot = sliceOnThisBook
      ? snapshotFromChapters(key, bookId, chapterId, modelKey, after.chapters)
      : {
          streamKey: key,
          bookId,
          chapterId,
          modelKey,
          done: 0,
          total: spec?.chapterIds?.length ?? 1,
          inProgress: 1,
          lastTickAt: null,
          halted: false,
        };
    dispatch(chaptersActions.setActiveStream(seed));

    let requestSeq = 0;
    const cancel = api.streamGeneration({
      onRequest: () => {
        requestSeq = nextQueueSeq();
      },
      bookId,
      modelKey,
      chapterIds: spec?.chapterIds,
      force: spec?.force,
      ...(opts.queueEntryId ? { queueEntryId: opts.queueEntryId } : {}),
      ...(opts.fallbackConfirmed ? { fallbackConfirmed: true } : {}),
      ...(opts.review ? { review: opts.review } : {}),
      /* The mock implementation reads live chapter state via this callback;
         the real fetch-based stream ignores it. Either way we close over the
         store, not over any view's props, so generation continues after the
         Generate view unmounts. */
      getChapters: () => store.getState().chapters.chapters,
      holdsBook: () => selectHoldsChapterRows(store.getState(), bookId),
      /* Each stream binds its own composite key so a tick is always
         attributable to the right (book, chapter) even with several streams
         running. */
      onTick: (ev: GenerationTick) => onStreamTick(key, ev),
    });
    handles.set(key, {
      cancel,
      bookId,
      key,
      chapterId,
      modelKey,
      chapterIds: ids,
      completedChapterIds: [],
      resumedChapterIds: new Set(),
      replayPending: new Set(),
      startedPending: true,
      review: opts.review != null,
      queueEntryId: opts.queueEntryId ?? null,
      requestSeq: () => requestSeq,
    });
  };

  /* Per-stream tick entry point. Keyed by the composite stream key. Row
     mutation (applyGenerationTick) only fires for the VIEWED book — a
     foreign-book tick would corrupt the viewed book's rows (chapter ids
     collide across books). Side-effects + snapshot refresh run for every
     stream via handleTickFor. */
  const onStreamTick = (key: string, ev: GenerationTick | undefined): void => {
    if (!ev) return;
    const handle = handles.get(key);
    if (!handle) return;
    if (handle.startedPending) {
      handle.startedPending = false;
      /* #3436, #6598 -- a start that was refused or got no answer: no "started" line, and no "failed" one either. */
      if (!(ev.type === 'chapter_failed' && isNotAChapterFailure(ev.errorCode))) {
        dispatch(changeLogActions.appendLogEvent(buildGenerationStartedEvent({ chapterIds: handle.chapterIds })));
      }
      /* #6598 -- not at the claim: a `/start` that is overtaken by a refusal has no render to report. */
      if (handle.queueEntryId && ev.type !== 'chapter_failed') {
        Promise.resolve(dispatch(startQueueEntry(handle.queueEntryId))).catch(() => {
          /* Status label only — the stream still runs. */
        });
      }
    }
    if (selectHoldsChapterRows(store.getState(), handle.bookId)) {
      /* #6724 -- the first chapter_complete for a resumed id is its replay. A row
         not yet done finished unheard, so it is not marked and is read again. */
      const replayed =
        ev.type === 'chapter_complete' &&
        ev.chapterId != null &&
        handle.replayPending.delete(ev.chapterId) &&
        store.getState().chapters.chapters.find((c) => c.id === ev.chapterId)?.state === 'done';
      dispatch(chaptersActions.applyGenerationTick(replayed ? { ...ev, replayed } : ev));
    } else if (
      ev.type === 'chapter_complete' ||
      (ev.type === 'chapter_failed' && isTakeDetailsPending(ev))
    ) {
      /* #5609 — a read of this book under way may predate the render, and this
         tick cannot be applied: mark it, so the loader reads again. */
      dispatch(bookMetaActions.markNeedsFullRead({ bookId: handle.bookId }));
    }
    handleTickFor(key, ev);
  };

  const handleTickFor = (key: string, ev: GenerationTick): void => {
    const handle = handles.get(key);
    if (!handle) return;
    const bookId = handle.bookId;
    const after = store.getState();
    const sliceMatchesHandle = selectHoldsChapterRows(after, bookId);
    if (sliceMatchesHandle) {
      /* Slice has this book's rows — derive counters from rows so we
         pick up any user-side mutations (excluded toggles etc.). */
      dispatch(
        chaptersActions.setActiveStream(
          snapshotFromChapters(key, bookId, handle.chapterId, handle.modelKey, after.chapters),
        ),
      );
    } else if (ev.type !== 'idle') {
      /* Cross-book path. The slice is on a different book so the per-chapter
         tick was not applied; pull counters straight from the tick payload's
         run aggregates so the pill keeps moving and the stall check stays
         fresh. Older servers don't emit the run* fields — `updateActiveStream
         Progress` still bumps lastTickAt so the pill doesn't go spuriously
         stalled. */
      const evRecord = ev as unknown as Record<string, unknown>;
      const runDone = typeof evRecord.runDone === 'number' ? evRecord.runDone : undefined;
      const runTotal = typeof evRecord.runTotal === 'number' ? evRecord.runTotal : undefined;
      const runInProgress =
        typeof evRecord.runInProgress === 'number' ? evRecord.runInProgress : undefined;
      dispatch(
        chaptersActions.updateActiveStreamProgress({
          streamKey: key,
          done: runDone,
          total: runTotal,
          inProgress: runInProgress,
        }),
      );
    }
    if (ev.type === 'resume_from') {
      handle.resumedChapterIds = new Set(ev.resumeFromCompletedChapterIds);
      handle.replayPending = new Set(ev.resumeFromCompletedChapterIds);
    } else if (ev.type === 'chapter_complete' && ev.chapterId != null) {
      if (sliceMatchesHandle && !handle.resumedChapterIds.has(ev.chapterId)) {
        /* Accumulate — do NOT dispatch a per-chapter event. The rollup goes
           out once on close (run drain / pause). De-dupe so a retry tick or
           re-emitted SSE message doesn't double-count. */
        if (!handle.completedChapterIds.includes(ev.chapterId)) {
          handle.completedChapterIds.push(ev.chapterId);
        }
      }
      /* Plan 286 (OD12) — a chapter actually rendered with review is
         stamped `reviewChapter: true` on its own live chapter_complete
         (never a replay). Dispatch for ANY book — the generation-stream
         middleware's previewChapterComplete handling decides what to do
         with it (open the entry, build a stub, or just toast); no refetch
         fires here. */
      if (ev.reviewChapter === true) {
        /* #5396 -- a recorded completion names its own A/B entry (`revisionId`); carry it so the preview
           knows which entry is its own. */
        dispatch(previewChapterComplete({ bookId, chapterId: ev.chapterId, reviewOutcome: ev.reviewOutcome, ...(ev.reviewOutcome === 'recorded' && ev.revisionId ? { owedEntryId: ev.revisionId } : {}) }));
      }
    } else if (ev.type === 'chapter_failed' && ev.chapterId != null && isTakeDetailsPending(ev)) {
      /* #5034 -- the new take is live and only its details are still owed: not a failure. No
         failure is recorded, so the dispatcher completes the entry as done and the streak breaker
         never sees it. */
      dispatch(
        notificationsActions.pushToast({
          kind: 'info',
          message: ev.errorReason ?? 'The new take was saved; its details are still pending.',
          dedupeKey: `take-details-pending:${bookId}:${ev.chapterId}`,
        }),
      );
      if (sliceMatchesHandle && !handle.completedChapterIds.includes(ev.chapterId)) {
        handle.completedChapterIds.push(ev.chapterId);
      }
      void dispatch(refreshChapterAfterPendingTake(bookId, ev.chapterId));
      /* The preview chapter's new take is live and replay records its A/B entry once the stamp lands,
         so treat it as complete rather than letting the dispatcher read "no review render" and
         cancel the preview. No `reviewOutcome`: openPreview refetches and opens the entry if replay
         recorded it. `detailsPending` tells it an empty refetch is expected (the record step failed
         and the one replay is best-effort), so it keeps the preview rather than dropping it (OD29);
         `owedEntryId` (the frame's `revisionId`) is the entry it waits for, and the only one it opens.
         A frame that says `reviewOutcome: 'none'` owes no entry (a first render: nothing became
         previous), so it ends like any 'none' completion and opens the stub (no entry of its own for
         a stub's Reject to collide with). */
      if (handle.review) {
        const owesNone = ev.reviewOutcome === 'none' && !ev.revisionId;
        dispatch(
          previewChapterComplete(
            owesNone
              ? { bookId, chapterId: ev.chapterId, reviewOutcome: 'none' }
              : {
                  bookId,
                  chapterId: ev.chapterId,
                  reviewOutcome: undefined,
                  detailsPending: true,
                  ...(ev.revisionId ? { owedEntryId: ev.revisionId } : {}),
                },
          ),
        );
      }
    } else if (ev.type === 'chapter_failed' && ev.chapterId != null) {
      /* Record the failure UNCONDITIONALLY (not gated on sliceMatchesHandle) —
         a cross-book chapter's queue entry must still be marked `failed` even
         though its rows aren't in the viewed slice. The dispatcher reads this
         on the reconcile that follows the `idle` close. */
      chapterFailures.set(streamKey(bookId, ev.chapterId), {
        reason: ev.errorReason ?? 'Synthesis failed.',
        errorCode: ev.errorCode,
      });
      /* #3436, #6598 -- a refusal or a lost connection has no "Chapter N failed" line (the
         dispatcher requeues the entry, so it would repeat on every new claim). */
      if (sliceMatchesHandle && !isNotAChapterFailure(ev.errorCode)) {
        const ch = after.chapters.chapters.find((c) => c.id === ev.chapterId);
        if (ch) {
          dispatch(
            changeLogActions.appendLogEvent(
              buildChapterFailedEvent({
                chapter: ch,
                errorReason: ev.errorReason ?? ch.errorReason ?? 'Synthesis failed.',
              }),
            ),
          );
        }
      }
      /* voice-not-designed and cloned-voice-broken are both deterministic
         per-book cast-config issues, not stochastic infra failures — the old
         #1263 fail-fast that produced voice-not-designed always toasted
         immediately rather than waiting for the srv-11 streak breaker to
         trip, so restore that same visibility here. That fail-fast was
         removed from generation.ts by #3059 as provably unreachable — no
         server path currently emits voice-not-designed today — but this
         handling (and the taxonomy plumbing behind it) is kept deliberately
         rather than deleted, since #3059's own review named a live scenario
         where the fail-fast gets restored (see
         server/src/tts/engine-language-coverage.guard.test.ts's header).
         cloned-voice-broken (fs-38 Wave 3b2 T8) joins it for the same reason:
         a cloned voice can't silently render as someone else, so the user
         must see it right away rather than after 3 streak-breaker failures.
         Deduped per chapter so a reconnect replay can't stack duplicates. */
      if (IMMEDIATE_TOAST_ERROR_CODES.has(ev.errorCode ?? '')) {
        dispatch(
          notificationsActions.pushToast({
            kind: 'error',
            // M5 (review) — this fallback now backstops both voice-not-designed
            // AND cloned-voice-broken, so it stays engine/reason-neutral rather
            // than naming "designed Qwen voice" specifically.
            message: `Chapter ${ev.chapterId} failed — ${ev.errorReason ?? 'a cast voice is unavailable for a speaking character.'}`,
            dedupeKey: `${ev.errorCode}:${bookId}:${ev.chapterId}`,
          }),
        );
      }
      /* #6420 -- the server pauses the queue for a storm; mark it now, so a sibling chapter
         closing before the next snapshot claims nothing. If its pause write failed it has not
         paused, and the next snapshot undoes the mark. */
      if (ev.errorCode === 'recycle-storm' && handle.queueEntryId) {
        dispatch(queueActions.markPaused());
      }
      /* #6598 -- the server refused because the queue is paused. Mark it before the stream closes,
         or the dispatcher claims the next chapter at once and is refused for every queued one. */
      if (ev.errorCode === 'queue-paused') {
        dispatch(queueActions.markPaused(handle.requestSeq()));
      }
      /* #6420 -- recycle-storm and vram-spill need the user to act, so they toast
         with the "What to do:" line and help link, in any book. */
      if (ev.errorCode === 'recycle-storm' || ev.errorCode === 'vram-spill') {
        dispatch(
          notificationsActions.pushToast({
            kind: 'error',
            message: `Chapter ${ev.chapterId} failed — ${ev.errorReason ?? 'Synthesis failed.'}`,
            dedupeKey: `${ev.errorCode}:${bookId}:${ev.chapterId}`,
            ...(ev.remediation
              ? { remediation: { text: ev.remediation, errorCode: ev.errorCode } }
              : {}),
          }),
        );
      }
      /* Language-unset is deterministic and book-wide: N concurrent workers
         of the same book can each hit it independently, so route through a
         per-book, TTL-bounded suppression map rather than opening the guard
         once per failing stream. */
      if (ev.errorCode === 'language-unset' && !isLanguageGuardPending(bookId)) {
        const fallbackToast = (): void => {
          dispatch(
            notificationsActions.pushToast({
              kind: 'error',
              message: ev.errorReason ?? "This book's language has not been set.",
              dedupeKey: `language-unset:${bookId}:${ev.chapterId}`,
            }),
          );
        };
        const accepted = emitLanguageGuard({
          selector: { bookId },
          shape: 'sse',
          sseSource: 'generation',
          onRetry: () => {
            languageGuardPending.delete(bookId);
            dispatch(chaptersActions.clearLastError());
            if (handle.queueEntryId) {
              /* Best-effort — the next queue snapshot reconciles. Promise.resolve
                 keeps .catch valid whether dispatch returns the thunk's promise
                 (real path) or a plain action object (tests mock the thunk). */
              Promise.resolve(dispatch(retryQueueEntry(handle.queueEntryId))).catch(() => {
                /* Best-effort — the next queue snapshot reconciles. */
              });
            }
          },
          onDismiss: () => {
            languageGuardPending.delete(bookId);
            fallbackToast();
          },
        });
        /* Arm the suppression bound regardless of whether the guard actually
           opened a modal. emitLanguageGuard returns false both when no
           handler is mounted and when the selector resolves to no library
           book (e.g. a library fetch failed at mount and the library slice
           is stuck empty) — in both cases the failure is just as
           deterministic and book-wide as the accepted case, so without an
           entry here every subsequent chapter of the SAME book re-attempts
           emitLanguageGuard, and the streak breaker is separately exempted
           for language-unset (see queue-dispatcher-middleware.ts:164), so
           nothing else bounds the drain. The TTL still expires this entry
           on its own; the accepted path's onRetry/onDismiss just clear it
           sooner. */
        languageGuardPending.set(bookId, Date.now());
        if (!accepted) {
          fallbackToast();
        }
      }
    } else if (ev.type === 'chapter_failed' && ev.chapterId == null) {
      /* Stream-level halt (setup / sidecar / cast issue — chapter id absent). The stream is one
         chapter's, so record it against that chapter, or the dispatcher completes the entry as
         done and the chapter is dropped unrendered (#6919). Any book: say why. */
      if (handle.chapterId != null) {
        chapterFailures.set(streamKey(bookId, handle.chapterId), {
          reason: ev.errorReason ?? 'Generation halted.',
          errorCode: ev.errorCode,
        });
      }
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: ev.errorReason ?? 'Generation halted.',
          dedupeKey: 'generation-stream',
        }),
      );
    } else if (ev.type === 'queue_paused') {
      /* #6420 -- the queue pause is workspace-wide, so any book. Mark it in the store before the
         `idle` that follows, or the dispatcher claims the next chapter first. */
      dispatch(queueActions.markPaused());
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message:
            'Queue paused — the voice engine kept restarting while rendering a chapter. Restart the voice engine, then resume the queue.',
          dedupeKey: 'queue-paused-by-server',
        }),
      );
    } else if (ev.type === 'warning' && ev.message) {
      /* Non-fatal run-setup advisory (e.g. a Qwen→Kokoro engine downgrade, or
         dual-model-off with a mixed cast). The run still proceeds, but the user
         MUST see it — a silent Qwen→Kokoro fallback renders a whole book in the
         wrong voices unnoticed. Dedupe by code so a re-emit (or per-chapter
         stream) doesn't stack identical toasts. */
      dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message: ev.message,
          dedupeKey: `generation-warning:${ev.code ?? ev.message}`,
        }),
      );
    } else if (ev.type === 'chapter_awaiting_fallback_confirm' && ev.chapterId != null) {
      /* Loud-fallback gate — the worker PARKED this chapter because one or more
         Qwen characters have no designed voice and would render in Kokoro. The
         chapter is held (queue entry → awaiting_confirm); the user confirms or
         skips it from the queue modal. Record the park so the dispatcher's
         reconcile (woken by this tick's own `close(key)` below, not a
         subsequent `idle` tick) knows this stream close was a park, not a
         completion — see takeChapterAwaitingConfirm. */
      chapterAwaitingConfirm.add(streamKey(bookId, ev.chapterId));
      /* Close the stream immediately on park — the server is done with this
         chapter until the user confirms or skips. Leaving the handle in
         `handles` until the server's `idle` tick arrives creates a window
         where `hasOpenStreamForChapter` returns true for a parked chapter,
         blocking the dispatcher's STEP 2 from re-claiming it after confirm.
         A subsequent `idle` tick (if it arrives) is a no-op: close() early-
         returns on a missing handle. (#3029) */
      close(key);
      /* Surface a warn toast naming the chapter + characters so the run doesn't
         look silently stalled. Deduped per entry so a reconnect replay can't
         stack duplicates. */
      const names = (ev.fallbackCharacters ?? [])
        .map((c) => c.name ?? c.id)
        .filter(Boolean)
        .join(', ');
      dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message: `Chapter ${ev.chapterId} paused — no designed Qwen voice for ${
            names || 'some characters'
          }. Confirm or skip it in the generation queue.`,
          dedupeKey: `fallback-confirm:${ev.queueEntryId ?? ev.chapterId}`,
        }),
      );
    } else if (ev.type === 'scoring_started') {
      dispatch(chaptersActions.setScoringProgress({ bookId, charactersChecked: 0, charactersOnRoster: ev.charactersOnRoster ?? 0 }));
      dispatch(
        notificationsActions.pushToast({
          kind: 'info',
          message: `Checking character voices in the background — ${ev.charactersOnRoster ?? 0} to verify.`,
          dedupeKey: `voice-match-scoring:${bookId}`,
        }),
      );
      if (sliceMatchesHandle) {
        dispatch(changeLogActions.appendLogEvent(buildScoringStartedEvent({ charactersOnRoster: ev.charactersOnRoster ?? 0 })));
      }
    } else if (ev.type === 'scoring_progress') {
      dispatch(chaptersActions.setScoringProgress({ bookId, charactersChecked: ev.charactersChecked ?? 0, charactersOnRoster: ev.charactersOnRoster ?? 0 }));
    } else if (ev.type === 'scoring_complete') {
      dispatch(chaptersActions.clearScoringProgress(bookId));
      if (sliceMatchesHandle) {
        dispatch(changeLogActions.appendLogEvent(buildScoringCompleteEvent({ mismatchCount: ev.mismatchCount ?? 0 })));
      }
    } else if (ev.type === 'idle') {
      /* Server's idle tick is the unambiguous "no more work" signal for this
         chapter's stream — tear it down by its composite key, leaving sibling
         chapter streams (same book or other books) alive. */
      close(key);
    }
  };

  return {
    open,
    close,
    closeAll,
    /* Counts STREAMS (one per chapter now) — the dispatcher's N-slot gate is
       chapter-level. */
    openBookCount: () => handles.size,
    /* DISTINCT books across open streams — the halt path pauses each book
       once even when several of its chapters are streaming. */
    openBookIds: () => [...new Set([...handles.values()].map((h) => h.bookId))],
    hasOpenStreamForChapter: (bookId, chapterId) => handles.has(streamKey(bookId, chapterId)),
    hasOpenStreamForBook: (bookId) => [...handles.values()].some((h) => h.bookId === bookId),
    hasPendingLanguageGuard: (bookId) => isLanguageGuardPending(bookId),
    openChapterIds: () => [...handles.values()].flatMap((h) => h.chapterIds),
    takeChapterFailure: (bookId, chapterId) => {
      const key = streamKey(bookId, chapterId);
      const failure = chapterFailures.get(key);
      if (failure === undefined) return null;
      chapterFailures.delete(key);
      return failure;
    },
    takeChapterAwaitingConfirm: (bookId, chapterId) => {
      const key = streamKey(bookId, chapterId);
      if (!chapterAwaitingConfirm.has(key)) return false;
      chapterAwaitingConfirm.delete(key);
      return true;
    },
  };
}
