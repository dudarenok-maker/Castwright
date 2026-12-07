import { describe, it, expect } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { uiSlice, uiActions } from './ui-slice';
import { revisionsSlice, revisionsActions } from './revisions-slice';
import { notificationsSlice } from './notifications-slice';
import { revisionPlayerMiddleware } from './revision-player-middleware';

const F = '000000000000001-a';
const state = (rev: number, entries: Array<[string, number]>) => ({ bookId: 'A', fileId: F, rev, pending: entries.map(([id, ch]) => ({ id, chapterId: ch, characterId: 'c', segments: [] })), dismissed: [], acceptedSelections: {}, timeline: {} });
function makeStore() {
  const store = configureStore({ reducer: { ui: uiSlice.reducer, revisions: revisionsSlice.reducer, notifications: notificationsSlice.reducer }, middleware: (g) => g().concat(revisionPlayerMiddleware) });
  store.dispatch(uiActions.openBook({ id: 'A', status: 'complete' } as never));
  store.dispatch(revisionsActions.applyServerState(state(1, [['r1', 3], ['r2', 5]])));
  return store;
}
const preview = (ch: number) => ({ bookId: 'A', characterId: 'c', previewChapterId: ch, remainingChapterIds: [], reason: '', note: '' });
/* Chapter 7 has no cache entry in makeStore, so rule 1 stays quiet until a test adds one. */
const stubPreview = (completed?: { reviewOutcome?: 'recorded' | 'none' | 'failed'; stubFallback: boolean; owedEntryId?: string }) => ({
  ...preview(7), stub: { id: 'revision:7:c', chapterId: 7, characterId: 'c', segments: [] }, ...(completed ? { completed } : {}),
});
const toastMessages = (s: ReturnType<typeof makeStore>) => s.getState().notifications.toasts.map((t) => t.message);

