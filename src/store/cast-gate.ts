/* Plan 291 (#4031), invariant 7 — "lock until reloaded": the per-book cast
   gate.

   While a book's analysis runs, or while an analysis era is latched for it,
   its cast is read-only: the persistence middleware builds no cast-slice save
   for it (`selectCastReadOnly`). This module latches the era, flushes on the
   way up, and releases it:

   - Latch. An analysis apply (`replaceLiveRoster`, `hydrateFromAnalysis`,
     `mergeCharacters` with `fromAnalysis`) latches the era of the book its
     meta names, else the book the analysis stream names, else the open book
     (R5: payloads carry no bookId). An apply for a book the slices do not
     hold never reaches them. The gate also latches the open book's era when
     it sees an analysis by any other route: a running snapshot (a live run,
     or one set at reload) and another tab's snapshot. A busy reply listing
     `analysis` (book-busy-slice.ts) and a cast PUT answered 409 `book_busy`
     (persistence-middleware.ts) latch it too.
   - Gate-up flushes (B3). When the open book's gate goes up its queued cast
     save is sent at once, never withheld: it lands before the job registers
     or gets the 409, and the re-read below waits for that flight.
   - Release (B2, R30). While the open book is gated and no analysis stream
     in this tab feeds it (the analysis-stream middleware's liveness query),
     `pollBookBusy` asks the server. A reply listing no `analysis` halts a
     stale running snapshot here only. Once busy lists no `analysis` and the
     snapshot is not running, `rehydrateCastAfterAnalysis` re-reads the cast
     from disk and clears the era. No terminal frame and no action releases
     it on its own. Since #4098 the same re-read also restores the manuscript
     slice (its edits are read-only during the era too).

   "Open" has two senses here, as in open-book.ts: the gate is evaluated for
   the book the stage names (where the persistence middleware sends saves);
   a re-read lands only in slices that hold the book. */

import type { Middleware, ThunkAction, UnknownAction } from '@reduxjs/toolkit';
import { api } from '../lib/api';
import { castActions, type CastApplyMeta, type CastState } from './cast-slice';
import type { Character, MergeRevisions, StateSlice, TtsEngine } from '../lib/types';
import { manuscriptActions, type ManuscriptState } from './manuscript-slice';
import { selectHeldBookId } from './loaded-book-slice';
import { selectHoldsBook } from './open-book';
import { uiActions } from './ui-slice';
import { holdHistoryEntry } from '../lib/history-index';
import { lockPage } from '../lib/page-lock';
import { analysisActions, ANALYSIS_STREAM_LIVE_QUERY, type AnalysisStreamSnapshot } from './analysis-slice';
import {
  beginFullRead,
  castWrittenSince,
  flushBookPersistence,
  releaseMergeSaves,
  noteDroppedMerge,
  noteFailedChapterChange,
  noteSentencesReread,
  learnSliceRevisions,
  learnMergeRevisions,
  type BookFlushOutcome,
} from './persistence-middleware';
import { bookMetaActions } from './book-meta-slice';
import { notificationsActions } from './notifications-slice';
import { SUGGESTIONS_NOT_LOADED, scriptReviewActions, type ScriptReviewBucket } from './script-review-slice';
import {
  CAST_READ_ONLY_DEDUPE_KEY,
  CAST_READ_ONLY_MESSAGE,
  REQUEST_CAST_REHYDRATE,
  busyPollDelay,
  requestCastRehydrate,
  pollBookBusy,
  selectCastReadOnly,
  snapshotRunning,
  stageBookId,
  streamLive,
  type BusyPollState,
} from './book-busy-slice';

export { selectCastReadOnly, selectCastIdentityPaused, pollBookBusy } from './book-busy-slice';

interface GateState extends BusyPollState {
  loadedBook: { loadedBookId: string | null };
  manuscript?: { bookId?: string | null };
  ui?: { stage: unknown; mergingBookId?: string | null };
  scriptReview?: { byBook: Record<string, ScriptReviewBucket | undefined> };
}

