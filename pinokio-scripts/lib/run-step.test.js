const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { runStep, parseArgs, runtimeFolder, RUNTIME_ENTRIES, STEPS } = require('./run-step.js');

const WINDOWS = process.platform === 'win32';
// Pinokio stops a script on output that matches one of these.
const PINOKIO_STOPS = /error:|errno /i;

/** A temp folder that is removed with the test. */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-run-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/** Write the named files (empty unless given a text) under `dir`. */
function put(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

/**
 * A temp app folder whose voice engine runtime holds the named files. The default is
 * what a setup cut off during the download leaves behind: no stamp.
 */
function appWith(t, files = { 'pyvenv.cfg': '', 'Lib/site-packages/torch/half': '' }) {
  const appRoot = tempDir(t);
  return { appRoot, venvDir: put(path.join(appRoot, 'server', 'tts-sidecar', '.venv'), files) };
}

/** A spawn that records its calls and ends each child with the given code or error. */
function fakeSpawn({ code = 0, error } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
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
  // Never the real app folder: an Install may remove the runtime inside it.
  const appRoot = path.join(os.tmpdir(), 'cw-run-step-no-such-app');
  const code = await runStep({ log: (line) => lines.push(line), appRoot, env: {}, ...options });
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
    'Error: The voice engine setup failed (exit 3). Check the messages above, then run Update again. ' +
      'If the messages above say this release needs a fresh reinstall, press Reset, which ' +
      'rebuilds the voice engine.',
  ]);
});

test('a failed voice engine setup on Install also names the way past an old NVIDIA driver', async () => {
  const { spawn } = fakeSpawn({ code: 1 });
  const { lines } = await run({ name: 'venv', retryAction: 'Install', spawn });
  assert.deepEqual(lines, [
    'Error: The voice engine setup failed (exit 1). Check the messages above, then run Install again. ' +
      'If they name your NVIDIA driver and there is no newer one for your card, add the line ' +
      'ACCELERATOR=cpu to the ENVIRONMENT file of this app (Settings, then Edit file, on its page ' +
      'in Pinokio), then press Install again. Everything then runs on the CPU.',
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
    'lan-certs': {
      ...node('scripts/setup-lan-certs.mjs', '--best-effort'),
      options: { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true },
    },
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

/** An Install's venv step over a temp app folder, with no real setup spawned. */
const install = (app, options) =>
  run({
    name: 'venv',
    retryAction: 'Install',
    appRoot: app.appRoot,
    spawn: fakeSpawn().spawn,
    ...options,
  });

test('Install removes an unfinished runtime, says so, and then runs the step', async (t) => {
  const app = appWith(t);
  const { spawn: start, calls } = fakeSpawn();
  let thereAtSpawn;
  const { code, lines } = await install(app, {
    spawn: (...args) => {
      thereAtSpawn = fs.existsSync(app.venvDir);
      return start(...args);
    },
  });
  assert.equal(thereAtSpawn, false, 'the runtime was still there when the step started');
  assert.equal(calls.length, 1);
  assert.equal(code, 0);
  assert.deepEqual(lines, [
    `[run-step] Removing the unfinished voice engine runtime at ${app.venvDir}.`,
  ]);
});

test('Install removes what a removal cut short left behind, without pyvenv.cfg', async (t) => {
  for (const files of [
    { 'Scripts/python.exe': '' },
    { 'bin/python': '' },
    { 'Include/x': '', 'Lib/x': '', 'Scripts/python.exe': '' },
  ]) {
    const app = appWith(t, files);
    await install(app);
    assert.equal(fs.existsSync(app.venvDir), false, Object.keys(files).join(', '));
  }
});

test('Install leaves a folder with a foreign entry and no pyvenv.cfg alone', async (t) => {
  const app = appWith(t, { 'Scripts/python.exe': '', 'my-book.txt': 'chapter one' });
  const { spawn, calls } = fakeSpawn();
  const { lines } = await install(app, { spawn });
  assert.equal(fs.existsSync(path.join(app.venvDir, 'my-book.txt')), true);
  assert.equal(calls.length, 1, 'the step still runs');
  assert.deepEqual(lines, []);
});

test('Install removes an unfinished AMD runtime that holds the pip download cache', async (t) => {
  // No pyvenv.cfg, so only the entry list can say this folder is a runtime (#6340).
  const app = appWith(t, { '.pip-cache/http-v2/half': '', 'Lib/site-packages/torch/half': '' });
  const { spawn } = fakeSpawn();
  await install(app, { spawn });
  assert.equal(fs.existsSync(app.venvDir), false);
});

test("the runtime entries are the same list as the app's own removal rule", () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', '..', 'server', 'src', 'diagnostics', 'venv.ts'),
    'utf8',
  );
  const list = source.match(/const RUNTIME_ENTRIES = new Set\(\[([^\]]*)\]\)/);
  assert.ok(list, 'venv.ts: no RUNTIME_ENTRIES list');
  const names = list[1]
    .replace(/\/\/.*$/gm, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item.startsWith("'")) return item.slice(1, -1);
      const constant = source.match(new RegExp(`const ${item} = '([^']+)';`));
      assert.ok(constant, `venv.ts: no value for ${item}`);
      return constant[1];
    });
  assert.deepEqual([...RUNTIME_ENTRIES].sort(), names.sort());
});

