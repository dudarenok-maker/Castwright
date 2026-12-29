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
const { existsSync, lstatSync, readdirSync, readFileSync, rmSync } = require('node:fs');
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

/** The app's own voice engine runtime, the only folder this ever removes. */
const runtimeFolder = (appRoot = APP_ROOT) => path.join(appRoot, 'server', 'tts-sidecar', '.venv');

// The app's own rule for a runtime folder it may delete (RUNTIME_ENTRIES and
// holdsOnlyARuntime in server/src/diagnostics/venv.ts), copied because this cannot
// import TypeScript. A test holds the two lists equal.
const RUNTIME_ENTRIES = new Set([
  'bin',
  'Scripts',
  'include',
  'Include',
  'lib',
  'Lib',
  'lib64',
  'share',
  // bootstrap-venv.mjs's download cache, left behind when an AMD install is killed.
  '.pip-cache',
  '.venv-stamp.json',
  '.accelerator-fallback.json',
  '.amd-card-check-owed',
  '.coqui-extras-check-failed.json',
  '.req-hash',
]);

/** A real folder, not a link or a junction, that is a virtual environment (pyvenv.cfg) or
    holds nothing but parts of one: what a setup or a removal cut off part-way leaves. */
function holdsOnlyARuntime(dir) {
  if (!lstatSync(dir).isDirectory()) return false;
  if (existsSync(path.join(dir, 'pyvenv.cfg'))) return true;
  return readdirSync(dir).every((name) => RUNTIME_ENTRIES.has(name));
}

/** bootstrap-venv.mjs writes the stamp last. An absent one, or one that does not parse,
    means unfinished. One that cannot be read may belong to a finished runtime. */
function isUnfinished(stampFile) {
  let text;
  try {
    text = readFileSync(stampFile, 'utf8');
  } catch (error) {
    return error.code === 'ENOENT';
  }
  try {
    return JSON.parse(text) === null;
  } catch {
    return true;
  }
}

/**
 * Remove a runtime that a cut-off setup left behind. bootstrap-venv.mjs refuses to build
 * over a runtime without a stamp, so Install would fail for ever. Nothing is removed when
 * SIDECAR_VENV_DIR names another folder: that one may not be ours.
 */
async function removeUnfinishedRuntime({ appRoot, env, remove, log }) {
  const dir = path.resolve(runtimeFolder(appRoot));
  const named = env.SIDECAR_VENV_DIR;
  if (named && path.resolve(named) !== dir) return;
  if (!existsSync(dir) || !holdsOnlyARuntime(dir)) return;
  const { stampPath } = await import('../../server/tts-sidecar/scripts/venv-migration.mjs');
  if (!isUnfinished(stampPath(dir))) return;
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
    choose CPU in; a runtime an Update cannot change in place is rebuilt by Reset. */
const venvAdvice = (retryAction) =>
  retryAction === 'Install'
    ? ' If they name your NVIDIA driver and there is no newer one for your card, ' +
      cpuSteps('Install')
    : ' If the messages above say this release needs a fresh reinstall, press Reset, which ' +
      'rebuilds the voice engine.';

async function runStep({
  name,
  spawn = nodeSpawn,
  log = (line) => process.stderr.write(`${line}\n`),
  write = (text) => process.stderr.write(text),
  retryAction = 'Update',
  steps = STEPS,
  appRoot = APP_ROOT,
  env = process.env,
  remove = rmSync,
} = {}) {
  if (!Object.hasOwn(steps, name)) {
    log(`Error: [run-step] unknown step "${name}".`);
    return 1;
  }
  const step = steps[name];
  if (name === 'venv' && retryAction === 'Install') {
    try {
      await removeUnfinishedRuntime({ appRoot, env, remove, log });
    } catch (error) {
      log(
        `Error: The unfinished voice engine runtime could not be removed: ${error.message}. ` +
          `Close anything using ${runtimeFolder(appRoot)}, delete that folder, then run Install again.`,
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

module.exports = { runStep, parseArgs, runtimeFolder, RUNTIME_ENTRIES, STEPS };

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
