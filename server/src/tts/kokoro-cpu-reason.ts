/* Why Kokoro runs on the CPU (#6170, plan 311), for /api/setup/models-status and
   /api/info. Reads files only: both routes are polled. Both send what
   readShownKokoroCpuReason answers, with the voice engine's /health facts. */

import { configValue } from '../config/resolver.js';
import { resolveSidecarVenvDir, runtimeState } from '../diagnostics/venv.js';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { kokoroCpuReason } from '../../tts-sidecar/scripts/install-ort.mjs';
import { detectKokoroInstalledOnDisk } from './kokoro-install-detect.js';
import { resolveVenvRuntimeProfile } from './spawn-sidecar.js';

export type KokoroCpuReason = 'no-build' | 'not-installed' | 'not-working';

/** What the running voice engine's /health says about the Kokoro package. */
export interface KokoroLive {
  importOk?: boolean | null;
  packageInstalled?: boolean;
}

/** True only on positive evidence that the package is missing or fails to
    import. A real import that worked outranks the find_spec probe. */
export function kokoroKnownBroken({ importOk, packageInstalled }: KokoroLive): boolean {
  return importOk !== true && (importOk === false || packageInstalled === false);
}

export function readKokoroCpuReason(
  repoRoot: string,
  live: KokoroLive = {},
): KokoroCpuReason | null {
  // Nothing loads Kokoro then, on the CPU or anywhere else.
  if (kokoroKnownBroken(live)) return null;
  if (runtimeState(repoRoot) !== 'complete') return null;
  // Without its voice files there is no Kokoro to speak about.
  if (!detectKokoroInstalledOnDisk(repoRoot)) return null;
  // 'cpu' is the person's own choice, so there is nothing to tell.
  if (configValue<string>('tts.kokoro.device') === 'cpu') return null;
  const venvDir = resolveSidecarVenvDir(repoRoot);
  return kokoroCpuReason({
    venvDir,
    profile: resolveVenvRuntimeProfile(venvDir),
    platform: process.platform,
    arch: process.arch,
  }) as KokoroCpuReason | null;
}

/** What a route knows beyond the files. */
export interface KokoroCpuState {
  live?: KokoroLive;
  /** /health cudaVerified; null or undefined while nobody has tried the card. */
  cudaVerified: boolean | null | undefined;
  /** A runtime job has the plain build in place for a while. */
  jobRunning: boolean;
}

/** The reason both routes send. Adds 'not-working' (#6319): the files give no
 *  reason and the voice engine reports that Kokoro did not use the card. The
 *  reader is also null for missing voice files, a broken package, a CPU device
 *  setting and other profiles, so each of these is checked again here. */
export function readShownKokoroCpuReason(
  repoRoot: string,
  { live = {}, cudaVerified, jobRunning }: KokoroCpuState,
  readFromFiles: typeof readKokoroCpuReason = readKokoroCpuReason,
): KokoroCpuReason | null {
  if (jobRunning || cudaVerified === true) return null;
  const reason = readFromFiles(repoRoot, live);
  if (reason !== null) return reason;
  if (cudaVerified !== false) return null;
  if (kokoroKnownBroken(live)) return null;
  if (!detectKokoroInstalledOnDisk(repoRoot)) return null;
  if (configValue<string>('tts.kokoro.device') === 'cpu') return null;
  const profile = resolveVenvRuntimeProfile(resolveSidecarVenvDir(repoRoot));
  return profile === 'nvidia' ? 'not-working' : null;
}
