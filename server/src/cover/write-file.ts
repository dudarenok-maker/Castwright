/* The single cover-write chokepoint, so it owns the workspace-containment guard.
   A leaf of its own because `store.ts` and `designed-write.ts` both need it and
   `store.ts` imports `designed-write.ts`. Callers import it through `store.ts`,
   except `designed-write.ts`. */

import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { renameWithRetry } from '../workspace/atomic-rename.js';
import { WORKSPACE_ROOT } from '../workspace/paths.js';
import { assertContained } from '../util/safe-path.js';

/** Atomically write already-encoded cover JPEG bytes to `destPath`. */
export async function writeCoverFile(destPath: string, jpegBytes: Buffer): Promise<void> {
  assertContained(WORKSPACE_ROOT, destPath);
  await mkdir(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, jpegBytes);
    await renameWithRetry(tmp, destPath);
  } catch (e) {
    await unlink(tmp).catch(() => {
      /* best-effort */
    });
    throw e;
  }
}
