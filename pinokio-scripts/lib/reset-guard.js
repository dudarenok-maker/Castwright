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
const { existsSync } = require('node:fs');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const SIDECAR_DIR = path.join(APP_ROOT, 'server', 'tts-sidecar');
const PREFIX = '[bootstrap-venv] ';
const NOTHING_CHANGED = 'The voice engine was not changed.';
// The sentences of mac-support.mjs, nvidia-driver.mjs and accelerator-profile.mjs; the tests
// hold them to those files.
const MAC_SENTENCES = [
  "This Mac's macOS is older than version 14, which this release needs. " +
    `Update macOS, then try again. ${NOTHING_CHANGED}`,
  'This is an Intel Mac. This release needs a Mac with Apple Silicon (M1 or newer). ' +
    NOTHING_CHANGED,
];
const DRIVER_SENTENCE = /Your NVIDIA driver is version /;
const PATH_SENTENCE = /The folder of the voice engine runtime has a path of /;
/** The way to the CPU from a Pinokio script, which reads no in-app choice, only its
    environment. run-step.js names it too. `button` is what to press afterwards. */
const cpuSteps = (button) =>
  'add the line ACCELERATOR=cpu to the ENVIRONMENT file of this app (Settings, then Edit file, ' +
  `on its page in Pinokio), then press ${button} again. Everything then runs on the CPU.`;
// Replaces the check's own hint.
const DRIVER_CPU_ROUTE = `If there is no such driver for your card, ${cpuSteps('Reset')}`;
const PATH_CPU_ROUTE = `To use the CPU instead, ${cpuSteps('Reset')}`;
const GOES_ON = '[reset-guard] The computer check did not stop Reset. Going on.\n';

/** The refusal in the check's result, or null when it did not clearly refuse. */
function refusalIn({ status, error, stdout, stderr }) {
  if (error || status !== 1) return null;
  const line = `${stdout ?? ''}\n${stderr ?? ''}`
    .split(/\r?\n/)
    .find((l) => l.includes(NOTHING_CHANGED));
  return line ? line.replace(PREFIX, '') : null;
}

/** @returns {number} the exit code: 1 to stop Reset, 0 to let it go on. */
function runResetGuard({
  spawn = spawnSync,
  exists = existsSync,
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
    if (sentence !== null) {
      // The check's text up to here; what follows is the hint DRIVER_CPU_ROUTE replaces.
      const stated = sentence.slice(0, sentence.indexOf(NOTHING_CHANGED) + NOTHING_CHANGED.length);
      let stop = null;
      if (MAC_SENTENCES.some((mac) => stated.includes(mac))) stop = stated;
      // `--check` refuses a path only while there is a runtime to lose (#6340).
      else if (PATH_SENTENCE.test(stated)) stop = `${stated} ${PATH_CPU_ROUTE}`;
      // Reset deletes the runtime and its stamp, so setup then resolves the profile
      // `--check` did: whatever built this runtime, a refused driver would lose it.
      else if (DRIVER_SENTENCE.test(stated) && exists(path.join(SIDECAR_DIR, '.venv'))) {
        stop = `${stated} ${DRIVER_CPU_ROUTE}`;
      }
      if (stop !== null) {
        write(`Error: Reset stopped, nothing was removed. ${stop}\n`);
        return 1;
      }
    }
  } catch {
    // The check could not run: fall through and let Reset go on.
  }
  write(GOES_ON);
  return 0;
}

module.exports = { runResetGuard, cpuSteps };

if (require.main === module) {
  process.exitCode = runResetGuard();
}
