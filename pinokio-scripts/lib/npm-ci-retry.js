// `npm ci` with a few retries on a brief Windows file lock (#6460). Antivirus, an
// indexer or a stray process can hold a file while `npm ci` removes node_modules,
// which would otherwise stop the Pinokio step and leave the folder half-removed.
//
// CLI: `node pinokio-scripts/lib/npm-ci-retry.js [--prefix server] [--retry-action Install]`.
// --retry-action names the Pinokio button the final lock line sends the user to.
// Built-ins only: `npm ci` deletes node_modules before it reinstalls.
//
// Pinokio stops a shell.run step when its output matches an error pattern (`Error:`,
// `errno`), so npm's failure lines are held back while a retry is still possible.
const { spawn: nodeSpawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const LOCK_CODE = /\b(EBUSY|EPERM)\b/;
const HELD_LINE = /^npm (?:error|ERR!)|error:|errno/i;

/** Run npm once: forward harmless stderr lines as they complete, hold the rest. */
function runOnce({ args, spawn, write }) {
  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    // npm is npm.cmd on Windows, which needs a shell. One command string there avoids
    // Node's DEP0190 warning; every part is a fixed string, never user input.
    const child = spawn(windows ? ['npm', ...args].join(' ') : 'npm', windows ? [] : args, {
      stdio: ['inherit', 'inherit', 'pipe'],
      windowsHide: true,
      shell: windows,
    });
    const decoder = new StringDecoder('utf8');
    let stderr = '';
    let pending = '';
    let held = '';
    let startError = null;
    const take = (line) => {
      if (HELD_LINE.test(line)) held += line;
      else write(line);
    };
    child.stderr.on('data', (chunk) => {
      const text = decoder.write(chunk);
      stderr += text;
      const lines = (pending + text).split(/(?<=\n)/);
      pending = lines.at(-1).endsWith('\n') ? '' : lines.pop();
      lines.forEach(take);
    });
    child.on('error', (error) => {
      startError = error;
    });
    child.on('close', (code) => {
      if (pending) take(`${pending}\n`);
      resolve({ code: startError ? 1 : (code ?? 1), stderr, held, startError });
    });
  });
}

async function runNpmCi({
  prefix,
  spawn = nodeSpawn,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => process.stderr.write(`${line}\n`),
  write = (text) => process.stderr.write(text),
  attempts = 4,
  delaysMs = [2000, 5000, 10000],
  retryAction = 'Update',
} = {}) {
  const args = [...(prefix ? ['--prefix', prefix] : []), 'ci', '--include=dev'];
  for (let attempt = 1; ; attempt += 1) {
    const { code, stderr, held, startError } = await runOnce({ args, spawn, write });
    if (code === 0) return 0;
    const lock = startError ? null : LOCK_CODE.exec(stderr);
    if (lock && attempt < attempts) {
      const delay = delaysMs[Math.min(attempt, delaysMs.length) - 1];
      log(
        `[npm-ci-retry] npm ci hit a Windows file lock (${lock[1]}); retrying in ${delay / 1000} s ` +
          `(attempt ${attempt + 1} of ${attempts}).`,
      );
      await sleep(delay);
      continue;
    }
    if (held) write(held);
    // Pinokio's guide does not say a non-zero exit stops a script; this line does.
    if (startError) log(`Error: could not start npm: ${startError.message}`);
    else if (lock) {
      // A Reset keeps server/.env, so its Install can leave a menu with no Install.
      const orReset = retryAction === 'Install' ? ', or Reset if the menu shows Start instead' : '';
      log(
        `Error: npm ci still hit a file lock after ${attempts} attempts. Close Castwright and ` +
          `anything else using its folder, then run ${retryAction} again${orReset}.`,
      );
    } else log(`Error: npm ci failed with exit code ${code}.`);
    return code;
  }
}

function parseArgs(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  return { prefix: value('--prefix'), retryAction: value('--retry-action') };
}

module.exports = { runNpmCi, parseArgs };

if (require.main === module) {
  runNpmCi(parseArgs(process.argv.slice(2))).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`Error: [npm-ci-retry] ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
