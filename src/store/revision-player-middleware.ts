/* Plan 286 (D6, spec §4; pass 3 #1/#11; OD28) — the A/B player shows one
   server entry or the preview stub. Three rules, in order:
   1. a server entry for the preview supersedes its stub (Approve must accept
      that entry, not fan out around it): the chapter's entry, or, when the
      preview names its owed entry, only that one (#5396);
   2. the stub is shown only on its own book — leaving hides it, never clears it;
   3. a server entry that leaves the cache while no op of the user's own is in
      flight (another tab resolved it, or a poll dropped it) switches the player
      to the chapter's surviving entry, or closes it when none survives; it
      clears a preview tied to that chapter with one toast when the preview's
      own entry vanished, or, for a preview naming none, when none survives
      (#5396 part 2). */
import type { Middleware } from '@reduxjs/toolkit';
import { uiActions, selectActivePreviewStub, type UiState } from './ui-slice';
import { selectActivePending, type RevisionsState } from './revisions-slice';
import { notificationsActions } from './notifications-slice';
import { isPreviewEntry } from './preview-entry';

type Root = { ui: UiState; revisions: RevisionsState };

export const revisionPlayerMiddleware: Middleware = (store) => (next) => (action) => {
  const result = next(action);
  const s = store.getState() as Root;
  const open = s.ui.openRevision;
  const preview = s.ui.previewRegen;
  const active = (s.ui.stage as { bookId?: string }).bookId ?? null;

  /* #5034 -- a take_details_pending preview waits for the entry its frame named (`owedEntryId`).
     Whichever path first puts exactly that entry in the active cache (the poll or the refetch), from
     then on its absence means resolved elsewhere (OD29), so the flag that suspends the drop is
     cleared here. Any other entry for the chapter (an older undecided one, a later splice's) is not
     the owed one and clears nothing; with no id (an older server) nothing ever clears it. */
  const owed = preview?.completed?.owedEntryId;
  if (
    preview?.completed?.detailsPending &&
    preview.bookId === active &&
    selectActivePending(s).some((p) => p.id === owed)
  ) {
    store.dispatch(uiActions.setPreviewRegen({ ...preview, completed: { ...preview.completed, detailsPending: undefined } }));
    return result;
  }

  if (preview?.stub && preview.bookId === active) {
    const entry = selectActivePending(s).find((p) => isPreviewEntry(preview, active, p));
    if (entry) {
      /* Switch the player first: rule 2 would otherwise hide a stub player
         the moment the stub is dropped. The re-entry this dispatch causes
         runs rule 1 again and drops the stub; `now` below sees that. */
      if (open?.kind === 'preview-stub') {
        store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: entry.id, chapterId: entry.chapterId }));
      }
      const now = (store.getState() as Root).ui.previewRegen;
      if (now?.stub) {
        store.dispatch(uiActions.setPreviewRegen({
          ...now,
          stub: undefined,
          ...(now.completed ? { completed: { ...now.completed, stubFallback: false } } : {}),
        }));
      }
      return result;
    }
  }

  if (!open) return result;
  if (open.kind === 'preview-stub') {
    if (!selectActivePreviewStub(s)) store.dispatch(uiActions.setOpenRevision(null));
    return result;
  }

  if (s.ui.revisionOpInFlight) return result;
  if (selectActivePending(s).some((p) => p.id === open.revisionId)) return result;
  /* #5396 part 2 — the server keeps one pending entry per chapter, so an entry that leaves the cache
     while another of the same chapter is there was swapped, not resolved: the player follows the
     survivor (the preview's own if it is one) instead of closing. */
  const survivors = selectActivePending(s).filter((p) => p.chapterId === open.chapterId);
  const survivor = survivors.find((p) => isPreviewEntry(preview, active, p)) ?? survivors[0];
  store.dispatch(uiActions.setOpenRevision(survivor ? { kind: 'server', revisionId: survivor.id, chapterId: survivor.chapterId } : null));
  /* A preview that names its own entry (#5034) is resolved only when THAT entry left the cache: an
     older entry for the chapter that vanishes while the player shows it (a poll swaps it for the
     preview's own, in one write) is not the preview's. One that names none is resolved only when no
     entry for its chapter survives. While the owed entry is still awaited (`detailsPending`),
     nothing the player shows is resolved. A preview still rendering (no `completed`) has recorded
     no entry, so nothing the player shows is its own. */
  const own = preview?.completed?.owedEntryId;
  if (
    preview?.completed &&
    preview.bookId === active &&
    preview.previewChapterId === open.chapterId &&
    !preview.completed?.detailsPending &&
    (own ? own === open.revisionId : !survivor)
  ) {
    store.dispatch(uiActions.setPreviewRegen(null));
    store.dispatch(notificationsActions.pushToast({ kind: 'info', message: 'This preview was resolved elsewhere', dedupeKey: 'preview-resolved-elsewhere' }));
  }
  return result;
};
