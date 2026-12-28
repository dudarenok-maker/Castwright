#!/usr/bin/env node
// CROSS-RELEASE API (#5809): the in-app upgrade loads this file from the CANDIDATE release, but
// the OLDER running release's server/src/upgrade/apply.ts calls planOrtSwap, ortRepairSteps,
// applyOrtMarkerDelete and applyOrtMarkerWrite and acts on the results. Renaming them, or
// renaming/adding an `action` or a required field, is a breaking change to that older code (it is
// refused at the load-planner step); see assertPlansUnderstood in
// server/src/upgrade/candidate-planner.ts and its contract test.
// IMPORT GRAPH IS FROZEN across releases: the loader copies only server/tts-sidecar/scripts/ and
// scripts/lib/ to a temp dir, imports from there, and deletes it before any function here runs. So this
// file may import only `node:` builtins and files under those two dirs — no npm packages, no other
// relative path, no module-relative read and no lazy import() at call time.
// install-ort.mjs — the ONNX-runtime swap that puts the RIGHT Kokoro runtime in
// place after the requirements overlay. The overlay always installs plain
// `onnxruntime` (kokoro-onnx's core dependency — see requirements/nvidia-cuda.txt),
// so any profile whose Kokoro must run on a GPU runtime has to REPLACE that module
// with the accelerator-specific one (they all share the `onnxruntime` import name
// and can't co-exist reliably):
//   - nvidia  → onnxruntime-gpu      (CUDAExecutionProvider)
//   - amd-win → onnxruntime-directml (disabled after S0.1 — Kokoro stays CPU)
//   - cpu/apple → no swap (plain onnxruntime is correct)
// This is the SINGLE enforcement point for GPU Kokoro: we deliberately do NOT lean
// on `kokoro-onnx[gpu]`, because that extra coexists with the core `onnxruntime`
// dep and pip's resolution order can leave the CPU build owning the namespace — a
// silent CPU-only Kokoro on a GPU box (the 2026-06-16 regression). Runs AFTER the
// overlay install (bootstrap-venv.mjs wires it into every profile's flow).
// Pure planner (planOrtSwap) + guarded CLI, mirroring install-torch.mjs.
//
// Usage (the bootstrap wires this; manual form for testing):
//   PowerShell: $env:CASTWRIGHT_ACCELERATOR_PROFILE='nvidia'; node install-ort.mjs <venv-python>
//   POSIX:      CASTWRIGHT_ACCELERATOR_PROFILE=nvidia node install-ort.mjs <venv-python>
//
// NOTE: the minimum working onnxruntime-directml version (the release carrying
// the Kokoro ConvTranspose fix) is OWED on real AMD hardware (Wave H1). Until
// pinned there, we install the latest.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  renameSync,
  appendFileSync,
} from 'node:fs';
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';
import { dirname, join, resolve } from 'node:path';
import { installRecipe, PROFILES } from './accelerator-profile.mjs';
import { NVIDIA_CUDA_PACKAGES, TORCH_VERSION, TORCH_CUDA_BUILD } from './cuda-packages.mjs';

/** Distribution names that OWN the onnxruntime namespace on some profile.
 *  DERIVED from installRecipe, never hand-typed — a hand-typed list is a second
 *  source of truth for a set installRecipe already determines, and would miss a
 *  future onnxruntime-directml re-enable. */
export const SWAP_ORT_PACKAGES = [
  ...new Set(
    PROFILES.flatMap((p) =>
      ['win32', 'linux', 'darwin'].map((plat) => installRecipe(p, plat).ortPackage),
    ).filter((pkg) => pkg !== 'onnxruntime'),
  ),
];

/** PEP 427 escaping: pip writes `onnxruntime-gpu` to disk as `onnxruntime_gpu`.
 *  Globbing the UNESCAPED name matches zero directories — which, combined with
 *  the fail-loudly rule, would break every NVIDIA bootstrap. */
export function escapeDistName(name) {
  return name.replace(/[-_.]+/g, '_');
}

/** Resolve site-packages inside a venv dir. Pure fs — no interpreter spawn.
 *  Returns null when absent or ambiguous; callers treat null as "do nothing". */
