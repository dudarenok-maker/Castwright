/* #6656, #6665 -- OneDrive can hide a file briefly, so one look that finds
   nothing is not proof a voice file is gone: look once more after a short wait.
   Each truly absent file costs that wait. `renameOptionalWithRetry` moves an
   OPTIONAL file this way (`renameWithRetry` alone would wait out its whole
   backoff on a file that was never there): a source still absent on the recheck
   is skipped, one that is there keeps every retry. Resolves `false` for a
   skipped source, `true` once it has moved. Its own module so that a test's mock
   of `renameWithRetry` still applies. */

import { stat } from 'node:fs/promises';
import { renameWithRetry } from './atomic-rename.js';

export const ABSENT_RECHECK_MS = 50;

const isAbsent = (path: string): Promise<boolean> =>
  stat(path).then(
    () => false,
    (e: { code?: string }) => e.code === 'ENOENT',
  );

/** `look()`, and once more after a short wait when it answers nothing. */
export async function onRecheck<T>(look: () => Promise<T>): Promise<T> {
  const first = await look();
  if (first) return first;
  await new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));
  return look();
}

/** False only when the path is absent on two looks. Any other stat error counts as there. */
export const existsOnRecheck = (path: string): Promise<boolean> =>
  onRecheck(async () => !(await isAbsent(path)));

export async function renameOptionalWithRetry(src: string, dest: string): Promise<boolean> {
  if (!(await existsOnRecheck(src))) return false;
  await renameWithRetry(src, dest);
  return true;
}
