/* The manuscript-edits.json read of the emptied-chapter mark (#5319). It lives
   here because analysis.ts must not spell the path for this kind of read:
   `analysis.edits-routing.guard.test.ts` pins every `manuscriptEditsJsonPath(`
   site in analysis.ts to the ordered write queue. */

import { emptiedChapterIds } from './emptied-chapters.js';
import { manuscriptEditsJsonPath } from './paths.js';
import { readJson } from './state-io.js';

/** The book's mark; no file or no field is undefined, a malformed field rejects. */
export async function readEmptiedChapterIds(bookDir: string): Promise<number[] | undefined> {
  return emptiedChapterIds(
    await readJson<{ emptiedChapterIds?: unknown }>(manuscriptEditsJsonPath(bookDir)),
  );
}
