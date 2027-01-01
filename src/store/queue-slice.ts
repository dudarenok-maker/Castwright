/* Plan 102 — workspace-level chapter-generation queue slice.
 *
 * Mirrors `<workspace>/.queue.json` (server-side persistence at
 * server/src/workspace/queue-io.ts). Reducers are pure derivations of the
 * server file shape; mutations route through `queue-thunks.ts` which POSTs
 * to /api/queue/* then dispatches the resulting snapshot back.
 *
 * The slice is the source of truth for what the queue modal renders. The
 * generation-stream-middleware reads from it to decide what to dispatch
 * next (Wave 4 — the dispatcher rewrite that consumes this slice landed
 * separately so Wave 2b stays focused on the foundation + reconnect). */

import { createSelector, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { components } from '../lib/api-types';
import type { ChaptersState } from './chapters-slice';
import { selectChapterRowsBookId } from './loaded-book-slice';

/* Plan 108 Wave 3 — the TTS engines a chapter requires, stamped server-side at
   enqueue time. The QueueEntry contract lives on the SERVER queue shape only
   (NOT in openapi.yaml), but the engine union it uses is the same one
   openapi.yaml already pins via BaseVoice.engine — so this re-exports the single
   declaration in ../lib/types rather than keeping a third hand-written copy in
   lockstep by hand. */
import type { TtsEngine } from '../lib/types';
export type { TtsEngine };

/* Generated base shape (openapi) widened with the additive Wave-3 fields.
   Absent on a legacy entry / when the server couldn't resolve them.
   `parkedAt` no longer needs widening here — N3 (pass-2 review on #3143)
   added it to openapi.yaml's QueueEntry, so it now arrives via
   `components['schemas']['QueueEntry']` directly. */
export type QueueEntry = components['schemas']['QueueEntry'] & {
  requiredEngines?: TtsEngine[];
  multiTts?: boolean;
};
export type QueueScope = QueueEntry['scope'];
export type QueueStatus = QueueEntry['status'];

export interface QueueState {
  entries: QueueEntry[];
  /** Queue-global pause flag — flipped via POST /api/queue/pause. When true
      the dispatcher waits at the next chapter boundary; the in-flight entry
      runs to completion before the drain stops.

      DEFAULT IS false → the queue AUTO-DRAINS. There is no "start" gate: when
      `paused === false` and there is queued work, the dispatcher
      (`queue-dispatcher-middleware`) begins the head entry as soon as a
      snapshot loads — on any view, on app boot, without an explicit Resume.
      `Pause` is the only opt-out; `Resume` un-pauses, it does not "start" an
      idle queue. Since plan 102 Should #5 this flag is also the open-side gate
      the generation-stream middleware reads (it replaced the removed
      `chapters.paused`), so a paused queue suppresses cold-boot auto-resume
      too. Contract documented in docs/features/archive/102-global-queue-modal.md
      (invariant 8). */
  paused: boolean;
  /** Sidecar-recycling gate — true when the server's active sidecar supervisor
      has no live child (the process is dead/respawning). The dispatcher holds
      NEW claims while this is true; in-flight streams run to completion via
      the server's readiness gate. Avoids wasting worker slots into a dying
      sidecar. Sourced from GET /api/queue `recycling` field; defaults false. */
  recycling: boolean;
  /** First-load gate — true after the initial GET /api/queue completes. The
      modal renders empty-state UI vs spinner based on this. */
  loaded: boolean;
  /** `nextQueueSeq` stamp of the newest `markPaused`; a snapshot requested before it
      cannot clear the pause. */
  pauseMarkSeq?: number;
  /** `nextQueueSeq` stamp of the newest request whose snapshot is shown. */
  snapshotSeq?: number;
  /** Ids of the entries this page has claimed and the server still has as `queued`: it marks an
      entry only when it accepts the render (#6598). They are shown `in_progress`. */
  claimed?: string[];
}

/* #6420 -- one counter ordering queue requests against pause marks. */
let queueSeq = 0;
export const nextQueueSeq = (): number => ++queueSeq;

const initialState: QueueState = {
  entries: [],
  paused: false,
  recycling: false,
  loaded: false,
};

export const queueSlice = createSlice({
  name: 'queue',
  initialState,
  reducers: {
    /** Replace the whole snapshot — called by every queue-thunk after a
        successful round-trip. The server is authoritative; the slice is a
        mirror. */
    setSnapshot: (
      s,
      a: PayloadAction<{
        entries: QueueEntry[];
        paused: boolean;
        recycling?: boolean;
        /** When the request left (`nextQueueSeq`); absent = current. */
        requestSeq?: number;
      }>,
    ) => {
      s.claimed = s.claimed?.filter((id) =>
        a.payload.entries.some((e) => e.id === id && e.status === 'queued'),
      );
      s.entries = a.payload.entries.map((e) =>
        s.claimed?.includes(e.id) ? { ...e, status: 'in_progress' } : e,
      );
      /* #6420 -- a response to a request sent before the pause mark may predate the pause. */
      const stale = (a.payload.requestSeq ?? Infinity) < (s.pauseMarkSeq ?? 0);
      s.paused = stale ? s.paused || a.payload.paused : a.payload.paused;
      s.recycling = a.payload.recycling ?? false;
      s.loaded = true;
      if (a.payload.requestSeq != null)
        s.snapshotSeq = Math.max(s.snapshotSeq ?? 0, a.payload.requestSeq);
    },
    /** The server paused for a storm (`queue_paused`, or the storm's `chapter_failed`), or refused a
        render as paused (#6598); the next snapshot confirms it, or undoes the mark if the queue is
        running (a failed pause write, or a resume since). A refusal passes the stamp of its request:
        it says nothing about a Resume sent while it was on its way. */
    markPaused: {
      reducer: (s, a: PayloadAction<number>) => {
        s.paused = true;
        s.pauseMarkSeq = Math.max(s.pauseMarkSeq ?? 0, a.payload);
      },
      prepare: (requestSeq?: number) => ({ payload: requestSeq ?? nextQueueSeq() }),
    },
    /** This page claimed the entry: show it in flight until `releaseClaim`. */
    markClaimed: (s, a: PayloadAction<string>) => {
      s.claimed = [...(s.claimed ?? []), a.payload];
      const entry = s.entries.find((e) => e.id === a.payload);
      if (entry) entry.status = 'in_progress';
    },
    /** The claim is over: show the entry as the server has it. */
    releaseClaim: (s, a: PayloadAction<string>) => {
      const entry = s.entries.find((e) => e.id === a.payload);
      if (entry && s.claimed?.includes(a.payload)) entry.status = 'queued';
      s.claimed = s.claimed?.filter((id) => id !== a.payload);
    },
    /** The claim is over because the server parked the entry: the next snapshot shows it. */
    forgetClaim: (s, a: PayloadAction<string>) => {
      s.claimed = s.claimed?.filter((id) => id !== a.payload);
    },
    /** Mark the queue as not-yet-loaded — used when the slice is reset
        (e.g. workspace switch in future multi-workspace mode). */
    reset: () => initialState,
  },
});

export const queueActions = queueSlice.actions;

/* --- Selectors ------------------------------------------------- */

interface RootSliceShape {
  queue: QueueState;
}

export const selectQueueEntries = (s: RootSliceShape): QueueEntry[] => s.queue.entries;
export const selectQueuePaused = (s: RootSliceShape): boolean => s.queue.paused;
export const selectQueueRecycling = (s: RootSliceShape): boolean => s.queue.recycling;
export const selectQueueLoaded = (s: RootSliceShape): boolean => s.queue.loaded;
export const selectQueueCount = (s: RootSliceShape): number => s.queue.entries.length;

/** Find an entry by id — used by the modal's per-row reorder/cancel buttons. */
export const selectQueueEntryById =
  (id: string) =>
  (s: RootSliceShape): QueueEntry | undefined =>
    s.queue.entries.find((e) => e.id === id);

/** Entries grouped by bookId, preserving cross-book order. Memoised on the
    entries reference (mirrors `selectInFlightEntryIds` below) — an unmemoized
    version allocates a fresh array + per-book arrays on every call, which
    react-redux's dev-mode stability check flags as "returned a different
    result when called with the same parameters" and forces the modal to
    re-render on every store dispatch, not just queue-relevant ones (#1285). */
export const selectQueueByBook = createSelector(
  [selectQueueEntries],
  (entries): { bookId: string; entries: QueueEntry[] }[] => {
    const grouped: Record<string, QueueEntry[]> = {};
    const order: string[] = [];
    for (const entry of entries) {
      if (!grouped[entry.bookId]) {
        grouped[entry.bookId] = [];
        order.push(entry.bookId);
      }
      grouped[entry.bookId].push(entry);
    }
    return order.map((bookId) => ({ bookId, entries: grouped[bookId] }));
  },
);

/** The FIRST in-flight entry (status === 'in_progress'), or null. Kept for the
    reorder/drag path which still pins one entry; under queue-sole concurrency
    MULTIPLE entries can be in_progress at once, so the modal's per-row "In
    flight" label reads `selectInFlightEntryIds` instead. */
export const selectInFlightEntry = (s: RootSliceShape): QueueEntry | null =>
  s.queue.entries.find((e) => e.status === 'in_progress') ?? null;

/** The set of ALL in-flight entry ids (status === 'in_progress'). Under
    queue-sole concurrency the dispatcher runs one chapter per worker, so up to
    N entries are in flight simultaneously — the modal renders EVERY one as "In
    flight" rather than assuming a single in-flight row. Memoised on the entries
    reference so the modal's useSelector gets a stable Set across unrelated
    re-renders (a fresh Set each call would re-render on every store tick). */
export const selectInFlightEntryIds = createSelector(
  [selectQueueEntries],
  (entries): Set<string> =>
    new Set(entries.filter((e) => e.status === 'in_progress').map((e) => e.id)),
);

/* --- Active-generation overlay (read-side honesty) ------------------------
   The workspace queue (`.queue.json`) is populated only by explicit
   regenerate / "Add to queue" actions. The PRIMARY generation path — first
   generation after analysis, and resume-on-reopen — opens its SSE through the
   generation-stream-middleware `reconcile` (`hasWork(chapters)`), which never
   writes a queue entry. That left the queue modal + the queue chip (layers icon + count) reporting
   "Empty"/0 while a book was visibly generating (line counts incrementing).

   These two selectors let the modal / chip reflect that live run by reading the
   `chapters.activeStream` snapshot the runner publishes. They read `chapters`
   via an OPTIONAL field so lean stores that omit the slice (e.g. the queue-modal
   unit test store) stay valid — mirrors the defensive `queue?` read in
   generation-stream-middleware. */

interface ActiveGenerationRootShape {
  queue: QueueState;
  chapters?: ChaptersState;
  /* Optional for the same lean stores; without it no rows are listed. */
  loadedBook?: { loadedBookId: string | null };
}

export interface ActiveGenerationChapterRow {
  id: number;
  state: 'in_progress' | 'queued';
}

export interface ActiveGenerationView {
  bookId: string;
  done: number;
  total: number;
  inProgress: number;
  /** Per-chapter rows when the streaming book is the one currently loaded in
      the chapters slice. `null` for a cross-book stream — the slice then holds
      a DIFFERENT book's rows, so only the summary counts are trustworthy. */
  chapters: ActiveGenerationChapterRow[] | null;
}

/** A view of the in-flight generation run when the workspace queue has no
    real entries to show. Returns `null` when there ARE real entries (the real
    queue always wins) or when no stream is live. Same-book streams carry the
    per-chapter rows; cross-book streams carry only the done/total summary.

    Memoised via createSelector (#1308) — an unmemoized version rebuilds the
    `rows` array and the returned object literal on every call even when
    nothing changed, which react-redux's dev-mode stability check flags as
    "returned a different result when called with the same parameters" and
    forces the queue modal to re-render on every store dispatch, not just
    generation-relevant ones (the same defect class as #1284/#1285). */
export const selectActiveGenerationView = createSelector(
  [
    (s: ActiveGenerationRootShape) => s.queue.entries,
    (s: ActiveGenerationRootShape) => s.chapters?.activeStreams,
    selectChapterRowsBookId,
    (s: ActiveGenerationRootShape) => s.chapters?.chapters,
  ],
  (entries, activeStreams, rowsBookId, chapterRows): ActiveGenerationView | null => {
    if (entries.length > 0) return null;
    if (!activeStreams || !chapterRows) return null;
    /* Prefer a stream for the currently-viewed book (so the overlay lists
       its rows); else any open stream. The map is keyed by `streamKey`
       (`${bookId}::${chapterId}`), never the bare book id, so match on the
       snapshot's own bookId. With one stream this is exactly the prior
       single-snapshot behaviour. */
    const streams = Object.values(activeStreams);
    const active =
      (rowsBookId ? streams.find((st) => st.bookId === rowsBookId) : undefined) ??
      streams[0] ??
      null;
    if (!active) return null;
    const sameBook = rowsBookId === active.bookId;
    /* Excluded chapters never queue or synthesise — mirror the filter in the
       runner's snapshotFromChapters + middleware hasWork so the row count agrees
       with the pill's done/total. */
    const rows: ActiveGenerationChapterRow[] | null = sameBook
      ? chapterRows
          .filter(
            (c) =>
              !c.excluded &&
              !c.held &&
              (c.state === 'in_progress' || c.state === 'queued'),
          )
          .map((c) => ({ id: c.id, state: c.state as 'in_progress' | 'queued' }))
      : null;
    return {
      bookId: active.bookId,
      done: active.done,
      total: active.total,
      inProgress: active.inProgress,
      chapters: rows,
    };
  },
);

/** Count for the queue chip (layers icon + count) + "View queue · N" button. Real queue entries
    win; otherwise reflect the live run so the chip doesn't read 0 / disappear
    while a book generates. Distinct from `selectQueueCount` (which must stay the
    REAL entry count — the modal header + pause gate operate on real entries). */
export const selectGenerationActivityCount = (s: ActiveGenerationRootShape): number => {
  if (s.queue.entries.length > 0) return s.queue.entries.length;
  const view = selectActiveGenerationView(s);
  if (!view) return 0;
  if (view.chapters) return view.chapters.length;
  return Math.max(view.total - view.done, view.inProgress, 1);
};
