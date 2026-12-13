/* #5809 — load the install recipe (torch/ORT planners) from the CANDIDATE
   release rather than the running one, so the index URLs and constants come
   from the same release as the pins. Not wired into apply.ts yet. */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface CandidatePlanner {
  resolveInstallProfile: (args: {
    envOverride: string | null;
    stampProfile: string | null;
    platform: string;
    probe?: unknown;
  }) => string;
  planTorchPreinstall: (profile: string, platform: string) => { action: string; [k: string]: unknown };
  planOrtSwap: (profile: string, platform: string) => { action: string; steps?: string[][]; [k: string]: unknown };
  ortRepairSteps: (plan: unknown, failedStepIndex: number) => string[][];
  applyOrtMarkerDelete: (venvDir: string, plan: unknown) => void;
  applyOrtMarkerWrite: (venvDir: string, plan: unknown) => void;
}

export class CandidatePlannerError extends Error {}

const MODULES: ReadonlyArray<{ file: string; exports: readonly (keyof CandidatePlanner)[] }> = [
  { file: 'accelerator-profile.mjs', exports: ['resolveInstallProfile'] },
  { file: 'install-torch.mjs', exports: ['planTorchPreinstall'] },
  {
    file: 'install-ort.mjs',
    exports: ['planOrtSwap', 'ortRepairSteps', 'applyOrtMarkerDelete', 'applyOrtMarkerWrite'],
  },
];

let loadCounter = 0;

export async function loadCandidatePlanner(releaseDir: string): Promise<CandidatePlanner> {
  const scriptsDir = join(releaseDir, 'server', 'tts-sidecar', 'scripts');
  // Per-call token busts Node's ESM cache for each entry file; the planners' own relative imports are not busted.
  const token = `${Date.now()}-${++loadCounter}`;
  const out: Record<string, unknown> = {};
  for (const { file, exports } of MODULES) {
    let mod: Record<string, unknown>;
    try {
      mod = await import(pathToFileURL(join(scriptsDir, file)).href + '?cw=' + token);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CandidatePlannerError(`candidate ${file} could not be loaded: ${reason}`, { cause: err });
    }
    for (const name of exports) {
      if (typeof mod[name] !== 'function') {
        throw new CandidatePlannerError(`candidate ${file} does not export a function named ${name}`);
      }
      out[name] = mod[name];
    }
  }
  return out as unknown as CandidatePlanner;
}
