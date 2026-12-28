/* #2192 / #3039 — put the venv's ONNX runtime back after an in-app pip install.
 *
 * `pip install qwen-tts-hf` declares a plain `onnxruntime` dependency. On a healthy
 * NVIDIA venv the ORT marker (plan 282, install-ort.mjs) satisfies it and pip
 * touches nothing; on a venv without the marker — or one already half-clobbered
 * — pip lands the CPU build over `onnxruntime-gpu`'s files, and nothing else
 * would ever notice (the 2026-06-16 regression, re-found on-box in
 * docs/testing/onbox-a29-results/step-2-genuine-install.md). This is the
 * same swap install-ort.mjs's CLI, bootstrap-venv.mjs and upgrade/apply.ts
 * run, with the same three-part marker invariant:
 *   1. delete the marker BEFORE the first pip call — a stale marker present
 *      when `pip uninstall onnxruntime` runs makes pip resolve the name against
 *      TWO same-name dist-infos and can no-op the uninstall, leaving the plain
 *      build in place (and ensureOrtMarker at the next boot would then trust a
 *      marker that certifies a clobbered venv);
 *   2. delete it again if any step or the marker write fails — never leave a
 *      marker that certifies a swap that did not complete;
 *   3. write it LAST, only after every step succeeded.
 * A failed swap is not fatal while ONNX Runtime still loads (#6170): the
 * restore asks, installs plain `onnxruntime` if nothing loads, and reports
 * 'cpu-fallback'. It uninstalls nothing on that path. Only "nothing loads"
 * rethrows the original error.
 * On a runtime older than the app (ortSwapFitsRuntime false) no swap step runs
 * and the marker is left alone; only the CPU fallback can run (#6319).
 * Unlike those three callers this runs on a venv that usually needs NOTHING:
 * when the GPU support is already complete (ortSwapComplete), the
 * force-reinstall is skipped and the marker is only re-certified.
 *
 * Pure orchestration over an injected async `runPip` and `ortLoads` — the
 * caller owns the subprocess (and MUST run this with the sidecar held down: the
 * swap replaces the very DLLs the sidecar maps). Never spawns anything itself. */

// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planOrtSwap, applyOrtMarkerDelete, applyOrtMarkerWrite, ensureOrtMarker, ortSwapComplete, ortSwapFitsRuntime, ORT_LOAD_CHECK, ORT_CPU_STEP } from '../../tts-sidecar/scripts/install-ort.mjs';

/** Python arguments for the "does ONNX Runtime load" check the callers run. */
export const ORT_LOAD_CHECK_ARGS = ORT_LOAD_CHECK as readonly string[];

export type OrtRestoreOutcome =
  /** The profile wants plain onnxruntime — nothing to swap; any marker of ours is removed. */
  | 'not-needed'
  /** The GPU support is already complete — no pip; marker re-certified. */
  | 'already-in-place'
  /** The GPU support is complete after the swap steps. */
  | 'swapped'
  /** The swap failed; ONNX Runtime loads, without complete GPU support. */
  | 'cpu-fallback'
  /** The installed PyTorch is older than the app's: no swap step ran (#6319). */
  | 'runtime-outdated';

export interface OrtRestoreDeps {
  venvDir: string;
  /** Accelerator profile to restore FOR — resolve it the way the sidecar
      itself will (spawn-sidecar.ts's resolveVenvRuntimeProfile), never from
      an env var only the sidecar child carries. */
  profile: string;
  platform: NodeJS.Platform;
  /** Run one `pip <args>` step with the venv python; resolves on exit 0,
      rejects otherwise. Async — a swap can take minutes and must not block
      the event loop. */
  runPip: (args: readonly string[]) => Promise<void>;
  /** Run ORT_LOAD_CHECK_ARGS with the venv python: true on exit 0. */
  ortLoads: () => Promise<boolean>;
  log?: (msg: string) => void;
}

/** True when ONNX Runtime loads, installing the plain build first if it does
 *  not. Never uninstalls. Never rejects. */
export async function fallBackToCpuOrtAsync(deps: {
  runPip: (args: readonly string[]) => Promise<void>;
  ortLoads: () => Promise<boolean>;
  log?: (msg: string) => void;
}): Promise<boolean> {
  const { runPip, ortLoads, log = () => {} } = deps;
  try {
    if (await ortLoads()) return true;
    const step = ORT_CPU_STEP as string[];
    log(`[ort-restore] pip ${step.join(' ')}`);
    await runPip(step);
    return await ortLoads();
  } catch (err) {
    log(`[ort-restore] CPU fallback failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function restoreOrtRuntime(deps: OrtRestoreDeps): Promise<OrtRestoreOutcome> {
  const { venvDir, profile, platform, runPip, ortLoads, log = () => {} } = deps;
  const plan = planOrtSwap(profile, platform);
  if (plan.action === 'skip') {
    applyOrtMarkerDelete(venvDir, plan);
    return 'not-needed';
  }
  if (!ortSwapFitsRuntime(venvDir)) {
    log('[ort-restore] the voice engine runtime is older than the app; left ONNX Runtime alone.');
    if (!(await fallBackToCpuOrtAsync({ runPip, ortLoads, log }))) {
      throw new Error('ONNX Runtime does not load, and installing the CPU build did not repair it.');
    }
    return 'runtime-outdated';
  }
  if (ortSwapComplete(venvDir, plan.ortPackage)) {
    ensureOrtMarker(venvDir, log);
    return 'already-in-place';
  }
  applyOrtMarkerDelete(venvDir, plan);
  try {
    for (const step of plan.steps as string[][]) {
      log(`[ort-restore] pip ${step.join(' ')}`);
      await runPip(step);
    }
    applyOrtMarkerWrite(venvDir, plan);
  } catch (err) {
    applyOrtMarkerDelete(venvDir, plan);
    log(`[ort-restore] swap failed: ${err instanceof Error ? err.message : String(err)}`);
    if (!(await fallBackToCpuOrtAsync({ runPip, ortLoads, log }))) throw err;
    return ortSwapComplete(venvDir, plan.ortPackage) ? 'swapped' : 'cpu-fallback';
  }
  return 'swapped';
}
