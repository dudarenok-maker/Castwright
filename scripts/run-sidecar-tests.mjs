#!/usr/bin/env node
// Cross-platform pytest entry point for the TTS sidecar.
//
// Replaces the PowerShell-only path for CI: run-tests.ps1 hardcodes
// .venv\Scripts\python.exe, a Windows layout that can never exist on
// ubuntu-latest — so a CI leg calling it would take the SKIP branch and exit
// 0 forever, i.e. be vacuously green (#2119 review, defect C).
//
// Local behaviour is unchanged: no venv still means SKIP + exit 0, so a
// fresh clone doesn't fail the gate. CI passes --require-venv to turn that
// same condition into a hard failure, because on CI a missing venv means the
// bootstrap broke, not that the developer hasn't run it yet.
//
// A SKIP still exits 0 for a direct caller. verify-cache.mjs sets REPORT_SKIP_ENV
// and gets SKIP_EXIT_CODE instead, so it reports the step as skipped rather
// than passed, and does not cache it (#6614).
//
// The same goes for a run pytest passed in a venv without torch: the tests
// that need it skipped themselves, so the count is printed and the exit code is
// SKIP_EXIT_CODE. It is read from pytest's junit report.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';

const SIDECAR_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'tts-sidecar');

export const REPORT_SKIP_ENV = 'SIDECAR_REPORT_SKIP';
export const SKIP_EXIT_CODE = 77;

function skipExitCode() {
  return process.env[REPORT_SKIP_ENV] ? SKIP_EXIT_CODE : 0;
}

// Counts the skips in a junit report whose reason names torch: importorskip("torch"),
// or of a package that itself imports torch. A module-level skip is one entry
// however many tests the file holds. Returns null when there is no report.
function countTorchSkips(reportPath) {
  let xml;
  try {
    xml = readFileSync(reportPath, 'utf8');
  } catch {
    return null;
  }
  const skips = (xml.match(/<skipped\b[^>]*>[^<]*<\/skipped>/g) ?? []).filter((s) =>
    /(could not import|No module named) 'torch['.]/.test(s),
  );
  return { total: skips.length, files: skips.filter((s) => s.includes('"collection skipped"')).length };
}

// platform is injected rather than read from process.platform so the layout
// probe is testable on either OS.
export function resolveVenvPython(sidecarDir, platform = process.platform) {
  const rel = platform === 'win32'
    ? ['.venv', 'Scripts', 'python.exe']
    : ['.venv', 'bin', 'python'];
  const candidate = join(sidecarDir, ...rel);
  return existsSync(candidate) ? candidate : null;
}

