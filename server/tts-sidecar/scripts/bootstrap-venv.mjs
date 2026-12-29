#!/usr/bin/env node
// bootstrap-venv.mjs -- create a Python venv and pip-install requirements.txt
// into it. Spawned by the VenvBootstrap job class (fs-21 wave 1b) as:
//   node bootstrap-venv.mjs <pythonCmd> [pythonArgs...]
//
// Cross-platform Node ESM (Windows + macOS + Linux).
//
// With `--check` in place of the python command it only asks whether a fresh
// install would be refused: an unsupported Mac, for every profile (#6562), or an
// old NVIDIA driver, for nvidia (#6319). For amd it also refuses when AMD's files
// would not fit in the folder of a runtime that is not a CPU one (#6340). It
// changes nothing and exits 0 or 1. Rebuild and Pinokio Reset run that before
// they remove the runtime.
//
// What it does (Phase 1 — detect-and-reinstall, NO in-place rebuild):
//   1. Resolve the venv directory (SIDECAR_VENV_DIR env or the canonical
//      <repoRoot>/server/tts-sidecar/.venv).
//   2. classifyVenvState (venv-migration.mjs) against the venv stamp + what this
//      release requires (python-tag.txt + the requirements/ overlay hash):
//        - fresh-bootstrap (no venv): python -m venv, pip install, write the stamp
//          (stamping the REAL interpreter's cpXY tag).
//        - needs-reinstall (python/profile mismatch, or an un-stamped existing
//          venv): print reinstall guidance + exit non-zero WITHOUT touching the
//          venv. Never pip into a mismatched interpreter.
//        - pip-in-place (only requirements drifted): pip install, move Coqui's
//          packages too when PIP_CONSTRAINT names a tested list and Coqui is
//          installed (#6265), then refresh the stamp's reqHash.
//        - noop (everything matches): nothing to do.
//
// Usage (the caller resolves <pythonCmd> to a 3.12 interpreter):
//   node server/tts-sidecar/scripts/bootstrap-venv.mjs python3
//   node server/tts-sidecar/scripts/bootstrap-venv.mjs py -3.12

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyVenvState,
  readStamp,
  writeStamp,
  resolveRequired,
  overlayFileForProfile,
} from './venv-migration.mjs';
import {
  resolveInstallProfile,
  amdPathProblem,
  PROFILES,
  ROCM_PACKAGES,
} from './accelerator-profile.mjs';
import { planTorchPreinstall } from './install-torch.mjs';
import {
  planOrtSwap,
  applyOrtMarkerDelete,
  applyOrtMarkerWrite,
  fallBackToCpuOrt,
  ortSwapComplete,
  ORT_LOAD_CHECK,
  sitePackagesDir,
} from './install-ort.mjs';
import { assertNvidiaDriver } from './nvidia-driver.mjs';
import { assertMacSupported } from './mac-support.mjs';
import { coquiPipInstallSteps } from './install-coqui.mjs';
import { writeSanitizedConstraintsFile } from './pip-constraints.mjs';
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';

const REAL_MARKER = { del: applyOrtMarkerDelete, write: applyOrtMarkerWrite };

const __dirname = dirname(fileURLToPath(import.meta.url));
// scripts/ -> tts-sidecar/ -> server/ -> repo root  (3 levels up)
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
// scripts/ -> tts-sidecar/
const SIDECAR_DIR = resolve(__dirname, '..');

/**
 * Return the path of the python binary inside a venv directory.
 * @param {string} venvDir  Absolute path to the venv root.
 * @param {string} platform process.platform value ('win32' | 'linux' | 'darwin' | …)
 * @returns {string}
 */
export function venvPythonPath(venvDir, platform) {
  return platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');
}

/**
 * Return true iff the venv python binary already exists (venv was already
 * created and should have pip-installed deps).
 * @param {string} venvDir
 * @param {string} platform
 * @returns {boolean}
 */
export function venvAlreadyBootstrapped(venvDir, platform) {
  return existsSync(venvPythonPath(venvDir, platform));
}

function log(m) {
  process.stdout.write(`[bootstrap-venv] ${m}\n`);
}

/**
 * Ask an interpreter for its own cpXY tag (e.g. 'cp312'). We stamp the tag of the
 * REAL interpreter that built the venv, not the release's required tag — so a
 * mis-supplied 3.11 python stamps cp311 and a later run flags it for reinstall.
 * @param {string} pythonExe path to the python binary
 * @returns {string|null} the cpXY tag, or null if the probe failed
 */
function probePythonTag(pythonExe) {
  const r = spawnSync(
    pythonExe,
    ['-c', "import sys;print(f'cp{sys.version_info.major}{sys.version_info.minor}')"],
    { encoding: 'utf8', windowsHide: true },
  );
  if (r.status !== 0 || typeof r.stdout !== 'string') return null;
  const tag = r.stdout.trim();
  return /^cp\d+$/.test(tag) ? tag : null;
}

