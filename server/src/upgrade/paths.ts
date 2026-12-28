/* fs-1 — resolve the install/release/staging paths the upgrade flow needs,
   given the running server's repoRoot. In a versioned-dir install repoRoot is
   <install>/releases/vX.Y.Z, so installRoot is two levels up and releasesDir is
   its parent. It needs <install>/.current-version too, as launch.mjs does: a
   folder that merely sits under one named releases/ is not an install. In a
   plain folder installRoot == repoRoot and releasesDir is a notional
   <repoRoot>/releases (the upgrade routes refuse to stage or apply there).
   repoRoot and the existence check are injected so it's unit-testable. */

import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveRunDir } from '../app-dirs.js';

export interface UpgradePaths {
  repoRoot: string;
  installRoot: string;
  releasesDir: string;
  isVersioned: boolean;
  stagingDir: string;
  stagedZip: string;
  stateFile: string;
  venvDir: string;
  serverPidFile: string;
}

export function resolveUpgradePaths(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): UpgradePaths {
  const releasesParent = dirname(repoRoot);
  const isVersioned =
    basename(releasesParent) === 'releases' &&
    exists(join(dirname(releasesParent), '.current-version'));
  const installRoot = isVersioned ? dirname(releasesParent) : repoRoot;
  const releasesDir = isVersioned ? releasesParent : join(repoRoot, 'releases');
  const stagingDir = join(installRoot, '.upgrade-staging');
  const venvDir = env.SIDECAR_VENV_DIR
    ? env.SIDECAR_VENV_DIR
    : join(repoRoot, 'server', 'tts-sidecar', '.venv');
  return {
    repoRoot,
    installRoot,
    releasesDir,
    isVersioned,
    stagingDir,
    stagedZip: join(stagingDir, 'incoming.zip'),
    stateFile: join(stagingDir, 'state.json'),
    venvDir,
    serverPidFile: join(resolveRunDir(repoRoot), 'server.pid'),
  };
}

/** The releases/ folder the boot upgrade may prune old versions from, or null. */
export function releasesDirToPrune(repoRoot: string): string | null {
  const { isVersioned, releasesDir } = resolveUpgradePaths(repoRoot);
  return isVersioned ? releasesDir : null;
}