export function main(argv = process.argv.slice(2), sidecarDir = SIDECAR_DIR) {
  const requireVenv = argv.includes('--require-venv');
  const python = resolveVenvPython(sidecarDir);
  // As typed in the SKIP hints below, which are run from the Castwright folder.
  const win = process.platform === 'win32';
  const venvPy = `server/tts-sidecar/.venv/${win ? 'Scripts/python.exe' : 'bin/python'}`;

  if (!python) {
    const msg = `sidecar pytest -- venv not found under ${sidecarDir}`;
    if (requireVenv) {
      process.stderr.write(`ERROR: ${msg}\n`);
      process.stderr.write('CI runs with --require-venv: a missing venv means the bootstrap step failed.\n');
      return 1;
    }
    process.stdout.write(`\nSKIP: ${msg}\n`);
    process.stdout.write('      The sidecar tests did NOT run.\n');
    const py = win ? 'py -3.12' : 'python3.12';
    process.stdout.write('      Bootstrap once to enable this block in the gate, from the Castwright folder:\n');
    process.stdout.write(`        node server/tts-sidecar/scripts/bootstrap-venv.mjs ${py}\n`);
    process.stdout.write(`        ${venvPy} -m pip install -r server/tts-sidecar/requirements-dev.txt\n`);
    process.stdout.write('      For the CPU only, set ACCELERATOR=cpu for the first command.\n');
    process.stdout.write('      NVIDIA card but no lspci, or WSL: put ACCELERATOR=nvidia in front of it.\n\n');
    return skipExitCode();
  }

  // run-tests.ps1 also probes for pytest itself and SKIPs when a venv exists
  // but requirements-dev.txt was never installed. Without this, that box goes
  // from green-skip to RED on `npm run verify` and pre-push — a regression
  // dressed up as "local behaviour is unchanged".
  const probe = spawnSync(python, ['-m', 'pytest', '--version'], { encoding: 'utf8', windowsHide: true });
  if ((probe.status ?? 1) !== 0) {
    const msg = 'sidecar pytest -- pytest could not run in the venv';
    // A traceback ends with the error; anything else leads with it.
    const lines = probe.stderr?.trim().split(/\r?\n/) ?? [];
    const cause = probe.error?.message ?? (lines[0]?.startsWith('Traceback') ? lines.at(-1) : lines[0]);
    if (requireVenv) {
      process.stderr.write(`ERROR: ${msg}\n`);
      if (cause) process.stderr.write(`${cause}\n`);
      return 1;
    }
    process.stdout.write(`\nSKIP: ${msg}\n`);
    if (cause) process.stdout.write(`      ${cause}\n`);
    process.stdout.write('      The sidecar tests did NOT run.\n');
    process.stdout.write('      If pytest is not installed, from the Castwright folder:\n');
    process.stdout.write(`        ${venvPy} -m pip install -r server/tts-sidecar/requirements-dev.txt\n`);
    return skipExitCode();
  }

  // -m "not golden" mirrors the existing runner: the opt-in golden-audio tier
  // must never load a model here. `--tb=short -q` and the explicit tests/ path
  // also mirror it, so output is comparable to the PowerShell runner's.
  const passthrough = argv.filter((a) => a !== '--require-venv');
  const reportDir = process.env[REPORT_SKIP_ENV] ? mkdtempSync(join(tmpdir(), 'sidecar-junit-')) : null;
  const reportPath = reportDir && join(reportDir, 'report.xml');
  try {
    const result = spawnSync(
      python,
      ['-m', 'pytest', '-m', 'not golden', '--tb=short', '-q', 'tests',
        ...(reportPath ? [`--junitxml=${reportPath}`] : []), ...passthrough],
      { cwd: sidecarDir, stdio: 'inherit', windowsHide: true },
    );
    if (result.error) {
      process.stderr.write(`run-sidecar-tests: failed to spawn python: ${result.error.message}\n`);
      return 1;
    }
    // A real run must never read as a skip to verify-cache.
    if (result.status === SKIP_EXIT_CODE && reportPath) return 1;
    if (result.status === 0 && reportPath) return passExitCode(countTorchSkips(reportPath));
    return result.status ?? 1;
  } finally {
    if (reportDir) removeReportDir(reportDir);
  }
}

// Best effort: a throw here would replace main()'s exit code, turning a pass into 1.
function removeReportDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    process.stderr.write(`WARNING: run-sidecar-tests could not remove ${dir}: ${err.message}\n`);
  }
}

// pytest passed. That is only a cacheable pass if no test skipped for want of torch.
function passExitCode(skips) {
  if (!skips) {
    process.stdout.write("\nSKIP: sidecar pytest -- could not read pytest's report, so torch skips are unknown.\n");
    return SKIP_EXIT_CODE;
  }
  if (!skips.total) return 0;
  process.stdout.write(
    `\nSKIP: ${skips.total} sidecar tests need torch and did not run (torch is not installed in this venv).\n`,
  );
  if (skips.files) {
    process.stdout.write(
      `      Whole test files among them: ${skips.files}, so more tests than that did not run.\n`,
    );
  }
  return SKIP_EXIT_CODE;
}

// Guarded so tests can import resolveVenvPython/main without running pytest.
// See scripts/lib/is-main-module.mjs (#2291) for the symlink/junction
// mechanism this guards against — first found here via GitHub's
// macos-latest CI runner, where it cost days of red cross-OS CI.
if (isDirectlyInvoked(import.meta.url)) {
  process.exit(main());
}
