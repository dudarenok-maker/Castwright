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

/* 50 ms. The server suite sets a shorter wait once, in test-setup.ts, on a global: that
   outlives vi.resetModules, which module state does not. */
export const ABSENT_RECHECK_MS: number =
  (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs ?? 50;

/** Blocks the thread: for a caller inside a cast lock's synchronous transform. */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `onRecheck`, synchronous. */
export function onRecheckSync<T>(look: () => T): T {
  const first = look();
  if (first) return first;
  sleepSync(ABSENT_RECHECK_MS);
  return look();
}

const isAbsent = (path: string): Promise<boolean> =>
  stat(path).then(
    () => false,
    (e: { code?: string }) => e.code === 'ENOENT',
  );

export const recheckWait = (waitMs = ABSENT_RECHECK_MS): Promise<void> =>
  new Promise((r) => setTimeout(r, waitMs));

/** `look()`, and once more after a short wait when it answers nothing. */
export async function onRecheck<T>(look: () => Promise<T>, waitMs = ABSENT_RECHECK_MS): Promise<T> {
  const first = await look();
  if (first) return first;
  await recheckWait(waitMs);
  return look();
}

/** `onRecheck` for a walk's many looks: all are made, then the `missed` ones are made again
    together, after one wait. The answers keep the order of `looks`. */
export async function onRecheckAll<T>(
  looks: ReadonlyArray<() => Promise<T>>,
  missed: (answer: T) => boolean = (answer) => !answer,
): Promise<T[]> {
  const out = await Promise.all(looks.map((look) => look()));
  const again = out.flatMap((answer, i) => (missed(answer) ? [i] : []));
  if (again.length) {
    await new Promise((r) => setTimeout(r, ABSENT_RECHECK_MS));
    await Promise.all(again.map(async (i) => (out[i] = await looks[i]())));
  }
  return out;
}

/** False only when the path is absent on two looks. Any other stat error counts as there. */
export const existsOnRecheck = (path: string): Promise<boolean> =>
  existsAnyOnRecheck([path], ABSENT_RECHECK_MS);

/** `existsOnRecheck` for any of several paths, stopping at the first one there, with the
    caller's own wait between the two passes. */
export const existsAnyOnRecheck = (paths: string[], waitMs: number): Promise<boolean> =>
  onRecheck(async () => {
    for (const path of paths) if (!(await isAbsent(path))) return true;
    return false;
  }, waitMs);

export async function renameOptionalWithRetry(src: string, dest: string): Promise<boolean> {
  if (!(await existsOnRecheck(src))) return false;
  await renameWithRetry(src, dest);
  return true;
}