export function sitePackagesDir(venvDir) {
  const win = join(venvDir, 'Lib', 'site-packages');
  if (existsSync(win)) return win;
  const libDir = join(venvDir, 'lib');
  if (!existsSync(libDir)) return null;
  const hits = readdirSync(libDir)
    .filter((d) => d.startsWith('python'))
    .map((d) => join(libDir, d, 'site-packages'))
    .filter((p) => existsSync(p));
  return hits.length === 1 ? hits[0] : null;
}

export const MARKER_INSTALLER = 'castwright-ort-marker';

/** Every `onnxruntime-<version>.dist-info` in site-packages — ours AND real ones.
 *  The trailing `-\d` is what excludes `onnxruntime_gpu-…` (underscore at index 11). */
function ortDistInfoDirs(sitePackages) {
  if (!existsSync(sitePackages)) return [];
  return readdirSync(sitePackages)
    .filter((d) => /^onnxruntime-\d.*\.dist-info$/.test(d))
    .map((d) => join(sitePackages, d));
}

/** Ours ONLY if the INSTALLER is our sentinel AND the RECORD is empty.
 *  Name is never sufficient: the real plain distribution's directory name is
 *  byte-identical to ours. */
export function isOurMarker(distInfoDir) {
  try {
    const installer = readFileSync(join(distInfoDir, 'INSTALLER'), 'utf8').trim();
    if (installer !== MARKER_INSTALLER) return false;
    return readFileSync(join(distInfoDir, 'RECORD'), 'utf8').trim() === '';
  } catch {
    return false;
  }
}

/** Real (non-marker) plain onnxruntime distributions. Tests EVERY match — ours
 *  and a real one can coexist, so answering from the first is a false negative. */
export function findPlainOrtDistInfos(sitePackages) {
  return ortDistInfoDirs(sitePackages).filter((d) => !isOurMarker(d));
}

/** Who owns site-packages/onnxruntime/ — decided from FILES the wheel ships.
 *  'swap'  → a swap distribution (onnxruntime-gpu / -directml)
 *  'plain' → the CPU build
 *  'none'  → absent or gutted (nothing importable)
 *  NEVER uses import/get_available_providers(): __version__ is identical across
 *  builds, and a GPU install with unloadable CUDA DLLs reports CPU providers. */
export function detectOrtOwner(sitePackages) {
  const capi = join(sitePackages, 'onnxruntime', 'capi');
  if (!existsSync(capi)) return 'none';
  let entries;
  try {
    entries = readdirSync(capi);
  } catch {
    return 'none';
  }
  if (entries.length === 0) return 'none';
  // Importable core: a post-uninstall venv (the plain dist's RECORD covers the
  // shared paths) keeps GPU-only files such as the CUDA provider DLL but has
  // lost __init__.py and the pybind module - nothing importable, so 'none'.
  if (
    !existsSync(join(sitePackages, 'onnxruntime', '__init__.py')) ||
    !entries.some((e) => /^onnxruntime_pybind11_state\./.test(e))
  ) {
    return 'none';
  }

  const infoPath = join(capi, 'build_and_package_info.py');
  if (existsSync(infoPath)) {
    try {
      const m = readFileSync(infoPath, 'utf8').match(/package_name\s*=\s*['"]([^'"]+)['"]/);
      if (m) return SWAP_ORT_PACKAGES.includes(m[1]) ? 'swap' : 'plain';
    } catch {
      /* fall through to the DLL signal */
    }
  }
  if (entries.some((e) => /^onnxruntime_providers_(cuda|rocm)\./.test(e))) return 'swap';
  return 'plain';
}

/** Name for the in-progress marker build. Deliberately matches neither pip's
 *  dist-info discovery (no `.dist-info` suffix) nor this file's own
 *  `^onnxruntime-\d.*\.dist-info$` regex — a kill mid-build must stay
 *  invisible to both, never surface as a partial `onnxruntime-*.dist-info`. */
const MARKER_TMP_DIRNAME = '.castwright-ort-marker.tmp';

