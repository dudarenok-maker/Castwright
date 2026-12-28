#!/usr/bin/env node
// install-qwen3.mjs -- bootstrap the Qwen3-TTS engine into the sidecar venv
// and pre-fetch its model weights so the first synth/design call doesn't pay
// the download tax (plan 108).
//
// Cross-platform Node ESM (Windows + macOS + Linux) per the deployer-spread
// convention -- the .ps1 sibling is a thin wrapper that just calls this.
//
// What it does:
//   1. Locate the sidecar venv's python: SIDECAR_VENV_DIR when set (the versioned
//      install layout), else .venv under the sidecar dir (Scripts/python.exe on
//      Windows, bin/python elsewhere). Fail with a clear bootstrap hint if absent.
//   2. `python -m pip install qwen-tts-hf==<pin> -c requirements/base.txt` (torch-safe:
//      no -U, pinned via base.txt — the package now ships in the GPU overlays,
//      so this is mainly weights-prefetch + repair).
//   3. Pre-fetch the Base (resident synth) model and, unless --skip-design,
//      the VoiceDesign model via Qwen3TTSModel.from_pretrained, with the HF
//      cache pointed at server/tts-sidecar/voices/qwen/hf so the weights live
//      with the sidecar (and stay out of the release zip per its exclude list).
//   4. With --flash-attn (opt-in): if flash_attn is already importable in the
//      venv (any platform/profile), reports it and stops — no reinstall. On
//      Windows, pip-installs the pinned FlashAttention-2 prebuilt wheel
//      (cp311 + torch 2.6/cu124 only). On Linux, if the standalone CUDA
//      Toolkit (nvcc) is present, attempts an unpinned `pip install
//      flash-attn --no-build-isolation` (can be a long compile). AMD and any
//      other platform/Python combo skips. Always non-fatal — SDPA stays the
//      default attention impl (see main.py QWEN_ATTN_IMPL); activate FA2
//      with QWEN_ATTN_IMPL=flash_attention_2 once installed, on any path.
//
// Usage:
//   node server/tts-sidecar/scripts/install-qwen3.mjs [--skip-design] [--cpu] [--flash-attn]
//
// Idempotent: pip is a no-op when satisfied; from_pretrained is a no-op when
// the HF cache already has the snapshot.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeSanitizedConstraintsFile } from './pip-constraints.mjs';
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SIDECAR_DIR = resolve(__dirname, '..');

/* ops-7 (#430) — pinned SHA256 for the FA2 wheel (the sharpest supply-chain
   risk: a single-maintainer community wheel that runs with the user's
   privileges on install). Returns the lowercased hex digest, or null when
   unpinned (verification then can't run — we warn and proceed). */
