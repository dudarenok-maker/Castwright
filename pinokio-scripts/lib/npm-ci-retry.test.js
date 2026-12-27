// `npm ci` retry on a brief Windows file lock (#6460). Pinokio stops a shell.run step
// when its output matches an error pattern, so these tests also pin what reaches the
// terminal while a retry is still possible.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { runNpmCi, parseArgs } = require('./npm-ci-retry.js');

const PATTERN = /error:|errno/i;

const LOCK_STDERR = (code) =>
  [
    `npm error code ${code}`,
    'npm error syscall rmdir',
    'npm error errno -4082',
    `npm error ${code}: resource busy or locked, rmdir 'node_modules/@humanwhocodes'`,
    // npm 11's Windows cleanup warning: only the `errno` part of HELD_LINE matches it.
    'npm warn cleanup       errno: -4048,',
    '',
  ].join('\n');

/** One `runs` entry per expected spawn: { code, stderr: string | string[] }. */
function harness(runs) {
  const spawns = [];
  const delays = [];
  let terminal = '';
  const spawn = (command, args, options) => {
    const run = runs[Math.min(spawns.length, runs.length - 1)];
    spawns.push({ line: [command, ...args].join(' '), options });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      for (const chunk of [].concat(run.stderr ?? [])) child.stderr.emit('data', Buffer.from(chunk));
      child.emit('close', run.code);
    });
    return child;
  };
  const options = {
    spawn,
    sleep: async (ms) => {
      delays.push(ms);
    },
    log: (line) => {
      terminal += `${line}\n`;
    },
    write: (text) => {
      terminal += text;
    },
  };
  return { options, spawns, delays, terminal: () => terminal };
}

const retryLines = (text) => text.split('\n').filter((l) => l.includes('retrying in'));

test('success on the first run resolves 0 without sleeping', async () => {
  const h = harness([{ code: 0 }]);
  assert.equal(await runNpmCi(h.options), 0);
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(h.delays, []);
});

test('EBUSY twice then success retries with the first two delays', async () => {
  const busy = { code: 1, stderr: LOCK_STDERR('EBUSY') };
  const h = harness([busy, busy, { code: 0 }]);
  assert.equal(await runNpmCi(h.options), 0);
  assert.equal(h.spawns.length, 3);
  assert.deepEqual(h.delays, [2000, 5000]);
  assert.deepEqual(retryLines(h.terminal()), [
    '[npm-ci-retry] npm ci hit a Windows file lock (EBUSY); retrying in 2 s (attempt 2 of 4).',
    '[npm-ci-retry] npm ci hit a Windows file lock (EBUSY); retrying in 5 s (attempt 3 of 4).',
  ]);
});

test('EPERM is retried the same way', async () => {
  const h = harness([{ code: 1, stderr: LOCK_STDERR('EPERM') }, { code: 0 }]);
  assert.equal(await runNpmCi(h.options), 0);
  assert.equal(h.spawns.length, 2);
  assert.deepEqual(h.delays, [2000]);
  assert.match(h.terminal(), /file lock \(EPERM\)/);
});

test('a failure that is not a file lock is not retried', async () => {
  const h = harness([{ code: 1, stderr: 'npm error code ERESOLVE\n' }]);
  assert.equal(await runNpmCi(h.options), 1);
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(h.delays, []);
});

test('EBUSY on every run resolves npm’s code after all attempts and says so', async () => {
  const h = harness([{ code: 7, stderr: LOCK_STDERR('EBUSY') }]);
  assert.equal(await runNpmCi(h.options), 7);
  assert.equal(h.spawns.length, 4);
  assert.deepEqual(h.delays, [2000, 5000, 10000]);
  assert.equal(
    h.terminal().trimEnd().split('\n').at(-1),
    'Error: npm ci still hit a file lock after 4 attempts. Close Castwright and anything else using its folder, then run Update again.',
  );
});