test("the runtime folder is the app's own server/tts-sidecar/.venv", () => {
  const app = path.resolve(__dirname, '..', '..');
  assert.equal(runtimeFolder(), path.join(app, 'server', 'tts-sidecar', '.venv'));
});

test('Install deletes nothing when SIDECAR_VENV_DIR names another folder', async (t) => {
  const app = appWith(t);
  const other = appWith(t).venvDir;
  const { lines } = await install(app, { env: { SIDECAR_VENV_DIR: other } });
  assert.equal(fs.existsSync(path.join(other, 'pyvenv.cfg')), true, 'the named folder');
  assert.equal(fs.existsSync(path.join(app.venvDir, 'pyvenv.cfg')), true, "the app's folder");
  assert.deepEqual(lines, []);
});

test("Install still removes it when SIDECAR_VENV_DIR names the app's own folder", async (t) => {
  const app = appWith(t);
  await install(app, { env: { SIDECAR_VENV_DIR: app.venvDir + path.sep } });
  assert.equal(fs.existsSync(app.venvDir), false);
});

test('Install removes a runtime whose stamp does not parse', async (t) => {
  for (const stamp of ['\0\0\0', 'null', '']) {
    const app = appWith(t, { 'pyvenv.cfg': '', '.venv-stamp.json': stamp });
    await install(app);
    assert.equal(fs.existsSync(app.venvDir), false, JSON.stringify(stamp));
  }
});

test('Install never removes a stamped runtime', async (t) => {
  const app = appWith(t, { 'pyvenv.cfg': '', '.venv-stamp.json': '{"profile":"cpu"}' });
  const { lines } = await install(app);
  assert.equal(fs.existsSync(path.join(app.venvDir, 'pyvenv.cfg')), true);
  assert.deepEqual(lines, []);
});

test('Install deletes nothing when the stamp is there but cannot be read', async (t) => {
  // A folder where the file should be: reading it fails with something other than ENOENT.
  const app = appWith(t, { 'pyvenv.cfg': '', '.venv-stamp.json/held': '' });
  const { spawn, calls } = fakeSpawn();
  const { lines } = await install(app, { spawn });
  assert.equal(fs.existsSync(path.join(app.venvDir, 'pyvenv.cfg')), true);
  assert.equal(calls.length, 1, 'the setup decides');
  assert.deepEqual(lines, []);
});

test('Update, and any other step, never removes an unfinished runtime', async (t) => {
  const app = appWith(t);
  for (const [name, retryAction] of [
    ['venv', 'Update'],
    ['build', 'Install'],
    ['lan-certs', 'Install'],
  ]) {
    await install(app, { name, retryAction });
    const kept = fs.existsSync(path.join(app.venvDir, 'pyvenv.cfg'));
    assert.equal(kept, true, `${name} ${retryAction}`);
  }
});

