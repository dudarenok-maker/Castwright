/* Toast stack — transient error / warn / info notifications.
 *
 * Mounted once at app shell level (in layout.tsx), reads the
 * notifications slice, renders a fixed bottom-right stack above the
 * mini-player. Each toast auto-dismisses after 6s; the cleanup
 * clearTimeout is required for React 18 strict-mode double-invoke
 * safety. A dedupe push (same `dedupeKey`) bumps `createdAt`, which
 * re-runs the effect via the [id, createdAt] deps and resets the
 * timer.
 *
 * role="status" on the stack puts it on aria-live polite — screen
 * readers will announce new toasts without interrupting focus. */

import { useEffect } from 'react';
import { useAppDispatch, useAppSelector } from '../store';
import { IconClose, IconWarning, IconCheck } from '../lib/icons';
import { helpHrefForFailureCode } from '../lib/router';
import { notificationsActions, selectToasts, type Toast } from '../store/notifications-slice';
import { VoiceNudgeToast } from './voice-nudge-toast';
import { ReasoningOverflowToast } from './reasoning-overflow-toast';
import { retryReviewScript } from '../store/script-review-thunk';

const AUTO_DISMISS_MS = 6000;

export function ToastStack() {
  const toasts = useAppSelector(selectToasts);
  if (toasts.length === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-[max(5rem,calc(var(--mini-player-h,0px)_+_0.75rem))] right-6 z-60 flex flex-col gap-2"
    >
      {toasts.map((t) =>
        /* #3084 F7 — a `fixes` toast is the persistent reasoning-overflow
           notification; it is checked BEFORE `nudge` because it is the more
           specific shape (no toast carries both today, but this ordering keeps
           that from becoming a silent loss if one ever does). */
        t.fixes?.length ? (
          <ReasoningOverflowToast key={t.id} toast={t} />
        ) : t.nudge ? (
          <VoiceNudgeToast key={t.id} toast={t} />
        ) : (
          <ToastItem key={t.id} toast={t} />
        ),
      )}
    </div>
  );
}

function ToastItem({ toast }: { toast: Toast }) {
  const dispatch = useAppDispatch();
  useEffect(() => {
    const id = window.setTimeout(() => {
      dispatch(notificationsActions.dismissToast(toast.id));
    }, AUTO_DISMISS_MS);
    return () => window.clearTimeout(id);
    // Effect re-runs when createdAt is bumped by a dedupe push so the
    // timer resets to the new 6s window.
  }, [toast.id, toast.createdAt, dispatch]);

  const kindClass =
    toast.kind === 'error'
      ? 'bg-rose-50 text-rose-900 border-rose-200'
      : toast.kind === 'warn'
        ? 'bg-amber-50 text-amber-900 border-amber-200'
        : 'bg-white text-ink border-ink/10';

  const Icon = toast.kind === 'info' ? IconCheck : IconWarning;
  const helpHref = helpHrefForFailureCode(toast.remediation?.errorCode);

  // fs-58 Task 9 — model_load_failed carries a serializable RetryReview
  // scope (bookId/wholeBook/chapterId/model); retryReviewScript re-reads
  // live sentences/cast/manuscript from the store at click time rather
  // than replaying whatever was current when the error fired.
  //
  // PR review round 5 — retryReviewScript returns false when it no-op'd
  // (manuscript/cast for the book aren't loaded, e.g. the user navigated
  // away). Only dismiss the toast when the retry actually launched;
  // otherwise leave it so the user can navigate back and retry, and nudge
  // them with a brief warn toast instead of a silent dead end.
  const onRetry = () => {
    if (!toast.retryReview) return;
    const { bookId, wholeBook, chapterId, model } = toast.retryReview;
    const launched = dispatch(retryReviewScript(bookId, { wholeBook, chapterId, model }));
    if (launched) {
      dispatch(notificationsActions.dismissToast(toast.id));
    } else {
      dispatch(
        notificationsActions.pushToast({
          kind: 'warn',
          message: 'Open the book to retry the review.',
        }),
      );
    }
  };

  return (
    <div
      className={`flex items-start gap-3 rounded-2xl border px-4 py-3 shadow-card min-w-[280px] max-w-[360px] fade-in ${kindClass}`}
    >
      <Icon className="w-4 h-4 mt-0.5 shrink-0" />
      <div className="flex-1">
        <p className="text-sm leading-snug">{toast.message}</p>
        {toast.remediation && (
          <p className="text-sm leading-snug mt-1.5">
            <span className="font-semibold">What to do:</span> {toast.remediation.text}
            {helpHref && (
              <>
                {' '}
                <a href={helpHref} className="underline font-semibold">
                  More help
                </a>
              </>
            )}
          </p>
        )}
      </div>
      {toast.retryReview && (
        <button
          type="button"
          onClick={onRetry}
          className="text-sm font-semibold underline shrink-0 min-h-[44px] fine-pointer:min-h-0"
        >
          Retry
        </button>
      )}
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={() => dispatch(notificationsActions.dismissToast(toast.id))}
        className="p-1 rounded-full hover:bg-ink/10 shrink-0"
      >
        <IconClose className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