/** Write (or overwrite) the marker. Removes any stale marker first so the
 *  version can never lag the installed runtime.
 *
 *  Builds the marker in a temp dir and `renameSync`s it into place LAST, so a
 *  crash/kill between the individual file writes below can never leave a
 *  partial dist-info under the real `onnxruntime-<version>.dist-info` name —
 *  `isOurMarker()` rejects a partial one (missing INSTALLER or a non-empty/
 *  missing RECORD), so `findPlainOrtDistInfos()` would then count it as a
 *  REAL plain distribution and nothing would ever self-correct that. */
export function writeOrtMarker(sitePackages, version) {
  deleteOrtMarkerIfOurs(sitePackages);
  const dir = join(sitePackages, `onnxruntime-${version}.dist-info`);
  const tmpDir = join(sitePackages, MARKER_TMP_DIRNAME);
  rmSync(tmpDir, { recursive: true, force: true }); // clear a stale temp from a prior crash
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(
    join(tmpDir, 'METADATA'),
    `Metadata-Version: 2.1\nName: onnxruntime\nVersion: ${version}\n` +
      `Summary: Provided by ${SWAP_ORT_PACKAGES.join('/')} (same namespace, same API).\n`,
  );
  writeFileSync(join(tmpDir, 'INSTALLER'), `${MARKER_INSTALLER}\n`);
  writeFileSync(join(tmpDir, 'RECORD'), ''); // MUST stay empty — see the spec's Spike 2
  // renameSync fails if `dir` already exists — clear a stale/partial marker
  // at the destination first (deleteOrtMarkerIfOurs above only removes a
  // COMPLETE marker that passes isOurMarker, so a partial one from a prior
  // crash at this exact version would otherwise survive and block the rename).
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmpDir, dir);
}

