// One Pinokio install or update step, with a failure Pinokio can see (#6548). Pinokio
// stops a shell.run step only when its output matches an error pattern (`Error:`,
// `errno`) and reads no exit code, so a step that fails quietly is carried past. This
// runs the step and prints that line itself when the step exits non-zero.
//
// The certificate step is best-effort: it exits 0 when mkcert fails, yet mkcert prints
// `ERROR:`. Its output is held back and rewritten so that Pinokio does not stop on it.
//
// CLI: `node pinokio-scripts/lib/run-step.js <build|venv|lan-certs> [--retry-action Install]`,
// from the app root. --retry-action names the Pinokio button the line sends the user to.
// Built-ins only: a step can run while node_modules is missing or half-removed.
const { spawn: nodeSpawn } = require('node:child_process');
const { existsSync, lstatSync, rmSync } = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { stripVTControlCharacters } = require('node:util');
const { cpuSteps } = require('./reset-guard.js');

const APP_ROOT = path.resolve(__dirname, '..', '..');

const STEPS = {
  build: { label: 'The app build', command: 'npm', args: ['run', 'build'] },
  venv: {
    label: 'The voice engine setup',
    command: 'node',
    args: ['server/tts-sidecar/scripts/bootstrap-venv.mjs', 'python'],
  },
  'lan-certs': {
    label: 'The LAN certificate setup',
    command: 'node',
    args: ['scripts/setup-lan-certs.mjs', '--best-effort'],
    hold: true,
  },
};

/** The folder bootstrap-venv.mjs builds the voice engine runtime in. */
const runtimeDir = () =>
  process.env.SIDECAR_VENV_DIR || path.join(APP_ROOT, 'server', 'tts-sidecar', '.venv');

/**
 * Remove a runtime that a cut-off setup left behind. bootstrap-venv.mjs writes its stamp
 * last and refuses to build over a runtime without one, so Install would fail for ever.
 * Only a real folder that is a virtual environment is removed: never a link or a junction.
 */
async function removeUnfinishedRuntime({ venvDir, remove, log }) {
  const dir = path.resolve(venvDir); // drops a trailing separator, so lstat sees the link
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
  if (!existsSync(path.join(dir, 'pyvenv.cfg'))) return;
  const { readStamp } = await import('../../server/tts-sidecar/scripts/venv-migration.mjs');
  if (readStamp(dir) !== null) return;
  log(`[run-step] Removing the unfinished voice engine runtime at ${dir}.`);
  remove(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** Text that Pinokio's stop patterns (`error:`, `errno `) no longer match. */
const harmless = (text) =>
  stripVTControlCharacters(text)
    .replace(/(error):/gi, '$1 -')
    .replace(/(errno) /gi, '$1=');

/** Start a step. Its output goes straight to the terminal unless the step holds it back. */
function start({ command, args, hold }, spawn) {
  // stdin stays inherited, so a password prompt still works.
  const output = { stdio: hold ? ['inherit', 'pipe', 'pipe'] : 'inherit' };
  // windowsHide is written inside each call: the repo's guard test reads only that text.
  if (command === 'node') return spawn(process.execPath, args, { ...output, windowsHide: true });
  // npm is npm.cmd on Windows, which needs a shell. One command string there avoids
  // Node's DEP0190 warning; every part is a fixed string, never user input.
  const windows = process.platform === 'win32';
  return spawn(windows ? [command, ...args].join(' ') : command, windows ? [] : args, {
    ...output,
    windowsHide: true,
    shell: windows,
  });
}

/** Run the step and resolve with its exit code, or reject when it cannot start. Held
    output is written, made harmless, once the step has ended. */
function exitCode(step, spawn, write) {
  return new Promise((resolve, reject) => {
    const child = start(step, spawn);
    let held = '';
    if (step.hold) {
      for (const stream of [child.stdout, child.stderr]) {
        const decoder = new StringDecoder('utf8');
        stream.on('data', (chunk) => {
          held += decoder.write(chunk);
        });
      }
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (held) write(harmless(held));
      resolve(code ?? 1);
    });
  });
}

/** What else to say when the voice engine setup fails. Install stops with no app to
    choose CPU in; an Update that keeps failing is rebuilt by Reset. */
const venvAdvice = (retryAction) =>
  retryAction === 'Install'
    ? ' If they name your NVIDIA driver and there is no newer one for your card, ' +
      cpuSteps('Install')
    : ' If it fails the same way, press Reset, which rebuilds the voice engine.';

async function runStep({
  name,
  spawn = nodeSpawn,
  log = (line) => process.stderr.write(`${line}\n`),
  write = (text) => process.stderr.write(text),
  retryAction = 'Update',
  steps = STEPS,
  venvDir = runtimeDir(),
  remove = rmSync,
} = {}) {
  if (!Object.hasOwn(steps, name)) {
    log(`Error: [run-step] unknown step "${name}".`);
    return 1;
  }
  const step = steps[name];
  if (name === 'venv' && retryAction === 'Install') {
    try {
      await removeUnfinishedRuntime({ venvDir, remove, log });
    } catch (error) {
      log(
        `Error: The unfinished voice engine runtime could not be removed: ${error.message}. ` +
          `Close anything using ${venvDir}, delete that folder, then run Install again.`,
      );
      return 1;
    }
  }
  try {
    const code = await exitCode(step, spawn, write);
    if (code !== 0) {
      log(
        `Error: ${step.label} failed (exit ${code}). Check the messages above, then run ${retryAction} again.` +
          (name === 'venv' ? venvAdvice(retryAction) : ''),
      );
    }
    return code;
  } catch (error) {
    log(`Error: ${step.label} could not start: ${error.message}`);
    return 1;
  }
}

function parseArgs(argv) {
  const flag = argv.indexOf('--retry-action');
  return { name: argv[0], retryAction: flag === -1 ? undefined : argv[flag + 1] };
}

module.exports = { runStep, parseArgs, STEPS };

if (require.main === module) {
  runStep(parseArgs(process.argv.slice(2))).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`Error: [run-step] ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
