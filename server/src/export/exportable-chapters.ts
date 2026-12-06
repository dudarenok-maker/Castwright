/* #3507 — the chapters an export covers, shared by the route's pre-flight and
   every chapter-audio builder: non-excluded, sorted by id, minus a chapter with
   no narratable text and no live audio (generation skips it and counts it
   complete, so there is nothing to export for it).

   When that would leave nothing, nothing is dropped: each chapter then fails the
   caller's missing-audio check, so an empty archive is never written. A book
   with no manuscriptId, or an analysis cache that fails to load, drops nothing
   either. */

import { isNoTextChapter, loadAnalysisCache, reachedConfirm } from '../store/analysis-cache.js';
import { findChapterAudio } from '../workspace/chapter-take.js';
import { readEmptiedChapterIds } from '../workspace/emptied-chapters-io.js';
import { audioDir } from '../workspace/paths.js';
import type { BookStateJson } from '../workspace/scan.js';

export async function exportableChapters(
  bookDir: string,
  state: BookStateJson,
): Promise<BookStateJson['chapters']> {
  const included = [...state.chapters].filter((c) => !c.excluded).sort((a, b) => a.id - b.id);
  if (!state.manuscriptId) return included;
  let cache: Awaited<ReturnType<typeof loadAnalysisCache>>;
  try {
    cache = await loadAnalysisCache(state.manuscriptId);
  } catch {
    return included;
  }
  /* #5319 — a chapter the user emptied has no cache key; generation counts it
     complete like a no-text chapter, so it is left out the same way, once the book has
     reached Confirm (before it the chapter is re-attributed). */
  const emptied = new Set(
    reachedConfirm(state, cache) ? await readEmptiedChapterIds(bookDir).catch(() => undefined) : undefined,
  );
  const root = audioDir(bookDir);
  const covered = included.filter(
    (c) => !((isNoTextChapter(cache, c.id) || emptied.has(c.id)) && !findChapterAudio(root, c.slug)),
  );
  return covered.length > 0 ? covered : included;
}
