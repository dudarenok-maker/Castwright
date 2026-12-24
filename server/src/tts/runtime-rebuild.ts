/* Plan 307 task 5 (#433) — which runtime is installed, which one this machine
   wants, and whether that calls for a rebuild. Read by the polled models-status
   route, so it may not spawn per call: the card is detected once per process. */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error — standalone install scripts ship no .d.ts; pure helpers are plain JS.
import { detectVendor, resolveProfile } from '../../tts-sidecar/scripts/accelerator-profile.mjs';
import {
  classifyVenvState,
  readStamp,
  resolveRequired,
} from '../../tts-sidecar/scripts/venv-migration.mjs';
import { getKnob } from '../config/registry.js';
import { resolveKnob } from '../config/resolver.js';
import { resolveSidecarVenvDir, runtimeState } from '../diagnostics/venv.js';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';

export type NeedsRebuild = 'python' | 'card' | null;
export type AcceleratorProfile = 'nvidia' | 'amd' | 'apple' | 'cpu';

export interface RuntimeRebuildInfo {
  /** The stamped profile of the installed runtime. */
  profile: string | null;
  wantedProfile: AcceleratorProfile;
  needsRebuild: NeedsRebuild;
  /** The card the installer tried and gave up on, from .accelerator-fallback.json. */
  fallback: { wanted: string; reason: string } | null;
}

export interface RuntimeRebuildDeps {
  platform?: NodeJS.Platform;
  probe?: (cmd: string) => string;
  exists?: (path: string) => boolean;
}

/** The chosen accelerator profile to pass to bootstrap-venv (AMD phase 2), or
    null for 'auto' (default) → leave ACCELERATOR unset so the bootstrap detects
    the hardware. Reads the tts.accelerator knob (env or wizard/advanced override). */
export function resolvedAcceleratorEnv(): string | null {
  const knob = getKnob('tts.accelerator');
  if (!knob) return null;
  const v = String(resolveKnob(knob).effective);
  return v && v !== 'auto' ? v : null;
}

/** The ACCELERATOR an automatic or retried update works with. A card setting
    that already fell back to the CPU stands for the installed (stamped) profile:
    classified with the card, the runtime would need a reinstall for ever and
    never be updated again. Install and rebuild pass the setting itself, which is
    how the user tries the card again. */
export function updateAcceleratorEnv(repoRoot: string): string | null {
  const setting = resolvedAcceleratorEnv();
  if (setting === null) return null;
  const venvDir = resolveSidecarVenvDir(repoRoot);
  if (readFallback(venvDir)?.wanted !== setting) return setting;
  const stamped = readStamp(venvDir)?.profile;
  return typeof stamped === 'string' ? stamped : setting;
}

const defaultProbe = refuseUnderVitest(
  (cmd: string): string =>
    execSync(cmd, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }),
  'runtime-rebuild: real card probe refused under vitest (#3712); inject probe',
);

let detectedVendor: AcceleratorProfile | null = null;

function detectVendorOnce(deps: RuntimeRebuildDeps): AcceleratorProfile {
  detectedVendor ??= detectVendor({
    platform: deps.platform ?? process.platform,
    probe: deps.probe ?? defaultProbe,
    exists: deps.exists,
  }) as AcceleratorProfile;
  return detectedVendor;
}

export function _resetDetectedVendorForTests(): void {
  detectedVendor = null;
}

function readFallback(venvDir: string): RuntimeRebuildInfo['fallback'] {
  try {
    const marker = JSON.parse(readFileSync(join(venvDir, '.accelerator-fallback.json'), 'utf8')) as {
      requested?: unknown;
      reason?: unknown;
    };
    if (typeof marker.requested !== 'string' || typeof marker.reason !== 'string') return null;
    return { wanted: marker.requested, reason: marker.reason };
  } catch {
    return null;
  }
}

function venvPython(venvDir: string): string {
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');
}

/** True when the runtime was built for another Python than this release wants,
    or its interpreter is gone (existsSync follows a venv's python link). */
function pythonNeedsRebuild(repoRoot: string, venvDir: string, stampTag: unknown): boolean {
  if (!existsSync(venvPython(venvDir))) return true;
  if (typeof stampTag !== 'string') return false;
  try {
    const tagFile = join(repoRoot, 'server', 'tts-sidecar', 'python-tag.txt');
    return readFileSync(tagFile, 'utf8').trim() !== stampTag;
  } catch {
    return false;
  }
}

/** The `python` answer of readRuntimeRebuildInfo, without the card detection,
    which spawns: boot asks this before the server is up. */
export function needsPythonRebuild(repoRoot: string): boolean {
  if (runtimeState(repoRoot) !== 'complete') return false;
  const venvDir = resolveSidecarVenvDir(repoRoot);
  return pythonNeedsRebuild(repoRoot, venvDir, readStamp(venvDir)?.pythonTag);
}

export function readRuntimeRebuildInfo(
  repoRoot: string,
  deps: RuntimeRebuildDeps = {},
): RuntimeRebuildInfo {
  const venvDir = resolveSidecarVenvDir(repoRoot);
  const complete = runtimeState(repoRoot) === 'complete';
  const stamp = complete ? readStamp(venvDir) : null;
  const profile = typeof stamp?.profile === 'string' ? stamp.profile : null;
  /* Not resolveInstallProfile: that puts the stamp before detection, so the
     wanted card would always equal the installed one. */
  const wantedProfile = resolveProfile({
    envOverride: resolvedAcceleratorEnv(),
    wizardChoice: null,
    detected: detectVendorOnce(deps),
  }) as AcceleratorProfile;
  const fallback = complete ? readFallback(venvDir) : null;

  let needsRebuild: NeedsRebuild = null;
  if (complete) {
    if (pythonNeedsRebuild(repoRoot, venvDir, stamp?.pythonTag)) needsRebuild = 'python';
    else if (
      /* A card rebuild after a fallback to CPU would fail the same way. */
      fallback?.wanted !== wantedProfile &&
      process.env.CASTWRIGHT_CONTAINER === '1' &&
      profile !== null &&
      profile !== wantedProfile
    ) {
      needsRebuild = 'card';
    }
  }

  return { profile, wantedProfile, needsRebuild, fallback };
}

/** Plan 307 task 6 (#433) — true when a container's image has other
    requirements than the installed runtime and bootstrap-venv.mjs can apply
    them in place. A runtime that needs a rebuild gets no automatic work. */
export function needsRuntimeUpdate(repoRoot: string, deps: RuntimeRebuildDeps = {}): boolean {
  if (process.env.CASTWRIGHT_CONTAINER !== '1') return false;
  if (runtimeState(repoRoot) !== 'complete') return false;
  if (readRuntimeRebuildInfo(repoRoot, deps).needsRebuild !== null) return false;
  const venvDir = resolveSidecarVenvDir(repoRoot);
  const stamp = readStamp(venvDir);
  /* The precedence bootstrap-venv.mjs uses, with the ACCELERATOR the job passes
     it: any other answer says "in place" while the child exits 1. */
  const profile = resolveProfile({
    envOverride: updateAcceleratorEnv(repoRoot),
    wizardChoice: stamp?.profile ?? null,
    detected: detectVendorOnce(deps),
  }) as AcceleratorProfile;
  const required = resolveRequired(join(repoRoot, 'server', 'tts-sidecar'), profile);
  const venvExists = existsSync(venvPython(venvDir));
  return classifyVenvState({ venvExists, stamp, required }).action === 'pip-in-place';
}
