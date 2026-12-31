/* Plan 286 — the profile-regen preview's side effects, as thunks (moved out
   of layout.tsx so they run only after a confirmed accept, under the
   preview's own bookId). */
import type { AppDispatch, RootState } from './index';
import { api } from '../lib/api';
import { RevisionOpFailure } from '../lib/revision-op-failure';
import { uiActions, type PreviewRegenCtx } from './ui-slice';
import { changeLogActions } from './change-log-slice';
import { notificationsActions } from './notifications-slice';
import { enqueueQueueEntries } from './queue-thunks';
import { buildCharacterRegenEvent } from '../lib/change-log';
import { REVISION_COPY, activeBookId } from './revisions-thunks';
import { selectHoldsBook } from './open-book';
import { selectHoldsChapterRows } from './loaded-book-slice';
import { renderedStampsStale } from './rendered-stamps-refresh';

const rand = () => Math.random().toString(36).slice(2, 8);

export function startPreviewRegen(args: { bookId: string; characterId: string; characterName: string; chapterIds: number[]; reason: string; note: string }) {
  return async (dispatch: AppDispatch): Promise<void> => {
    const [previewChapterId, ...remainingChapterIds] = args.chapterIds;
    if (previewChapterId === undefined) return;
    dispatch(uiActions.setPreviewRegen({ bookId: args.bookId, characterId: args.characterId, previewChapterId, remainingChapterIds, reason: args.reason, note: args.note }));
    await dispatch(enqueueQueueEntries([{
      id: `regen-preview-${args.bookId}-${args.characterId}-${previewChapterId}-${rand()}`,
      bookId: args.bookId,
      chapterId: previewChapterId,
      scope: 'this',
      review: { characterId: args.characterId, triggeredBy: `${args.characterName} voice change` },
    }]));
  };
}

export function approvePreviewSideEffects(preview: PreviewRegenCtx) {
  return async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    dispatch(uiActions.setPreviewRegen(null));
    /* The change log and the cast are the OPEN book's — persistence saves the
       log to whichever book the stage has open — so a preview approved after
       switching books must not log into the wrong one. The stage alone is not
       enough: between a switch and the new book's state read landing, the
       slices still hold the PREVIOUS book while the stage already names the
       new one, and appending then would overwrite its change-log.json with the
       old book's history. The loaded-book pair moves in the same hydrate tick as
       the change log, so both must name preview.bookId. The fan-out below is
       keyed on preview.bookId and is still correct cross-book. */
    const state = getState();
    /* #3919 — the ids were captured when the preview started; a chapter
       excluded since renders nothing, so it is neither logged nor enqueued.
       When the slices hold another book nothing here can tell: only the
       Generate toggle drops the id from the preview then, so the fan-out may
       still name an excluded chapter (the server skips it). */
    const excludedIds = selectHoldsChapterRows(state, preview.bookId)
      ? new Set(state.chapters.chapters.filter((c) => c.excluded).map((c) => c.id))
      : new Set<number>();
    const remainingChapterIds = preview.remainingChapterIds.filter((id) => !excludedIds.has(id));
    const character = activeBookId(state) === preview.bookId && selectHoldsBook(state, preview.bookId)
      ? state.cast.characters.find((c) => c.id === preview.characterId)
      : undefined;
    if (character) {
      dispatch(changeLogActions.appendLogEvent(buildCharacterRegenEvent({
        character, chapterIds: [preview.previewChapterId, ...remainingChapterIds], reason: preview.reason, note: preview.note,
      })));
    }
    if (remainingChapterIds.length === 0) return;
    const r = rand();
    await dispatch(enqueueQueueEntries(remainingChapterIds.map((chId) => ({
      id: `regen-rest-${preview.bookId}-${preview.characterId}-${chId}-${r}`, bookId: preview.bookId, chapterId: chId, scope: 'this' as const,
    }))));
    if (activeBookId(getState()) === preview.bookId) dispatch(uiActions.changeView('generate'));
  };
}

export function restoreUnrecordedPreview(preview: PreviewRegenCtx) {
  return async (dispatch: AppDispatch, getState: () => RootState): Promise<void> => {
    /* Settle only what THIS restore acted on: the user may have switched books
       or opened another entry while the request ran. The preview slot is a
       single global, so "still this preview" (book + chapter + character) is
       the identity of the stub player it owns (the stub carries no id). */
    const close = () => {
      const { previewRegen: cur, openRevision: open } = getState().ui;
      if (!cur || cur.bookId !== preview.bookId || cur.previewChapterId !== preview.previewChapterId || cur.characterId !== preview.characterId) return;
      dispatch(uiActions.setPreviewRegen(null));
      if (activeBookId(getState()) === preview.bookId && open?.kind === 'preview-stub') dispatch(uiActions.setOpenRevision(null));
    };
    if (!preview.stub?.hasPreviousAudio) return close();
    dispatch(uiActions.beginRevisionOp());
    try {
      await api.restorePreviousUnrecorded({ bookId: preview.bookId, chapterId: preview.previewChapterId });
      close();
      dispatch(renderedStampsStale({ bookId: preview.bookId, chapterId: preview.previewChapterId }));
    } catch (err) {
      const code = err instanceof RevisionOpFailure ? err.code : 'network';
      const [kind, message] =
        code === 'has_revision' ? (['warn', REVISION_COPY.hasRevision] as const)
        : code === 'chapter_busy' ? (['warn', REVISION_COPY.busy] as const)
        : (['error', REVISION_COPY.restoreFailed] as const);
      dispatch(notificationsActions.pushToast({ kind, message, dedupeKey: `preview-restore-${code}` }));
    } finally {
      dispatch(uiActions.endRevisionOp());
    }
  };
}