test('Install does not delete through a link to a folder', async (t) => {
  const target = appWith(t).venvDir;
  const appRoot = put(tempDir(t), { 'server/tts-sidecar/placeholder': '' });
  const link = runtimeFolder(appRoot);
  fs.symlinkSync(target, link, WINDOWS ? 'junction' : 'dir');
  const { lines } = await install({ appRoot });
  assert.equal(fs.existsSync(path.join(target, 'Lib', 'site-packages', 'torch', 'half')), true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(lines, []);
});

test('the removal waits out a brief Windows file lock', async (t) => {
  const app = appWith(t);
  const calls = [];
  await install(app, { remove: (...args) => calls.push(args) });
  assert.deepEqual(calls, [
    [app.venvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }],
  ]);
});

test('a runtime that cannot be removed stops Install and says what to do', async (t) => {
  const app = appWith(t);
  const { spawn, calls } = fakeSpawn();
  const { code, lines } = await install(app, {
    spawn,
    remove: () => {
      throw new Error('EBUSY: resource busy or locked');
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(calls, []);
  assert.equal(
    lines.at(-1),
    'Error: The unfinished voice engine runtime could not be removed: EBUSY: resource busy or ' +
      `locked. Close anything using ${app.venvDir}, delete that folder, then run Install again.`,
  );
});

test('the command cleans the runtime of the app it is run from', (t) => {
  // A copy of the command in a temp app: its default folder is then that app's, never a real one.
  const app = put(tempDir(t), {
    'server/tts-sidecar/.venv/pyvenv.cfg': '',
    'server/tts-sidecar/scripts/bootstrap-venv.mjs': `
      import { existsSync } from 'node:fs';
      process.stdout.write('runtime at setup: ' + existsSync('server/tts-sidecar/.venv'));
    `,
  });
  for (const file of [
    'pinokio-scripts/lib/run-step.js',
    'pinokio-scripts/lib/reset-guard.js',
    'server/tts-sidecar/scripts/venv-migration.mjs',
  ]) {
    fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', '..', file), path.join(app, file));
  }
  const env = { ...process.env };
  delete env.SIDECAR_VENV_DIR;
  const result = spawnSync(
    process.execPath,
    ['pinokio-scripts/lib/run-step.js', 'venv', '--retry-action', 'Install'],
    { cwd: app, env, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'runtime at setup: false', result.stderr);
});

/** run-step.js as Pinokio runs it, in a temp app folder whose certificate script is a stub. */
function certStepCli(t, stub, ...flags) {
  const app = put(tempDir(t), { 'scripts/setup-lan-certs.mjs': stub });
  return spawnSync(process.execPath, [path.join(__dirname, 'run-step.js'), 'lan-certs', ...flags], {
    cwd: app,
    encoding: 'utf8',
    windowsHide: true,
  });
}

// mkcert's own lines reach the terminal through a grandchild, as in the real script.
const MKCERT_LINES =
  'ERROR: failed to create the CAROOT: errno 3\n\u001b[31mError\u001b[0m: add cert: failed adding cert\n';
const MKCERT_FAILS = `
  import { execFileSync } from 'node:child_process';
  const code = ${JSON.stringify(`process.stderr.write(${JSON.stringify(MKCERT_LINES)})`)};
  execFileSync(process.execPath, ['-e', code], { stdio: 'inherit' });
  process.stdout.write('[setup-lan-certs] [FAIL] mkcert -install failed\\n');
`;

test('a certificate failure that exits 0 reaches the terminal without stopping Pinokio', (t) => {
  const result = certStepCli(t, MKCERT_FAILS, '--retry-action', 'Install');
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.doesNotMatch(output, PINOKIO_STOPS);
  for (const text of [
    'ERROR - failed to create the CAROOT: errno=3',
    'Error - add cert: failed adding cert',
    '[setup-lan-certs] [FAIL] mkcert -install failed',
  ]) {
    assert.ok(output.includes(text), `missing "${text}" in:\n${output}`);
  }
});

test('the command line passes --retry-action on, and a failed step still stops Pinokio', (t) => {
  const result = certStepCli(t, `${MKCERT_FAILS}process.exit(3);`, '--retry-action', 'Install');
  assert.equal(result.status, 3);
  const last = result.stderr.trimEnd().split('\n').at(-1);
  assert.equal(
    last,
    'Error: The LAN certificate setup failed (exit 3). Check the messages above, then run Install again.',
  );
});
