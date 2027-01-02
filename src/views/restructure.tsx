/* Full-page chapter restructure view. Mounted at the ready-stage
   `view: 'restructure'` route. Entry from the listen-view header.

   Owns the API plumbing for plan 51's three routes:
   - apply mutates the chapters slice (via setChapters from the response)
   - applies the sentence remap to manuscript slice
   - dispatches a library refresh so completedSlugs / audio state catch up

   On apply error: keeps the panel mounted so the user can retry or back
   out without losing their selection.

   See docs/features/archive/51-restructure-chapters.md. */

import { useCallback, useState } from 'react';
import { useAppDispatch, useAppSelector, store } from '../store';
import { selectHoldsBook } from '../store/open-book';
import { uiActions } from '../store/ui-slice';
import { chaptersActions } from '../store/chapters-slice';
import { manuscriptActions } from '../store/manuscript-slice';
import { libraryActions } from '../store/library-slice';
import { revisionsActions } from '../store/revisions-slice';
import { bookMetaActions } from '../store/book-meta-slice';
import { activeBookId } from '../store/revisions-thunks';
import { notificationsActions } from '../store/notifications-slice';
import { ANALYSIS_RUNNING_REASON } from '../store/restructure-lock';
import { selectAnalysisRunningForBook } from '../store/analysis-substage-selectors';
import {
  beginFullRead,
  flushBookPersistence,
  hasFailedChapterChange,
  knownSliceRevision,
  learnSliceRevisions,
  noteFailedChapterChange,
  noteSentencesReread,
  type BookFlushOutcome,
} from '../store/persistence-middleware';
import { api, type ChapterRestructureResponse } from '../lib/api';
import { BOOK_READ_TIMEOUT_MS, within } from '../lib/book-read';
import { mismatchedChapterGap } from '../lib/mismatched-chapter-gap';
import { scriptReviewActions } from '../store/script-review-slice';
import { hydrateScriptReview } from '../store/script-review-thunk';
import { RestructureChaptersPanel } from '../components/restructure-chapters-panel';
import { EditChapterTitleModal } from '../modals/edit-chapter-title';
import type { Chapter } from '../lib/types';

interface Props {
  bookId: string;
}

const SAVE_FAILED_BEFORE_RESTRUCTURE =
  "Your last change couldn't be saved, so the chapters weren't changed. Try again.";

/* #7044 — the server answers these before it looks at the book's files, so nothing changed and
   nothing will. Any other failure may follow its finishing an earlier stopped change. */
const REFUSED_UNTOUCHED: unknown[] = ['book_busy', 'analysis_running'];

const isTokenMap = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((t) => typeof t === 'string');

/* #4227 — did manuscript-edits.json move away from this client's copy before the
   restructure read it? `before` is the manuscript token of the file the route read
   (after replaying an interrupted restructure's journal); `learned` is the one this
   client last read or saved. A field the client holds no token for cannot be judged,
   so it counts as not moved: the remap applies, as it did before the journal. */
const editsMovedUnderClient = (learned: unknown, before: unknown): boolean =>
  isTokenMap(learned) && isTokenMap(before) && Object.keys(before).some((f) => learned[f] !== undefined && learned[f] !== before[f]);

