/* #433 — when the voice engine is parked because its runtime cannot run. One
   rule, applied at boot (index.ts) and when auto-start is changed in the
   settings (routes/user-settings.ts). */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeState, type RuntimeState } from '../diagnostics/venv.js';
import { getResolvedAutoStartSidecar } from '../workspace/user-settings.js';
import { needsPythonRebuild, type NeedsRebuild } from './runtime-rebuild.js';
import {
  getActiveSupervisor,
  PARKED_RUNTIME_MISSING,
  type SidecarSupervisor,
} from './sidecar-supervisor.js';
import { getRunningVenvBootstrapJob, PARKED_RUNTIME_UPDATING } from './venv-bootstrap.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** #433 — park the voice engine at boot when its runtime is not complete, so
    nothing spawns (or runs pip) in a runtime that is not there. The venv
    bootstrap unparks it once the runtime is installed. */
export function bootParkWithoutRuntime(
  supervisor: Pick<SidecarSupervisor, 'park'>,
  state: RuntimeState,
  log: (message: string) => void = console.log,
): void {
  /* With auto-start off nothing is spawned, so there is nothing to park: a park
     would only hold the queue for an engine the user runs themselves. */
  if (state === 'complete' || !getResolvedAutoStartSidecar()) return;
  supervisor.park(PARKED_RUNTIME_MISSING);
  log(`[sidecar] the voice engine runtime is ${state}; the engine stays parked until it is installed.`);
}

/** #433 — a complete runtime built for another Python, or whose interpreter is
    gone, cannot run either. Parked until Rebuild replaces it. */
export function bootParkForPythonRebuild(
  supervisor: Pick<SidecarSupervisor, 'park'>,
  needsRebuild: NeedsRebuild,
  log: (message: string) => void = console.log,
): void {
  if (needsRebuild !== 'python' || !getResolvedAutoStartSidecar()) return;
  supervisor.park(PARKED_RUNTIME_MISSING);
  log('[sidecar] the voice engine runtime needs a rebuild for Python; the engine stays parked.');
}

/** #433 — follow a saved change of the auto-start setting. Turned off: release a
    parked engine, so the queue does not wait for one the user runs themselves
    (nothing is started). Turned on: park by the boot rule. A running engine is
    neither started nor stopped. Never rejects. */
export async function applyAutoStartChange(wasOn: boolean): Promise<void> {
  try {
    const isOn = getResolvedAutoStartSidecar();
    const supervisor = getActiveSupervisor();
    if (!supervisor || isOn === wasOn) return;
    const parked = supervisor.parked?.() ?? null;
    if (isOn) {
      /* Parked already: its reason says more than this rule would. */
      if (parked !== null) return;
      bootParkWithoutRuntime(supervisor, runtimeState(REPO_ROOT));
      bootParkForPythonRebuild(supervisor, needsPythonRebuild(REPO_ROOT) ? 'python' : null);
      return;
    }
    /* A running job releases at its end, failed or not. Boot's update outlasts
       its job, while the Coqui extras go in. */
    if (parked === null || parked === PARKED_RUNTIME_UPDATING) return;
    if (getRunningVenvBootstrapJob()) return;
    await supervisor.unparkAndStart();
  } catch (err) {
    console.warn('[sidecar] could not apply the auto-start change to the voice engine', err);
  }
}
