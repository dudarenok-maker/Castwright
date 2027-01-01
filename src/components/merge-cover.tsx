/* #6866 — over the page while characters are being merged (lib/page-lock.ts makes what is
   under it inert). It takes the pointer at once and shows its message after a moment, so a
   quick merge does not flash. */

import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useBlocker } from 'react-router';
import { useAppSelector } from '../store';
import { ignoreMovesOfZero, isReturnToHeldEntry } from '../lib/history-index';
import { DelayedSpinner } from './delayed-spinner';

/** Mounted beside Layout (routes/index.tsx): `useBlocker` needs the data router. */
export function MergeCover() {
  const merging = useAppSelector((s) => s.ui.mergingBookId);
  return merging ? <Cover /> : null;
}

function Cover() {
  /* Back and forward would leave the book; `inert` does not reach them. The move back to the
     book's own entry (lib/history-index.ts) is let through, and so is a move to the same page. */
  useEffect(() => ignoreMovesOfZero(), []);
  const blocker = useBlocker(
    ({ historyAction, currentLocation: from, nextLocation: to }) =>
      historyAction === 'POP' &&
      !isReturnToHeldEntry() &&
      (from.pathname !== to.pathname || from.search !== to.search),
  );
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
