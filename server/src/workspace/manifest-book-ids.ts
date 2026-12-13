/* The bookIds named by a book folder's export manifests. A book renamed by Library Edit keeps its real
   bookId while its folder moves, so the id derived from the folder path no longer names it; the manifests
   (`BookExportJob.bookId`) still do (#5695). Same read as `rewriteExportManifests` in
   duplicate-bookid-sweep.ts. */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bookExportManifestsDir } from './paths.js';

/** The DISTINCT non-empty `bookId` strings across `bookDir`'s export manifests. Never throws: a missing
 *  directory, a non-`.json` entry, an unreadable or unparseable manifest, a non-object value, and a
 *  missing or non-string `bookId` are each skipped. */
export async function readManifestBookIds(bookDir: string): Promise<string[]> {
  const dir = bookExportManifestsDir(bookDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const ids = new Set<string>();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const job: unknown = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (job === null || typeof job !== 'object' || Array.isArray(job)) continue;
      const id = (job as { bookId?: unknown }).bookId;
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    } catch {
      /* unreadable or unparseable: skipped */
    }
  }
  return [...ids];
}
