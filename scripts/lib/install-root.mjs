/* #5772 / #5784 — the versioned-install layout is
   <install>/releases/vX.Y.Z/ with <install>/launch.mjs beside `releases`.
   Given a release folder, return the install root, or null when the folder is
   not inside such an install (a dev checkout, or a releases/ folder whose
   parent has no launch.mjs). Lexical only, no realpath. Shared by
   scripts/stop-app.mjs (the run dir) and scripts/lib/node-runtime-guard.mjs
   (the node-refused.log dir) so the layout is detected in one place. */

import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function findInstallRoot(releaseDir, exists = existsSync) {
  const releasesDir = dirname(releaseDir);
  if (basename(releasesDir) === 'releases') {
    const installRoot = dirname(releasesDir);
    if (exists(join(installRoot, 'launch.mjs'))) return installRoot;
  }
  return null;
}