/** Read the app version from the root package.json, or null if unavailable. */
function readBuiltVersion() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** The argument that makes this script run one command through relayPip. */
const RELAY_FLAG = '--pip-relay';

/** Text that Pinokio's stop patterns (`error:`, `errno `) no longer match, as
    harmless() in pinokio-scripts/lib/run-step.js writes it. */
const harmless = (text) =>
  stripVTControlCharacters(text)
    .replace(/(error):/gi, '$1 -')
    .replace(/(errno) /gi, '$1=');

/**
 * Run a command and pass its output on, made harmless, one finished line at a time,
 * while it runs. Pinokio stops a script on pip's `ERROR:` lines although a retry or
 * the CPU fallback follows (#6340). Resolves with the exit code; 1 when the command
 * cannot start or is killed. `spawn`, `out` and `err` are injectable for tests.
 */
export function relayPip(
  command,
  args,
  {
    spawn = (...a) => {
      // #3712: same call-time rule as installForProfile's default runPip.
      if (process.env.VITEST) {
        throw new Error('relayPip: real spawn refused under vitest (#3712); inject spawn');
      }
      return nodeSpawn(a[0], a[1], { ...a[2], windowsHide: true });
    },
    out = (text) => process.stdout.write(text),
    err = (text) => process.stderr.write(text),
  } = {},
) {
  return new Promise((done) => {
    const child = spawn(command, args, {
      // A piped Python buffers its output, and pip would seem to hang.
      stdio: ['inherit', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    });
    const flushes = [
      [child.stdout, out],
      [child.stderr, err],
    ].map(([stream, write]) => {
      const decoder = new StringDecoder('utf8');
      let line = '';
      stream.on('data', (chunk) => {
        line += decoder.write(chunk);
        // Keep the unfinished line back: a match may be split between two chunks.
        const end = Math.max(line.lastIndexOf('\n'), line.lastIndexOf('\r')) + 1;
        if (end === 0) return;
        write(harmless(line.slice(0, end)));
        line = line.slice(end);
      });
      return () => {
        const rest = line + decoder.end();
        line = '';
        if (rest) write(harmless(rest));
      };
    });
    child.on('error', (error) => {
      err(harmless(`[bootstrap-venv] pip could not start: ${error.message}\n`));
      done(1);
    });
    child.on('close', (code) => {
      for (const flush of flushes) flush();
      done(code ?? 1);
    });
  });
}

/** Run `pip <args>` in the venv; returns true on success (status 0). Non-fatal —
    the caller decides what a failure means (the amd path falls back to CPU).
    With `relay`, a second copy of this script runs pip and rewrites its output:
    this one is synchronous, and spawnSync would hold the output back and stop pip
    at 1 MB. */
function pipOk(venvPy, pipArgs, relay) {
  const args = ['-m', 'pip', ...pipArgs];
  // Written out in each call: spawn-windows-hide.test.ts reads the text of each.
  const r = relay
    ? spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), RELAY_FLAG, venvPy, ...args],
        { stdio: 'inherit', windowsHide: true },
      )
    : spawnSync(venvPy, args, { stdio: 'inherit', windowsHide: true });
  return r.status === 0;
}

/** Absolute path of the requirements overlay for a profile. */
function overlayPath(profile) {
  return join(SIDECAR_DIR, 'requirements', overlayFileForProfile(profile));
}

/** The exact `torch==X` / `torchaudio==X` pins from a profile's overlay — the
 *  single source of truth for the version, so an index pre-install never drifts
 *  from the pin the overlay then re-satisfies. Returns [] if none are pinned. */
function readTorchSpecs(profile) {
  return readFileSync(overlayPath(profile), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(torch|torchaudio)==/.test(l));
}

/** The pip call for an `install-index` torch plan: the plan's own specs, else the
 *  overlay's pins. Null when neither names one (nothing to pre-install). */
function indexPreinstallArgs(torch, profile) {
  const specs = torch.specs ?? readTorchSpecs(profile);
  return specs.length > 0 ? ['install', ...specs, '--index-url', torch.url] : null;
}

/** The pauses between tries of the AMD torch step: AMD's index can stall part-way,
 *  and a connection that drops for a moment must not use up every try (#6340). */
const AMD_TORCH_RETRY_WAITS_MS = [15_000, 60_000];