type GateThunk<R> = ThunkAction<R, GateState, unknown, UnknownAction>;

const eraEpochOf = (s: GateState, bookId: string) => s.cast?.analysisEra?.[bookId]?.epoch;
/* A cast save could post-date the read this many times in a row before the
   re-read gives up (the next state change re-issues it). */
const MAX_OVERTAKEN_READS = 3;

/* #7130 -- the analysis took the saved script-review suggestions of every chapter it gave other
   lines out of the server's list. Take the same ones out of this page's copy, and say so. A
   chapter whose saved entry is still the one this page read keeps its own, ticks included. `saved`
   is null when the list could not be read: then nothing tells which still fit, so all go. */
function dropReplacedSuggestions(
  bookId: string,
  saved: Record<string, { version: number }> | null,
): GateThunk<void> {
  return (dispatch, getState) => {
    const copy = getState().scriptReview?.byBook[bookId];
    if (!copy) return;
    if (!saved) {
      dispatch(scriptReviewActions.forgetSuggestions({ bookId }));
      dispatch(
        notificationsActions.pushToast({
          kind: 'error',
          message: SUGGESTIONS_NOT_LOADED,
          dedupeKey: `script-review-hydrate-failed:${bookId}`,
        }),
      );
      return;
    }
    const chapterOfEach = [...copy.ops, ...copy.unappliable.map((u) => u.op)].map((o) => o.chapterId);
    const gone = chapterOfEach.filter((id) => {
      const version = saved[id]?.version;
      return version === undefined || version !== copy.versionByChapter[id];
    });
    if (gone.length === 0) return;
    dispatch(scriptReviewActions.removeChaptersLocally({ bookId, chapterIds: [...new Set(gone)] }));
    dispatch(
      notificationsActions.pushToast({
        kind: 'info',
        message: `${gone.length} script-review suggestion${gone.length === 1 ? ' was' : 's were'} removed: the book was analysed, and its saved list does not hold ${gone.length === 1 ? 'it' : 'them'}. Review the script again to get new ones.`,
        dedupeKey: `script-review-replaced:${bookId}`,
      }),
    );
  };
}

const rehydrateFlights = new WeakMap<object, Map<string, Promise<void>>>();

/** Re-read `bookId`'s cast once its analysis has ended, then clear its era.
    Single-flight per book. Records the era's epoch; waits until busy lists
    no `analysis` and the snapshot is not running (polling when it must);
    sends and waits for the book's queued saves (`castWrittenSince`); reads
    the book and hydrates the cast only when the slices hold it (since #4098
    the same response also restores the manuscript slice, and since #7130 the
    page's script-review suggestions follow the server's list); then clears
    the era for that epoch. An analysis apply that moved the epoch meanwhile
    runs it again. For a book the stage does not name it only clears the era
    and reads nothing: the layout's next full read of it is the reload (R26).
    For a book the stage names whose slices are not loaded yet it does
    nothing, and runs again once they are. Never rejects. */
