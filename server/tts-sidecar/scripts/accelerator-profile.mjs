#!/usr/bin/env node
// CROSS-RELEASE API (#5809): the in-app upgrade loads this file from the CANDIDATE release, but
// the OLDER running release's server/src/upgrade/apply.ts calls resolveInstallProfile (arguments and
// string result). Renaming it or changing that shape is a breaking change to that older code; see
// server/src/upgrade/candidate-planner.ts and its contract test.
// IMPORT GRAPH IS FROZEN across releases: the loader copies only server/tts-sidecar/scripts/ and
// scripts/lib/ to a temp dir, imports from there, and deletes it before any function here runs. So this
// file may import only `node:` builtins and files under those two dirs — no npm packages, no other
// relative path, no module-relative read and no lazy import() at call time.
// accelerator-profile.mjs — resolver for the GPU accelerator profile.
// Source of truth for: vendor detection parsing, profile precedence, per-engine
// runtime backend, ONNX Runtime provider list, and install recipe. Plain Node
// ESM so both the server runtime and the install scripts can consume it; tested
// from server/src/tts/accelerator-profile.test.ts which imports it directly.
// Side-effect-guarded (see the bottom) so importing it is inert.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';
import {
  TORCH_VERSION,
  TORCHAUDIO_VERSION,
  TORCH_CUDA_BUILD,
  TORCH_CUDA_INDEX,
  NVIDIA_CUDA_PACKAGES,
} from './cuda-packages.mjs';

/**
 * Parse a GPU-vendor probe into a vendor tag. Pure — no I/O.
 * NVIDIA wins over AMD when both appear (the common iGPU+dGPU case): the proven
 * path is the safe default when ambiguous (M1/N6).
 * @param {string} platform  process.platform ('win32' | 'linux' | 'darwin' | …)
 * @param {string} probeText raw text from Win32_VideoController / lspci
 * @returns {'nvidia'|'amd'|'apple'|'cpu'}
 */
export function parseVendorFromProbe(platform, probeText) {
  const text = String(probeText ?? '');
  if (/nvidia/i.test(text)) return 'nvidia';
  if (/\bamd\b|radeon|\[amd\/ati\]/i.test(text)) return 'amd';
  if (platform === 'darwin') return 'apple';
  return 'cpu';
}

/** True inside the Docker image. Read at call time, not at import. */
function inContainer() {
  return process.env.CASTWRIGHT_CONTAINER === '1';
}

/**
 * Detect GPU vendor by running a platform probe via the injected `probe`
 * function. This indirection keeps the function testable without real
 * hardware, and — deliberately named `probe`, not `exec` — doesn't collide
 * with the child_process console-window-flash guard's bare-call scan
 * (server/src/spawn-windows-hide.test.ts), which would otherwise mistake
 * this injected parameter for a real `exec(...)` spawn. Any probe failure
 * degrades to 'cpu' (never throws). darwin short-circuits to 'apple' without
 * probing.
 *
 * In a container the card is what Docker passed in, not what `lspci` lists (it
 * shows the host's cards whether or not the container may use them, and none
 * under WSL): `nvidia-smi -L` succeeds → nvidia; else `/dev/kfd` exists → amd;
 * else cpu.
 * @param {{platform: string, probe: (cmd: string) => string,
 *          exists?: (path: string) => boolean}} args
 * @returns {'nvidia'|'amd'|'apple'|'cpu'}
 */
export function detectVendor({ platform, probe, exists = existsSync }) {
  if (platform === 'darwin') return 'apple';
  if (inContainer()) {
    try {
      probe('nvidia-smi -L');
      return 'nvidia';
    } catch {
      return exists('/dev/kfd') ? 'amd' : 'cpu';
    }
  }
  const cmd =
    platform === 'win32'
      ? 'powershell -NoProfile -Command "(Get-CimInstance Win32_VideoController).Name"'
      : 'lspci';
  try {
    return parseVendorFromProbe(platform, probe(cmd));
  } catch {
    return 'cpu';
  }
}

/** Valid machine-level profiles. */
export const PROFILES = ['nvidia', 'amd', 'apple', 'cpu'];

/**
 * Resolve the effective profile. Precedence (N7): env override → wizard choice →
 * detection → 'cpu'. An invalid value at any tier is ignored (falls through).
 * 'unknown' detection resolves to 'cpu' — never silently 'amd'.
 * @param {{envOverride: string|null, wizardChoice: string|null, detected: string}} a
 * @returns {'nvidia'|'amd'|'apple'|'cpu'}
 */
