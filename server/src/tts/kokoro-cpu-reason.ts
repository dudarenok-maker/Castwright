/* Why Kokoro runs on the CPU (#6170, plan 311), for /api/setup/models-status and
   /api/info. Reads files only: both routes are polled. The caller sends null
   while a runtime job runs, or when the voice engine reports cudaVerified. */

import { configValue } from '../config/resolver.js';
import { resolveSidecarVenvDir, runtimeState } from '../diagnostics/venv.js';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { kokoroCpuReason } from '../../tts-sidecar/scripts/install-ort.mjs';
import { detectKokoroInstalledOnDisk } from './kokoro-install-detect.js';
import { resolveVenvRuntimeProfile } from './spawn-sidecar.js';

export type KokoroCpuReason = 'no-build' | 'not-installed';

export function readKokoroCpuReason(repoRoot: string): KokoroCpuReason | null {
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
