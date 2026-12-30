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
import { castActions, type CastApplyMeta } from './cast-slice';
import { manuscriptActions, type ManuscriptState } from './manuscript-slice';
import type { BookStateResponse, Character, PutStateRequest } from '../lib/types';
import { selectHeldBookId } from './loaded-book-slice';
import { selectHoldsBook } from './open-book';
import { analysisActions, ANALYSIS_STREAM_LIVE_QUERY, type AnalysisStreamSnapshot } from './analysis-slice';
import {
  beginFullRead,
  castWrittenSince,
  flushBookPersistence,
  FLUSH_RETRY_DELAYS_MS,
  learnSliceRevisions,
  type BookFlushOutcome,
} from './persistence-middleware';
import { bookMetaActions } from './book-meta-slice';
import { notificationsActions } from './notifications-slice';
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
}

type GateThunk<R> = ThunkAction<R, GateState, unknown, UnknownAction>;

const eraEpochOf = (s: GateState, bookId: string) => s.cast?.analysisEra?.[bookId]?.epoch;
/* A cast save could post-date the read this many times in a row before the
   re-read gives up (the next state change re-issues it). */
const MAX_OVERTAKEN_READS = 3;

const rehydrateFlights = new WeakMap<object, Map<string, Promise<void>>>();

/** Re-read `bookId`'s cast once its analysis has ended, then clear its era.
    Single-flight per book. Records the era's epoch; waits until busy lists
    no `analysis` and the snapshot is not running (polling when it must);
    sends and waits for the book's queued saves (`castWrittenSince`); reads
    the book and hydrates the cast only when the slices hold it (since #4098
    the same response also restores the manuscript slice); then clears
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
        try {
          res = await api.getBookState(bookId);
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

/* Key order is not a difference: a save writes the same book either way. */
const asSaved = (value: unknown) =>
  JSON.stringify(value ?? [], (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

/* #6866 — what the server's merge writes on the target (`performCastMerge`). */
const MERGE_FIELDS = [
  'description',
  'attributes',
  'evidence',
  'tone',
  'gender',
  'ageRange',
] as const;
const MERGE_UNIONS = ['aliases', 'notLinkedTo'] as const;

/* #6866 — the target row on disk, after a save built before the merge may have been written
   over it, or the merge over such a save. `was` and `mine` are the page's row when the request
   went out and when it was answered. A field changed since is applied again where disk holds
   the merge's value; one the merge changed is put back where disk holds the old one. */
function correctedTarget(
  disk: Character,
  answer: Character,
  was: Character,
  mine: Character,
): Character {
  const [d, a, s, m] = [disk, answer, was, mine] as unknown as Record<string, unknown>[];
  const out = { ...d };
  const same = (x: unknown, y: unknown) => asSaved(x) === asSaved(y);
  for (const f of MERGE_FIELDS) {
    if (!same(m[f], s[f])) {
      if (same(d[f], a[f])) out[f] = m[f];
    } else if (same(d[f], s[f])) out[f] = a[f];
  }
  for (const f of MERGE_UNIONS) {
    const [onDisk, answered, before] = [d[f], a[f], s[f]].map((v) => (v ?? []) as unknown[]);
    const added = answered.filter((x) => ![...before, ...onDisk].some((y) => same(x, y)));
    if (added.length > 0) out[f] = [...onDisk, ...added];
  }
  return out as unknown as Character;
}

interface MergeSeen {
  sourceId: string;
  targetId: string;
  answered: Character[];
  sentRows?: Character[];
  answeredAt?: Character[];
}

/* #6866 — the writes that correct the book `disk` after a merge: only the slices a save built
   before the merge may have reached, and only where they differ from what is on disk now. */
function mergeCorrections(
  disk: BookStateResponse,
  merge: MergeSeen,
  late: ('cast' | 'manuscript')[],
): PutStateRequest[] {
  const { sourceId, targetId, answered, sentRows, answeredAt } = merge;
  const out: PutStateRequest[] = [];
  const revision = (slice: 'cast' | 'manuscript') => disk.sliceRevisions?.[slice];
  const lines = disk.manuscriptEdits?.sentences as { characterId: string }[] | undefined;
  if (late.includes('manuscript') && lines?.some((l) => l.characterId === sourceId)) {
    out.push({
      slice: 'manuscript',
      patch: {
        sentences: lines.map((l) =>
          l.characterId === sourceId ? { ...l, characterId: targetId } : l,
        ),
        mergedAwayKeys: disk.manuscriptEdits?.mergedAwayKeys,
      },
      baseRevision: revision('manuscript'),
    });
  }
  const rows = disk.cast?.characters as Character[] | undefined;
  if (late.includes('cast') && rows) {
    const answer = answered.find((c) => c.id === targetId);
    const was = sentRows?.find((c) => c.id === targetId);
    const mine = answeredAt?.find((c) => c.id === targetId) ?? was;
    const characters = rows
      .filter((c) => c.id !== sourceId)
      .map((c) =>
        c.id === targetId && answer && was && mine ? correctedTarget(c, answer, was, mine) : c,
      );
    /* A merge into a catch-all bucket can create it; an older save has no row for it. */
    if (answer && !was && !characters.some((c) => c.id === targetId)) characters.push(answer);
    if (asSaved(characters) !== asSaved(rows))
      out.push({ slice: 'cast', patch: { characters }, baseRevision: revision('cast') });
  }
  return out;
}

export const MERGE_EDITS_NOT_SAVED =
  "Changes made while the characters were being merged couldn't be saved. Reload the book and check them.";
/* Reads of the book per correction: one finds nothing left to write, the rest are retries. */
const MERGE_CORRECTION_READS = 5;

/* #6866 / #5609 — after a merge. A line or cast save made while the request ran may have been
   built from the rows before it. It is left to settle, then the book is read and what is wrong
   on disk is corrected with that read's revision; a refused write reads again. No older value
   is written. The last read also teaches the manuscript revision (the merge moved it, so a
   re-sent save would be refused) when the book holds the page's own lines: otherwise another
   writer's change is on disk, and the refusal protects it. */
function settleMerge(
  bookId: string,
  merge: MergeSeen,
  late: ('cast' | 'manuscript')[],
): GateThunk<Promise<void>> {
  return async (dispatch, getState) => {
    if (late.length > 0) await (dispatch(flushBookPersistence(bookId)) as unknown);
    for (let reads = 1; reads <= MERGE_CORRECTION_READS; reads++) {
      if (late.length === 0 && !selectHoldsBook(getState(), bookId)) return;
      const readSeq = dispatch(beginFullRead(bookId)) as unknown as number;
      try {
        const res = await api.getBookState(bookId);
        if (!res) break;
        const writes = mergeCorrections(res, merge, late);
        if (writes.length === 0) {
          if (!selectHoldsBook(getState(), bookId)) return;
          /* Not open when the request went out: the page's rows are not to be trusted. */
          if (late.length > 0 && !merge.sentRows)
            dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
          const page = (getState() as unknown as { manuscript: ManuscriptState }).manuscript;
          if (
            asSaved(res.manuscriptEdits?.sentences) === asSaved(page.sentences) &&
            asSaved(res.manuscriptEdits?.mergedAwayKeys) === asSaved(page.mergedAwayKeys)
          )
            dispatch(learnSliceRevisions(bookId, res.sliceRevisions, readSeq, ['manuscript']));
          return;
        }
        for (const write of writes) await api.putBookState(bookId, write);
      } catch (err) {
        console.warn('[cast-gate] post-merge correction failed:', (err as Error)?.message);
        if (late.length === 0) return;
        if ((err as { code?: unknown } | null)?.code !== 'stale_revision')
          await new Promise((resolve) => setTimeout(resolve, FLUSH_RETRY_DELAYS_MS[0]));
      }
    }
    if (late.length === 0) return;
    dispatch(
      notificationsActions.pushToast({
        kind: 'error',
        message: MERGE_EDITS_NOT_SAVED,
        dedupeKey: `merge-correction-failed:${bookId}`,
      }),
    );
    dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
  };
}

/** #5609 — run a merge request. Queued saves are sent first (one sent afterwards would
    write the merged-away id back), and a save that fails stops the merge, as Restructure
    does. The page takes the answer if the book is still held, and the book on disk is then
    corrected for saves made while the request ran (#6866). A request answered with an error
    may still have merged, so the book is marked for a full read and its saves are left as
    they are. */
export function mergeKeepingSaves<R>(
  bookId: string,
  ids: { sourceId: string; targetId: string },
  send: () => Promise<R>,
  answeredRows: (res: R) => Character[],
): GateThunk<Promise<void>> {
  return async (dispatch, getState) => {
    const heldRows = () =>
      selectHoldsBook(getState(), bookId)
        ? (getState() as unknown as { cast: { characters: Character[] } }).cast.characters
        : undefined;
    const sentRows = heldRows();
    const writes = dispatch(flushBookPersistence(bookId)) as unknown;
    if (writes instanceof Promise) {
      const outcome = (await writes) as BookFlushOutcome;
      if (outcome.failedSlices.length > 0) throw new Error(SAVE_FAILED_BEFORE_MERGE);
    }
    const since = dispatch(beginFullRead(bookId)) as unknown as number;
    let res: R;
    try {
      res = await send();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'book_busy')
        dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
      throw err;
    }
    /* Asked before the page takes the answer: a save built after that has no old id. */
    const late = (['manuscript', 'cast'] as const).filter(
      /* A store without the save queue hands the action back: nothing was saved. */
      (slice) => (dispatch(castWrittenSince(bookId, since, slice)) as unknown) === true,
    );
    const merge = {
      ...ids,
      answered: answeredRows(res),
      sentRows,
      answeredAt: heldRows(),
    };
    if (merge.answeredAt)
      dispatch(castActions.applyMerge({ ...ids, characters: merge.answered, sentRows }));
    void dispatch(settleMerge(bookId, merge, late));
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
