/* #6656 -- `renameWithRetry` retries ENOENT (OneDrive can hide a file briefly), so
   moving a file that was never there waits out its whole backoff. For an OPTIONAL
   file: recheck an absent source once after a short wait, and skip it if it is
   still absent. A source that is there keeps every retry. Resolves `false` for a
   skipped source, `true` once it has moved. Its own module so that a
   test's mock of `renameWithRetry` still applies. */

import { stat } from 'node:fs/promises';
import { renameWithRetry } from './atomic-rename.js';

export const ABSENT_RECHECK_MS = 50;
/* The one wait before an absent optional file is looked at again (also #6677, the copies). */
export const waitForAbsentRecheck = (): Promise<void> =>
  new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));

const isAbsent = (path: string): Promise<boolean> =>
  stat(path).then(
    () => false,
    (e: { code?: string }) => e.code === 'ENOENT',
  );

export async function renameOptionalWithRetry(src: string, dest: string): Promise<boolean> {
  if (await isAbsent(src)) {
    await waitForAbsentRecheck();
    if (await isAbsent(src)) return false;
  }
  await renameWithRetry(src, dest);
  return true;
}