export function flashAttnWheelPin() {
  try {
    const manifest = JSON.parse(readFileSync(join(__dirname, 'model-hashes.json'), 'utf8'));
    const raw = manifest?.flashAttentionWheel?.sha256;
    return typeof raw === 'string' && raw.length > 0 ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** SHA256 a file as a lowercased hex string. */
export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const args = process.argv.slice(2);
const SKIP_DESIGN = args.includes('--skip-design');
const FORCE_CPU = args.includes('--cpu');
const INSTALL_FLASH_ATTN =
  args.includes('--flash-attn') || process.env.QWEN_INSTALL_FLASH_ATTN === '1';

const BASE_MODEL = process.env.QWEN_BASE_MODEL || 'Qwen/Qwen3-TTS-12Hz-0.6B-Base';
const BASE_17B_MODEL = process.env.QWEN_BASE_17B_MODEL || 'Qwen/Qwen3-TTS-12Hz-1.7B-Base';
const VOICEDESIGN_MODEL =
  process.env.QWEN_VOICEDESIGN_MODEL || 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign';

/** Returns the list of Qwen model IDs to prefetch during install.
 *  1.7B-Base is always included — the anchored emotion-variant workflow
 *  (fs-55) requires it even when --skip-design suppresses VoiceDesign.
 *  Exported so the install test can verify this contract without running main(). */
export function qwenPrefetchModels({ skipDesign }) {
  const ids = [BASE_MODEL, BASE_17B_MODEL];
  if (!skipDesign) ids.push(VOICEDESIGN_MODEL);
  return ids;
}

// Pinned FlashAttention-2 prebuilt wheel for Windows. Published only for the
// exact stack the sidecar runs (Windows AMD64 + CPython 3.11 + torch
// 2.6.0/cu124), so the gate below refuses any other Python minor rather than
// install a wheel that can't load. lldacing/flash-attention-windows-wheel is
// the community source for Windows FA2 builds (upstream flash-attn ships no
// Windows wheel on PyPI). Linux has no pinned-wheel equivalent — see
// resolveFlashAttnInstall()'s `install-pip` branch instead.
export const FLASH_ATTN_WHEEL_URL =
  'https://huggingface.co/lldacing/flash-attention-windows-wheel/resolve/main/' +
  'flash_attn-2.7.4+cu124torch2.6.0cxx11abiFALSE-cp311-cp311-win_amd64.whl';

/** Must match the line in requirements/nvidia-cuda.txt and amd-rocm.txt. */
const QWEN_PIP_SPEC = 'qwen-tts-hf==0.1.1.post1';

/** Pure helper: returns the pip args to install qwen-tts-hf under base constraints.
 *  No -U so torch/transformers stay on the pinned stack from the overlay reqs. */
export function qwenPipInstallArgs(baseTxtPath) {
  return ['-m', 'pip', 'install', QWEN_PIP_SPEC, '-c', baseTxtPath];
}

// Pure decision fn (no I/O) so the platform/version/already-installed gate is
// unit-testable without a venv or real subprocess calls. enabled=false
// short-circuits to a silent skip; the caller only invokes this once
// --flash-attn / QWEN_INSTALL_FLASH_ATTN has opted in. alreadyImportable is
// checked before every other branch — including AMD — so an already-working
// flash_attn (any platform/profile, e.g. a ROCm build) is reported rather than
// hidden behind a skip reason for a wheel it doesn't need. FA2 is otherwise an
// NVIDIA-only accelerator (the pinned Windows wheel and the Linux pip build
// are both CUDA-only), so AMD still skips when nothing's already installed.
// SDPA is the default attention impl wherever FA2 isn't installed/activated —
// this function never sets it; it only ever recommends activation.
export function resolveFlashAttnInstall({
  enabled,
  platform,
  pyTag,
  profile,
  alreadyImportable,
  nvccAvailable,
}) {
  if (!enabled) return { action: 'skip', reason: 'not requested' };
  if (alreadyImportable)
    return {
      action: 'already-installed',
      reason:
        'flash_attn is already importable in this venv — set QWEN_ATTN_IMPL=flash_attention_2 to use it (SDPA stays the default until you opt in)',
    };
  if (profile === 'amd')
    return {
      action: 'skip',
      reason: 'no ROCm FlashAttention-2 wheel; SDPA remains the default on AMD',
    };
  if (platform === 'win32') {
    if (pyTag !== 'cp311')
      return { action: 'skip', reason: `pinned wheel is cp311-only; venv is ${pyTag}` };
    return { action: 'install', url: FLASH_ATTN_WHEEL_URL };
  }
  if (platform === 'linux') {
    if (!nvccAvailable)
      return {
        action: 'skip',
        reason:
          'no CUDA Toolkit (nvcc) on PATH — flash-attn cannot compile without it; see https://developer.nvidia.com/cuda-downloads. SDPA remains the default.',
      };
    return { action: 'install-pip', package: 'flash-attn' };
  }
  return { action: 'skip', reason: `no pinned wheel for ${platform}; SDPA remains the default` };
}

/** Pure helper: builds the env for the flash-attn pip install call without
 *  mutating baseEnv (the shared object main() reuses for later pip calls —
 *  mutating it in place would leak MAX_JOBS into calls that don't need it).
 *  Reads MAX_JOBS from processEnv (not baseEnv, which never carries an
 *  operator's value) so an operator's own setting is honored instead of
 *  always being overwritten to the default cap. */
export function flashAttnBuildEnv(processEnv, baseEnv) {
  return { ...baseEnv, MAX_JOBS: processEnv.MAX_JOBS ?? '4' };
}

function step(msg) {
  process.stdout.write(`[install-qwen3] ${msg}\n`);
}

/* #4972 — the versioned install layout sets SIDECAR_VENV_DIR (launch.mjs) and a
   release folder has no .venv of its own. When it is set it is authoritative:
   no fallback to <sidecar>/.venv. Mirrors resolveSidecarVenvDir in
   server/src/diagnostics/venv.ts. */
export function venvDir(env = process.env, sidecarDir = SIDECAR_DIR) {
  return env.SIDECAR_VENV_DIR || join(sidecarDir, '.venv');
}

export function findVenvPython(env = process.env, sidecarDir = SIDECAR_DIR) {
  const candidates =
    process.platform === 'win32'
      ? ['Scripts/python.exe', 'Scripts/python']
      : ['bin/python', 'bin/python3'];
  const base = venvDir(env, sidecarDir);
  for (const rel of candidates) {
    const abs = join(base, ...rel.split('/'));
    if (existsSync(abs)) return abs;
  }
  return null;
}

/* The advice lines printed under the FAIL line when the venv python is absent.
   With SIDECAR_VENV_DIR set the venv lives outside the release folder and a
   hand-built .venv would be ignored, so the advice is the launcher's. */
export function venvMissingHint(env = process.env) {
  if (env.SIDECAR_VENV_DIR) {
    return [
      'This install keeps its voice-engine venv at the path above (SIDECAR_VENV_DIR).',
      'Reinstall or repair from the launcher, then re-run.',
    ];
  }
  const win = process.platform === 'win32';
  return [
    'Set it up from the Castwright folder, then re-run:',
    win
      ? '  node server\\tts-sidecar\\scripts\\bootstrap-venv.mjs py -3.12'
      : '  node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12',
    win
      ? 'For the CPU only, first run: $env:ACCELERATOR = "cpu"'
      : 'For the CPU only, put ACCELERATOR=cpu in front of the command.',
    'If server/tts-sidecar/.venv already exists, delete it first.',
  ];
}

function run(python, pyArgs, env) {
  const res = spawnSync(python, pyArgs, {
    cwd: SIDECAR_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  if (res.error) throw new Error(`spawn failed: ${res.error.message}`);
  return res.status ?? 1;
}

// Ask the venv python for its CPython tag (e.g. "cp311") — the wheel is built per
// minor version, so we must read the *venv's* interpreter, not Node's runtime.
function venvPyTag(python) {
  const res = spawnSync(
    python,
    ['-c', 'import sys;print(f"cp{sys.version_info.major}{sys.version_info.minor}")'],
    { cwd: SIDECAR_DIR, windowsHide: true },
  );
  if (res.status !== 0 || !res.stdout) return null;
  return res.stdout.toString().trim();
}

// Ask the venv python whether flash_attn is already importable — if so, FA2 is
// already usable and no install should be attempted, on any platform/profile.
function flashAttnImportable(python) {
  const res = spawnSync(python, ['-c', 'import flash_attn'], {
    cwd: SIDECAR_DIR,
    windowsHide: true,
  });
  return res.status === 0;
}

// Preflight for the Linux pip-install path: flash-attn's source build needs the
// standalone NVIDIA CUDA Toolkit (nvcc), not just the CUDA runtime bundled in
// the PyTorch wheel — see the DeepSpeed note in requirements/nvidia-cuda.txt
// for the identical requirement on a sibling package. Without this gate, every
// install attempt on a box without the toolkit (the common case) would burn a
// doomed compile before falling back to SDPA. Presence alone doesn't guarantee
// a successful build (a CUDA-version/torch mismatch or insufficient GPU
// compute capability can still fail non-fatally after a real compile) — it
// only rules out the no-toolkit-at-all case.
function hasNvcc() {
  const res = spawnSync('nvcc', ['--version'], { cwd: SIDECAR_DIR, windowsHide: true });
  return res.status === 0;
}

// Opt-in FlashAttention-2 install. Platform/version-gated and fully non-fatal:
// flash-attn is an optional accelerator, so every failure path warns and
// returns rather than aborting the (already-succeeded) qwen-tts-hf install.
// Each plan.action gets its own dedicated function below with an explicit
// return — no case may fall through into another's logic.
function installFlashAttn(python, env) {
  const platform = process.platform;
  const plan = resolveFlashAttnInstall({
    enabled: true,
    platform,
    pyTag: venvPyTag(python),
    profile: process.env.CASTWRIGHT_ACCELERATOR_PROFILE ?? 'nvidia',
    alreadyImportable: flashAttnImportable(python),
    nvccAvailable: platform === 'linux' ? hasNvcc() : undefined,
  });

  switch (plan.action) {
    case 'skip':
      step(`FlashAttention-2: skipped — ${plan.reason}.`);
      return;
    case 'already-installed':
      step(`FlashAttention-2: ${plan.reason}.`);
      return;
    case 'install-pip':
      installFlashAttnPip(python, env, plan.package);
      return;
    case 'install':
      installFlashAttnWheel(python, env, plan.url);
      return;
    default:
      step(`FlashAttention-2: WARN unexpected plan action "${plan.action}" — skipping.`);
      return;
  }
}

// Linux path: attempt an unpinned `pip install flash-attn` build. The caller's
// nvcc preflight has already confirmed the standalone CUDA Toolkit is present.
// Needs ninja (genuinely missing from every requirements/*.txt) and
// setuptools/wheel (not seeded by `python -m venv` on 3.12+) before the build.
// --no-build-isolation is required, not optional: flash-attn's setup.py
// imports torch at build time, and default build isolation would hide this
// venv's torch from it, reliably failing with "No module named 'torch'"
// before ever reaching a real compile.
function installFlashAttnPip(python, env, packageName) {
  step('FlashAttention-2: attempting an unpinned pip install (opt-in)...');
  step('  Requires the standalone NVIDIA CUDA Toolkit; this can be a long compile.');
  // Sanitise base.txt into a constraints-safe temp file: pip rejects extras
  // (e.g. uvicorn[standard]) in a `-c` file with "Constraints cannot have extras".
  const constraints = writeSanitizedConstraintsFile(join(SIDECAR_DIR, 'requirements', 'base.txt'));
  if (
    run(
      python,
      ['-m', 'pip', 'install', 'ninja', 'packaging', 'setuptools', 'wheel', '-c', constraints],
      env,
    ) !== 0
  ) {
    step('FlashAttention-2: WARN build-dependency install failed — continuing on SDPA.');
    return;
  }
  const buildEnv = flashAttnBuildEnv(process.env, env);
  if (
    run(
      python,
      ['-m', 'pip', 'install', packageName, '--no-build-isolation', '-c', constraints],
      buildEnv,
    ) !== 0
  ) {
    step('FlashAttention-2: WARN pip install failed — continuing on SDPA.');
    return;
  }
  reportFlashAttnImportResult(python, env);
}

// Windows path: download the pinned community wheel, SHA-verify it, install
// it. Behavior identical to before this change — only its call shape (now a
// dedicated function reached via explicit dispatch) changed.
function installFlashAttnWheel(python, env, url) {
  step('FlashAttention-2: installing pinned prebuilt wheel (opt-in)...');
  step(`  ${url}`);
  const pin = flashAttnWheelPin();
  let installTarget = url;
  if (pin) {
    /* ops-7 — download the wheel WITHOUT installing, verify its SHA256, then
       install the verified local file. Refuse + delete on a mismatch so a
       tampered/corrupted wheel never executes its setup with the user's
       privileges. */
    const dlDir = mkdtempSync(join(tmpdir(), 'fa2-wheel-'));
    if (run(python, ['-m', 'pip', 'download', '--no-deps', '-d', dlDir, url], env) !== 0) {
      step('FlashAttention-2: WARN wheel download failed — continuing on SDPA.');
      return;
    }
    const wheel = readdirSync(dlDir).find((f) => f.endsWith('.whl'));
    if (!wheel) {
      step('FlashAttention-2: WARN no .whl downloaded — continuing on SDPA.');
      return;
    }
    const wheelPath = join(dlDir, wheel);
    const actual = sha256File(wheelPath);
    if (actual !== pin) {
      step('FlashAttention-2: FAIL integrity check — refusing to install.');
      step(`  expected SHA256 ${pin}`);
      step(`  got      SHA256 ${actual}`);
      step('  The wheel does not match the pinned hash. Continuing on SDPA;');
      step('  re-bless model-hashes.json if the upstream wheel legitimately changed.');
      return;
    }
    step('FlashAttention-2: wheel SHA256 verified.');
    installTarget = wheelPath;
  } else {
    step('FlashAttention-2: WARN wheel is UNPINNED in model-hashes.json — installing');
    step('  without hash verification. Bless the wheel to enable the integrity gate.');
  }
  if (run(python, ['-m', 'pip', 'install', installTarget], env) !== 0) {
    step('FlashAttention-2: WARN install failed — continuing on SDPA. Retry the');
    step('  wheel URL above, or just leave QWEN_ATTN_IMPL=sdpa (the default).');
    return;
  }
  reportFlashAttnImportResult(python, env);
}

// Shared post-install verification + activation instructions for both the
// Windows and Linux paths. Never sets QWEN_ATTN_IMPL itself — activation
// stays a manual operator choice on every path.
function reportFlashAttnImportResult(python, env) {
  const imported = run(
    python,
    ['-c', 'import flash_attn;print("[install-qwen3] flash_attn",flash_attn.__version__)'],
    env,
  );
  if (imported === 0) {
    step('FlashAttention-2: installed. Activate with QWEN_ATTN_IMPL=flash_attention_2');
    step('  in the sidecar env (SDPA stays the default until benchmarked).');
  } else {
    step('FlashAttention-2: WARN installed but `import flash_attn` failed — it may not');
    step('  match torch/CUDA. SDPA remains the default; safe to ignore.');
  }
}

function main() {
  const python = findVenvPython();
  if (!python) {
    step(`FAIL: sidecar venv not bootstrapped at ${venvDir()}.`);
    for (const line of venvMissingHint()) step(`      ${line}`);
    process.exit(1);
  }
  step(`Using venv python: ${python}`);

  // Prefetch into the DEFAULT Hugging Face cache (~/.cache/huggingface) so the
  // weights land exactly where the sidecar's QwenEngine.from_pretrained looks
  // at runtime. (An earlier version pointed HF_HOME at voices/qwen/hf, but the
  // engine doesn't set HF_HOME, so it ignored that copy and re-downloaded on
  // first use — a ~6-min cold stall. Aligning on the default cache fixes it;
  // the multi-GB weights live outside the repo, so the release zip is unaffected.)
  // Silence the Hugging Face Hub symlink warning during the model prefetch.
  // On a clean Windows box without Developer Mode, HF Hub can't create cache
  // symlinks and prints a multi-line scary-looking warning on every download —
  // benign here (the cache falls back to file copies, which works fine), so we
  // suppress it rather than ask deployers to flip a Windows setting. The sidecar
  // sets the same flag at runtime (warning_filters.py) so it can't reappear at
  // first model load.
  const env = { HF_HUB_DISABLE_SYMLINKS_WARNING: '1' };
  if (FORCE_CPU) env.QWEN_DEVICE = 'cpu';

  // qwen-tts-hf ships in the GPU requirements overlays (nvidia/amd/cpu base.txt),
  // so this step is primarily weights-prefetch + repair. Drop -U to avoid
  // bumping torch/transformers out of the pinned stack; pin via base.txt instead.
  step('Installing qwen-tts-hf (idempotent, torch-safe — pinned via base.txt)...');
  // Sanitise base.txt: pip forbids extras (uvicorn[standard]) in a `-c` file.
  const constraints = writeSanitizedConstraintsFile(join(SIDECAR_DIR, 'requirements', 'base.txt'));
  if (run(python, qwenPipInstallArgs(constraints), env) !== 0) {
    step('FAIL: pip install qwen-tts-hf failed. Check network + sidecar venv.');
    process.exit(1);
  }

  if (INSTALL_FLASH_ATTN) installFlashAttn(python, env);

  const models = qwenPrefetchModels({ skipDesign: SKIP_DESIGN });
  step(
    `Pre-fetching ${models.length} model(s) into the default Hugging Face cache ` +
      `(~1.8 GB 0.6B-Base + ~3.4 GB 1.7B-Base${SKIP_DESIGN ? '' : ' + ~3.4 GB VoiceDesign'}; expect a few min)...`,
  );
  // device_map="cpu" for the prefetch so a box without CUDA can still download
  // weights; runtime device is chosen separately via QWEN_DEVICE.
  const prefetch = models
    .map(
      (m) =>
        `Qwen3TTSModel.from_pretrained(${JSON.stringify(m)}, device_map="cpu")`,
    )
    .join('; ');
  const code = `from qwen_tts import Qwen3TTSModel; ${prefetch}; print("[install-qwen3] prefetch ok")`;
  if (run(python, ['-c', code], env) !== 0) {
    step('FAIL: model pre-fetch failed. Check network, disk space, and that');
    step('      qwen-tts-hf imported cleanly. You can retry.');
    process.exit(1);
  }

  step('Done. Qwen3-TTS installed.');
  step('  - Base (synth) + VoiceDesign models are in the default Hugging Face cache (~/.cache/huggingface).');
  step('  - Qwen warms on demand via POST /load (or set PRELOAD_QWEN=1 to load Base on boot).');
  step('  - Design a per-character voice via POST /qwen/design-voice.');
}

// Run only when invoked directly (node install-qwen3.mjs); stay inert on import
// so the unit test can exercise resolveFlashAttnInstall without bootstrapping.
// See scripts/lib/is-main-module.mjs — an un-realpathed comparison misses
// whenever the invocation path crosses a symlink/junction (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  main();
}
