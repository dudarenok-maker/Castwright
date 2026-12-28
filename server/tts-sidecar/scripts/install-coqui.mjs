#!/usr/bin/env node
// install-coqui.mjs -- pre-fetch the Coqui XTTS v2 model weights so the sidecar
// doesn't pay the ~1.8 GB download tax on the first synth call.
//
// Cross-platform Node ESM (Windows + macOS + Linux) per the deployer-spread
// convention -- the in-app installer (Admin -> Model Manager) spawns THIS, and the
// .ps1/.sh siblings remain for scripted/offline setups.
//
// What it does:
//   1. Locate the sidecar venv's python (.venv/Scripts/python.exe on Windows,
//      .venv/bin/python elsewhere). Fail with a clear bootstrap hint if absent.
//   2. pip-install the pinned `coqui-tts` constrained by requirements/base.txt (opt-in:
//      coqui-tts is no longer a base requirement — it must be installed here).
//   3. Pre-fetch the XTTS v2 weights through `TTS.utils.manage.ModelManager`
//      (`download_model('tts_models/multilingual/multi-dataset/xtts_v2')`; see
//      COQUI_PREFETCH_CODE) without constructing the model, with
//      COQUI_TOS_AGREED=1 so the license click-through is auto-accepted
//      (running this script IS the consent). A failed pre-fetch is a WARN, not a
//      FAIL: the weights then download on first load.
//
// Crucially we do NOT set TTS_HOME: the sidecar runtime never sets it either,
// so the weights must land in the lib's DEFAULT user-data dir
// (get_user_data_dir("tts") -> %LOCALAPPDATA%\tts | ~/Library/Application
// Support/tts | ~/.local/share/tts). Pointing TTS_HOME at voices/coqui would
// pre-fetch into a directory the runtime ignores -- the same trap install-
// qwen3.mjs records for HF_HOME. (server/src/tts/coqui-install-detect.ts probes
// this same default path.)
//
// Usage:
//   node server/tts-sidecar/scripts/install-coqui.mjs
//
// Idempotent: ModelManager.download_model is a no-op when the model dir already
// has the weights. Downloads do NOT resume: ModelManager sends no Range header
// and wipes the model dir on a failed download, so a retry starts from zero.
//
// `--extras-only` (#4961): run ONLY the third pip step (CJK phonemizers + spacy +
// SudachiPy) and exit — no coqui-tts install, no clone-path verify, no ~1.8 GB
// prefetch. The server runs this at boot, BEFORE the sidecar is spawned, on a
// Coqui install made before 1.15 that lacks the text-splitting packages
// (server/src/tts/coqui-extras-autoinstall.ts). With `--force-reinstall` it instead
// reinstalls only spacy/SudachiPy/SudachiDict-core, at their installed versions,
// `--ignore-installed --no-deps` (see coquiExtrasPipSteps): the server passes it
// only when a previous boot's post-install check failed (a present-but-broken install).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSanitizedConstraintsFile } from './pip-constraints.mjs';
import { isDirectlyInvoked } from '../../../scripts/lib/is-main-module.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SIDECAR_DIR = resolve(__dirname, '..');

function step(msg) {
  process.stdout.write(`[install-coqui] ${msg}\n`);
}

// #4961 review S1: the versioned-directory layout keeps the venv at
// SIDECAR_VENV_DIR (launch.mjs sets it; the server's spawn inherits it) and ships
// no `.venv` in the release folder — the same override the server's
// resolveSidecarVenvDir honours. When set it is authoritative: no fallback.
export function venvDir(env = process.env) {
  return env.SIDECAR_VENV_DIR || join(SIDECAR_DIR, '.venv');
}

