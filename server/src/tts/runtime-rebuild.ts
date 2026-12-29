/* Plan 307 task 5 (#433) — which runtime is installed, which one this machine
   wants, and whether that calls for a rebuild. Read by the polled models-status
   route, so it may neither spawn per call nor block: the card is probed in the
   background and detected once per process. */

import { exec } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error — standalone install scripts ship no .d.ts; pure helpers are plain JS.
import { detectVendor, resolveProfile } from '../../tts-sidecar/scripts/accelerator-profile.mjs';
// @ts-expect-error — standalone install scripts ship no .d.ts; pure helpers are plain JS.
import { sitePackagesDir } from '../../tts-sidecar/scripts/install-ort.mjs';
import {
  classifyVenvState,
  readStamp,
  resolveRequired,
} from '../../tts-sidecar/scripts/venv-migration.mjs';
import { getKnob } from '../config/registry.js';
import { resolveKnob } from '../config/resolver.js';
import { resolveSidecarVenvDir, runtimeState } from '../diagnostics/venv.js';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';

export type NeedsRebuild = 'python' | 'card' | 'torch' | null;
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
  probe?: (cmd: string) => string | Promise<string>;
  exists?: (path: string) => boolean;
}

export type RuntimeRebuildReading = RuntimeRebuildInfo & {
  /** The card probe timed out and nothing else names a card, so wantedProfile
      is only a placeholder. Not part of the API. */
  cardGuessed?: true;
};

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

/** The exec limit for the probe command. */
const PROBE_EXEC_LIMIT_MS = 10_000;
/** How long callers wait for a probe. Its own limit: a child stuck in a driver
    cannot be killed, so the exec limit alone never calls back. */
const PROBE_WAIT_MS = PROBE_EXEC_LIMIT_MS + 1_000;

