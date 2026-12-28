const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { runStep, parseArgs, STEPS } = require('./run-step.js');

const WINDOWS = process.platform === 'win32';

/** A spawn that records its calls and ends each child with the given code or error. */
function fakeSpawn({ code = 0, error } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => {
      if (error) child.emit('error', error);
      child.emit('close', code);
    });
    return child;
  };
  return { spawn, calls };
}

async function run(options) {
  const lines = [];
  const code = await runStep({ log: (line) => lines.push(line), ...options });
  return { code, lines };
}

test('a quiet failure of a real child logs the one line Pinokio stops on', async () => {
  const steps = {
    build: { label: 'The app build', command: 'node', args: ['-e', 'process.exit(1)'] },
  };
  const { code, lines } = await run({ name: 'build', steps });
  assert.equal(code, 1);
  assert.deepEqual(lines, [
    'Error: The app build failed (exit 1). Check the messages above, then run Update again.',
  ]);
});

test('success returns 0 and logs nothing', async () => {
  const { spawn } = fakeSpawn({ code: 0 });
  assert.deepEqual(await run({ name: 'build', spawn }), { code: 0, lines: [] });
});

test("the child's exit code is returned and named in the line", async () => {
  const { spawn } = fakeSpawn({ code: 3 });
  const { code, lines } = await run({ name: 'venv', spawn });
  assert.equal(code, 3);
  assert.deepEqual(lines, [
    'Error: The voice engine setup failed (exit 3). Check the messages above, then run Update again.',
  ]);
});

test('a null exit code (killed by a signal) counts as 1', async () => {
  const { spawn } = fakeSpawn({ code: null });
  const { code, lines } = await run({ name: 'lan-certs', spawn });
  assert.equal(code, 1);
  assert.deepEqual(lines, [
    'Error: The LAN certificate setup failed (exit 1). Check the messages above, then run Update again.',
  ]);
});

test('--retry-action names the button to run again, and the default is Update', async () => {
  for (const [argv, button] of [
    [['build', '--retry-action', 'Install'], 'Install'],
    [['build'], 'Update'],
  ]) {
    const { spawn } = fakeSpawn({ code: 1 });
    const { lines } = await run({ ...parseArgs(argv), spawn });
    assert.deepEqual(lines, [
      `Error: The app build failed (exit 1). Check the messages above, then run ${button} again.`,
    ]);
  }
});

test('each step spawns exactly its command, with the output going to the terminal', async () => {
  const output = { stdio: 'inherit', windowsHide: true };
  const node = (...args) => ({ command: process.execPath, args, options: output });
  const expected = {
    build: {
      command: WINDOWS ? 'npm run build' : 'npm',
      args: WINDOWS ? [] : ['run', 'build'],
      options: { ...output, shell: WINDOWS },
    },
    venv: node('server/tts-sidecar/scripts/bootstrap-venv.mjs', 'python'),
    'lan-certs': node('scripts/setup-lan-certs.mjs', '--best-effort'),
  };
  assert.deepEqual(Object.keys(STEPS), Object.keys(expected));
  for (const [name, call] of Object.entries(expected)) {
    const { spawn, calls } = fakeSpawn();
    await run({ name, spawn });
    assert.deepEqual(calls, [call], name);
  }
});

test('a command that cannot start says so and returns 1', async () => {
  const { spawn } = fakeSpawn({ code: -4058, error: new Error('spawn node ENOENT') });
  assert.deepEqual(await run({ name: 'venv', spawn }), {
    code: 1,
    lines: ['Error: The voice engine setup could not start: spawn node ENOENT'],
  });
});

test('a spawn that throws is reported the same way', async () => {
  const spawn = () => {
    throw new Error('spawn EINVAL');
  };
  assert.deepEqual(await run({ name: 'build', spawn }), {
    code: 1,
    lines: ['Error: The app build could not start: spawn EINVAL'],
  });
});

test('an unknown step name is refused without spawning', async () => {
  for (const name of ['deploy', 'constructor']) {
    const { spawn, calls } = fakeSpawn();
    assert.deepEqual(await run({ name, spawn }), {
      code: 1,
      lines: [`Error: [run-step] unknown step "${name}".`],
    });
    assert.deepEqual(calls, []);
  }
});

test('the CLI exits 1 and prints the line for an unknown step name', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'run-step.js'), 'deploy'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'Error: [run-step] unknown step "deploy".\n');
});