describe('revisionPlayerMiddleware (plan 286)', () => {
  it('a server entry vanishing (another tab) closes the player and clears a preview tied to it, with one toast', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false } }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5]]), drift: [] }));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen).toBeNull();
    expect(toastMessages(store)).toEqual(['This preview was resolved elsewhere']);
  });
  it('a still-rendering preview (no completed) owns no entry: the open entry vanishing with no survivor closes the player but keeps the preview, no toast', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen(preview(3)));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5]]), drift: [] }));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it("does not fire during the user's own op (revisionOpInFlight)", () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen(preview(3)));
    store.dispatch(uiActions.beginRevisionOp());
    store.dispatch(revisionsActions.applyServerState(state(2, [['r2', 5]])));
    expect(store.getState().ui.openRevision).not.toBeNull();
    expect(store.getState().ui.previewRegen).not.toBeNull();
    expect(toastMessages(store)).toEqual([]);
  });
  it("#5034 — the owed entry in ANOTHER book's cache never clears a details-pending preview's flag", () => {
    const store = makeStore(); // active book A, cache holds r1 for chapter 3
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), bookId: 'B', completed: { stubFallback: false, detailsPending: true, owedEntryId: 'r1' } }));
    expect(store.getState().ui.previewRegen?.completed?.detailsPending).toBe(true);
  });
  it('#5034 — exactly the owed entry clears a details-pending preview\'s flag; another entry for its chapter does not', () => {
    const store = makeStore(); // cache holds r1 (chapter 3), r2 (chapter 5)
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, detailsPending: true, owedEntryId: 'rOwed' } }));
    expect(store.getState().ui.previewRegen?.completed?.detailsPending).toBe(true); // r1 is for the chapter but not owed
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['rOwed', 3]]), drift: [] }));
    expect(store.getState().ui.previewRegen?.completed).toEqual({ stubFallback: false, detailsPending: undefined, owedEntryId: 'rOwed' });
  });
  it('#5034 — a frame with no owed id (an older server) never clears the flag', () => {
    const store = makeStore();
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, detailsPending: true } }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['r9', 3]]), drift: [] }));
    expect(store.getState().ui.previewRegen?.completed?.detailsPending).toBe(true);
  });
  it('#5034 — while the owed entry is awaited, an older entry open in the player vanishing closes it but never drops the preview', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, detailsPending: true } })); // no owed id: the skip is what holds it
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5]]), drift: [] }));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it("#5034 — an older entry open in the player swapped for the preview's own in one poll switches the player to it and keeps the preview", () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, detailsPending: true, owedEntryId: 'rOwed' } }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5], ['rOwed', 3]]), drift: [] })); // recordPending replaced r1 with rOwed
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rOwed', chapterId: 3 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(store.getState().ui.previewRegen?.completed?.detailsPending).toBeUndefined(); // the owed entry was seen
    expect(toastMessages(store)).toEqual([]);
  });
  it('#5034 — once seen, the owed entry vanishing while open drops the preview with one toast', () => {
    const store = makeStore();
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5], ['rOwed', 3]]), drift: [] }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, detailsPending: true, owedEntryId: 'rOwed' } }));
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'rOwed', chapterId: 3 }));
    expect(store.getState().ui.previewRegen?.completed?.detailsPending).toBeUndefined();
    store.dispatch(revisionsActions.applyPoll({ ...state(3, [['r2', 5]]), drift: [] }));
    expect(store.getState().ui.previewRegen).toBeNull();
    expect(toastMessages(store)).toEqual(['This preview was resolved elsewhere']);
  });
  it('#5396 (a) — a recorded preview: an older entry open swapped for its owed entry switches the player, keeps the preview, no toast', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, owedEntryId: 'rOwed' } }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5], ['rOwed', 3]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rOwed', chapterId: 3 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it('#5396 (b) — a preview naming no entry: the open entry swapped for another of its chapter switches the player and keeps the preview', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen(preview(3)));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5], ['r7', 3]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r7', chapterId: 3 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it("#5396 (c) — the preview's own entry swapped for a later one switches the player and drops the preview with one toast", () => {
    const store = makeStore();
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5], ['rOwed', 3]]), drift: [] }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, owedEntryId: 'rOwed' } }));
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'rOwed', chapterId: 3 }));
    store.dispatch(revisionsActions.applyPoll({ ...state(3, [['r2', 5], ['rSplice', 3]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rSplice', chapterId: 3 });
    expect(store.getState().ui.previewRegen).toBeNull();
    expect(toastMessages(store)).toEqual(['This preview was resolved elsewhere']);
  });
  it('#5396 (d) — an entry of another chapter swapped for its chapter\'s survivor switches the player and leaves a chapter-3 preview alone', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r2', chapterId: 5 }));
    store.dispatch(uiActions.setPreviewRegen(preview(3)));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['r8', 5]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r8', chapterId: 5 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it("#5396 (e) — during the user's own op a swap changes nothing", () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen(preview(3)));
    store.dispatch(uiActions.beginRevisionOp());
    store.dispatch(revisionsActions.applyServerState(state(2, [['r2', 5], ['r7', 3]])));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r1', chapterId: 3 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it("#5396 — two same-chapter entries survive: the player follows the preview's own, not the first", () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(3), completed: { stubFallback: false, owedEntryId: 'rOwed' } }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r2', 5], ['rOther', 3], ['rOwed', 3]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'rOwed', chapterId: 3 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
  });
  it('a vanishing entry unrelated to the preview closes the player but keeps the preview', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r2', chapterId: 5 }));
    store.dispatch(uiActions.setPreviewRegen(preview(3)));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3]]), drift: [] }));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(3);
    expect(toastMessages(store)).toEqual([]);
  });
  it('a vanishing entry with no preview closes silently (OD16)', () => {
    const store = makeStore();
    store.dispatch(uiActions.setOpenRevision({ kind: 'server', revisionId: 'r1', chapterId: 3 }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, []), drift: [] }));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(toastMessages(store)).toEqual([]);
  });
  it("a poll on the stub's own book never closes it (the stub is never in the cache)", () => {
    const store = makeStore();
    store.dispatch(uiActions.setPreviewRegen(stubPreview()));
    store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, []), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' });
    expect(store.getState().ui.previewRegen?.stub?.id).toBe('revision:7:c');
  });
  it('OD28 — navigating to another book hides an open stub player but keeps the preview', () => {
    const store = makeStore();
    store.dispatch(uiActions.setPreviewRegen(stubPreview({ reviewOutcome: 'none', stubFallback: true })));
    store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    store.dispatch(uiActions.openBook({ id: 'B', status: 'complete' } as never));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.stub?.id).toBe('revision:7:c');
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'none', stubFallback: true });
    expect(toastMessages(store)).toEqual([]);
  });
  it('#11 — a cache entry for the preview chapter supersedes an open stub: the player switches to it', () => {
    const store = makeStore();
    store.dispatch(uiActions.setPreviewRegen(stubPreview({ reviewOutcome: 'recorded', stubFallback: true })));
    store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['r2', 5], ['r9', 7]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r9', chapterId: 7 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(7); // the preview survives: Approve still fans out
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'recorded', stubFallback: false });
    expect(toastMessages(store)).toEqual([]);
  });
  it('#5396 — a recorded preview naming its owed entry keeps its stub against another entry for the chapter, and yields to the owed one', () => {
    const store = makeStore();
    store.dispatch(uiActions.setPreviewRegen(stubPreview({ reviewOutcome: 'recorded', stubFallback: true, owedEntryId: 'r9' })));
    store.dispatch(uiActions.setOpenRevision({ kind: 'preview-stub' }));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['r2', 5], ['r8', 7]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'preview-stub' });
    expect(store.getState().ui.previewRegen?.stub).toBeDefined();
    expect(store.getState().ui.previewRegen?.completed?.stubFallback).toBe(true);
    store.dispatch(revisionsActions.applyPoll({ ...state(3, [['r1', 3], ['r2', 5], ['r8', 7], ['r9', 7]]), drift: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r9', chapterId: 7 });
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(store.getState().ui.previewRegen?.completed?.stubFallback).toBe(false);
  });
  it('#11 — with the player closed, the entry still replaces the stub marker', () => {
    const store = makeStore();
    store.dispatch(uiActions.setPreviewRegen(stubPreview({ reviewOutcome: 'recorded', stubFallback: true })));
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['r2', 5], ['r9', 7]]), drift: [] }));
    expect(store.getState().ui.openRevision).toBeNull();
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(store.getState().ui.previewRegen?.completed).toEqual({ reviewOutcome: 'recorded', stubFallback: false });
  });
  it('OD30 — a stub opened while the cache already holds an entry for its chapter opens that entry instead, in the same dispatch', () => {
    const store = makeStore();
    store.dispatch(revisionsActions.applyPoll({ ...state(2, [['r1', 3], ['r2', 5], ['r9', 7]]), drift: [] }));
    store.dispatch(uiActions.setPreviewRegen({ ...preview(7), completed: { reviewOutcome: 'recorded', stubFallback: true } }));
    store.dispatch(uiActions.openPreviewStub({ id: 'revision:7:c', chapterId: 7, characterId: 'c', segments: [] }));
    expect(store.getState().ui.openRevision).toEqual({ kind: 'server', revisionId: 'r9', chapterId: 7 });
    expect(store.getState().ui.previewRegen?.previewChapterId).toBe(7); // preview mode: Approve still fans out (Task 22)
    expect(store.getState().ui.previewRegen?.stub).toBeUndefined();
    expect(toastMessages(store)).toEqual([]);
  });
});