export function rehydrateCastAfterAnalysis(bookId: string): GateThunk<Promise<void>> {
  return (dispatch, getState) => {
    let flights = rehydrateFlights.get(getState);
    if (!flights) rehydrateFlights.set(getState, (flights = new Map()));
    const running = flights.get(bookId);
    if (running) return running;
    const loop = async (): Promise<void> => {
      await Promise.resolve();
      let overtaken = 0;
      let failures = 0;
      for (;;) {
        const s = getState();
        /* A live stream owns the run's end; the gate re-issues this after it. */
        if (streamLive(dispatch, bookId)) return;
        const epoch = eraEpochOf(s, bookId);
        const cached = s.bookBusy?.busyByBook?.[bookId];
        if (!cached || cached.includes('analysis')) {
          let kinds;
          try {
            kinds = await dispatch(pollBookBusy(bookId));
          } catch {
            return;
          }
          if (kinds.includes('analysis') || streamLive(dispatch, bookId)) return;
          if (eraEpochOf(getState(), bookId) !== epoch) continue;
        }
        /* Invariant 7 — never released while the snapshot runs. A stale one
           was halted by the poll (R30); an unconfirmed one is a run that has
           not registered yet. */
        if (snapshotRunning(getState(), bookId)) return;
        if (!selectHoldsBook(getState(), bookId)) {
          /* The stage names it but its own full read is still out: that read
             may predate the run's persist, so the era must outlive it. The
             gate re-issues this re-read once the slices hold the book. */
          if (stageBookId(getState()) === bookId) return;
          if (epoch !== undefined) dispatch(castActions.clearAnalysisEra({ bookId, epoch }));
          return;
        }
        const writes = dispatch(flushBookPersistence(bookId)) as unknown;
        if (writes instanceof Promise) await writes;
        const readSeq = dispatch(beginFullRead(bookId)) as unknown as number;
        let res;
        let suggestions: Record<string, { version: number }> | null = null;
        try {
          res = await api.getBookState(bookId);
          /* #7130 -- after the lines, never before: a list read first could still hold
             suggestions for lines this read replaces. Not asked when the page has none. */
          if (getState().scriptReview?.byBook[bookId]) {
            suggestions = await api.getScriptReviewState(bookId).then(
              (r) => r.entries,
              (err) => {
                console.warn('[cast-gate] script-review re-read failed:', (err as Error)?.message);
                return null;
              },
            );
          }
        } catch (err) {
          console.warn('[cast-gate] cast re-read failed:', (err as Error)?.message);
          if (!selectHoldsBook(getState(), bookId)) return;
          await new Promise<void>((resolve) => setTimeout(resolve, busyPollDelay(failures++)));
          continue;
        }
        if (eraEpochOf(getState(), bookId) !== epoch) continue;
        if ((dispatch(castWrittenSince(bookId, readSeq) as never) as unknown) === true) {
          if (++overtaken < MAX_OVERTAKEN_READS) continue;
          return;
        }
        if (res && selectHoldsBook(getState(), bookId)) {
          dispatch(dropReplacedSuggestions(bookId, suggestions));
          dispatch(castActions.hydrateCharacters(res.cast?.characters ?? []));
          dispatch(
            manuscriptActions.hydrateFromBookState({
              state: res.state,
              sentences: res.manuscriptEdits?.sentences ?? null,
              wordCount: res.manuscript?.wordCount ?? null,
              format: res.manuscript?.format ?? null,
              mergedAwayKeys: res.manuscriptEdits?.mergedAwayKeys,
            }),
          );
          /* #7044 — a read with sentences replaced them: the page now holds that revision. */
          if (res.manuscriptEdits?.sentences?.length) {
            dispatch(noteSentencesReread(bookId, readSeq));
            dispatch(learnSliceRevisions(bookId, res.sliceRevisions, readSeq, ['manuscript']));
          }
        }
        if (epoch !== undefined) dispatch(castActions.clearAnalysisEra({ bookId, epoch }));
        return;
      }
    };
    const flight = loop().finally(() => {
      if (flights!.get(bookId) === flight) flights!.delete(bookId);
    });
    flights.set(bookId, flight);
    return flight;
  };
}

/** R55 (PR #4103 pass 5) — the server refuses a cast-identity route (a merge, an accepted
    suggestion, ...) with 409 `book_busy` while an analysis holds the book: one started from
    another device, or seen by a tab that has not caught up. It takes the refused cast PUT's
    path (persistence-middleware.ts): the read-only toast, the era latched (the banner and the
    read-only cast), and a re-read once the run is over. True when `err` was that refusal, so
    the caller raises no failure toast and no re-read of its own.
    P6-1 (pass 6) — only the stage's book is latched: nothing would release another book's
    era (the gate polls and re-reads the stage's book only), so for it the toast is all; a
    retry mid-run gets the 409 again. */