const defaultProbe = refuseUnderVitest(
  (cmd: string): Promise<string> =>
    new Promise((resolve, reject) => {
      exec(
        cmd,
        { encoding: 'utf8', windowsHide: true, timeout: PROBE_EXEC_LIMIT_MS },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    }),
  'runtime-rebuild: real card probe refused under vitest (#3712); inject probe',
);

/** How long after a timed-out probe the card is asked for again. */
const PROBE_RETRY_MS = 60_000;

let detectedVendor: AcceleratorProfile | null = null;
let pendingVendor: Promise<AcceleratorProfile | null> | null = null;
let timedOutAt: number | null = null;

/* detectVendor takes a synchronous probe and holds the vendor rules, so it is
   asked twice: once to name the command, once with that command's answer.
   Null: the command timed out, which says nothing about the card. */
async function probeVendor(deps: RuntimeRebuildDeps): Promise<AcceleratorProfile | null> {
  const args = { platform: deps.platform ?? process.platform, exists: deps.exists };
  let command: string | undefined;
  const unasked = detectVendor({
    ...args,
    probe: (cmd: string) => {
      command = cmd;
      throw new Error('not run yet');
    },
  }) as AcceleratorProfile;
  if (command === undefined) return unasked;
  let answer: () => string;
  try {
    const text = await (deps.probe ?? defaultProbe)(command);
    answer = () => text;
  } catch (err) {
    if ((err as { killed?: boolean }).killed) return null;
    answer = () => {
      throw err;
    };
  }
  return detectVendor({ ...args, probe: answer }) as AcceleratorProfile;
}

/** The card, or null while it is unknown. One probe at a time, shared. One that
    outlives PROBE_WAIT_MS answers null to everyone from then on, without being
    started again; an answer it gives later is kept like any other. */
function detectVendorOnce(deps: RuntimeRebuildDeps): Promise<AcceleratorProfile | null> {
  if (detectedVendor !== null) return Promise.resolve(detectedVendor);
  if (pendingVendor) return pendingVendor;
  if (timedOutAt !== null && Date.now() - timedOutAt < PROBE_RETRY_MS) return Promise.resolve(null);
  pendingVendor = new Promise((resolve, reject) => {
    const limit = setTimeout(() => resolve(null), PROBE_WAIT_MS);
    limit.unref();
    void probeVendor(deps)
      .then((vendor) => {
        if (vendor === null) timedOutAt = Date.now();
        else detectedVendor = vendor;
        return vendor;
      })
      .finally(() => {
        clearTimeout(limit);
        /* Not before the probe itself has ended: never two at once. */
        pendingVendor = null;
      })
      .then(resolve, reject);
  });
  return pendingVendor;
}

export function _resetDetectedVendorForTests(): void {
  detectedVendor = null;
  pendingVendor = null;
  timedOutAt = null;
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

/** #6340 — true when the installed torch is older than 2.10, which has a known
    security hole. False for a missing or unreadable version. Never throws. */
function torchIsOutdated(venvDir: string): boolean {
  try {
    const sitePackages = sitePackagesDir(venvDir) as string | null;
    if (sitePackages === null) return false;
    for (const name of readdirSync(sitePackages)) {
      const version = /^torch-(\d+)\.(\d+).*\.dist-info$/.exec(name);
      if (!version) continue;
      const [major, minor] = [Number(version[1]), Number(version[2])];
      return major < 2 || (major === 2 && minor < 10);
    }
    return false;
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

export async function readRuntimeRebuildInfo(
  repoRoot: string,
  deps: RuntimeRebuildDeps = {},
): Promise<RuntimeRebuildReading> {
  const detected = await detectVendorOnce(deps);
  const venvDir = resolveSidecarVenvDir(repoRoot);
  const complete = runtimeState(repoRoot) === 'complete';
  const stamp = complete ? readStamp(venvDir) : null;
  const profile = typeof stamp?.profile === 'string' ? stamp.profile : null;
  const setting = resolvedAcceleratorEnv();
  /* Not resolveInstallProfile: that puts the stamp before detection, so the
     wanted card would always equal the installed one. The stamp stands in only
     while the card is unknown. */
  const wantedProfile = resolveProfile({
    envOverride: setting,
    wizardChoice: detected === null ? profile : null,
    detected,
  }) as AcceleratorProfile;
  const fallback = complete ? readFallback(venvDir) : null;

  let needsRebuild: NeedsRebuild = null;
  if (complete) {
    if (pythonNeedsRebuild(repoRoot, venvDir, stamp?.pythonTag)) needsRebuild = 'python';
    else if (
      (deps.platform ?? process.platform) === 'win32' &&
      profile === 'amd' &&
      torchIsOutdated(venvDir)
    ) {
      /* Only Windows AMD installs could be left on an old torch (#6340). */
      needsRebuild = 'torch';
    } else if (
      detected !== null &&
      /* A card rebuild after a fallback to CPU would fail the same way. */
      fallback?.wanted !== wantedProfile &&
      process.env.CASTWRIGHT_CONTAINER === '1' &&
      profile !== null &&
      profile !== wantedProfile
    ) {
      needsRebuild = 'card';
    }
  }

  const info = { profile, wantedProfile, needsRebuild, fallback };
  return detected === null && setting === null && profile === null
    ? { ...info, cardGuessed: true }
    : info;
}

/** Whether the installed runtime can be brought to the image's requirements in
    place, for a machine whose card is `detected`. */
function updatesInPlace(repoRoot: string, detected: AcceleratorProfile | null): boolean {
  const venvDir = resolveSidecarVenvDir(repoRoot);
  const stamp = readStamp(venvDir);
  /* The precedence bootstrap-venv.mjs uses, with the ACCELERATOR the job passes
     it: any other answer says "in place" while the child exits 1. */
  const profile = resolveProfile({
    envOverride: updateAcceleratorEnv(repoRoot),
    wizardChoice: stamp?.profile ?? null,
    detected,
  }) as AcceleratorProfile;
  const required = resolveRequired(join(repoRoot, 'server', 'tts-sidecar'), profile);
  const venvExists = existsSync(venvPython(venvDir));
  return classifyVenvState({ venvExists, stamp, required }).action === 'pip-in-place';
}

/** The part of needsRuntimeUpdate that needs no card, so boot can park before
    it waits for the probe. False: there is surely no update. */
export function mayNeedRuntimeUpdate(repoRoot: string): boolean {
  if (process.env.CASTWRIGHT_CONTAINER !== '1') return false;
  if (runtimeState(repoRoot) !== 'complete') return false;
  if (needsPythonRebuild(repoRoot)) return false;
  const stamp = readStamp(resolveSidecarVenvDir(repoRoot));
  /* With neither, the card decides the profile. */
  if (updateAcceleratorEnv(repoRoot) === null && typeof stamp?.profile !== 'string') return true;
  return updatesInPlace(repoRoot, null);
}

/** Plan 307 task 6 (#433) — true when a container's image has other
    requirements than the installed runtime and bootstrap-venv.mjs can apply
    them in place. A runtime that needs a rebuild gets no automatic work. */
export async function needsRuntimeUpdate(
  repoRoot: string,
  deps: RuntimeRebuildDeps = {},
): Promise<boolean> {
  if (process.env.CASTWRIGHT_CONTAINER !== '1') return false;
  if (runtimeState(repoRoot) !== 'complete') return false;
  if ((await readRuntimeRebuildInfo(repoRoot, deps)).needsRebuild !== null) return false;
  return updatesInPlace(repoRoot, await detectVendorOnce(deps));
}
