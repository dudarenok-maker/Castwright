/* fs-33 / fs-57 / fs-35 — "Detect emotions" split trigger for the manuscript
   header. Mirrors fs-58 "Review Script":
   - PRIMARY runs BOTH prosody passes (emotion backfill + instruct/vocalization)
     scoped to the CURRENT chapter, immediately — cheap/targeted, no confirm.
   - The ⌄ disclosure opens a menu whose "Detect whole book" runs both passes
     over the whole book behind the existing cost/consequence confirm popover.

   Scope comes from the store (ui.stage.currentChapterId + manuscript.sentences),
   as bookId already does. The `chapterId` prop, when passed, is used instead
   of the store's chapter: manuscript.tsx passes the chapter it shows, which
   the stage may not name (#6398). Both scopes
   share one AbortController + the bookId-keyed prosody substage lock, so only
   one runs at a time. Per-chapter is manual only; neither scope ever writes
   the prosodyAnnotated watermark true (that stays the layout.tsx
   auto-trigger's job), and it does not write false as a run starts. A run of
   either scope that skipped lines writes it false, which is what makes the
   layout re-run the book on its next open (#3435). */

import { useEffect, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { useAppDispatch, useAppSelector, type RootState } from '../store';
import { selectHoldsBook, selectIsOpenBook, stageNamesBook } from '../store/open-book';
import { selectLoadedBook } from '../store/loaded-book-slice';
import { selectCastReadOnly } from '../store/book-busy-slice';
import { refuseIfManuscriptEditsLocked } from '../store/restructure-lock';
import { DetectEmotionsError, DetectInstructError } from '../lib/api';
import { notificationsActions } from '../store/notifications-slice';
import {
  runProsodyPasses,
  buildProsodyProgressPayload,
  markProsodyUnfinished,
  type SubstageDetail,
} from '../store/prosody-thunk';
import { prosodyActions } from '../store/prosody-slice';
import { selectAnalysisBusyForBook, selectBookRestructuring } from '../store/analysis-substage-selectors';
import { IconSparkle, IconArrowDn } from '../lib/icons';
import { formatSubstageDetail } from '../lib/substage-progress-text';
import { SubstageProgressPill } from './substage-progress-pill';

type Phase = 'idle' | 'confirm' | 'running';

export function DetectEmotionsButton({
  disabled = false,
  chapterId,
}: {
  disabled?: boolean;
  chapterId?: number | null;
}) {
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const stage = useAppSelector(
    (s) => s.ui?.stage as { bookId?: string; currentChapterId?: number | null } | undefined,
  );
  const bookId = stage?.bookId ?? null;
  const currentChapterId =
    chapterId !== undefined ? chapterId : (stage?.currentChapterId ?? null);
  const currentChapterHasSentences = useAppSelector((s) =>
    currentChapterId == null
      ? false
      : s.manuscript.sentences.some((x) => x.chapterId === currentChapterId),
  );
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const [detail, setDetail] = useState<SubstageDetail | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /* #3400 — a book mid-restructure is not startable either: the restructure
     re-keys the sentences a run would snapshot. */
  const busy = useAppSelector((s) =>
    bookId ? selectAnalysisBusyForBook(s, bookId) || selectBookRestructuring(s, bookId) : false,
  );
  /* #3435 — the slices hold the stage's book. While its read is slow or
     failing they still hold the previous book, whose sentences the Manuscript
     view shows under this one: a run bound then would write that book's
     sentences and save them into this book. */
  const holdsBook = useAppSelector((s) => bookId != null && selectHoldsBook(s, bookId));

  // Close the ⌄ menu on an outside click or Escape (mirrors the Review Script menu).
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  if (!bookId) return null;

  const run = async (scope: { chapterId?: number }) => {
    if (!selectHoldsBook(store.getState(), bookId)) return; // #3435 — see holdsBook
    /* #4098 — an analysis run (or its latched era) makes the book read-only: the
       persistence gate drops every manuscript save at build time, so a run here
       would spend the analyzer quota and report tagged lines that never saved.
       Toast only; the buttons stay enabled. */
    if (refuseIfManuscriptEditsLocked(store.getState, dispatch)) {
      setMenuOpen(false);
      setPhase('idle');
      return;
    }
    setMenuOpen(false);
    setPhase('running');
    setProgress(0);
    setDetail(undefined);
    setError(null);
    setStatus('Starting…');
    const controller = new AbortController();
    abortRef.current = controller;
    dispatch(prosodyActions.setActive({ bookId, progress: 0, label: 'Detecting emotions' }));
    /* #3435 — the run is not aborted when the user leaves the book, and the
       server never writes these annotations: they land in the manuscript slice,
       which holds ONE book and is saved into the book the stage names. Bind the
       gate to the book at click time and apply only while the slices hold it
       AND the stage names it (same gate as the layout's auto-trigger). */
    const book = {
      bookId,
      manuscriptId: selectLoadedBook(store.getState()).loadedManuscriptId as string,
    };
    /* #3400 — a chapter restructure re-keys the sentences this run snapshotted,
       so a later annotation would land on the wrong line. The run ends when a
       restructure of its book BEGINS (the counter, not restructuringBookId:
       one can start and finish between two annotations). */
    const epoch = () => store.getState().ui.restructureEpochs[bookId] ?? 0;
    const startEpoch = epoch();
    const restructured = () => epoch() !== startEpoch;
    /* #7130 -- an analysis that began during the run replaces the lines it was made for, so it
       applies nothing more, even once the analysis is over. */
    let analysed = false;
    const unsubscribe = store.subscribe(() => {
      if (selectCastReadOnly(store.getState(), bookId)) analysed = true;
      if (restructured() && !controller.signal.aborted) controller.abort();
    });
    // Held while the book's restructure is in flight (a state.json write).
    const markUnfinished = () => markProsodyUnfinished(store, bookId);
    // #4098 — an era that rose mid-run: its annotations are counted as skipped.
    let readOnlySkipped = false;
    const toastRestructured = () =>
      dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message:
            'Emotion detection stopped because the chapters were restructured — the rest will be filled in the next time you open the book.',
        }),
      );
    try {
      const { totalAnnotations, totalChapters, skipped } = await runProsodyPasses(bookId, {
        dispatch,
        signal: controller.signal,
        chapterId: scope.chapterId,
        canApply: () => {
          const s = store.getState();
          if (analysed || selectCastReadOnly(s, bookId)) {
            readOnlySkipped = true;
            return false;
          }
          return (
            !restructured() && selectIsOpenBook(s, book) && stageNamesBook(s.ui.stage, book) === true
          );
        },
        onProgress: (fraction, d) => {
          setProgress(fraction);
          setDetail(d);
          dispatch(prosodyActions.updateProgress(buildProsodyProgressPayload(bookId, fraction, d)));
        },
        onStatus: (label) => setStatus(label),
        onThrottle: () => setStatus('Waiting on the analyzer rate limit…'),
      });
      const lines = `${totalAnnotations} line${totalAnnotations === 1 ? '' : 's'}`;
      if (restructured()) {
        markUnfinished();
        toastRestructured();
        setStatus(null);
      } else if (skipped > 0) {
        /* #3435 (PR #3505 review passes 6-7) — mark the book unfinished
           (false, not cleared: the layout re-runs only an explicit false) so
           it is re-run (fill-only) the next time it is opened, and say so
           in a toast: leaving the book unmounts this button, so a status line
           here would never be seen. */
        markUnfinished();
        dispatch(
          notificationsActions.pushToast({
            kind: 'warn',
            message: readOnlySkipped
              ? 'Some detected emotions were not saved because the book was being analysed again — they will be filled in the next time you open the book.'
              : 'Some detected emotions were not saved because you left the book — they will be filled in the next time you open it.',
          }),
        );
        setStatus(null);
      } else {
        setStatus(
          scope.chapterId != null
            ? `Tagged ${lines} in this chapter.`
            : `Tagged ${lines} across ${totalChapters} chapter${totalChapters === 1 ? '' : 's'}.`,
        );
      }
      setPhase('idle');
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        if (restructured()) {
          markUnfinished();
          toastRestructured();
        }
        setStatus(null);
        setPhase('idle');
      } else if (e instanceof DetectEmotionsError && e.code === 'no_attribution') {
        setError('Run analysis first — there are no attributed lines to tag.');
        setPhase('idle');
      } else if (e instanceof DetectInstructError) {
        setError(e.message);
        setPhase('idle');
      } else {
        setError((e as Error).message);
        setPhase('idle');
      }
    } finally {
      unsubscribe();
      dispatch(prosodyActions.clear({ bookId }));
      abortRef.current = null;
    }
  };

  if (phase === 'running') {
    const detailText = detail ? formatSubstageDetail(detail) : null;
    return (
      <SubstageProgressPill
        testId="detect-emotions-progress"
        detailTestId="detect-emotions-progress-detail"
        status={status ?? 'Detecting…'}
        detailText={detailText}
        percent={Math.round(progress * 100)}
        labelClassName="text-ink/70 max-w-[14rem] truncate"
        onCancel={() => abortRef.current?.abort()}
      />
    );
  }

  const primaryDisabled =
    disabled || busy || !holdsBook || currentChapterId == null || !currentChapterHasSentences;
  const wholeBookDisabled = disabled || busy || !holdsBook;

  return (
    <div ref={menuRef} className="relative shrink-0 inline-flex items-stretch">
      <button
        type="button"
        data-testid="detect-emotions-button"
        disabled={primaryDisabled}
        onClick={() => void run({ chapterId: currentChapterId ?? undefined })}
        title={
          primaryDisabled
            ? 'Analyse this chapter first to detect emotions'
            : 'Detect per-quote delivery emotions and natural reactions in this chapter'
        }
        className="inline-flex items-center gap-2 px-4 min-h-11 fine-pointer:min-h-0 rounded-l-full border border-ink/15 text-sm font-semibold text-ink hover:bg-ink/5 disabled:opacity-40"
      >
        <IconSparkle className="w-4 h-4 text-magenta" />
        Detect emotions
      </button>
      <button
        type="button"
        data-testid="detect-emotions-menu-toggle"
        disabled={wholeBookDisabled}
        aria-label="Detect emotions options"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((o) => !o)}
        className="inline-flex items-center justify-center px-2 min-h-11 fine-pointer:min-h-0 rounded-r-full border border-l-0 border-ink/15 text-ink/60 hover:bg-ink/5 hover:text-ink disabled:opacity-40"
      >
        <IconArrowDn className="w-4 h-4" />
      </button>

      {error && (
        <span data-testid="detect-emotions-error" className="ml-2 self-center text-xs text-magenta">
          {error}
        </span>
      )}
      {status && phase === 'idle' && !error && (
        <span data-testid="detect-emotions-done" className="ml-2 self-center text-xs text-ink/60">
          {status}
        </span>
      )}

      {menuOpen && (
        <div className="absolute top-full left-0 mt-2 z-50 w-72 rounded-2xl border border-ink/10 bg-white picker-surface shadow-float p-3 space-y-2">
          <p className="text-[11px] uppercase tracking-wider font-semibold text-ink/60">
            Detect scope
          </p>
          <button
            type="button"
            data-testid="detect-emotions-wholebook"
            disabled={wholeBookDisabled}
            onClick={() => {
              setMenuOpen(false);
              setPhase('confirm');
            }}
            className="w-full text-left px-3 min-h-11 fine-pointer:min-h-0 py-2 rounded-xl hover:bg-ink/5 text-sm font-medium text-ink disabled:opacity-50"
          >
            Detect whole book
            <span className="block text-xs font-normal text-ink/60">
              All included chapters — uses more analyzer quota
            </span>
          </button>
        </div>
      )}

      {phase === 'confirm' && (
        <span
          role="dialog"
          aria-label="Detect emotions"
          className="absolute z-50 left-0 top-full mt-2 w-72 rounded-xl border border-ink/10 bg-white picker-surface shadow-lg p-3 text-left"
        >
          <p className="text-xs text-ink/70 leading-snug">
            Run an LLM pass over all included chapters to detect per-quote delivery emotions and
            add natural reactions — a gasp, sigh, or laugh — to the text where the scene calls
            for it. This uses your analyzer quota and can take a few minutes on a long book.
            Hand-set emotions are never overwritten; sentences you have edited are skipped.
          </p>
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setPhase('idle')}
              className="px-3 py-1.5 text-xs text-ink/60 hover:text-ink"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="detect-emotions-confirm"
              onClick={() => void run({})}
              className="px-3 py-1.5 rounded-full bg-ink text-canvas text-xs font-semibold hover:bg-ink/90"
            >
              Detect emotions
            </button>
          </div>
        </span>
      )}
    </div>
  );
}