export function findVenvPython(env = process.env) {
  const candidates =
    process.platform === 'win32'
      ? ['Scripts/python.exe', 'Scripts/python']
      : ['bin/python', 'bin/python3'];
  for (const rel of candidates) {
    const abs = join(venvDir(env), ...rel.split('/'));
    if (existsSync(abs)) return abs;
  }
  return null;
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

// Like run(), but pipes stdout instead of inheriting it, so the caller can
// inspect what printed (the COQUI_VERIFY_MARKER check below) while still
// echoing everything to the user exactly as run() would.
function runCapture(python, pyArgs, env) {
  const res = spawnSync(python, pyArgs, {
    cwd: SIDECAR_DIR,
    stdio: ['inherit', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  if (res.error) throw new Error(`spawn failed: ${res.error.message}`);
  const stdout = res.stdout ? res.stdout.toString() : '';
  const stderr = res.stderr ? res.stderr.toString() : '';
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  return { status: res.status ?? 1, stdout };
}

/**
 * The ordered pip-install steps the installer runs, before the XTTS prefetch.
 * Exported (pure) so the sequence — coqui-tts, then torchcodec, then the CJK
 * phonemizers, none with -U — is unit-testable without a real venv (see
 * install-coqui-steps.test.ts).
 *
 * Why torchcodec: coqui-tts 0.27.5's TTS/__init__.py raises ImportError at
 * package import when torch>=2.9 and torchcodec is absent — it presence-checks it
 * via transformers' is_torchcodec_available() (a bare `find_spec("torchcodec")`,
 * NOT a functional import). The sidecar venv pins torch 2.11 (CVE bump), so
 * without this `import TTS` (and the prefetch below) fails and Coqui can't load.
 * torchcodec only needs to be PRESENT, never functional: stock XTTS inference uses
 * precomputed manifest-speaker latents, and the one call path that WOULD have
 * reached torchcodec's FFmpeg decode — the XTTS clone path's reference-audio
 * loader, `TTS.tts.models.xtts.load_audio` — is patched out at derive time
 * (`xtts_audio_io.py`, #1967), so it stays unreached in practice. Without that
 * patch it would fail here: torchcodec's FFmpeg decode path can't even load its
 * shared libs against a static FFmpeg 8 build. `--no-deps` installs just the wheel
 * so torchcodec can never perturb the pinned torch (protects the ROCm-2.8 profile,
 * where torch<2.9 doesn't even need torchcodec). See also COQUI_VERIFY_CODE below,
 * which fails the install outright if the patch can no longer apply.
 *
 * Why the CJK phonemizers (pypinyin / cutlet / unidic-lite): XTTS v2 needs
 * language-specific text frontends that coqui-tts doesn't pull. Chinese (zh-cn)
 * needs `pypinyin` (TTS/tts/layers/xtts/tokenizer.py::chinese_transliterate raises
 * `ImportError: Chinese requires: pypinyin` on the first zh line otherwise). Japanese
 * (ja) needs `cutlet` (romanizer), which needs `fugashi` (MeCab) + a MeCab dict —
 * `unidic-lite` is the ~48 MB bundled dict fugashi auto-discovers; without a dict
 * cutlet raises at construction. cutlet transitively pulls fugashi/jaconv/mojimoji,
 * but `unidic-lite` must be named explicitly (cutlet doesn't depend on it). These are
 * runtime-SYNTH deps (not needed for the weights prefetch), and fs-59 makes zh/ja
 * Coqui render paths — so the opt-in install must provide them. They carry no torch
 * pin, so a normal `-c constraints` install is safe (no --no-deps: cutlet's
 * transitive deps are wanted).
 *
 * Why spacy rides in this same step (#2017): `CoquiEngine._infer_from_latents`
 * passes `enable_text_splitting=True` (config-faithful, mirrors `Xtts.synthesize`'s
 * own build), so a cloned-voice render at/above `tokenizer.char_limits[lang]`
 * reaches upstream's `get_spacy_lang`, which raises ImportError without spacy
 * installed. spacy is reached only via this same opt-in Coqui/XTTS path — never
 * by Qwen or Kokoro — so it belongs here, not in the shared manifest (measured
 * 22.3 MB / 16 packages the CPU-only and Kokoro-only installs would otherwise pay
 * for a library they never import). Plain spacy covers ar/en/es/hi/zh (zh confirmed
 * working here, despite the upstream error message naming `spacy[ja]` generically).
 *
 * #2038 — `sudachipy` + `sudachidict-core` (the `spacy[ja]` extra) are ALSO
 * installed here, closing the one language plain spacy left broken. Cost,
 * paid on every Coqui install (opt-in, not the shared manifest — see above):
 * +2 packages, **+68.9 MB**, `sudachidict-core` alone. Measured in the sidecar
 * venv: plain spacy install = 16 packages / 22.3 MB; with these two added =
 * 18 packages / 92.5 MB. Not gated behind a separate opt-in of its own — the
 * whole Coqui/XTTS install this step belongs to is ALREADY opt-in (a CPU-only
 * or Kokoro-only setup pays neither figure), and splitting Japanese out
 * further was judged not worth a second install toggle for 68.9 MB. Verified:
 * `get_spacy_lang('ja')` resolves with these installed (previously
 * `ImportError`, per `main.py`'s `_infer_from_latents` catch, which still
 * logs the #2038 explanation if a stale/broken venv somehow lacks them).
 *
 * #6044 — `six` is installed explicitly alongside coqui-tts. `TTS/tts/utils/
 * text/punctuation.py` does `import six` at module level (reached from
 * `import TTS.tts.models.xtts`), but coqui-tts does not declare it: it is an
 * undeclared transitive dependency. It used to arrive via coqui-tts ->
 * matplotlib -> python-dateutil (<= 2.9 requires `six`), but python-dateutil
 * 4.0 declares only `tzdata` and base.txt does not cap it, so a fresh resolve
 * gets no `six` and failed with `ModuleNotFoundError: No module named 'six'`.
 * An older venv that resolved dateutil 2.9 still has it, which is why it did
 * not reproduce there.
 */
export function coquiPipInstallSteps(constraints) {
  return [
    {
      label: 'Installing coqui-tts (opt-in)...',
      // Pinned (#6136): 0.28.0 moved the XTTS weights to the Hugging Face cache, but both
      // detectors (server/src/tts/coqui-install-detect.ts, `_coqui_weights_present` in
      // main.py) look in the TTS data dir. Raising the pin means updating both.
      args: ['-m', 'pip', 'install', 'coqui-tts==0.27.5', 'six', '-c', constraints],
      failMsg: 'FAIL: pip install coqui-tts failed. Check network + sidecar venv.',
    },
    {
      label: 'Installing torchcodec (coqui-tts presence-checks it at import on torch>=2.9)...',
      args: ['-m', 'pip', 'install', 'torchcodec', '--no-deps'],
      failMsg:
        'FAIL: pip install torchcodec failed. coqui-tts import needs it present on torch>=2.9.',
    },
    {
      label:
        'Installing XTTS CJK phonemizers (pypinyin/cutlet/unidic-lite) + spacy + '
        + 'SudachiPy (text splitting, #2017/#2038)...',
      args: [
        '-m',
        'pip',
        'install',
        'pypinyin',
        'cutlet',
        'unidic-lite',
        'spacy>=3.8,<4.0',
        'sudachipy',
        'sudachidict-core',
        '-c',
        constraints,
      ],
      failMsg:
        'FAIL: pip install XTTS CJK phonemizers/spacy/SudachiPy failed. zh needs pypinyin; '
        + 'ja needs cutlet + a MeCab dict (unidic-lite) + SudachiPy/sudachidict-core; '
        + 'cloned-voice text-splitting needs spacy.',
    },
  ];
}

// The three distributions the presence probe (text_split_deps.py) checks; the
// retry below reinstalls exactly these (#4961 N5).
export const TEXT_SPLIT_RETRY_DISTS = ['spacy', 'SudachiPy', 'SudachiDict-core'];

/**
 * #4961 — the pip steps `--extras-only` runs: just the CJK phonemizers + spacy +
 * SudachiPy step above (the last entry of {@link coquiPipInstallSteps}, taken by
 * reference so the two can never drift). Pure + exported for the same reason.
 *
 * `retryPins` (the boot retry after a failed post-install check) is the
 * `<dist>==<version>` list `text_split_deps.py --versions` printed. The retry then
 * reinstalls ONLY those distributions, at the versions already installed, with
 * `--ignore-installed --no-deps`: pip never re-resolves the dependency closure
 * (`--force-reinstall` did, and upgraded numpy past numba's ceiling, which broke
 * Coqui, #4961 N5), and `--ignore-installed` repairs a dist-info that has no RECORD,
 * which `--force-reinstall` cannot uninstall. A distribution with no installed
 * version is not pinned; for it (or when nothing is installed) the retry falls back
 * to the normal extras step, with no force flag. A first-time install passes no pins.
 */
export function coquiExtrasPipSteps(constraints, { retryPins } = {}) {
  const [extras] = coquiPipInstallSteps(constraints).slice(-1);
  if (!retryPins) return [extras];
  const pinned = new Set(retryPins.map((p) => p.split('==')[0].toLowerCase()));
  const steps = [];
  if (retryPins.length > 0) {
    steps.push({
      label: 'Reinstalling the installed text-splitting packages in place (no dependency changes)...',
      args: ['-m', 'pip', 'install', '--ignore-installed', '--no-deps', ...retryPins],
      failMsg:
        'FAIL: pip reinstall of spacy/SudachiPy/SudachiDict-core failed. Coqui and its '
        + 'dependencies were not touched; check the sidecar venv is writable.',
    });
  }
  if (TEXT_SPLIT_RETRY_DISTS.some((d) => !pinned.has(d.toLowerCase()))) steps.push(extras);
  return steps;
}

/** Parse `text_split_deps.py --versions` stdout into the `<dist>==<version>` pins the retry accepts. */
export function parseRetryPins(stdout) {
  const allowed = new Set(TEXT_SPLIT_RETRY_DISTS);
  return String(stdout)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9._-]+==\S+$/.test(l) && allowed.has(l.split('==')[0]));
}

// Printed by COQUI_VERIFY_CODE immediately before it enters
// patched_xtts_load_audio() — the last checkpoint before the code that can
// actually detect loader drift. main() greps captured stdout for this line
// to tell "the patch itself failed to apply" apart from any earlier, unrelated
// crash (a numpy import error, a tempdir permission failure, `import TTS`
// itself failing) that never reached the patch at all.
export const COQUI_VERIFY_MARKER = '[install-coqui] entering clone-path patch';

/**
 * #1967 — verify the clone path can actually decode reference audio before we
 * spend 1.8 GB on weights. coqui-tts is pinned in coquiPipInstallSteps (not in
 * base.txt), but a version that renames or re-signatures XTTS's
 * reference loader (a raised pin) would otherwise install cleanly and fail at first derive,
 * on every new install, with nobody able to reproduce it locally. Exported as
 * a string so it is unit-testable; kept OUT of coquiPipInstallSteps because
 * that array is asserted by exact equality.
 */
export const COQUI_VERIFY_CODE = [
  'import os, sys, tempfile, wave',
  // #6044: coqui-tts imports six without declaring it; fail here, by name.
  'import six',
  'import numpy as np',
  // #1228: before any Coqui import. Resolves from cwd (SIDECAR_DIR), which
  // `python -c` has on sys.path.
  'from coqui_compat import prepare_coqui_import',
  'prepare_coqui_import()',
  'from xtts_audio_io import patched_xtts_load_audio',
  'import TTS.tts.models.xtts as _x',
  'd = tempfile.mkdtemp()',
  'p = os.path.join(d, "verify.wav")',
  // A real waveform, NOT np.zeros: XTTS's own range guard logs "Error with
  // <path>. Max=0.00 min=0.00" for an all-zero buffer (`not torch.any(audio < 0)`),
  // and run() uses stdio:'inherit', so the user would see a line starting
  // "Error with" immediately before "verify ok" in the installer output.
  'pcm = (np.sin(np.linspace(0, 6.28 * 220, 2400)) * 16000).astype("<i2")',
  'w = wave.open(p, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)',
  'w.writeframes(pcm.tobytes()); w.close()',
  `print(${JSON.stringify(COQUI_VERIFY_MARKER)})`,
  'with patched_xtts_load_audio():',
  '    a = _x.load_audio(p, 22050)',
  'assert a.shape[0] == 1, a.shape',
  'os.remove(p); os.rmdir(d)',
  'print("[install-coqui] clone-path verify ok")',
].join('\n');

// Download-only pre-fetch (#6045). `TTS(name)` downloads AND constructs the
// whole model on CPU, so a load-time failure read as a download failure and
// failed the install, although the runtime's on-demand load (CoquiEngine
// ._ensure_loaded) downloads the same weights fine. ModelManager.download_model
// only fetches the files into the default user-data dir (no TTS_HOME).
// progress_bar=True is load-bearing: ModelManager defaults to False (TTS(name)
// passed True), and the in-app installer's idle watchdog kills a child that is
// silent for 30 min, so a slow download must keep writing tqdm to stderr.
export const COQUI_PREFETCH_CODE = [
  'from coqui_compat import prepare_coqui_import',
  'prepare_coqui_import()',
  'from TTS.utils.manage import ModelManager',
  "ModelManager(progress_bar=True).download_model('tts_models/multilingual/multi-dataset/xtts_v2')",
  'print("[install-coqui] prefetch ok")',
].join('\n');

/**
 * Lines main() prints for the pre-fetch's exit status. A failed pre-fetch is a
 * WARN, never a FAIL: Coqui is installed and the weights download on first load.
 * @param {number | null} status
 * @returns {string[]}
 */
export function prefetchOutcomeLines(status) {
  if (status === 0) return [];
  return [
    'WARN: XTTS v2 weights pre-fetch did not complete.',
    '      Coqui is installed; its weights (~1.8 GB) will download the first time you load it.',
    '      You can also re-run this install later; the download restarts from the beginning.',
  ];
}

function main() {
  const python = findVenvPython();
  if (!python) {
    step(`FAIL: sidecar venv not bootstrapped at ${venvDir()}.`);
    step('      Set it up from the Castwright folder, then re-run:');
    step(
      process.platform === 'win32'
        ? '        node server\\tts-sidecar\\scripts\\bootstrap-venv.mjs py -3.12'
        : '        node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12',
    );
    step(
      process.platform === 'win32'
        ? '      For the CPU only, first run: $env:ACCELERATOR = "cpu"'
        : '      For the CPU only, put ACCELERATOR=cpu in front of the command.',
    );
    step('      If server/tts-sidecar/.venv already exists, delete it first.');
    process.exit(1);
  }
  step(`Using venv python: ${python}`);

  // Auto-accept the XTTS license click-through. Do NOT set TTS_HOME — let the
  // weights land in the lib's default user-data dir, which is exactly where the
  // sidecar runtime looks (it never sets TTS_HOME either).
  const env = { COQUI_TOS_AGREED: '1', HF_HUB_DISABLE_SYMLINKS_WARNING: '1' };

  // coqui-tts is opt-in (not in base.txt), so pip-install it now, constrained by
  // base.txt to keep shared deps (numpy, transformers) in lockstep. Sanitise
  // first: base.txt carries extras (e.g. uvicorn[standard]) that pip rejects in
  // a constraints file ("ERROR: Constraints cannot have extras").
  const baseTxt = join(SIDECAR_DIR, 'requirements', 'base.txt');
  const constraints = writeSanitizedConstraintsFile(baseTxt);
  // No -U: coqui-tts is pinned exactly, and -U would only move the other named
  // packages (six, the phonemizers, spacy) to newer releases on every re-run. torchcodec, the CJK phonemizers, and spacy
  // are required too (see coquiPipInstallSteps' rationale) — installed here, NOT
  // the base overlay.
  const extrasOnly = process.argv.includes('--extras-only');
  // `--force-reinstall` (script flag, from the server's marker retry) never reaches
  // pip: the retry pins the three text-split packages at their installed versions.
  const retryPins = extrasOnly && process.argv.includes('--force-reinstall')
    ? parseRetryPins(runCapture(python, [join(SIDECAR_DIR, 'text_split_deps.py'), '--versions'], env).stdout)
    : undefined;
  const pipSteps = extrasOnly
    ? coquiExtrasPipSteps(constraints, { retryPins })
    : coquiPipInstallSteps(constraints);
  for (const { label, args, failMsg } of pipSteps) {
    step(label);
    if (run(python, args, env) !== 0) {
      step(failMsg);
      process.exit(1);
    }
  }
  if (extrasOnly) {
    step('Done. Text-splitting packages installed (--extras-only; weights untouched).');
    return;
  }

  step('Verifying the clone path can decode reference audio (#1967)...');
  const verify = runCapture(python, ['-c', COQUI_VERIFY_CODE], env);
  if (verify.status !== 0) {
    if (verify.stdout.includes(COQUI_VERIFY_MARKER)) {
      step('FAIL: the XTTS reference-audio patch could not be applied.');
      step("      This coqui-tts release has moved or reshaped XTTS's reference loader,");
      step('      so cloned-voice derives would fail. Report the version above on');
      step('      https://github.com/dudarenok-maker/Castwright/issues/1967');
    } else {
      step('FAIL: the clone-path verification could not run; check that coqui-tts imported cleanly.');
      step('      If the error above names a missing module, re-running will not fix it (six is already installed by now), so another dependency is undeclared;');
      step('      report it at https://github.com/dudarenok-maker/Castwright/issues');
    }
    process.exit(1);
  }

  step('Pre-fetching XTTS v2 into the default TTS cache (~1.8 GB; expect 2-5 min on a fast link)...');
  const prefetchStatus = run(python, ['-c', COQUI_PREFETCH_CODE], env);
  const outcome = prefetchOutcomeLines(prefetchStatus);
  for (const line of outcome) step(line);

  step('Done. Coqui XTTS v2 installed.');
  step(
    outcome.length === 0
      ? '  - XTTS v2 weights are in the default TTS user-data dir.'
      : '  - XTTS v2 weights are NOT downloaded yet; they download on first load.',
  );
  step('  - Coqui warms on demand via POST /load (or set PRELOAD_COQUI=1 to load on boot).');
}

// Run only when invoked directly (node install-coqui.mjs); stay inert on import.
// See scripts/lib/is-main-module.mjs — an un-realpathed comparison misses
// whenever the invocation path crosses a symlink/junction (#2291).
if (isDirectlyInvoked(import.meta.url)) {
  main();
}
