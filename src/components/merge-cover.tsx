/* #6866 — over the page while characters are being merged (lib/page-lock.ts makes what is
   under it inert). It takes the pointer at once and shows its message after a moment, so a
   quick merge does not flash. */

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useBlocker, useHref, useLocation } from 'react-router';
import { useAppSelector } from '../store';
import { DelayedSpinner } from './delayed-spinner';

/** Mounted beside Layout (routes/index.tsx): `useBlocker` needs the data router. */
export function MergeCover() {
  const merging = useAppSelector((s) => s.ui.mergingBookId);
  useScreenEntry(Boolean(merging));
  return merging ? <Cover /> : null;
}

/* A second Back that arrives before the blocker has undone the first gets past it: the
   address moves to an earlier entry and the screen stays. Once the merge is over, go back to
   the screen's own entry. An address the app has rewritten meanwhile is already right. */
function useScreenEntry(merging: boolean) {
  const screen = useRef('');
  screen.current = useHref(useLocation());
  const held = useRef<number | null>(null);
  useEffect(() => {
    if (merging) {
      held.current = window.history.state?.idx ?? null;
      return;
    }
    const entry = held.current;
    held.current = null;
    if (entry === null) return;
    /* Later: the merge's own navigation comes first. */
    const timer = setTimeout(() => {
      const at = window.history.state?.idx;
      if (window.location.hash !== screen.current && typeof at === 'number' && at !== entry)
        window.history.go(entry - at);
    }, 0);
    return () => clearTimeout(timer);
  }, [merging]);
}

function Cover() {
  /* Back and forward would leave the book; `inert` does not reach them. */
  const blocker = useBlocker(({ historyAction }) => historyAction === 'POP');
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker]);
  return createPortal(
    <div
      data-page-lock-cover
      data-testid="merge-cover"
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-[200] flex items-center justify-center p-4 has-[[role=status]]:bg-ink/40"
    >
      <div className="empty:hidden rounded-2xl bg-canvas px-10 shadow-card">
        <DelayedSpinner delayMs={300} label="Merging characters…" />
      </div>
    </div>,
    document.body,
  );
}