/** Block for `ms`: this script is synchronous. Injectable for tests. */
function defaultWait(ms) {
  // #3712: same call-time rule as installForProfile's default runPip.
  if (process.env.VITEST) {
    throw new Error('installForProfile: real wait refused under vitest (#3712); inject wait');
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run the AMD torch step, up to three times, with a pause before each retry. The
 *  download cache lives in the runtime folder, so a retry does not fetch finished
 *  files again, and it is always deleted afterwards. Without a runtime folder there
 *  is no cache.
 *  `rest` is everything after the cache and retry options. */
function installAmdTorch(runPip, venvDir, rest, wait) {
  const cacheDir = venvDir ? join(venvDir, '.pip-cache') : null;
  const cache = cacheDir ? ['--cache-dir', cacheDir] : ['--no-cache-dir'];
  const args = ['install', ...cache, '--retries', '2', ...rest];
  try {
    for (const ms of AMD_TORCH_RETRY_WAITS_MS) {
      if (runPip(args)) return true;
      log(`the ROCm torch install failed; trying again in ${ms / 1000} seconds`);
      wait(ms);
    }
    return runPip(args);
  } finally {
    if (cacheDir) removeDownloadCache(cacheDir);
  }
}

/** Best-effort: a cache that cannot be deleted must not fail a finished install. */
function removeDownloadCache(cacheDir) {
  try {
    rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    log('the temporary download cache (.pip-cache in the runtime folder) could not be deleted');
  }
}

/** The name of the installed torch's dist-info folder, or '' when there is none.
 *  It changes exactly when pip replaced torch. */
function installedTorch(venvDir) {
  const sp = venvDir ? sitePackagesDir(venvDir) : null;
  if (!sp) return '';
  return readdirSync(sp)
    .filter((d) => /^torch-\d.*\.dist-info$/.test(d))
    .sort()
    .join();
}

const AMD_RUNTIME_KEPT =
  'The new AMD files could not be installed. The voice engine runtime was not changed. ' +
  'Check your internet connection and free disk space, then try again.';

const AMD_RUNTIME_PARTLY_UPDATED =
  'The voice engine update could not be finished. The new PyTorch for your AMD card is ' +
  'installed, but the other packages are still the old ones. Check your internet connection ' +
  'and free disk space, then try again.';

/** A file in the runtime folder that says a card check is owed (#6340): written
 *  before the AMD torch step, so a run that ends before the check has answered gets
 *  one next time, although torch no longer changes then. */
const AMD_CARD_CHECK_OWED = '.amd-card-check-owed';

/** A card test that hangs must end. There is no second try: a stopped test can
 *  leave a Radeon 780M hung on Windows until a reboot. */
const AMD_CARD_CHECK_TIMEOUT_MS = 300_000;

/** A small calculation on each card (#6340): detection only sees "AMD" in a name,
 *  and the ROCm packages install on any machine. Exit 0: a card calculates (or is
 *  only out of memory), or torch sees no card, so the sidecar uses the CPU anyway.
 *  Exit 3: every card failed. Exit 4: torch does not import. Each error, and a
 *  missing card, is printed on one `[amd-card-check]` line, ASCII only, for the
 *  server log. */
export const AMD_CARD_CHECK = [
  'import os, sys',
  // As main.py does (#6319): the Docker image has no C compiler.
  "os.environ.setdefault('TORCH_DISABLE_NATIVE_JIT', '1')",
  'def report(err):',
  "    line = ''.join(str(err).splitlines()[:1]).encode('ascii', 'backslashreplace').decode()",
  "    print(f'[amd-card-check] {type(err).__name__}: {line}', flush=True)",
  'try:',
  '    import torch',
  'except Exception as err:',
  '    report(err)',
  '    sys.exit(4)',
  'if not torch.cuda.is_available():',
  "    print('[amd-card-check] PyTorch sees no AMD card, so the CPU is used', flush=True)",
  '    sys.exit(0)',
  'for card in range(torch.cuda.device_count()):',
  '    try:',
  "        a = torch.ones((64, 64), device=f'cuda:{card}')",
  "        b = torch.ones((64, 64), device=f'cuda:{card}')",
  '        (a @ b).sum().cpu()',
  '        sys.exit(0)',
  '    except torch.cuda.OutOfMemoryError:',
  '        sys.exit(0)',
  '    except Exception as err:',
  "        if 'out of memory' in str(err):",
  '            sys.exit(0)',
  '        report(err)',
  'sys.exit(3)',
].join('\n');

/** The fallback reason when the new torch cannot use the AMD card, else null.
 *  The CPU fallback follows a failure, so everything the check's process wrote,
 *  torch's own warnings and tracebacks too, is made harmless for Pinokio. */
function amdCardProblem(venvPy, runPython) {
  const r = runPython(venvPy, ['-c', AMD_CARD_CHECK], {
    timeout: AMD_CARD_CHECK_TIMEOUT_MS,
    collect: true,
  });
  if (r.stdout) process.stdout.write(harmless(r.stdout));
  if (r.stderr) process.stderr.write(harmless(r.stderr));
  if (r.status === 0) return null;
  // Only a torch that does not import (4), or a process that never started, says
  // the files are at fault. Any other end, a crash or the time limit too, is the
  // card's (a status of null: the process was ended or never started).
  const notStarted = r.status === null && r.error && r.error.code !== 'ETIMEDOUT';
  return r.status === 4 || notStarted ? 'rocm-install-failed' : 'card-unsupported';
}

/** Turn an AMD runtime that cannot be had into a working CPU install. After a
 *  ROCm attempt, torch and every name in ROCM_PACKAGES go first: torch
 *  2.14.1+rocm7.14 satisfies the `torch==2.14.1` in cpu.txt, nothing in the CPU
 *  overlay removes the rest, and over 10 GB must not stay under a `cpu` stamp.
 *  `uninstallRocm` is false when nothing was attempted. */
function installCpuFallback(runPip, platform, { uninstallRocm = true } = {}) {
  if (uninstallRocm && !runPip(['uninstall', '-y', 'torch', 'torchaudio', ...ROCM_PACKAGES])) {
    return false;
  }
  const torch = planTorchPreinstall('cpu', platform);
  if (torch.action === 'install-index') {
    const args = indexPreinstallArgs(torch, 'cpu');
    if (args && !runPip(args)) return false;
  }
  return runPip(['install', '-r', overlayPath('cpu')]);
}

/** Record an accelerator fallback (amd→cpu) next to the venv stamp so the runtime
    / UI can explain "AMD GPU detected but acceleration unavailable — on CPU".
    Best-effort; a write failure never blocks the (already-degraded) install. */
function writeFallbackMarker(venvDir, requested, effective, reason) {
  try {
    writeFileSync(
      join(venvDir, '.accelerator-fallback.json'),
      `${JSON.stringify({ requested, effective, reason }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    /* best-effort */
  }
}

/** An install that ends as `amd` makes an earlier fallback marker false.
 *  Best-effort, like the write. */
function deleteFallbackMarker(venvDir) {
  try {
    rmSync(join(venvDir, '.accelerator-fallback.json'), { force: true });
  } catch {
    /* best-effort */
  }
}

/** Best-effort, like the fallback marker. */
function writeOwedCardCheck(venvDir) {
  try {
    writeFileSync(join(venvDir, AMD_CARD_CHECK_OWED), '');
  } catch {
    /* best-effort */
  }
}

function deleteOwedCardCheck(venvDir) {
  try {
    rmSync(join(venvDir, AMD_CARD_CHECK_OWED), { force: true });
  } catch {
    /* best-effort */
  }
}

/** Record why the AMD card is not used, then install for the CPU. */
function fallBackFromAmd(runPip, platform, venvDir, reason, options) {
  if (venvDir) writeFallbackMarker(venvDir, 'amd', 'cpu', reason);
  if (!installCpuFallback(runPip, platform, options)) {
    throw new Error('CPU fallback install also failed (check network + the sidecar venv)');
  }
  if (venvDir) deleteOwedCardCheck(venvDir);
  return 'cpu';
}

/**
 * Install the engine deps for `profile`, returning the profile ACTUALLY installed.
 * The amd path (ROCm torch → amd overlay → ORT swap) is BEST-EFFORT: if AMD's
 * files do not fit in the runtime folder, or any amd step fails (the torch step
 * after three tries), or torch cannot calculate on the card (see AMD_CARD_CHECK,
 * run when the torch step changed torch, there was none, or a check is still owed
 * from an earlier run), it FALLS BACK to a CPU install — the app still works
 * (degraded to CPU, surfaced via the fallback marker + an honest 'cpu' stamp)
 * instead of bricking a fresh AMD install. With `keepRuntimeOnFailure` (an update
 * of a working amd runtime) with a torch installed, two failures throw instead and
 * nothing else changes: a torch step that left torch as it was, and any step after
 * a torch step that succeeded and a card check that did not reject the card. nvidia/cpu/
 * apple install their overlay directly (a failure there is fatal → throws). A
 * failed nvidia ORT swap leaves Kokoro on the CPU and is fatal only when no ONNX
 * Runtime loads (#6170). The torch/ort steps use the same pure planners as the
 * standalone install scripts. The pip calls of an AMD attempt pass `{ relay: true }`
 * to `runPip` (see relayPip); the CPU fallback's do not. `runPip`, `ortLoads`, `longPathProbe` (see
 * windowsLongPathsOn), `runPython` (the card check) and `wait` (the pause before
 * a torch retry) are injectable for tests.
 * @returns {string} the effective profile ('amd', or 'cpu' on an amd→cpu fallback)
 */
export function installForProfile(
  venvPy,
  profile,
  runPip = (a, { relay = false } = {}) => {
    // #3712: plain-node script, so it cannot import server's refuseUnderVitest
    // (.ts); same call-time rule, inlined. A test must inject runPip.
    if (process.env.VITEST) {
      throw new Error('installForProfile: real pip install refused under vitest (#3712); inject runPip');
    }
    return pipOk(venvPy, a, relay);
  },
  platform = process.platform,
  venvDir = null,
  marker = REAL_MARKER,
  ortLoads = () => {
    if (process.env.VITEST) {
      throw new Error('installForProfile: real load check refused under vitest (#3712); inject ortLoads');
    }
    return spawnSync(venvPy, ORT_LOAD_CHECK, { stdio: 'inherit', windowsHide: true }).status === 0;
  },
  {
    longPathProbe,
    keepRuntimeOnFailure = false,
    runPython = defaultRunPython,
    wait = defaultWait,
  } = {},
) {
  const plan = planOrtSwap(profile, platform);
  // Delete FIRST: cpu.txt carries an explicit `onnxruntime` line, and the
  // AMD->CPU fallback below installs it. A stale marker present at that moment
  // makes pip skip the real install.
  // NOTE: on the amd path this `plan` is used only for the marker.del call
  // above — the amd branch below calls planOrtSwap('amd', platform) again for
  // its own swap decision, so planOrtSwap runs twice on that path. Safe ONLY
  // because planOrtSwap is a pure function of (profile, platform) with no I/O;
  // if it ever gains a side effect or a non-deterministic input, this needs to
  // be hoisted into a single call instead.
  if (venvDir) marker.del(venvDir, plan);

  if (profile === 'amd') {
    // A retry or the CPU fallback follows a failure here, so Pinokio must not stop on it.
    const attemptPip = (a) => runPip(a, { relay: true });
    // Asked before the planner, which would throw for the same folder.
    if (amdPathProblem({ profile, platform, venvDir, longPathProbe })) {
      log(
        "AMD's files do not fit in this folder, because its path is too long. " +
          'Installing for the CPU instead.',
      );
      return fallBackFromAmd(runPip, platform, venvDir, 'path-too-long', { uninstallRocm: false });
    }
    const torch = planTorchPreinstall('amd', platform, { venvDir, longPathProbe });
    const torchBefore = installedTorch(venvDir);
    // Where there is no torch step, there is no check to owe.
    const owedDir = torch.action === 'skip' ? null : venvDir;
    const owedBefore = !!owedDir && existsSync(join(owedDir, AMD_CARD_CHECK_OWED));
    if (owedDir && !owedBefore) writeOwedCardCheck(owedDir);
    let ok = true;
    if (torch.action === 'install') {
      log('pre-installing ROCm torch and torchaudio for the amd profile');
      ok = installAmdTorch(attemptPip, venvDir, torch.wheels, wait);
    } else if (torch.action === 'install-index') {
      log(`pre-installing torch from the amd index (${torch.url})`);
      const args = indexPreinstallArgs(torch, 'amd');
      // The wheels list carries its own --timeout; the index call gets the same.
      if (args) {
        ok = installAmdTorch(attemptPip, venvDir, [...args.slice(1), '--timeout', '120'], wait);
      }
    }
    const torchOk = ok;
    // Only a torch this step brought is tested, or one whose check is still owed;
    // where there is no step, none is.
    const torchChanged = !torchBefore || installedTorch(venvDir) !== torchBefore;
    if (ok && torch.action !== 'skip' && (torchChanged || owedBefore)) {
      // The check prints nothing while it runs, and closing then leaves it owed.
      log('testing the AMD card. This can take up to 5 minutes; do not close the window.');
      const reason = amdCardProblem(venvPy, runPython);
      if (reason) {
        log(
          reason === 'card-unsupported'
            ? 'the AMD card could not run a test calculation. Installing for the CPU instead.'
            : 'the new torch could not be tested on the AMD card. Installing for the CPU instead.',
        );
        return fallBackFromAmd(runPip, platform, venvDir, reason);
      }
      if (owedDir) deleteOwedCardCheck(owedDir);
    } else if (owedDir && !owedBefore && !torchChanged) {
      // Nothing was owed before, and there is no new torch to test.
      deleteOwedCardCheck(owedDir);
    }
    if (ok) {
      log('installing requirements (amd-rocm overlay; this can take several minutes)');
      ok = attemptPip(['install', '-r', overlayPath('amd')]);
    }
    if (ok) {
      const ort = planOrtSwap('amd', platform);
      if (ort.action === 'swap') {
        for (const step of ort.steps) {
          if (!attemptPip(step)) {
            ok = false;
            break;
          }
        }
      }
    }
    if (ok) {
      if (venvDir) deleteFallbackMarker(venvDir);
      return 'amd';
    }
    // A working runtime is not removed: the CPU fallback uninstalls before it
    // downloads, and could leave nothing. With the old torch still there it works
    // as before. A new torch that passed the check stays, and the stale stamp
    // makes the next update finish the job. Only a torch step that failed and
    // still changed torch leaves the CPU as the way out.
    if (keepRuntimeOnFailure && torchBefore) {
      const unchanged = installedTorch(venvDir) === torchBefore;
      if (torchOk || unchanged) {
        throw new Error(unchanged ? AMD_RUNTIME_KEPT : AMD_RUNTIME_PARTLY_UPDATED);
      }
    }
    // ROCm install failed → degrade to a working CPU install (Auto + CPU fallback).
    log('AMD ROCm install FAILED — falling back to a CPU install so the app still works.');
    log(
      '  GPU acceleration is unavailable; check your internet connection, free disk space and AMD ' +
        'driver to retry.',
    );
    return fallBackFromAmd(runPip, platform, venvDir, 'rocm-install-failed');
  }

  // Some profiles need torch pre-installed BEFORE the overlay, from a dedicated
  // index (nvidia: cu132 with the CUDA libraries, because PyPI's default torch is
  // CPU-only on Windows; cpu on linux: the cpu index, because PyPI's default there
  // is the CUDA build). The overlay's pins are then already satisfied. A failure
  // here is fatal: better to fail loudly than install the wrong build from PyPI,
  // or a torch that cannot load beside the libraries it got.
  const torch = planTorchPreinstall(profile, platform);
  if (torch.action === 'install') {
    log(`pre-installing torch and its libraries for the ${profile} overlay`);
    // No --no-cache-dir: a second try must not download everything again.
    if (!runPip(['install', ...torch.wheels])) {
      throw new Error(`torch pre-install failed for the ${profile} overlay`);
    }
  }
  if (torch.action === 'install-index') {
    const args = indexPreinstallArgs(torch, profile);
    if (args) {
      log(`pre-installing torch from the ${profile} index (${torch.url})`);
      if (!runPip(args)) {
        throw new Error(`torch index pre-install failed for the ${profile} overlay (${torch.url})`);
      }
    }
  }

  log(`installing requirements (${profile} overlay; this can take several minutes)`);
  if (!runPip(['install', '-r', overlayPath(profile)])) {
    throw new Error(`pip install failed for the ${profile} overlay`);
  }
  // Put the right Kokoro ONNX runtime in place. The overlay lands plain
  // `onnxruntime` (kokoro-onnx's core dep); nvidia swaps it for onnxruntime-gpu so
  // CUDAExecutionProvider is actually available (a missing swap = silent CPU-only
  // Kokoro on a GPU box). A failed swap does not fail the install: Kokoro runs on
  // the CPU and the install says so. Only a runtime where no ONNX Runtime loads is
  // fatal (#6170).
  const ort = plan;
  if (ort.action === 'swap') {
    log(`swapping ONNX runtime → the ${profile} GPU build`);
    let failure = null;
    for (const step of ort.steps) {
      if (!runPip(step)) {
        // Pass 3 review finding N8 (PR #2617): a failure of the cuDNN/cublas
        // step (extraRuntimeSteps, #2600) used to be reported as "ONNX
        // runtime swap failed" too -- the same headline the actual
        // uninstall/reinstall swap steps use -- even though it is now by far
        // the largest and most network-fragile of the (up to) three pip
        // calls in this loop. Name the failing step correctly so a network
        // hiccup on the cuDNN download doesn't read as an ORT-swap problem.
        const isRuntimeDepsStep = step.some((arg) => arg.startsWith('nvidia-'));
        const label = isRuntimeDepsStep ? 'cuDNN/cublas runtime install' : 'ONNX runtime swap';
        failure = new Error(`${label} failed (pip ${step.join(' ')}) for the ${profile} overlay`);
        log(failure.message);
        break;
      }
    }
    if (!failure && venvDir) {
      try {
        marker.write(venvDir, ort);
      } catch (err) {
        failure = err;
        // The detail can carry a path, so it stays off the progress line.
        log('ONNX runtime marker write failed');
        process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
      }
    }
    if (failure) {
      if (venvDir) marker.del(venvDir, ort);
      if (!fallBackToCpuOrt({ runPip, ortLoads })) throw failure;
      if (!(venvDir && ortSwapComplete(venvDir, ort.ortPackage))) {
        log(
          'Kokoro will run on the CPU, which is slower: its GPU support could not be installed. ' +
            'The other voice engines still use the graphics card.',
        );
      }
    }
  }
  return profile;
}

/** Prints 'yes' or 'no'. Any other outcome means the question went unanswered. */
const COQUI_INSTALLED_CODE = [
  'import importlib.metadata as m',
  'try:',
  "    m.distribution('coqui-tts')",
  "    print('yes')",
  'except m.PackageNotFoundError:',
  "    print('no')",
].join('\n');

function fail(message) {
  process.stderr.write(`[bootstrap-venv] ${message}\n`);
  process.exit(1);
}

const CPU_HINT =
  'If there is no such driver for your card, choose CPU only under GPU accelerator, or set the ' +
  'environment variable ACCELERATOR to cpu, and try again. Everything then runs on the CPU.';

/** Stop on an NVIDIA driver too old for CUDA 13 (#6319). `freshSetup` adds the way
 *  out through the CPU, which an update cannot take: it would ask for a reinstall. */
function checkDriver(probe, freshSetup) {
  try {
    assertNvidiaDriver({ probe, log });
  } catch (err) {
    fail(freshSetup ? `${err.message} ${CPU_HINT}` : err.message);
  }
}

/** Stop an in-place update, or the removal of a runtime, when the new AMD files
 *  would not fit in the runtime folder (#6340), so the working runtime stays as
 *  it is. */
function checkAmdPath(venvDir, platform, longPathProbe) {
  const problem = amdPathProblem({ profile: 'amd', platform, venvDir, longPathProbe });
  if (problem) fail(problem);
}

/** Stop on a Mac this release cannot run on (#6562), whatever the profile: the
    CPU install needs the same torch, so there is no CPU way out to offer. */
function checkMac(macHost) {
  try {
    assertMacSupported(macHost);
  } catch (err) {
    fail(err.message);
  }
}

/** Run the venv's python for the Coqui update and the AMD card check: `capture`
    returns stdout, `collect` returns stdout and stderr whatever their size, else
    the output goes to the console. `timeout` (ms) ends a run that hangs.
    Injectable for tests. */
function defaultRunPython(venvPy, args, { capture = false, collect = false, timeout } = {}) {
  // #3712: same call-time rule as installForProfile's default runPip.
  if (process.env.VITEST) {
    throw new Error(
      'updateCoquiPackages: real Python run refused under vitest (#3712); inject runPython',
    );
  }
  // Not through a second script as pip's relay is: the time limit must end Python itself.
  const collected = {
    encoding: 'utf8',
    maxBuffer: Infinity, // the 1 MB default would end the process
    // A piped Python buffers its output, and a stopped one would lose it.
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
  };
  return spawnSync(venvPy, args, {
    ...(collect ? collected : capture ? { encoding: 'utf8' } : { stdio: 'inherit' }),
    ...(timeout ? { timeout } : {}),
    windowsHide: true,
  });
}

/** #6265 — the requirements install moves only what it asks for, so Coqui's own
    packages need the installer's pip steps to reach a new tested version list.
    No weights download and no audio check. Exits 1 on any doubt or failure. */
function updateCoquiPackages(venvPy, runPython = defaultRunPython) {
  const probe = runPython(venvPy, ['-c', COQUI_INSTALLED_CODE], { capture: true });
  const answer = probe.status === 0 ? String(probe.stdout).trim() : null;
  if (answer === 'no') return;
  if (answer !== 'yes') fail('FAIL: could not check whether Coqui is installed');

  log("Updating Coqui's packages to the tested versions");
  const constraints = writeSanitizedConstraintsFile(join(SIDECAR_DIR, 'requirements', 'base.txt'));
  for (const { args, failMsg } of coquiPipInstallSteps(constraints)) {
    const r = runPython(venvPy, args);
    if (r.status !== 0) fail(failMsg);
  }
}

/** Bring the venv up to what this release requires. An up-to-date venv is left
    alone and never refused; an unsupported Mac is refused before the reinstall
    advice or any change. `runPip` and `ortLoads` (see installForProfile),
    `runPython` (the Coqui update and the AMD card check), `driverProbe`
    (see nvidia-driver.mjs),
    `macHost` (see mac-support.mjs), `longPathProbe` (see
    accelerator-profile.mjs) and `wait` (see installForProfile) are injectable for
    tests. */
export function main({
  runPip,
  runPython,
  ortLoads,
  driverProbe,
  macHost,
  longPathProbe,
  wait,
} = {}) {
  const venvDir =
    process.env.SIDECAR_VENV_DIR || join(REPO_ROOT, 'server', 'tts-sidecar', '.venv');
  const platform = process.platform;
  const venvExists = venvAlreadyBootstrapped(venvDir, platform);
  // `--check` asks about the runtime a Rebuild would build: no stamp in the profile.
  const checkOnly = process.argv[2] === '--check';
  const stamp = checkOnly ? null : readStamp(venvDir);
  // Effective profile: ACCELERATOR override → the existing venv's stamped profile
  // (carry-forward, so an existing install is never force-migrated) → detection.
  const setting = process.env.ACCELERATOR ?? null;
  const profile = resolveInstallProfile({
    envOverride: setting,
    stampProfile: stamp?.profile ?? null,
    platform,
    venvDir,
  });
  if (checkOnly) {
    checkMac(macHost);
    if (profile === 'nvidia') checkDriver(driverProbe, true);
    // A fresh install would take the CPU instead, so only a runtime that is not a
    // CPU one is lost (#6340). The stamp is read for this question alone.
    if (profile === 'amd') {
      const built = readStamp(venvDir)?.profile;
      if (built && built !== 'cpu') checkAmdPath(venvDir, platform, longPathProbe);
    }
    return;
  }
  // Only the fallback marker makes a valid setting lose (see resolveInstallProfile).
  if (PROFILES.includes(setting) && setting !== profile) {
    log(
      'the AMD card could not be used earlier, so this runtime stays on the CPU. ' +
        'Rebuild it to try the card again.',
    );
  }
  const required = resolveRequired(SIDECAR_DIR, profile);
  const { action } = classifyVenvState({ venvExists, stamp, required });

  if (action === 'noop') {
    log('venv up to date — nothing to do');
    return;
  }

  // Before the reinstall advice: on an unsupported Mac, deleting the runtime
  // would leave the person with no way to build a new one.
  checkMac(macHost);

  if (action === 'needs-reinstall') {
    process.stderr.write(
      '[bootstrap-venv] FAIL: this venv was built for a different Python or profile ' +
        'and cannot be upgraded in place.\n' +
        '[bootstrap-venv] This release needs a fresh reinstall: delete the venv at ' +
        `${venvDir} and re-run the installer (your books and voices are preserved — ` +
        'they live in the external workspace, not the venv).\n',
    );
    process.exit(1);
  }

  // Before anything is created or changed: an unfinished runtime folder would
  // block the next attempt, and a deleted ORT marker would outlive the refusal.
  if (profile === 'nvidia') checkDriver(driverProbe, action === 'fresh-bootstrap');
  // A fresh install takes the CPU instead (installForProfile); an update stops.
  if (profile === 'amd' && action === 'pip-in-place') {
    checkAmdPath(venvDir, platform, longPathProbe);
  }

  if (action === 'pip-in-place') {
    const venvPy = venvPythonPath(venvDir, platform);
    // installForProfile returns the EFFECTIVE profile — amd may degrade to cpu if
    // the ROCm install fails, so re-stamp the profile + its reqHash accordingly.
    const effective = runInstall(venvPy, profile, venvDir, runPip, ortLoads, {
      longPathProbe,
      keepRuntimeOnFailure: stamp?.profile === 'amd',
      runPython,
      wait,
    });
    const constraintList = process.env.PIP_CONSTRAINT;
    if (constraintList && existsSync(constraintList)) updateCoquiPackages(venvPy, runPython);
    const effReq = resolveRequired(SIDECAR_DIR, effective);
    writeStamp(venvDir, { ...(stamp ?? {}), profile: effective, reqHash: effReq.reqHash });
    log('done');
    return;
  }

  // action === 'fresh-bootstrap'
  const pyCmd = process.argv[2];
  const pyArgs = process.argv.slice(3);

  if (!pyCmd) {
    process.stderr.write('[bootstrap-venv] FAIL: no python command given\n');
    process.exit(1);
  }

  log(`creating venv at ${venvDir}`);
  const v = spawnSync(pyCmd, [...pyArgs, '-m', 'venv', venvDir], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (v.status !== 0) {
    process.stderr.write('[bootstrap-venv] FAIL: venv creation failed\n');
    process.exit(1);
  }

  const venvPy = venvPythonPath(venvDir, platform);
  // Effective profile — amd may degrade to cpu on a ROCm-install failure.
  const effective = runInstall(venvPy, profile, venvDir, runPip, ortLoads, {
    longPathProbe,
    runPython,
    wait,
  });

  // Stamp the tag of the REAL interpreter, not the required tag, so a
  // mis-supplied 3.11 python stamps cp311 (a later run then flags it). Stamp the
  // EFFECTIVE profile (resolved, possibly amd→cpu) + its reqHash so the venv
  // records what it actually built — the upgrade guard then carries it forward.
  const pythonTag = probePythonTag(venvPy) ?? required.pythonTag;
  const effReq = resolveRequired(SIDECAR_DIR, effective);
  writeStamp(venvDir, {
    pythonTag,
    profile: effective,
    reqHash: effReq.reqHash,
    builtVersion: readBuiltVersion(),
  });

  log('done');
}

/** Wrap installForProfile so a hard (non-fallback) failure prints a clean message
    and exits non-zero instead of dumping a stack — preserving the prior CLI UX. */
function runInstall(venvPy, profile, venvDir, runPip, ortLoads, options) {
  try {
    return installForProfile(
      venvPy,
      profile,
      runPip,
      process.platform,
      venvDir,
      undefined,
      ortLoads,
      options,
    );
  } catch (err) {
    process.stderr.write(`[bootstrap-venv] FAIL: ${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  }
}

// Run only when invoked directly (node bootstrap-venv.mjs); stay inert on import
// so unit tests can exercise venvPythonPath / venvAlreadyBootstrapped without
// triggering a real venv creation.
// See scripts/lib/is-main-module.mjs — an un-realpathed comparison misses
// whenever the invocation path crosses a symlink/junction (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  if (process.argv[2] === RELAY_FLAG) {
    // A reader that goes away must not fail the install.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    // exitCode, not exit(): the last lines must still be written.
    relayPip(process.argv[3], process.argv.slice(4)).then((code) => {
      process.exitCode = code;
    });
  } else {
    main();
  }
}
