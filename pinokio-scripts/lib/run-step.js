// One Pinokio install or update step, with a failure Pinokio can see (#6548). Pinokio
// stops a shell.run step only when its output matches an error pattern (`Error:`,
// `errno`) and reads no exit code, so a step that fails quietly is carried past. This
// runs the step and prints that line itself when the step exits non-zero.
//
// CLI: `node pinokio-scripts/lib/run-step.js <build|venv|lan-certs> [--retry-action Install]`,
// from the app root. --retry-action names the Pinokio button the line sends the user to.
// Built-ins only: a step can run while node_modules is missing or half-removed.
const { spawn: nodeSpawn } = require('node:child_process');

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
  },
};

/** Start a step with its output going straight to the terminal. */
function start({ command, args }, spawn) {
  const output = { stdio: 'inherit' };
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

/** Run the step and resolve with its exit code, or reject when it cannot start. */
function exitCode(step, spawn) {
  return new Promise((resolve, reject) => {
    const child = start(step, spawn);
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function runStep({
  name,
  spawn = nodeSpawn,
  log = (line) => process.stderr.write(`${line}\n`),
  retryAction = 'Update',
  steps = STEPS,
} = {}) {
  if (!Object.hasOwn(steps, name)) {
    log(`Error: [run-step] unknown step "${name}".`);
    return 1;
  }
  const step = steps[name];
  try {
    const code = await exitCode(step, spawn);
    if (code !== 0) {
      log(
        `Error: ${step.label} failed (exit ${code}). Check the messages above, then run ${retryAction} again.`,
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