test('during Install the final lock line names Install, and Reset too', async () => {
  const h = harness([{ code: 1, stderr: LOCK_STDERR('EBUSY') }]);
  await runNpmCi({ ...h.options, retryAction: 'Install' });
  assert.equal(
    h.terminal().trimEnd().split('\n').at(-1),
    'Error: npm ci still hit a file lock after 4 attempts. Close Castwright and anything else using its folder, then run Install again, or Reset if the menu shows Start instead.',
  );
});

test('the CLI reads --prefix and --retry-action', () => {
  assert.deepEqual(parseArgs([]), { prefix: undefined, retryAction: undefined });
  assert.deepEqual(parseArgs(['--prefix', 'server', '--retry-action', 'Install']), {
    prefix: 'server',
    retryAction: 'Install',
  });
});

test('prefix adds --prefix to the npm command, and no prefix leaves it out', async () => {
  const server = harness([{ code: 0 }]);
  await runNpmCi({ ...server.options, prefix: 'server' });
  assert.match(server.spawns[0].line, /^npm --prefix server ci --include=dev$/);

  const root = harness([{ code: 0 }]);
  await runNpmCi(root.options);
  assert.match(root.spawns[0].line, /^npm ci --include=dev$/);
});

test('npm is spawned hidden, with stderr piped', async () => {
  const h = harness([{ code: 0 }]);
  await runNpmCi(h.options);
  const { options } = h.spawns[0];
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ['inherit', 'inherit', 'pipe']);
  assert.equal(options.shell, process.platform === 'win32');
});

test('a retried lock lets nothing that could stop Pinokio reach the terminal', async () => {
  const stderr = `npm warn deprecated thing\n${LOCK_STDERR('EBUSY')}npm ERR! legacy line\n`;
  const h = harness([{ code: 1, stderr }, { code: 0 }]);
  await runNpmCi(h.options);
  assert.doesNotMatch(h.terminal(), PATTERN);
  assert.doesNotMatch(h.terminal(), /npm (error|ERR!)/);
  assert.match(h.terminal(), /npm warn deprecated thing\n/);
});

test('a final failure prints the held lines and then an Error: line', async () => {
  const stderr = 'npm error code ERESOLVE\nnpm error could not resolve\n';
  const h = harness([{ code: 1, stderr }]);
  await runNpmCi(h.options);
  assert.ok(h.terminal().startsWith(stderr), h.terminal());
  assert.match(h.terminal().trimEnd().split('\n').at(-1), /^Error: npm ci failed with exit code 1\.$/);
});

test('the last locked attempt prints npm’s lines in full', async () => {
  const h = harness([{ code: 1, stderr: LOCK_STDERR('EBUSY') }]);
  await runNpmCi({ ...h.options, attempts: 2 });
  assert.equal(h.terminal().split(LOCK_STDERR('EBUSY')).length - 1, 1);
});

test('a line split over two chunks is judged as one line', async () => {
  const chunks = ['npm warn ok\nnpm er', 'ror code EBU', 'SY\nsome Err', 'or: split\nplain tail'];
  const h = harness([{ code: 1, stderr: chunks }, { code: 0 }]);
  await runNpmCi(h.options);
  assert.equal(h.spawns.length, 2);
  assert.match(h.terminal(), /npm warn ok\n/);
  assert.match(h.terminal(), /plain tail/);
  assert.doesNotMatch(h.terminal(), PATTERN);
  assert.doesNotMatch(h.terminal(), /npm er|code EBU|some Err|split/);
});

test('npm that cannot be started resolves 1 with an Error: line', async () => {
  const h = harness([{ code: 0 }]);
  const spawn = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.emit('error', new Error('spawn npm ENOENT'));
      child.emit('close', -4058);
    });
    return child;
  };
  assert.equal(await runNpmCi({ ...h.options, spawn }), 1);
  assert.deepEqual(h.delays, []);
  assert.match(h.terminal(), /^Error: could not start npm: spawn npm ENOENT$/m);
});