/** Delete the marker if (and only if) we wrote it. Returns whether it removed one. */
export function deleteOrtMarkerIfOurs(sitePackages) {
  let removed = false;
  for (const dir of ortDistInfoDirs(sitePackages)) {
    if (!isOurMarker(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed = true;
  }
  return removed;
}

/** Version of the installed swap distribution, read from its dist-info METADATA.
 *  null when absent OR ambiguous — the caller treats null as fatal for a swap
 *  (better a loud install failure than a marker whose version is a guess). */
export function readInstalledOrtVersion(sitePackages, ortPackage) {
  if (!existsSync(sitePackages)) return null;
  const prefix = `${escapeDistName(ortPackage)}-`;
  const hits = readdirSync(sitePackages).filter(
    (d) => d.startsWith(prefix) && d.endsWith('.dist-info'),
  );
  if (hits.length !== 1) return null;
  try {
    const meta = readFileSync(join(sitePackages, hits[0], 'METADATA'), 'utf8');
    const m = meta.match(/^Version:\s*(.+)$/m);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

// onnxruntime-gpu version constraint (side-28): without one, the runtime a user
// actually runs Kokoro on is whatever happened to be latest on PyPI on their
// install date. 1.32 is built for CUDA 13, like the shipped torch (#6319).
// Floor-plus-cap on the MINOR line rather than an exact `==` so a same-line
// patch release (a security fix) still flows without a code change. Its CUDA
// major must stay that of torch in requirements/nvidia-cuda.txt: never bump one
// without the other, and name the new numbers in that file's NOTE so existing
// runtimes are re-stamped (#2534).
// Wheels in 1.32: Windows x64, Linux x64 and Linux ARM64. None for Windows on
// ARM or macOS. A bump must check this again and then update `kokoroCpuReason`
// below, which says 'no-build' for every other platform.
// This is the ONLY place the constraint can live: it must NOT move into
// requirements/*.txt, because onnxruntime-gpu can never appear there AT ALL —
// those overlays are also read on macOS (no onnxruntime-gpu wheel exists for
// Apple Silicon), and test_no_bare_unmarked_onnxruntime_gpu
// (tests/test_requirements.py) enforces that a bare, unmarked
// `onnxruntime-gpu` line never lands there and aborts `pip install` on that
// platform. The swap in this file is reached only for the nvidia profile
// (win/linux), so pinning it here never touches the mac path.
//
// ALSO check main.py's `_preload_ort_cuda_dlls` when bumping this (pass-4
// review finding P4, PR #2617): its output guard string-matches two of
// onnxruntime's OWN prose lines — "Failed to load" and "Skip loading" — to
// decide whether preload_dlls() actually did anything. Those strings are not
// pinned to this constant anywhere, so re-check them by hand on any bump.
const ONNXRUNTIME_GPU_CONSTRAINT = '>=1.32,<1.33';

/**
 * Apply the onnxruntime-gpu version constraint to an ortPackage name for the
 * INSTALL step only — the uninstall step takes bare package names (a version
 * spec there is meaningless to `pip uninstall` and would be a silent no-op).
 * Any other ortPackage (e.g. a future onnxruntime-directml re-enable) installs
 * unconstrained until it has its own desk-validated line. Pure — no I/O.
 * @returns {string}
 */
function constrainForInstall(ortPackage) {
  return ortPackage === 'onnxruntime-gpu'
    ? `onnxruntime-gpu${ONNXRUNTIME_GPU_CONSTRAINT}`
    : ortPackage;
}

/**
 * Extra pip step(s), if any, needed alongside an ortPackage swap so the
 * installed runtime can actually USE its accelerator, not just report it as
 * available (#2600): the swap installs onnxruntime-gpu with `--no-deps`, which
 * never lands cuDNN or the CUDA libraries, and a session without them silently
 * falls back to CPU. Gated on ortPackage itself — same gating shape as
 * constrainForInstall — so a future onnxruntime-directml re-enable can never
 * inherit a CUDA-only package. The versions are torch's (cuda-packages.mjs): the
 * libraries share one process with it. Deliberately NOT `--no-deps`: their
 * dependency tree does not touch the overlay's numpy/protobuf/flatbuffers pins.
 * Pure — no I/O.
 * @returns {string[][]}
 */
export function extraRuntimeSteps(ortPackage) {
  return ortPackage === 'onnxruntime-gpu' ? [['install', ...NVIDIA_CUDA_PACKAGES]] : [];
}

/**
 * Decide the ordered pip steps to put the correct ONNX runtime in place after the
 * overlay install. The overlay always lands plain `onnxruntime` (kokoro-onnx's
 * core dep), so any profile whose recipe needs a different ortPackage (nvidia →
 * onnxruntime-gpu; a future DirectML re-enable → onnxruntime-directml) is a swap;
 * a recipe that already wants plain `onnxruntime` (cpu/amd/apple) is a no-op. Pure
 * — no I/O. `steps` are pip sub-command arg arrays, run in order with the venv
 * python. `ortPackage` on the swap variant lets the CLI report which package it
 * actually put in place without re-deriving it (#1844) — a second source of
 * truth there is exactly how the CLI drifted into naming the wrong package.
 * @returns {{action:'skip', reason:string, marker:{action:'delete'}} | {action:'swap', steps:string[][], destructiveFrom:number, ortPackage:string, marker:{action:'write'}}}
 */
export function planOrtSwap(profile, platform) {
  const { ortPackage } = installRecipe(profile, platform);
  if (ortPackage === 'onnxruntime') {
    return {
      action: 'skip',
      reason: 'plain onnxruntime from the overlay is correct; no swap',
      marker: { action: 'delete' },
    };
  }
  return {
    action: 'swap',
    ortPackage,
    marker: { action: 'write' },
    // Index of the first step that can leave the venv WITHOUT a working ORT
    // (the plain uninstall). Only older releases act on it, through
    // ortRepairSteps; this release asks whether ORT still loads after a failed
    // step (fallBackToCpuOrt, #6170).
    destructiveFrom: 1,
    steps: [
      // INSTALL BEFORE UNINSTALL (#5771 review): the GPU wheel is laid first, so
      // a failure here before pip writes anything (network, resolver) leaves the
      // venv's existing onnxruntime exactly as it was. A mid-write failure (disk
      // full, a locked file) is rolled back by pip only when an onnxruntime-gpu
      // dist is already installed; with none, the shared files can be left
      // GPU-owned beside the plain dist-info - detectOrtOwner reads 'swap'
      // there and ensureOrtMarker refuses to certify it ('clobbered'); the
      // next swap re-lays it. The
      // plain `onnxruntime` and `onnxruntime-gpu` dists share the `onnxruntime/`
      // import package, so the plain uninstall below deletes the files it
      // recorded - which by now are the GPU wheel's - and the SAME
      // `--force-reinstall --no-deps` install runs again to lay them back.
      // `--force-reinstall` also defeats the "already satisfied at a skewed
      // cached version" no-op a plain install hits (the overlay pulls a newer
      // onnxruntime than the cached onnxruntime-gpu). `--no-deps` keeps the overlay's
      // numpy/protobuf/etc. pins untouched.
      ['install', '--force-reinstall', '--no-deps', constrainForInstall(ortPackage)],
      ['uninstall', '-y', 'onnxruntime'],
      ['install', '--force-reinstall', '--no-deps', constrainForInstall(ortPackage)],
      // #2600: land the GPU runtime's own cuDNN dependency, which --no-deps
      // above deliberately never installs (see extraRuntimeSteps). A no-op for
      // any ortPackage other than onnxruntime-gpu.
      ...extraRuntimeSteps(ortPackage),
    ],
  };
}

/**
 * ONLY OLDER RELEASES CALL THIS (their apply.ts, through the cross-release API
 * above). This release falls back to the CPU instead (fallBackToCpuOrt, #6170).
 *
 * Pip steps that put a working ORT back after a swap step at or past
 * `plan.destructiveFrom` failed (the plain uninstall may already have deleted
 * the shared `onnxruntime/` files). Empty when the failing step index is
 * before that point - nothing was touched - or for a skip plan. Callers run
 * these best-effort and then rethrow the ORIGINAL error. Pure - no I/O.
 * @returns {string[][]}
 */
export function ortRepairSteps(plan, failedStepIndex) {
  if (plan?.action !== 'swap' || failedStepIndex < plan.destructiveFrom) return [];
  return [['install', '--force-reinstall', '--no-deps', constrainForInstall(plan.ortPackage)]];
}

/** Run with the venv's python: exit 0 means ONNX Runtime loads. A plain
 *  `import onnxruntime` is not enough (a gutted package still imports, as an empty
 *  namespace package), and the version comparison catches a write cut short, with
 *  one build's library under the other build's Python module. */
export const ORT_LOAD_CHECK = [
  '-c',
  'import onnxruntime as o; o.InferenceSession; assert o.get_version_string() == o.__version__',
];

/** pip arguments that install the plain (CPU) build over whatever is there. */
export const ORT_CPU_STEP = ['install', '--force-reinstall', '--no-deps', 'onnxruntime'];

/** Sync. True when ONNX Runtime loads, installing the plain build first if it does
 *  not. Never uninstalls. Never throws. */
export function fallBackToCpuOrt({ runPip, ortLoads }) {
  try {
    if (ortLoads()) return true;
    if (!runPip(ORT_CPU_STEP)) return false;
    return Boolean(ortLoads());
  } catch {
    return false;
  }
}

/** True when the GPU support is complete: the swap build owns the files, no real
 *  plain dist-info is left, the swap package's version is readable, and every
 *  package extraRuntimeSteps installs has a dist-info. False for a missing or
 *  unreadable venv. */
export function ortSwapComplete(venvDir, ortPackage) {
  try {
    const sp = sitePackagesDir(venvDir);
    if (!sp || detectOrtOwner(sp) !== 'swap') return false;
    if (findPlainOrtDistInfos(sp).length > 0) return false;
    if (readInstalledOrtVersion(sp, ortPackage) === null) return false;
    const entries = readdirSync(sp);
    return extraRuntimeSteps(ortPackage)
      .flatMap((step) => step.slice(1))
      .every((spec) => {
        const prefix = `${escapeDistName(spec.split(/[~=<>!]/)[0])}-`;
        return entries.some((d) => d.startsWith(prefix) && d.endsWith('.dist-info'));
      });
  } catch {
    return false;
  }
}

/** False when the installed torch's dist-info names another version than
 *  TORCH_VERSION or another +cu build than TORCH_CUDA_BUILD: CUDA 13's cuDNN
 *  beside a CUDA 12 torch stops PyTorch from loading, so the swap must not run
 *  there (#6319). True for no torch or an unreadable version. Never throws. */
export function ortSwapFitsRuntime(venvDir) {
  try {
    const sp = sitePackagesDir(venvDir);
    if (!sp) return true;
    return readdirSync(sp).every((name) => {
      const m = /^torch-(\d[^+]*?)(?:\+(.+))?\.dist-info$/.exec(name);
      if (!m) return true;
      const [, version, build] = m;
      return version === TORCH_VERSION && (!build?.startsWith('cu') || build === TORCH_CUDA_BUILD);
    });
  } catch {
    return true;
  }
}

/** Why Kokoro has no GPU support, from the installed files. null when the profile
 *  wants no swap, on darwin, when ortSwapComplete, when no ONNX Runtime is
 *  importable, or when the GPU build owns the files of a runtime the swap does
 *  not fit (the CUDA 12 build, which may well use the card). Otherwise 'not-installed' where onnxruntime-gpu has a wheel (x64,
 *  and Linux on ARM64), else 'no-build'. Never throws. */
export function kokoroCpuReason({ venvDir, profile, platform, arch }) {
  try {
    const plan = planOrtSwap(profile, platform);
    if (plan.action !== 'swap' || platform === 'darwin') return null;
    if (ortSwapComplete(venvDir, plan.ortPackage)) return null;
    const sp = sitePackagesDir(venvDir);
    if (!sp) return null;
    const owner = detectOrtOwner(sp);
    if (owner === 'none' || (owner === 'swap' && !ortSwapFitsRuntime(venvDir))) return null;
    const hasWheel = arch === 'x64' || (platform === 'linux' && arch === 'arm64');
    return hasWheel ? 'not-installed' : 'no-build';
  } catch {
    return null;
  }
}

/** Add the INSTALLER and REQUESTED lines missing from the RECORD of every
 *  `ortPackage` dist-info. Without them pip's second swap step stops with
 *  uninstall-no-record-file and no ONNX Runtime loads (#6319). No RECORD, or any
 *  error: change nothing. Never throws. */
function completeSwapRecords(sitePackages, ortPackage) {
  const prefix = `${escapeDistName(ortPackage)}-`;
  let names;
  try {
    names = readdirSync(sitePackages);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.dist-info')) continue;
    try {
      const recordPath = join(sitePackages, name, 'RECORD');
      const record = readFileSync(recordPath, 'utf8');
      const listed = new Set(record.split(/\r?\n/).map((line) => line.split(',')[0]));
      const missing = ['INSTALLER', 'REQUESTED'].filter(
        (file) => !listed.has(`${name}/${file}`) && existsSync(join(sitePackages, name, file)),
      );
      if (missing.length === 0) continue;
      const eol = record.includes('\r\n') ? '\r\n' : '\n';
      const lead = record === '' || record.endsWith('\n') ? '' : eol;
      appendFileSync(recordPath, lead + missing.map((file) => `${name}/${file},,${eol}`).join(''));
    } catch {
      /* leave this dist-info as it is */
    }
  }
}

/** Delete our marker. Safe on every plan and every venv shape — the failure
 *  path calls it with a SWAP plan before re-throwing. For a swap plan it first
 *  completes the swap package's RECORD: every updater since v1.17 calls this
 *  before its first pip call, with the function from the new release. */
export function applyOrtMarkerDelete(venvDir, plan) {
  const sp = sitePackagesDir(venvDir);
  if (!sp) return;
  if (plan?.action === 'swap') completeSwapRecords(sp, plan.ortPackage);
  deleteOrtMarkerIfOurs(sp);
}

/** Write the marker. NO-OP unless the plan says write — the skip variant has no
 *  ortPackage, so a write there would glob `undefined-*` and either resolve
 *  nothing or overwrite the REAL plain distribution. */
export function applyOrtMarkerWrite(venvDir, plan) {
  if (plan?.marker?.action !== 'write') return;
  const sp = sitePackagesDir(venvDir);
  if (!sp) throw new Error(`ORT marker: no site-packages under ${venvDir}`);
  const version = readInstalledOrtVersion(sp, plan.ortPackage);
  if (!version) {
    throw new Error(
      `ORT marker: could not read the installed ${plan.ortPackage} version (absent or ambiguous)`,
    );
  }
  writeOrtMarker(sp, version);
}

/** Boot-time self-heal for venvs bootstrapped before the marker existed.
 *  Pure fs: no pip, no network, no subprocess, no `import onnxruntime`.
 *  NEVER throws — its caller runs during server startup. */
export function ensureOrtMarker(venvDir, log = () => {}) {
  // `log` is caller-supplied (index.ts passes console.log by default, but any
  // caller can pass anything). Every call site below goes through this wrapper
  // so a THROWING log can never escape ensureOrtMarker — including from inside
  // the catch block that exists to guarantee this function never throws.
  const safeLog = (msg) => {
    try {
      log(msg);
    } catch {
      /* never let a caller-supplied log defeat the never-throws guarantee */
    }
  };
  try {
    const sp = sitePackagesDir(venvDir);
    if (!sp) return 'noop';
    const owner = detectOrtOwner(sp);
    const realPlain = findPlainOrtDistInfos(sp);

    if (owner === 'swap' && realPlain.length > 0) {
      safeLog(
        '[ort-marker] A stray real plain onnxruntime dist-info coexists with the GPU build\'s files. ' +
          'This corrupts pip\'s dependency resolution — a landmine for the next ' +
          'pip operation. The GPU build\'s files currently own the namespace, but the inconsistency must be repaired. ' +
          'Refusing to write a marker that would certify this bad state. Repair with:\n' +
          '  (PowerShell) $env:CASTWRIGHT_ACCELERATOR_PROFILE=\'<profile>\'; node server/tts-sidecar/scripts/install-ort.mjs <venv-python>\n' +
          '  (POSIX) CASTWRIGHT_ACCELERATOR_PROFILE=<profile> node server/tts-sidecar/scripts/install-ort.mjs <venv-python>',
      );
      return 'clobbered';
    }
    if (owner === 'swap') {
      const existing = ortMarkerVersion(sp);
      if (existing !== null) return 'noop';
      const pkg = SWAP_ORT_PACKAGES.find((p) => readInstalledOrtVersion(sp, p) !== null);
      const version = pkg ? readInstalledOrtVersion(sp, pkg) : null;
      if (!version) return 'noop';
      writeOrtMarker(sp, version);
      safeLog(`[ort-marker] recorded onnxruntime ${version} as provided by ${pkg}.`);
      return 'wrote';
    }
    // owner is 'plain' or 'none' — any marker of ours is a lie.
    if (deleteOrtMarkerIfOurs(sp)) {
      if (owner === 'none') {
        safeLog(
          '[ort-marker] No onnxruntime runtime is installed. ' +
            'The recorded swap marker has been removed. Kokoro cannot load at all in this state. ' +
            'Repair with:\n' +
            '  (PowerShell) $env:CASTWRIGHT_ACCELERATOR_PROFILE=\'<profile>\'; node server/tts-sidecar/scripts/install-ort.mjs <venv-python>\n' +
            '  (POSIX) CASTWRIGHT_ACCELERATOR_PROFILE=<profile> node server/tts-sidecar/scripts/install-ort.mjs <venv-python>',
        );
      } else {
        // owner === 'plain'
        safeLog(
          '[ort-marker] This venv now uses only plain onnxruntime (CPU build). The recorded swap marker ' +
            'has been removed. Kokoro will run without GPU acceleration.',
        );
      }
      return 'deleted';
    }
    return 'noop';
  } catch (err) {
    safeLog(`[ort-marker] skipped: ${err instanceof Error ? err.message : String(err)}`);
    return 'noop';
  }
}

/** Version recorded by OUR marker, or null when we have not written one. */
function ortMarkerVersion(sitePackages) {
  for (const dir of ortDistInfoDirs(sitePackages)) {
    if (!isOurMarker(dir)) continue;
    const m = /onnxruntime-(.+)\.dist-info$/.exec(dir.replace(/\\/g, '/').split('/').pop());
    if (m) return m[1];
  }
  return null;
}

/** Install the CPU build if nothing loads, and say which way it ended. */
function settleOnCpu(python, spawn) {
  const run = (args) => spawn(python, args, { stdio: 'inherit', windowsHide: true }).status === 0;
  const onCpu = fallBackToCpuOrt({
    runPip: (args) => run(['-m', 'pip', ...args]),
    ortLoads: () => run(ORT_LOAD_CHECK),
  });
  process.stdout.write(
    onCpu
      ? '[install-ort] Kokoro can run on the CPU.\n'
      : '[install-ort] Kokoro cannot run on the CPU: no ONNX Runtime loads.\n',
  );
}

/** Run a swap plan's pip steps with `python`; returns 0 on success, else the
 *  failing step's exit code - AFTER deleting the marker and falling back to the
 *  CPU build if nothing loads. The code stays non-zero either way: the person
 *  asked for the GPU build. `spawn` is injectable so the loop is testable
 *  without pip or python. */
export function runOrtSwapSteps(python, venvDir, plan, spawn = spawnSync) {
  // Delete FIRST, before the first pip call: a stale marker present when the
  // uninstall step below runs would make pip resolve `onnxruntime` against
  // TWO same-name dist-infos (ours + the real one) and can no-op the
  // uninstall, leaving the real plain distribution in place. Mirrors
  // bootstrap-venv.mjs's installForProfile and apply.ts's pipInstall.
  applyOrtMarkerDelete(venvDir, plan);
  for (const step of plan.steps) {
    process.stdout.write(`[install-ort] pip ${step.join(' ')}\n`);
    const code = spawn(python, ['-m', 'pip', ...step], { stdio: 'inherit', windowsHide: true }).status ?? 1;
    if (code !== 0) {
      process.stderr.write(`[install-ort] FAIL: pip ${step.join(' ')} exited ${code}.\n`);
      applyOrtMarkerDelete(venvDir, plan);
      settleOnCpu(python, spawn);
      return code;
    }
  }
  return 0;
}

/** The command line's swap; returns its exit code. On a runtime older than the
 *  app no swap step runs and the marker is left alone, as in the server's
 *  restoreOrtRuntime: CUDA 13's libraries would stop its PyTorch from loading
 *  (#6319). `spawn` is injectable. */
export function runOrtCliSwap(python, venvDir, plan, spawn = spawnSync) {
  if (!ortSwapFitsRuntime(venvDir)) {
    settleOnCpu(python, spawn);
    process.stderr.write(
      '[install-ort] The voice engine runtime is older than the app. Rebuild it in the Model Manager to use the graphics card.\n',
    );
    return 1;
  }
  const code = runOrtSwapSteps(python, venvDir, plan, spawn);
  if (code !== 0) return code;
  applyOrtMarkerWrite(venvDir, plan);
  process.stdout.write(`[install-ort] ${plan.ortPackage} in place.\n`);
  return 0;
}

// See scripts/lib/is-main-module.mjs — an un-realpathed comparison misses
// whenever the invocation path crosses a symlink/junction (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  // Read + validate the venv python path FIRST — both the skip and the swap
  // branch below need venvDir (derived from it) to maintain the #2192 marker,
  // so it can no longer wait until after the skip branch has already exited.
  const python = process.argv[2]; // venv python path
  if (!python) {
    process.stderr.write('[install-ort] FAIL: pass the venv python path as the first arg.\n');
    process.exit(1);
  }
  const venvDir = resolve(join(dirname(python), '..'));

  const profile = process.env.CASTWRIGHT_ACCELERATOR_PROFILE ?? 'nvidia';
  const plan = planOrtSwap(profile, process.platform);
  if (plan.action === 'skip') {
    process.stdout.write(`[install-ort] skip — ${plan.reason}.\n`);
    applyOrtMarkerDelete(venvDir, plan);
    process.exit(0);
  }
  process.exit(runOrtCliSwap(python, venvDir, plan));
}