export function RestructureView({ bookId }: Props) {
  const dispatch = useAppDispatch();
  const chapters = useAppSelector((s) => s.chapters.chapters);
  const sentences = useAppSelector((s) => s.manuscript.sentences);
  const [busy, setBusy] = useState(false);
  /* The server refuses a restructure while an analysis runs for the book. */
  const analysisRunning = useAppSelector((s) => selectAnalysisRunningForBook(s, bookId));
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  /* #5145 - a `chapter_analysis_mismatch` refusal names a chapter: its Generate row gets the
     server's sentence as a gap note (with a Re-analyse control), beside the banner here.
     Held in the slice, so it is still there when the user follows the banner to Generate. */
  const noteMismatchedChapter = useCallback(
    (e: unknown) => {
      const gap = mismatchedChapterGap(e, store.getState().chapters.chapters);
      if (gap && selectHoldsBook(store.getState(), bookId)) dispatch(chaptersActions.setAnalysisGap(gap));
    },
    [bookId, dispatch],
  );
  /* Plan 78 — rename modal hoisted to view level so the per-row pencil
     button just opens it. */
  const [renamingChapter, setRenamingChapter] = useState<Chapter | null>(null);

  /* #3400 — send this book's queued saves and wait for them before a restructure
     request: one still waiting out its debounce would land after the route's own
     rewrite of manuscript-edits.json, carrying the old chapter ids. `null` (or the
     bare action, without the persistence middleware) means nothing to wait for.
     A save that still fails aborts the restructure, because the route would
     rewrite manuscript-edits.json without it; the kept save is re-sent first on
     the next attempt (#3421). */
  const flushQueuedSaves = useCallback(async () => {
    const writes = dispatch(flushBookPersistence(bookId)) as unknown;
    if (writes instanceof Promise) {
      const outcome = (await writes) as BookFlushOutcome;
      if (outcome.failedSlices.length > 0) throw new Error(SAVE_FAILED_BEFORE_RESTRUCTURE);
    }
  }, [bookId, dispatch]);

  /* #7044 — a failed merge, split, reorder or exclude (a lost connection too) may still be
     finished by the server, so the page's later sentence saves must carry their base. */
  const noteFailedChange = useCallback(
    (e: unknown): never => {
      const code = (e as { code?: unknown } | null)?.code;
      if (!REFUSED_UNTOUCHED.includes(code)) dispatch(noteFailedChapterChange(bookId));
      throw e;
    },
    [bookId, dispatch],
  );

  /* #3400 — raise the book's restructure flag and return the matching release. A
     request lowers it only while no later request has raised it again (each raise
     bumps restructureEpochs), so leaving and re-entering Restructure mid-request
     cannot let the first request's end drop the second one's protection. */
  const beginRestructure = useCallback(() => {
    dispatch(uiActions.setRestructuringBook(bookId));
    const epoch = store.getState().ui.restructureEpochs[bookId];
    const lower = () => {
      if (store.getState().ui.restructureEpochs[bookId] === epoch) {
        dispatch(uiActions.clearRestructuringBook(bookId));
      }
      /* #7120 — read the saved script-review suggestions again, now that the slices hold the
         lines their numbers are checked against. */
      void hydrateScriptReview(bookId, {
        dispatch,
        getState: store.getState,
        subscribe: store.subscribe,
      }).catch((e) => console.error('[script-review] could not re-read after a chapter change', e));
    };
    /* #3967 — `holdForRead`: the slices did not take the response, so they still hold
       the old chapter ids and an edit now would save them over the route's rewrite.
       Keep the lock up until Layout's marked full read has landed (it clears the book's
       marks). It is keyed to the mark, not to the book staying open: leaving and reopening
       the book before the read lands must find it still locked. */
    return (holdForRead = false) => {
      /* #7120 — the change may have moved them, finished or not. */
      dispatch(scriptReviewActions.forgetSuggestions({ bookId }));
      if (!holdForRead) return lower();
      const done = () => (store.getState().bookMeta.needsFullRead?.[bookId] ?? 0) === 0;
      if (done()) return lower();
      const unsubscribe = store.subscribe(() => {
        if (!done()) return;
        unsubscribe();
        lower();
      });
    };
  }, [bookId, dispatch]);

  const applyResponse = useCallback(
    async (res: ChapterRestructureResponse, hydrateSeqAtStart: number): Promise<boolean> => {
      // OD31 — the restructure dropped any pending entry for the touched
      // chapters, so the preview's book can't resume it: clear it here.
      dispatch(uiActions.clearPreviewForBook(bookId));
      // Re-fetch book-state so chaptersActions.hydrateFromBookState gets
      // a coherent payload: completedSlugs derived from the post-rewrite
      // audio dir, chapterCharacters re-derived from the remapped
      // manuscript-edits.json. The book-state GET handler runs the same
      // reconciliation that surface code expects on a normal page open.
      const requestSeq = store.getState().revisions.adoptSeq;
      /* #4227 — the manuscript token this client holds, read before anything below can
         change it, and a stamp for learning the fresh read's tokens (as Layout does). */
      const learnedManuscript = dispatch(knownSliceRevision(bookId, 'manuscript')) as unknown;
      const readSeq = dispatch(beginFullRead(bookId)) as unknown as number;
      /* #3967 — both re-reads run with the book's edit lock up, so each is bounded:
         one that never settles must not keep manuscript edits refused until reload. */
      const timers = new Set<ReturnType<typeof setTimeout>>();
      const readCtrl = new AbortController();
      const fresh = await within(api.getBookState(bookId, readCtrl.signal), BOOK_READ_TIMEOUT_MS, timers, () =>
        readCtrl.abort(),
      ).catch(() => null);
      /* The user may have opened another book while the re-read was in flight;
         the hydrate's sequence guard only orders same-book reads, so adopt only
         while this book is still the open one (same guard as refetchActiveRevisions). */
      const adoptedFresh = !!fresh && activeBookId(store.getState()) === bookId;
      if (fresh && adoptedFresh) {
        /* #3400 — the server drops A/B entries for the touched chapters, so
           adopt its revisions through the same sequence-guarded hydrate book
           open uses; otherwise the dropped entries linger until the next poll. */
        dispatch(revisionsActions.hydrate({ bookId, state: fresh.revisions ?? null, requestSeq }));
      }
      /* #3519 — the stage names a book before the slices hold it. */
      if (fresh && adoptedFresh && selectHoldsBook(store.getState(), bookId)) {
        dispatch(
          chaptersActions.hydrateFromBookState({
            bookId,
            chapters: fresh.state.chapters,
            completedSlugs: fresh.completedSlugs ?? [],
            characters: store.getState().cast.characters,
            chapterCharacters: fresh.chapterCharacters,
            /* #3440 — carry the raw→canonical aliases through the
               post-restructure re-hydrate too. */
            characterIdAliases: fresh.characterIdAliases,
            paragraphsMergedChapters: fresh.paragraphsMergedChapters,
            /* #3435 / #3507 — the analysis gaps, and the no-text chapters that
               stay done without audio. */
            analysis: fresh.analysis,
            /* #6724 — without these every "edited"/"reassigned" mark goes until
               a reload. Keyed by the server's renumbered ids. */
            renderedSpeakersByChapter: fresh.renderedSpeakersByChapter,
            renderedTextByChapter: fresh.renderedTextByChapter,
            renderedInstructByChapter: fresh.renderedInstructByChapter,
          }),
        );
      }
      /* #3967 — the re-read expired or came back empty, but the response above
         already carries the new chapter list. Leaving the pre-restructure list on
         screen would keep the same selection armed, and a second click would send
         those ids again and swallow the next chapter. Adopt the response's list
         (audio on disk is what `audioRenderedAt` records) and mark the book so
         Layout's retrying full read repairs the rest of its state. */
      if (
        !fresh &&
        res.chapters &&
        activeBookId(store.getState()) === bookId &&
        selectHoldsBook(store.getState(), bookId)
      ) {
        dispatch(
          chaptersActions.hydrateFromBookState({
            bookId,
            /* The response types audioModelKey as a bare string; the slice's is the key union. */
            chapters: res.chapters as Parameters<typeof chaptersActions.hydrateFromBookState>[0]['chapters'],
            completedSlugs: res.chapters.filter((c) => c.audioRenderedAt).map((c) => c.slug),
            characters: store.getState().cast.characters,
          }),
        );
      }
      /* Same cross-book rule for the remap: it rewrites (and drops unmapped)
         whatever sentences the slice holds, so apply it only while the slice
         itself holds this book — the stage can move before the slices do.
         The remap is also only valid for the sentences captured when the
         restructure started: if the slice was re-hydrated meanwhile (book A's
         own layout read landed the server's post-restructure sentences
         first), the server state is authoritative and re-mapping would drop
         or move sentences. A hydrate counter, not array identity: an
         in-place write (emotion detection, bulk-reassign Undo) replaces the
         array but still holds the pre-restructure keys, which need the remap. */
      const after = store.getState();
      const remapped =
        activeBookId(after) === bookId &&
        selectHoldsBook(after, bookId) &&
        (after.manuscript.hydrateSeq ?? 0) === hydrateSeqAtStart;
      /* #4227 — the route replayed an interrupted restructure's journal (in this request,
         or at server start), so the edits on disk moved away from this copy and the remap
         is keyed to sentences it does not hold: applying it would drop every line it does
         not name, and the save that follows would write that over the repaired file. The
         adopted re-read below takes the server's sentences instead; with no re-read the
         copy is left alone and Layout's marked full read repairs it. */
      /* #7044 — after a failed change the copy may be behind even with equal tokens,
         and only a re-read of the sentences ends the mark: take the server's. */
      const editsMoved =
        (dispatch(hasFailedChapterChange(bookId)) as unknown) === true ||
        editsMovedUnderClient(learnedManuscript, res.editsRevisionBefore);
      let slicesTookIt = remapped && !editsMoved;
      if (remapped && !editsMoved) {
        dispatch(
          manuscriptActions.applyChapterRestructure({
            sentenceRemap: res.sentenceRemap ?? [],
          }),
        );
      } else if (adoptedFresh && fresh && activeBookId(after) === bookId && selectHoldsBook(after, bookId)) {
        /* #3967 — a hydrate landed mid-request, so the slice holds sentences keyed to the
           old chapters and the remap does not apply. The adopted re-read is a full
           book-state read: its sentences are the route's rewrite, so take them (as
           Layout's own hydrate does) rather than leave the old keys on screen. */
        dispatch(
          manuscriptActions.hydrateFromBookState({
            state: fresh.state,
            sentences: fresh.manuscriptEdits?.sentences ?? null,
            mergedAwayKeys: fresh.manuscriptEdits?.mergedAwayKeys,
          }),
        );
        dispatch(noteSentencesReread(bookId, readSeq));
        slicesTookIt = true;
      }
      /* #4227 — the slice now equals the disk the re-read saw, so its tokens are the
         client's; left stale, the next restructure would read as moved-under-client.
         Only the manuscript slice took the read: the cast and state tokens stay what
         those slices show, so a retried save of theirs is still refused when another
         tab changed them. */
      if (slicesTookIt && adoptedFresh && fresh) {
        dispatch(learnSliceRevisions(bookId, fresh.sliceRevisions, readSeq, ['manuscript']));
      }
      /* #3967 — the mark is per book and writes no slice, so it must not sit behind the
         guards above that stop a cross-book slice write (leaving the book dropped it, and
         reopening then read revisions only and showed the pre-restructure list). Mark
         whenever the slices did not take this restructure: no fresh read adopted
         (expired, empty, or the book no longer on screen), or a remap skipped because a
         hydrate landed meanwhile. Layout's retrying full read then repairs the rest. */
      if (!adoptedFresh || !remapped) dispatch(bookMetaActions.markNeedsFullRead({ bookId }));
      // Refresh library so the Listen view's chapter card and the
      // generation queue pick up the new structure on next render.
      const lib = await within(api.getLibrary(), BOOK_READ_TIMEOUT_MS, timers).catch(() => null);
      timers.forEach(clearTimeout);
      if (lib) dispatch(libraryActions.hydrate(lib));
      // Plan 70b — surface server-emitted advisories (orphan recovery,
      // empty-chapter prune, generic-title renumber from plan 70a).
      for (const message of res.warnings ?? []) {
        dispatch(
          notificationsActions.pushToast({
            kind: 'info',
            message,
            dedupeKey: `restructure-${message.slice(0, 40)}`,
          }),
        );
      }
      /* #3967 — the caller keeps the edit lock up while the slices still hold the old ids. */
      return !adoptedFresh || !slicesTookIt;
    },
    [bookId, dispatch],
  );

  const handleMerge = useCallback(
    async (chapterIds: number[]) => {
      setBusy(true);
      const endRestructure = beginRestructure();
      let holdForRead = false;
      setErrorBanner(null);
      try {
        const hydrateSeqAtStart = store.getState().manuscript.hydrateSeq ?? 0;
        await flushQueuedSaves();
        const res = await api.mergeChapters(bookId, chapterIds).catch(noteFailedChange);
        holdForRead = await applyResponse(res, hydrateSeqAtStart);
      } catch (e) {
        noteMismatchedChapter(e);
        setErrorBanner((e as Error).message || 'Merge failed.');
        throw e;
      } finally {
        setBusy(false);
        endRestructure(holdForRead);
      }
    },
    [bookId, applyResponse, flushQueuedSaves, beginRestructure, noteMismatchedChapter, noteFailedChange],
  );

  const handleSplit = useCallback(
    async (chapterId: number, afterSentenceId: number) => {
      setBusy(true);
      const endRestructure = beginRestructure();
      let holdForRead = false;
      setErrorBanner(null);
      try {
        const hydrateSeqAtStart = store.getState().manuscript.hydrateSeq ?? 0;
        await flushQueuedSaves();
        const res = await api.splitChapter(bookId, chapterId, afterSentenceId).catch(noteFailedChange);
        holdForRead = await applyResponse(res, hydrateSeqAtStart);
      } catch (e) {
        noteMismatchedChapter(e);
        setErrorBanner((e as Error).message || 'Split failed.');
        throw e;
      } finally {
        setBusy(false);
        endRestructure(holdForRead);
      }
    },
    [bookId, applyResponse, flushQueuedSaves, beginRestructure, noteMismatchedChapter, noteFailedChange],
  );

  const handleReorder = useCallback(
    async (order: number[]) => {
      setBusy(true);
      const endRestructure = beginRestructure();
      let holdForRead = false;
      setErrorBanner(null);
      try {
        const hydrateSeqAtStart = store.getState().manuscript.hydrateSeq ?? 0;
        await flushQueuedSaves();
        const res = await api.reorderChapters(bookId, order).catch(noteFailedChange);
        holdForRead = await applyResponse(res, hydrateSeqAtStart);
      } catch (e) {
        noteMismatchedChapter(e);
        setErrorBanner((e as Error).message || 'Reorder failed.');
        throw e;
      } finally {
        setBusy(false);
        endRestructure(holdForRead);
      }
    },
    [bookId, applyResponse, flushQueuedSaves, beginRestructure, noteMismatchedChapter, noteFailedChange],
  );

  const handleExclude = useCallback(
    async (chapterId: number, excluded: boolean) => {
      setBusy(true);
      const endRestructure = beginRestructure();
      let holdForRead = false;
      setErrorBanner(null);
      try {
        const hydrateSeqAtStart = store.getState().manuscript.hydrateSeq ?? 0;
        await flushQueuedSaves();
        const res = await api.excludeChapters(bookId, [chapterId], excluded).catch(noteFailedChange);
        holdForRead = await applyResponse(res, hydrateSeqAtStart);
      } catch (e) {
        noteMismatchedChapter(e);
        setErrorBanner((e as Error).message || 'Exclude failed.');
        throw e;
      } finally {
        setBusy(false);
        endRestructure(holdForRead);
      }
    },
    [bookId, applyResponse, flushQueuedSaves, beginRestructure, noteMismatchedChapter, noteFailedChange],
  );

  const handleRefreshTitles = useCallback(async () => {
    setBusy(true);
    const endRestructure = beginRestructure();
    let holdForRead = false;
    setErrorBanner(null);
    try {
      const hydrateSeqAtStart = store.getState().manuscript.hydrateSeq ?? 0;
      await flushQueuedSaves();
      const res = await api.refreshChapterTitles(bookId);
      holdForRead = await applyResponse(res, hydrateSeqAtStart);
    } catch (e) {
      noteMismatchedChapter(e);
      setErrorBanner((e as Error).message || 'Refresh chapter names failed.');
      throw e;
    } finally {
      setBusy(false);
      endRestructure(holdForRead);
    }
  }, [bookId, applyResponse, flushQueuedSaves, beginRestructure, noteMismatchedChapter]);

  return (
    <div className="max-w-3xl mx-auto py-6">
      <div data-testid="restructure-header" className="flex items-center justify-between mb-5">
        <div>
          <h1 className="text-xl font-semibold text-ink">Restructure chapters</h1>
          <p className="text-sm text-ink/60 mt-0.5">
            Merge, split, or reorder chapters. Sentence attribution and voice
            assignments are preserved across structural edits.
          </p>
        </div>
      </div>
      {errorBanner && (
        <div className="mb-4 rounded-xl border border-magenta/30 bg-magenta/5 px-4 py-3 text-sm text-magenta">
          {errorBanner}
        </div>
      )}
      {analysisRunning && (
        <p data-testid="restructure-analysis-running" className="mb-4 text-sm text-ink/60">
          {ANALYSIS_RUNNING_REASON}
        </p>
      )}
      <RestructureChaptersPanel
        chapters={chapters}
        sentences={sentences}
        onMerge={handleMerge}
        onSplit={handleSplit}
        onReorder={handleReorder}
        onExclude={handleExclude}
        onRefreshTitles={handleRefreshTitles}
        onRename={setRenamingChapter}
        onBack={() => dispatch(uiActions.changeView('listen'))}
        busy={busy || analysisRunning}
      />
      <EditChapterTitleModal
        key={renamingChapter?.id ?? 'closed'}
        open={renamingChapter !== null}
        bookId={bookId}
        chapter={renamingChapter}
        onClose={() => setRenamingChapter(null)}
      />
    </div>
  );
}
