/* The manuscript-edits.json read of the emptied-chapter mark (#5319). It lives
   here because analysis.ts must not spell the path for this kind of read:
   `analysis.edits-routing.guard.test.ts` pins every `manuscriptEditsJsonPath(`
   site in analysis.ts to the ordered write queue. */

import { reachedConfirm, type AnalysisCache } from '../store/analysis-cache.js';
import { emptiedChapterIds } from './emptied-chapters.js';
import { manuscriptEditsJsonPath } from './paths.js';
import { readJson } from './state-io.js';

/** The book's mark; no file or no field is undefined, a malformed field rejects. */
export async function readEmptiedChapterIds(bookDir: string): Promise<number[] | undefined> {
  return emptiedChapterIds(
    await readJson<{ emptiedChapterIds?: unknown }>(manuscriptEditsJsonPath(bookDir)),
  );
}

/** The mark, once it speaks: only a book that has reached Confirm honours it (before
 *  that the chapter is re-attributed), and not while the saved edits predate the chapter
 *  list (`sentencesPredateChapters`: the mark's ids are keyed to the older list, so they
 *  would name whatever chapter now holds them -- the same refusal the cache refresh
 *  makes). One gate for every reader -- generation, the GET, the export and the library
 *  scan -- so they cannot drift. A mark that cannot be read is none, after `onError` is
 *  told. */
export async function honouredEmptiedChapterIds(
  state: { castConfirmed?: boolean; sentencesPredateChapters?: boolean } | null | undefined,
  cache: AnalysisCache,
  bookDir: string,
  onError?: (e: unknown) => void,
  /* #6933 -- the edits the caller has already read (null: there are none), so that a file hidden
     since cannot lose the mark. Left out, the file is read here. */
  edits?: { emptiedChapterIds?: unknown } | null,
): Promise<Set<number>> {
  if (!reachedConfirm(state, cache) || state?.sentencesPredateChapters === true) return new Set();
  const read = async () =>
    edits === undefined ? readEmptiedChapterIds(bookDir) : emptiedChapterIds(edits);
  return new Set(
    await read().catch((e) => {
      onError?.(e);
      return undefined;
    }),
  );
}
