/* #5809 — build a fake candidate release dir for the upgrade tests: the
   install-planner modules, the scripts and the helper they import, copied from this tree. */

import { mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const REAL_SCRIPTS = join(here, '..', '..', '..', 'tts-sidecar', 'scripts');
const REAL_IS_MAIN = join(here, '..', '..', '..', '..', 'scripts', 'lib', 'is-main-module.mjs');

export const CANDIDATE_PLANNER_FILES = [
  'accelerator-profile.mjs',
  'install-torch.mjs',
  'install-ort.mjs',
  'cuda-packages.mjs',
  'nvidia-driver.mjs',
  'mac-support.mjs',
] as const;

/** Copy the real planner modules (and `scripts/lib/is-main-module.mjs`) into `releaseDir`. */
export function installCandidatePlanner(releaseDir: string): void {
  const scripts = join(releaseDir, 'server', 'tts-sidecar', 'scripts');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(releaseDir, 'scripts', 'lib'), { recursive: true });
  for (const f of CANDIDATE_PLANNER_FILES) copyFileSync(join(REAL_SCRIPTS, f), join(scripts, f));
  copyFileSync(REAL_IS_MAIN, join(releaseDir, 'scripts', 'lib', 'is-main-module.mjs'));
}