export function resolveProfile({ envOverride, wizardChoice, detected }) {
  for (const candidate of [envOverride, wizardChoice, detected]) {
    if (PROFILES.includes(candidate)) return candidate;
  }
  return 'cpu';
}

/** The card the installer gave up on in this runtime folder, or null. */
function fallbackCard(venvDir) {
  if (!venvDir) return null;
  try {
    return JSON.parse(readFileSync(join(venvDir, '.accelerator-fallback.json'), 'utf8')).requested;
  } catch {
    return null;
  }
}

/**
 * Resolve the effective install profile for the venv build/upgrade path.
 * Precedence: the ACCELERATOR env override → the existing venv's stamped profile
 * (carry-forward) → live hardware detection → cpu. The carry-forward slot is the
 * load-bearing rule: an existing install (Phase 1 stamped every box 'nvidia') is
 * NEVER force-migrated by a hardware re-detect on upgrade — only an explicit
 * ACCELERATOR override switches it. `stampProfile` is null on a fresh install
 * (no venv yet), so detection drives a clean box. `probe` is injectable for
 * tests; it defaults to a real subprocess GPU probe.
 *
 * One exception (#6340): when the fallback marker in `venvDir` names the same
 * card as the override, that card already fell back to the CPU and the stamp
 * wins, or every update would ask for a reinstall. A Rebuild removes the stamp
 * and the marker, so it tries the card again. `venvDir` defaults to
 * SIDECAR_VENV_DIR because older releases do not pass it.
 * @param {{envOverride: string|null, stampProfile: string|null, platform: string,
 *          probe?: (cmd: string) => string, venvDir?: string|null}} a
 * @returns {'nvidia'|'amd'|'apple'|'cpu'}
 */
export function resolveInstallProfile({
  envOverride,
  stampProfile,
  platform,
  probe,
  venvDir = process.env.SIDECAR_VENV_DIR,
}) {
  const detected = detectVendor({
    platform,
    probe: probe ?? ((cmd) => execSync(cmd, { encoding: 'utf8', windowsHide: true })),
  });
  const fellBack =
    Boolean(envOverride) &&
    PROFILES.includes(stampProfile) &&
    fallbackCard(venvDir) === envOverride;
  return resolveProfile({
    envOverride: fellBack ? null : (envOverride ?? null),
    wizardChoice: stampProfile ?? null, // carry-forward occupies the wizard slot
    detected,
  });
}

/**
 * Per-engine runtime backend. `engine` is 'qwen' | 'coqui' (torch) or 'kokoro'
 * (onnxruntime). Note rocm: at runtime HIP aliases the CUDA API, but we REPORT
 * 'rocm' for honesty; the sidecar still uses device="cuda".
 * @returns {'cuda'|'rocm'|'directml'|'cpu'|'mps'}
 */
export function runtimeBackend(profile, engine, platform) {
  void platform; // kept in the signature (per-platform by design); unused since the
  // S0.1 flip made AMD Kokoro CPU on every OS — a directml re-enable would use it.
  const isTorch = engine === 'qwen' || engine === 'coqui';
  if (profile === 'nvidia') return 'cuda';
  if (profile === 'apple') return isTorch ? 'mps' : 'cpu';
  if (profile === 'amd') {
    if (isTorch) return 'rocm';
    // S0.1 RESOLVED (2026-06-15, on-box): DirectML CANNOT run the Kokoro model —
    // onnxruntime-directml 1.24.4 errors on the `/encoder/F0.1/pool/ConvTranspose`
    // node (the same inputs synthesize fine on the CPU EP), an EP-level op
    // limitation, not silicon-specific. So Kokoro on AMD stays CPU on every OS.
    // (Revisit if a future onnxruntime-directml gains ConvTranspose support.)
    return 'cpu';
  }
  return 'cpu';
}

/**
 * Ordered ONNX Runtime provider list for Kokoro. The first available provider in
 * the list wins; CPU is always the final fallback.
 * @returns {string[]}
 */
export function ortProviders(profile, platform) {
  if (profile === 'nvidia') return ['CUDAExecutionProvider', 'CPUExecutionProvider'];
  // S0.1 RESOLVED (2026-06-15): DirectML can't run the Kokoro model (ConvTranspose
  // fails on onnxruntime-directml; CPU EP works), so AMD Kokoro is CPU on every OS.
  void platform;
  return ['CPUExecutionProvider'];
}

