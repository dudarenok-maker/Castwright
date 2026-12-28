// Pinokio Reset's guard (#6562): it refuses only when `bootstrap-venv --check` clearly
// refused this computer. Reset is also the way out of a broken install, so every
// other answer lets it go on. Pinokio stops a script on `error:`, so these tests also
// pin what reaches the terminal.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { runResetGuard } = require('./reset-guard.js');

const ROOT = path.resolve(__dirname, '..', '..');
const PATTERN = /error:|errno/i;

const MACOS =
  "This Mac's macOS is older than version 14, which this release needs. " +
  'Update macOS, then try again. The voice engine was not changed.';
const INTEL =
  'This is an Intel Mac. This release needs a Mac with Apple Silicon (M1 or newer). ' +
  'The voice engine was not changed.';
const DRIVER =
  'Your NVIDIA driver is version 551.61. This release needs version 580 or newer. ' +
  'Update the driver, then try again. The voice engine was not changed. ' +
  'If there is no such driver for your card, choose CPU only under GPU accelerator, or set the ' +
  'environment variable ACCELERATOR to cpu, and try again. Everything then runs on the CPU.';

const refused = (sentence) => ({ status: 1, stdout: '', stderr: `[bootstrap-venv] ${sentence}\n` });

/** Run the guard against one faked `--check` result and one faked stamp. */
function guard(result, { stamp } = {}) {
  const spawns = [];
  const reads = [];
  let terminal = '';
  const code = runResetGuard({
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return result;
    },
    readFile: (file) => {
      reads.push(file);
      if (stamp === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return stamp;
    },
    write: (text) => {
      terminal += text;
    },
  });
  return { code, terminal, spawns, reads };
}

const stampOf = (profile) => JSON.stringify({ pythonTag: 'cp312', profile, reqHash: 'x' });

/** The guard let Reset go on: exit 0, at most one line, nothing Pinokio stops on. */
function assertGoesOn(run) {
  assert.equal(run.code, 0);
  assert.ok(run.terminal.split('\n').filter(Boolean).length <= 1, run.terminal);
  assert.doesNotMatch(run.terminal, PATTERN);
}

test('runs bootstrap-venv --check from the app root with this environment and a 60 s limit', () => {
  const { spawns } = guard({ status: 0, stdout: '', stderr: '' });
  assert.equal(spawns.length, 1);
  const [{ command, args, options }] = spawns;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [
    path.join(ROOT, 'server', 'tts-sidecar', 'scripts', 'bootstrap-venv.mjs'),
    '--check',
  ]);
  assert.equal(options.cwd, ROOT);
  assert.equal(options.env, process.env);
  assert.equal(options.encoding, 'utf8');
  assert.equal(options.timeout, 60_000);
});

for (const [name, sentence] of [
  ['an old macOS', MACOS],
  ['an Intel Mac', INTEL],
]) {
  test(`refuses on ${name}, whatever the stamp`, () => {
    for (const stamp of [undefined, stampOf('cpu')]) {
      const run = guard(refused(sentence), { stamp });
      assert.equal(run.code, 1);
      assert.equal(run.terminal, `Error: Reset stopped, nothing was removed. ${sentence}\n`);
    }
  });
}

test('refuses on an old NVIDIA driver when the runtime was built for nvidia', () => {
  const run = guard(refused(DRIVER), { stamp: stampOf('nvidia') });
  assert.equal(run.code, 1);
  assert.equal(run.terminal, `Error: Reset stopped, nothing was removed. ${DRIVER}\n`);
  assert.deepEqual(run.reads, [
    path.join(ROOT, 'server', 'tts-sidecar', '.venv', '.venv-stamp.json'),
  ]);
});

test('finds the refusal among other lines, with Windows line ends', () => {
  const run = guard({
    status: 1,
    stdout: '[bootstrap-venv] something first\r\n',
    stderr: `a warning\r\n[bootstrap-venv] ${MACOS}\r\n`,
  });
  assert.equal(run.code, 1);
  assert.equal(run.terminal, `Error: Reset stopped, nothing was removed. ${MACOS}\n`);
});

for (const [name, stamp] of [
  ['a cpu stamp', stampOf('cpu')],
  ['no stamp', undefined],
  ['an unreadable stamp', '{ not json'],
  ['a stamp that is null', 'null'],
]) {
  test(`goes on past an old NVIDIA driver with ${name}`, () => {
    assertGoesOn(guard(refused(DRIVER), { stamp }));
  });
}

test('goes on when the check passes', () => {
  const run = guard({ status: 0, stdout: '', stderr: '' });
  assertGoesOn(run);
  assert.equal(run.terminal, '');
});

test('goes on when the check exits 1 with other text', () => {
  assertGoesOn(
    guard(refused('FAIL: this venv needs a fresh reinstall'), { stamp: stampOf('nvidia') }),
  );
});

test('goes on when another exit code carries a refusal sentence', () => {
  assertGoesOn(guard({ ...refused(MACOS), status: 2 }));
});

test('goes on when the check crashes, and never prints its output', () => {
  const run = guard(
    {
      status: 1,
      stdout: '',
      stderr: "node:internal/modules\nError: Cannot find module 'bootstrap-venv.mjs'\nerrno -4058\n",
    },
    { stamp: stampOf('nvidia') },
  );
  assertGoesOn(run);
  assert.doesNotMatch(run.terminal, /Cannot find module/);
});

test('goes on when the check cannot be started', () => {
  const error = Object.assign(new Error('spawnSync node ENOENT'), { code: 'ENOENT' });
  assertGoesOn(guard({ status: null, error }));
});

test('goes on when the check takes too long, even after printing a refusal', () => {
  const error = Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assertGoesOn(guard({ ...refused(MACOS), status: null, signal: 'SIGTERM', error }));
});

test('refuses on the sentences the setup scripts really write', async () => {
  const scripts = '../../server/tts-sidecar/scripts';
  const { macRefusal } = await import(`${scripts}/mac-support.mjs`);
  const { assertNvidiaDriver } = await import(`${scripts}/nvidia-driver.mjs`);
  const sentences = [
    macRefusal({ platform: 'darwin', release: '22.6.0', arch: 'arm64', cpu: 'Apple M1' }),
    macRefusal({ platform: 'darwin', release: '23.0.0', arch: 'x64', cpu: 'Intel(R) Core(TM) i7' }),
  ];
  assert.throws(
    () => assertNvidiaDriver({ probe: () => '100.00\n' }),
    (refusal) => sentences.push(refusal.message) > 0,
  );
  assert.equal(sentences.length, 3);
  for (const sentence of sentences) {
    assert.equal(guard(refused(sentence), { stamp: stampOf('nvidia') }).code, 1, sentence);
  }
});

test('goes on when spawning throws', () => {
  let terminal = '';
  const code = runResetGuard({
    spawn: () => {
      throw new Error('boom');
    },
    write: (text) => {
      terminal += text;
    },
  });
  assertGoesOn({ code, terminal });
});
