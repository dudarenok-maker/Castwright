#!/usr/bin/env node
// CROSS-RELEASE API (#5809): the in-app upgrade loads this file from the CANDIDATE release, but
// the OLDER running release's server/src/upgrade/apply.ts calls planTorchPreinstall and acts on its
// result. Renaming it, or renaming/adding an `action` or a required field, is a breaking change to
// that older code (it is refused at the load-planner step); see assertPlansUnderstood in
// server/src/upgrade/candidate-planner.ts and its contract test.
// IMPORT GRAPH IS FROZEN across releases: the loader copies only server/tts-sidecar/scripts/ and
// scripts/lib/ to a temp dir, imports from there, and deletes it before any function here runs. So this
// file may import only `node:` builtins and files under those two dirs — no npm packages, no other
// relative path, no module-relative read and no lazy import() at call time.
// install-index also needs the profile overlay (requirements/<profile>.txt) to keep its torch== and
// torchaudio== pins as TOP-LEVEL lines: older releases read those lines to pre-install from the index,
// and refuse the upgrade at load-planner when there are none (a pin inside an -r include is not read).
// The one exception is amd on linux in a container, whose recipe carries its own `specs`; the in-app
// upgrade is off there, so no older release plans it.
// amd on win32 is NOT an install-index plan, although it installs from an index: v1.17 and v1.18
// ignore the plan's `specs` for one, read the pins from amd-rocm.txt, find none, and refuse the
// update. They pass an `install` plan's `wheels` list to pip unchanged, options included.
// install-torch.mjs — pre-install torch BEFORE the engine packages, so
// coqui-tts / qwen-tts-hf see it already satisfied: ROCm torch from AMD's index for amd on win32,
// torch with the CUDA libraries from the cu132 index for nvidia, and a dedicated
// index for cpu on linux and amd in a container (ROCm). No-op otherwise, where
// torch is pulled from PyPI via the overlay.
// Pure planner (planTorchPreinstall) + guarded CLI, mirroring install-qwen3.mjs.
//
// Usage (Phase 2 bootstrap wires this; manual form for testing):
//   CASTWRIGHT_ACCELERATOR_PROFILE=amd node install-torch.mjs <venv-python>
//
// Pure on import (the CLI only runs when invoked directly), so the unit test can
// exercise planTorchPreinstall without a venv.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { installRecipe, amdPathProblem } from './accelerator-profile.mjs';
import { assertNvidiaDriver } from './nvidia-driver.mjs';
import { assertMacSupported } from './mac-support.mjs';
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';

/**
 * Decide whether torch must be pre-installed BEFORE the requirements overlay for
 * this (profile, platform), and how:
 *   - from explicit `{wheels:[…]}`, passed to pip as they are → `install`:
 *     amd on win32 (ROCm torch and torchaudio with their `--index-url`), and
 *     nvidia (torch, torchaudio and the CUDA libraries with theirs).
 *   - from a torch-only `{source:'index', url}` → `install-index`: cpu on linux
 *     and amd in a container. The specs are the plan's `specs` when it has them,
 *     else read from the overlay by the caller.
 *   - otherwise torch comes from PyPI via the overlay (or, amd on native linux,
 *     there is no wheel) → `skip`.
 * For every profile it first refuses a Mac that the new torch cannot run on
 * (#6562), judged by the host, not by the `platform` argument.
 * For nvidia it then asks nvidia-smi for the driver version and throws one
 * sentence when the driver is too old for CUDA 13 (#6319). For amd on win32 it
 * throws one sentence when the runtime's folder path is too long for AMD's files
 * (#6340). The updaters of v1.17 and v1.18 call this before their first pip call,
 * with SIDECAR_VENV_DIR set, so all three refusals stop them there. Only nvidia,
 * and amd with a folder that is too long, start a process. `probe`, `mac` (the
 * host values of macRefusal), `venvDir` and `longPathProbe` are injectable for
 * tests.
 * @returns {{action:'skip', reason:string}
 *   | {action:'install', wheels:string[]}
 *   | {action:'install-index', url:string, specs?:string[]}}
 */
export function planTorchPreinstall(
  profile,
  platform,
  { probe, mac, venvDir = process.env.SIDECAR_VENV_DIR, longPathProbe } = {},
) {
  assertMacSupported(mac);
  if (profile === 'nvidia') assertNvidiaDriver({ probe });
  const pathProblem = amdPathProblem({ profile, platform, venvDir, longPathProbe });
  if (pathProblem) throw new Error(pathProblem);
  const recipe = installRecipe(profile, platform);
  const pre = recipe.torchPreinstall;
  if (pre && Array.isArray(pre.wheels) && pre.wheels.length > 0) {
    return { action: 'install', wheels: pre.wheels };
  }
  if (pre && pre.source === 'index' && pre.url) {
    return { action: 'install-index', url: pre.url, ...(pre.specs ? { specs: pre.specs } : {}) };
  }
  return { action: 'skip', reason: 'torch comes from the overlay / PyPI for this profile' };
}

/**
 * The `pip` arguments that carry out a non-skip plan, for the standalone CLI.
 * @param {{action:string, wheels?:string[], url?:string, specs?:string[]}} plan
 * @param {string[]} overlaySpecs the overlay's torch pins, used when the plan has none
 * @returns {string[]}
 */
export function torchPreinstallPipArgs(plan, overlaySpecs) {
  if (plan.action === 'install-index') {
    return ['install', '--no-cache-dir', ...(plan.specs ?? overlaySpecs), '--index-url', plan.url];
  }
  return ['install', '--no-cache-dir', ...plan.wheels];
}

// See scripts/lib/is-main-module.mjs — an un-realpathed comparison misses
// whenever the invocation path crosses a symlink/junction (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  const profile = process.env.CASTWRIGHT_ACCELERATOR_PROFILE ?? 'nvidia';
  let plan;
  try {
    plan = planTorchPreinstall(profile, process.platform);
  } catch (err) {
    // The Mac, driver or AMD path refusal: the sentence alone, no stack trace.
    process.stderr.write(`[install-torch] ${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  }
  if (plan.action === 'skip') {
    process.stdout.write(`[install-torch] skip — ${plan.reason}.\n`);
    process.exit(0);
  }
  const python = process.argv[2]; // venv python path
  if (!python) {
    process.stderr.write('[install-torch] FAIL: pass the venv python path as the first arg.\n');
    process.exit(1);
  }
  const overlaySpecs =
    plan.action === 'install-index' && !plan.specs
      ? readFileSync(
          // Only the cpu plan lacks `specs` (amd's carries its own).
          new URL('../requirements/cpu.txt', import.meta.url),
          'utf8',
        )
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /^(torch|torchaudio)==/.test(l))
      : [];
  const pipArgs = torchPreinstallPipArgs(plan, overlaySpecs);
  process.stdout.write(`[install-torch] pip ${pipArgs.join(' ')}\n`);
  const code =
    spawnSync(python, ['-m', 'pip', ...pipArgs], {
      stdio: 'inherit',
      windowsHide: true,
    }).status ?? 1;
  process.exit(code);
}