export function handleCastIdentityBusy(bookId: string, err: unknown): GateThunk<boolean> {
  return (dispatch, getState) => {
    if ((err as { code?: unknown } | null)?.code !== 'book_busy') return false;
    dispatch(
      notificationsActions.pushToast({ kind: 'error', message: CAST_READ_ONLY_MESSAGE, dedupeKey: CAST_READ_ONLY_DEDUPE_KEY }),
    );
    if (stageBookId(getState()) !== bookId) return true;
    dispatch(castActions.latchAnalysisEra({ bookId }));
    dispatch(requestCastRehydrate(bookId));
    return true;
  };
}

export const SAVE_FAILED_BEFORE_MERGE =
  "Your last change couldn't be saved, so the characters weren't merged. Try again.";
/* #6866 — the page is blocked for this long at most. */
export const MERGE_TIMEOUT_MS = 60_000;
export const MERGE_TIMED_OUT =
  'The merge got no answer. It may still have gone through, so the book is being read again.';

/* #6933 — what an answer or a refusal of a merge route says about the book's sentences. */
const readMergeAnswer = (answer: unknown) =>
  (answer ?? {}) as { code?: unknown; sentencesRenumbered?: unknown };
/* A chapter change is still stopped, or was finished on the way and renumbered lines: the
   page's line numbers may be old. */
const linesMayHaveMoved = (answer: unknown) => {
  const { code, sentencesRenumbered } = readMergeAnswer(answer);
  return code === 'restructure_pending' || sentencesRenumbered === true;
};
/** #6933 — the merge was refused with nothing merged and nothing moved: no re-read. */
export const mergeRefusedUntouched = (err: unknown) => {
  const { code, sentencesRenumbered } = readMergeAnswer(err);
  return code === 'sentences_unreadable' && sentencesRenumbered !== true;
};
/** #6933 — the server's own sentence for a refusal the user can act on, else null. */
export const mergeRefusalSentence = (err: unknown): string | null => {
  const { code } = readMergeAnswer(err);
  return code === 'restructure_pending' || code === 'sentences_unreadable'
    ? (err as Error).message
    : null;
};

/* A busy server, or one that cannot read the sentences, refused the merge; after any other
   error it may still have merged. */
const saysNothingMerged = (err: unknown) =>
  readMergeAnswer(err).code === 'book_busy' || mergeRefusedUntouched(err);

