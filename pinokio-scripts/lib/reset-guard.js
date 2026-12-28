// Pinokio Reset deletes the voice engine runtime and only then runs setup, so a
// computer that setup would refuse is stopped here, while the runtime is still
// there (#6562).
//
// CLI: `node pinokio-scripts/lib/reset-guard.js`. Built-ins only.
//
// Reset is also the way out of a broken install: only a clear refusal from
// `bootstrap-venv.mjs --check` stops it. Pinokio stops a script when a step prints
// `Error:`, so a refusal starts with that, and the check's own output is never
// passed on (a crash text would stop Reset too).
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const SIDECAR_DIR = path.join(APP_ROOT, 'server', 'tts-sidecar');
const PREFIX = '[bootstrap-venv] ';
const NOTHING_CHANGED = 'The voice engine was not changed.';
// The sentences of mac-support.mjs and nvidia-driver.mjs; the tests hold them to those files.
const MAC_SENTENCES = [
  "This Mac's macOS is older than version 14, which this release needs. " +
    `Update macOS, then try again. ${NOTHING_CHANGED}`,
  'This is an Intel Mac. This release needs a Mac with Apple Silicon (M1 or newer). ' +
    NOTHING_CHANGED,
];
const DRIVER_SENTENCE = /Your NVIDIA driver is version /;
const GOES_ON = '[reset-guard] The computer check did not stop Reset. Going on.\n';

/** The refusal in the check's result, or null when it did not clearly refuse. */
function refusalIn({ status, error, stdout, stderr }) {
  if (error || status !== 1) return null;
  const line = `${stdout ?? ''}\n${stderr ?? ''}`
    .split(/\r?\n/)
    .find((l) => l.includes(NOTHING_CHANGED));
  return line ? line.replace(PREFIX, '') : null;
}

/** `--check` reads no stamp, so it also refuses the driver for a runtime that does not use it. */
function runtimeIsNvidia(readFile) {
  try {
    const stamp = readFile(path.join(SIDECAR_DIR, '.venv', '.venv-stamp.json'), 'utf8');
    return JSON.parse(stamp)?.profile === 'nvidia';
  } catch {
    return false; // no runtime to lose, or one nobody can read
  }
}

/** @returns {number} the exit code: 1 to stop Reset, 0 to let it go on. */
function runResetGuard({
  spawn = spawnSync,
  readFile = readFileSync,
  write = (text) => process.stderr.write(text),
} = {}) {
  try {
    const result = spawn(
      process.execPath,
      [path.join(SIDECAR_DIR, 'scripts', 'bootstrap-venv.mjs'), '--check'],
      {
        cwd: APP_ROOT,
        env: process.env,
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
    );
    if (!result.error && result.status === 0) return 0;
    const sentence = refusalIn(result);
    const refuses =
      sentence !== null &&
      (MAC_SENTENCES.some((mac) => sentence.includes(mac)) ||
        (DRIVER_SENTENCE.test(sentence) && runtimeIsNvidia(readFile)));
    if (refuses) {
      write(`Error: Reset stopped, nothing was removed. ${sentence}\n`);
      return 1;
    }
  } catch {
    // The check could not run: fall through and let Reset go on.
  }
  write(GOES_ON);
  return 0;
}

module.exports = { runResetGuard };

if (require.main === module) {
  process.exitCode = runResetGuard();
}
