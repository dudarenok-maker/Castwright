/* #6933 -- the saved lines as a render, a re-record and an audio repair take them. Each step that
   read manuscript-edits.json for itself could find it hidden: the lines from before the user's
   changes would be spoken, or every cached line of the book dropped. So it is read once, patiently,
   and the cache copy and the emptied-chapter marks both come from that one read.

   It can wait up to 1 s: call it before the work on a chapter starts, holding no lock. */

import { loadAnalysisCache, type AnalysisCache } from '../store/analysis-cache.js';
import { refreshCacheFromSavedEdits } from '../store/analysis-cache-rebuild.js';
import { readEditsPatiently, type EditsContent } from './edits-read.js';
import { honouredEmptiedChapterIds } from './emptied-chapters-io.js';
import type { BookStateJson } from './scan.js';

export interface RenderLinesHandlers {
  /** A damaged or held file. Without a handler the error is thrown; with one the cached lines are
      used. */
  onReadError?: (e: unknown) => void;
  /** The copy into the cache failed; the cached lines are used. */
  onCopyError: (e: unknown) => void;
}

export interface LinesForRender {
  analysis: AnalysisCache;
  /** The honoured emptied-chapter marks of the same read. A malformed mark is none, after
      `onError` is told. */
  emptiedIds: (onError: (e: unknown) => void) => Promise<Set<number>>;
}

export async function loadLinesForRender(
  bookDir: string,
  state: BookStateJson,
  handlers: RenderLinesHandlers,
): Promise<LinesForRender> {
  const read = await readEditsPatiently(bookDir, state);
  if (read.kind === 'corrupt' || read.kind === 'unreadable') {
    if (!handlers.onReadError) throw read.error;
    handlers.onReadError(read.error);
  }
  const edits = read.kind === 'ok' ? ((read.value ?? null) as EditsContent | null) : null;
  if (edits) {
    /* Plan 287 — overlay: keeps a `[]` take and an excluded chapter's take.
       Plan 290 — skipped while the edits predate the chapter list. */
    await refreshCacheFromSavedEdits(state, bookDir, {
      edits,
      excludedChapterIds: state.chapters.filter((c) => c.excluded).map((c) => c.id),
    }).catch(handlers.onCopyError);
  }
  const analysis = await loadAnalysisCache(state.manuscriptId);
  return {
    analysis,
    emptiedIds: (onError) => honouredEmptiedChapterIds(state, analysis, bookDir, onError, edits),
  };
}