/* Key order is not a difference: a save writes the same book either way. */
const asSaved = (value: unknown) =>
  JSON.stringify(value ?? [], (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

/* What a save of these rows would leave on disk, for comparing the page's cast with a read of it:
   without what a read works out (the line count, the other-book clone flag, a borrowed voice),
   and with an empty value the same as none. */
function castAsWritten(rows: Character[] = []) {
  const own = rows.map((row) => {
    const { lines: _lines, clonedElsewhereInSeries: _flag, borrowedVoice, ...rest } = row;
    if (!borrowedVoice) return rest;
    const out: Record<string, unknown> = { ...rest };
    for (const key of ['ttsEngine', 'voiceUuid', 'voiceStyle'] as const) {
      if (out[key] === borrowedVoice[key]) delete out[key];
    }
    const slots = Object.entries(rest.overrideTtsVoices ?? {}).filter(
      ([engine, slot]) =>
        asSaved(slot) !== asSaved(borrowedVoice.overrideTtsVoices?.[engine as TtsEngine]),
    );
    out.overrideTtsVoices = Object.fromEntries(slots);
    return out;
  });
  return JSON.stringify(own, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([, x]) => x !== null && !(typeof x === 'object' && Object.keys(x as object).length === 0))
            .sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
}

/* #5609, #6911 — the merge moved the manuscript and cast revisions, so a re-sent save would be
   refused. A slice is learned only when the book holds the page's own: otherwise another
   writer's change is on disk, and the refusal protects it. */
function learnMergedSlices(bookId: string): GateThunk<Promise<void>> {
  return async (dispatch, getState) => {
    const readSeq = dispatch(beginFullRead(bookId)) as unknown as number;
    let res;
    try {
      res = await api.getBookState(bookId);
    } catch (err) {
      console.warn('[cast-gate] post-merge read failed:', (err as Error)?.message);
      return;
    }
    if (!res || !selectHoldsBook(getState(), bookId)) return;
    const { manuscript: page, cast } = getState() as unknown as {
      manuscript: ManuscriptState;
      cast: CastState;
    };
    const own: StateSlice[] = [];
    if (
      asSaved(res.manuscriptEdits?.sentences) === asSaved(page.sentences) &&
      asSaved(res.manuscriptEdits?.mergedAwayKeys) === asSaved(page.mergedAwayKeys)
    )
      own.push('manuscript');
    if (castAsWritten(res.cast?.characters) === castAsWritten(cast.characters)) own.push('cast');
    dispatch(learnSliceRevisions(bookId, res.sliceRevisions, readSeq, own));
  };
}

/** #5609 — run a merge request. Queued saves are sent first (one sent afterwards would
    write the merged-away id back), and a save that fails stops the merge, as Restructure
    does. `apply` mirrors the answer while the book is still held. A request answered with
    an error may still have merged, so the book is marked for a full read, unless the refusal
    says nothing was merged (`saysNothingMerged`).
    #6866 — the page is blocked from here until the answer is applied, and one merge runs
    at a time. Cast and manuscript saves made meanwhile by work already running are built
    afterwards (persistence-middleware.ts). No answer in time is an error like any other, except
    that the request can still merge: the book is read again once it does answer. */
export function mergeKeepingSaves<R>(
  bookId: string,
  send: () => Promise<R>,
  apply: (res: R) => void,
): GateThunk<Promise<void>> {
  return async (dispatch, getState) => {
    if (getState().ui?.mergingBookId) return;
    const unlockPage = lockPage();
    const backToEntry = holdHistoryEntry();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<'too long'>((resolve) => {
      timer = setTimeout(resolve, MERGE_TIMEOUT_MS, 'too long' as const);
    });
    let unsure = false;
    let merged = false;
    /* #6933 — before the held saves are let go: mark the book, so a kept edit goes out with the
       revision it was made on and the page reads the book again. */
    const noteMovedLines = (answer: unknown) => {
      if (!linesMayHaveMoved(answer)) return;
      dispatch(noteFailedChapterChange(bookId));
      dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
    };
    try {
      const writes = dispatch(flushBookPersistence(bookId)) as unknown;
      /* After the blur: what a blurred field commits is saved as typed, before the merge. */
      dispatch(uiActions.setMergingBook(bookId));
      if (writes instanceof Promise) {
        const outcome = (await Promise.race([writes, tooLong])) as BookFlushOutcome | 'too long';
        if (outcome === 'too long' || outcome.failedSlices.length > 0)
          throw new Error(SAVE_FAILED_BEFORE_MERGE);
      }
      let res: R;
      let request: Promise<R> | undefined;
      const noAnswer = new Error(MERGE_TIMED_OUT);
      try {
        request = send();
        res = await Promise.race([
          request,
          tooLong.then((): never => {
            throw noAnswer;
          }),
        ]);
      } catch (err) {
        if (!saysNothingMerged(err)) {
          unsure = true;
          dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
        }
        if (err === noAnswer) {
          dispatch(noteDroppedMerge(bookId, 'unanswered'));
          const late = (mayHaveMerged: boolean) => {
            dispatch(noteDroppedMerge(bookId, mayHaveMerged ? 'mayHaveMerged' : 'notMerged'));
            if (mayHaveMerged) dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
          };
          void request!.then(
            () => late(true),
            (e: unknown) => late(!saysNothingMerged(e)),
          );
        }
        noteMovedLines(err);
        throw err;
      }
      noteMovedLines(res);
      /* #7083 — before the answer changes the page: the address it writes then replaces the
         entry the page is on. */
      await backToEntry();
      if (!selectHoldsBook(getState(), bookId)) return; // #3519
      apply(res);
      merged = true;
      dispatch(learnMergeRevisions(bookId, (res as { mergeRevisions?: MergeRevisions })?.mergeRevisions));
      void dispatch(learnMergedSlices(bookId));
    } finally {
      clearTimeout(timer);
      const moving = backToEntry();
      if (moving) await moving;
      unlockPage();
      dispatch(uiActions.setMergingBook(null));
      const dropped = dispatch(releaseMergeSaves(bookId, unsure)) as unknown;
      /* An earlier merge is still unsettled: read the book, so the page knows what this one
         left and its next save is not refused for it. */
      if (merged && dropped === true) dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
    }
  };
}

/* A different run than the one held: another book, manuscript or kind. */
const isNewRun = (prev: AnalysisStreamSnapshot | null, next: AnalysisStreamSnapshot) =>
  !prev ||
  prev.bookId !== next.bookId ||
  prev.manuscriptId !== next.manuscriptId ||
  (prev.kind ?? 'main') !== (next.kind ?? 'main');

const APPLY_TYPES = new Set<string>([
  castActions.replaceLiveRoster.type,
  castActions.hydrateFromAnalysis.type,
  castActions.mergeCharacters.type,
]);

export const castGateMiddleware: Middleware = (store) => {
  const run = <R>(thunk: GateThunk<R>): R => (store.dispatch as unknown as (t: GateThunk<R>) => R)(thunk);
  const getState = () => store.getState() as GateState;
  /* The open book and whether it was gated after the previous action. */
  let last: { bookId: string | null; gated: boolean } = { bookId: null, gated: false };

  return (next) => (action) => {
    const a = action as { type?: string; payload?: unknown; meta?: CastApplyMeta };
    /* The liveness query the gate itself dispatches below. */
    if (a.type === ANALYSIS_STREAM_LIVE_QUERY) return next(action);
    const before = getState().analysis?.activeStream ?? null;
    if (
      a.type &&
      APPLY_TYPES.has(a.type) &&
      (a.type !== castActions.mergeCharacters.type || a.meta?.fromAnalysis === true)
    ) {
      const s = getState();
      /* #3519 — a guard: the restored book counts as held after a reload. */
      const held = selectHeldBookId(s);
      const target = a.meta?.bookId ?? s.analysis?.activeStream?.bookId ?? held ?? stageBookId(s);
      if (target) {
        store.dispatch(castActions.latchAnalysisEra({ bookId: target }));
        /* Another book's roster never lands in these slices (B1). */
        if (held !== null && target !== held) return action;
      }
    }

    const result = next(action);

    if (a.type === REQUEST_CAST_REHYDRATE && typeof a.payload === 'string') {
      void run(rehydrateCastAfterAnalysis(a.payload));
      return result;
    }

    const open = stageBookId(getState());
    if (!open) {
      last = { bookId: null, gated: false };
      return result;
    }
    /* Item 8 — an analysis seen by any route latches the open book's era:
       another tab's snapshot (even a paused one), or a running snapshot.
       R30 — another tab's snapshot latches only on a transition (a new run,
       or a run that starts running), never on each mirrored tick. */
    let latch = false;
    if (a.type === analysisActions.applyExternalAnalysisSnapshot.type) {
      const snap = a.payload as AnalysisStreamSnapshot | null;
      latch = snap?.bookId === open && (isNewRun(before, snap) || (snap.state === 'running' && before?.state !== 'running'));
    }
    const running = snapshotRunning(getState(), open);
    if (running && eraEpochOf(getState(), open) === undefined) latch = true;
    if (latch) store.dispatch(castActions.latchAnalysisEra({ bookId: open }));

    const s = getState();
    const gated = selectCastReadOnly(s, open);
    const rose = gated && !(last.bookId === open && last.gated);
    last = { bookId: open, gated };
    /* B3 — flush, never withhold: a save kept after its transport retries goes too, and
       the server answers it (PR #4103 pass 1 C1). */
    if (rose) store.dispatch(flushBookPersistence(open, { sendKeptCast: true }));
    /* R30 — release work runs whenever no live stream feeds the book. */
    if (gated && !streamLive(store.dispatch, open)) {
      const kinds = s.bookBusy?.busyByBook?.[open];
      if (kinds && !kinds.includes('analysis')) void run(rehydrateCastAfterAnalysis(open));
      else void run(pollBookBusy(open));
    }
    return result;
  };
};
