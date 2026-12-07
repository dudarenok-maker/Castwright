import type { PreviewRegenCtx } from './ui-slice';

/* #5034 — whether `entry` is the active book's preview's own A/B entry. A preview that names its
   owed entry (`completed.owedEntryId`) owns that exact entry and no other (an older or later entry
   for the same chapter, a splice's, is not it); with no id (a recorded preview, or an older server)
   OD30's chapter match applies. A preview that has not completed (no `completed`: its render is still
   queued or running) has recorded no entry, so it owns none (ruling (a), #5400). Same rule as revision-player-middleware. Shared by Layout and
   `runOp` (revisions-thunks) so a failed op on a foreign entry cannot cancel the preview (#5400). */
export function isPreviewEntry(
  preview: PreviewRegenCtx | null,
  bookId: string | null,
  entry: { id: string; chapterId: number },
): boolean {
  if (!preview?.completed || preview.bookId !== bookId || preview.previewChapterId !== entry.chapterId) return false;
  /* The preview's own stub is its entry (OD23 keeps the stub for a recorded preview; #5396). */
  if (preview.stub && entry.id === preview.stub.id) return true;
  const owed = preview.completed.owedEntryId;
  return owed ? entry.id === owed : true;
}