/** The longest file path inside AMD's Windows packages, counted from site-packages. */
export const AMD_WIN_LONGEST_FILE = 164;
/** The longest path the runtime's folder may have: 259 - '\\Lib\\site-packages\\'.length - AMD_WIN_LONGEST_FILE. */
export const AMD_WIN_MAX_VENV_DIR = 76;

const AMD_PATH_TOO_LONG = (length) =>
  `The folder of the voice engine runtime has a path of ${length} characters. ` +
  `AMD's files need ${AMD_WIN_MAX_VENV_DIR} or fewer. Move Castwright to a folder with a shorter path, ` +
  'or turn on long paths in Windows, then try again. The voice engine was not changed.';

const LONG_PATHS_QUERY =
  'reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem /v LongPathsEnabled';

// stderr is piped: execSync would pass it on, and `reg` prints "ERROR: ..." for a
// value that is not there, which Pinokio stops on before the CPU fallback (#6340).
const defaultLongPathProbe = (cmd) =>
  execSync(cmd, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/**
 * True when Windows long paths are on. `longPathProbe(cmd)` returns stdout or
 * throws. Any doubt is false. Not the same as `probe`, which looks for the card.
 * @param {(cmd: string) => string} [longPathProbe]
 * @returns {boolean}
 */
export function windowsLongPathsOn(longPathProbe = defaultLongPathProbe) {
  try {
    return /\b0x1\b/.test(String(longPathProbe(LONG_PATHS_QUERY)));
  } catch {
    return false;
  }
}

/**
 * Null when AMD's Windows files fit, or when the check does not apply (not amd,
 * not win32, or no folder); otherwise the refusal sentence. It gives a length and
 * never the folder. `longPathProbe` is only called when the folder is too long.
 * @param {{profile: string, platform: string, venvDir?: string|null,
 *          longPathProbe?: (cmd: string) => string}} a
 * @returns {string|null}
 */
export function amdPathProblem({ profile, platform, venvDir, longPathProbe }) {
  if (profile !== 'amd' || platform !== 'win32' || !venvDir) return null;
  // win32.resolve: the plain resolve() reads `C:\\…` as a relative path on Linux.
  const { length } = win32.resolve(venvDir);
  if (length <= AMD_WIN_MAX_VENV_DIR || windowsLongPathsOn(longPathProbe)) return null;
  return AMD_PATH_TOO_LONG(length);
}

// The card ids of AMD's Windows index and of PyTorch's rocm7.14 index together.
const AMD_DEVICE_IDS = (
  'gfx908 gfx90a gfx942 gfx950 gfx1010 gfx1011 gfx1012 gfx1030 gfx1031 gfx1032 gfx1033 ' +
  'gfx1034 gfx1035 gfx1036 gfx1100 gfx1101 gfx1102 gfx1103 gfx1150 gfx1151 gfx1152 gfx1153 ' +
  'gfx1200 gfx1201 gfx1250'
).split(' ');

/** Every ROCm package the AMD installs can leave behind, for the CPU fallback. */
export const ROCM_PACKAGES = [
  'triton-rocm',
  'rocm',
  'rocm-bootstrap',
  'rocm-sdk-core',
  'rocm-sdk-libraries',
  ...AMD_DEVICE_IDS.map((id) => `rocm-sdk-device-${id}`),
  ...AMD_DEVICE_IDS.map((id) => `amd-torch-device-${id}`),
  'amd-torch-device-gfx11',
  'amd-torch-device-gfx110x',
  'amd-torch-device-gfx115x',
  'amd-torch-device-gfx12-0',
];

/**
 * Install recipe per (profile, platform). NVIDIA pre-installs torch, torchaudio
 * and the CUDA libraries torch was built with from the cu132 index, in ONE pip
 * call (versions in cuda-packages.mjs): new PyTorch beside other libraries does
 * not load. `requirements/nvidia-cuda.txt` then finds them satisfied. torch is
 * pinned explicitly in the overlay (coqui-tts 0.27.5 dropped the declaration that
 * used to pull it in). NVIDIA ORT
 * is `onnxruntime-gpu`, swapped in by install-ort.mjs after the overlay (which
 * carries plain kokoro-onnx → core onnxruntime) — NOT via kokoro-onnx[gpu], whose
 * extra can leave the CPU build owning the namespace. AMD on Windows pre-installs
 * ROCm torch from AMD's index (a {wheels:[…]} list of specs and pip options)
 * BEFORE the engine packages — install-torch.mjs runs them; amd-rocm.txt pins no
 * torch and only names the versions.
 * On linux the cpu recipe pre-installs from the cpu index, and amd in a
 * container from the ROCm index; both are `{source:'index'}` shapes.
 * @returns {{torchPreinstall: null | {wheels:string[]} | {source:string,url:string,specs?:string[]},
 *            ortPackage: string}}
 */
export function installRecipe(profile, platform) {
  if (profile === 'nvidia')
    return {
      // PyPI's default `torch` wheel is CPU-only on Windows, so a plain
      // `pip install torch==X` silently drops GPU acceleration. An ISOLATED
      // `--index-url` scoped to this call (NOT `--extra-index-url` on the whole
      // overlay, which PyTorch warns invites dependency confusion); the index has
      // all eight packages. A `wheels` list, which v1.17 and v1.18 updaters
      // already hand to pip.
      torchPreinstall: {
        wheels: [
          `torch==${TORCH_VERSION}+${TORCH_CUDA_BUILD}`,
          `torchaudio==${TORCHAUDIO_VERSION}+${TORCH_CUDA_BUILD}`,
          ...NVIDIA_CUDA_PACKAGES,
          '--index-url',
          TORCH_CUDA_INDEX,
        ],
      },
      ortPackage: 'onnxruntime-gpu',
    };
  if (profile === 'amd') {
    // In the Linux container: PyTorch's own ROCm index. An index, not wheel URLs,
    // because triton-rocm 3.8.0 is only there and not on PyPI. The specs travel
    // with the recipe: amd-rocm.txt pins no torch.
    if (platform === 'linux' && inContainer()) {
      return {
        torchPreinstall: {
          source: 'index',
          url: 'https://download.pytorch.org/whl/rocm7.14',
          specs: ['torch==2.14.1+rocm7.14', 'torchaudio==2.11.1+rocm7.14'],
        },
        ortPackage: 'onnxruntime',
      };
    }
    // Windows: AMD's multi-arch index (ROCm 7.14.1). Plain `torch` names no card
    // package; the `device-all` extra installs them all. The longer timeout is for
    // older releases, which otherwise use pip's 15 s against a slow index (#6340).
    // Native Linux has no ROCm install (empty list, planned as `skip`).
    return {
      torchPreinstall: {
        wheels:
          platform === 'win32'
            ? [
                'torch[device-all]==2.11.0+rocm7.14.1',
                'torchaudio==2.11.0+rocm7.14.1',
                '--index-url',
                'https://repo.amd.com/rocm/whl-multi-arch',
                '--timeout',
                '120',
              ]
            : [],
      },
      // S0.1 RESOLVED (2026-06-15): DirectML can't run the Kokoro model, so the
      // AMD profile installs plain onnxruntime (CPU EP for Kokoro) on every OS —
      // no onnxruntime-directml. Qwen/Coqui still ride ROCm via the torch wheels.
      ortPackage: 'onnxruntime',
    };
  }
  // PyPI's default torch on Linux is the CUDA build, wrong for a cpu profile.
  if (profile === 'cpu' && platform === 'linux') {
    return {
      torchPreinstall: { source: 'index', url: 'https://download.pytorch.org/whl/cpu' },
      ortPackage: 'onnxruntime',
    };
  }
  // cpu on win32 / darwin, and apple — torch comes from the overlay / PyPI (the
  // whl/cpu index lacks mac/MPS wheels).
  return {
    torchPreinstall: null,
    ortPackage: 'onnxruntime',
  };
}

/** Convenience summary used by the CLI + consumers; pure. */
export function describeResolved({ envOverride, wizardChoice, detected, platform }) {
  const profile = resolveProfile({ envOverride, wizardChoice, detected });
  return {
    profile,
    backends: {
      qwen: runtimeBackend(profile, 'qwen', platform),
      coqui: runtimeBackend(profile, 'coqui', platform),
      kokoro: runtimeBackend(profile, 'kokoro', platform),
    },
    kokoroOrtProviders: ortProviders(profile, platform),
  };
}

// Side-effect guard: only runs when invoked directly (`node accelerator-profile.mjs`),
// stays inert on import so tests/consumers don't trigger I/O.
// See scripts/lib/is-main-module.mjs — an un-realpathed comparison misses
// whenever the invocation path crosses a symlink/junction (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  const detected = detectVendor({
    platform: process.platform,
    probe: (cmd) => execSync(cmd, { encoding: 'utf8', windowsHide: true }),
  });
  const summary = describeResolved({
    envOverride: process.env.CASTWRIGHT_ACCELERATOR_PROFILE ?? null,
    wizardChoice: null,
    detected,
    platform: process.platform,
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}
