// scripts/tests/stop-app-install-layout.test.mjs — #5772.
//
// Spawns the real stop-app.mjs CLI from a temp VERSIONED install layout
// (<install>/launch.mjs + <install>/releases/v9.9.9/scripts/) with APP_RUN_DIR
// unset, and a live child's pid planted in each place a running app can have
// written it: <install>/.run (started by launch.mjs) and <release>/.run
// (started by `npm run start:prod` from the release folder). Pins the
// module-level wiring the resolveRunDirs unit cases cannot reach.
// Discovered by `npm run test:hooks` (node --test scripts/tests/*.test.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidIsAlive } from '../lib/pid-alive.mjs';

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Lay out a versioned install, plant a live child's pid in `pidRunDir`'s .run
// (optionally backdating the pid file's mtime), let `extra({ install, release,
// child })` add more files, run the real stop-app.mjs CLI from the release, then
// let `after({ install, release })` inspect the tree before it is removed.
async function stopFrom(pidRunDir, { backdateMs = 0, extra, after } = {}) {
  const install = mkdtempSync(join(tmpdir(), 'stop-app-layout-'));
  const release = join(install, 'releases', 'v9.9.9');
  mkdirSync(join(release, 'scripts'), { recursive: true });
  writeFileSync(join(install, 'launch.mjs'), '// marker\n', 'utf8');
  cpSync(join(scriptsDir, 'lib'), join(release, 'scripts', 'lib'), { recursive: true });
  for (const f of ['stop-app.mjs', 'restart-after-upgrade.mjs']) {
    cpSync(join(scriptsDir, f), join(release, 'scripts', f));
  }
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = new Promise((r) => child.once('exit', r));
  const runDir = pidRunDir === 'install' ? join(install, '.run') : join(release, '.run');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'server.pid'), String(child.pid), 'utf8');
  if (backdateMs) {
    const old = new Date(Date.now() - backdateMs);
    utimesSync(join(runDir, 'server.pid'), old, old);
  }
  if (extra) await extra({ install, release, child });
  try {
    const env = { ...process.env };
    delete env.APP_RUN_DIR;
    delete env.PORT;
    const cli = spawn(process.execPath, [join(release, 'scripts', 'stop-app.mjs')], {
      cwd: release,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    cli.stdout.on('data', (d) => (stdout += d));
    await new Promise((r) => cli.once('exit', r));
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    const afterValue = after ? after({ install, release }) : undefined;
    return { stdout, child, alive: pidIsAlive(child.pid), afterValue };
  } finally {
    if (pidIsAlive(child.pid)) spawnSync(process.execPath, ['-e', `process.kill(${child.pid})`], { windowsHide: true });
    rmSync(install, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('stop-app CLI in a versioned install: stops the app whose pid is in <install>/.run (launch.mjs)', async () => {
  const { stdout, child, alive } = await stopFrom('install');
  assert.match(stdout, new RegExp(`\\[STOP\\] server pid=${child.pid}\\b`), stdout);
  assert.equal(alive, false, 'the recorded process must be dead');
});

test('stop-app CLI in a versioned install: stops the app whose pid is in <release>/.run (start:prod)', async () => {
  const { stdout, child, alive } = await stopFrom('release');
  assert.match(stdout, new RegExp(`\\[STOP\\] server pid=${child.pid}\\b`), stdout);
  assert.equal(alive, false, 'the recorded process must be dead');
});

// #4054 — a pid file outlives its process after a crash or reboot and the OS
// reuses pids. stop-app.ps1 has refused to kill such a process since #4054;
// from a release folder stop:prod now also reads <install>/.run, where
// launch.mjs's stale pid files live, so the .mjs needs the same guard.
test('stop-app CLI: skips a pid whose process started after its pid file was written (pid reuse)', async () => {
  const { stdout, alive } = await stopFrom('install', { backdateMs: 60 * 60 * 1000 });
  assert.match(stdout, /\[SKIP\] server pid=\d+ was started after its pid file was written/, stdout);
  assert.doesNotMatch(stdout, /\[STOP\]/, stdout);
  assert.equal(alive, true, 'the unrelated process must survive');
});

test('stop-app CLI: a normal pid file (process older than the file) is still stopped', async () => {
  const { stdout, child, alive } = await stopFrom('install');
  assert.doesNotMatch(stdout, /\[SKIP\]/, stdout);
  assert.match(stdout, new RegExp(`\\[STOP\\] server pid=${child.pid}\\b`), stdout);
  assert.equal(alive, false);
});

// M4 — the second run dir's port sweep: a sidecar owner note in <release>/.run
// (start:prod's) names a port still listening, with no pid files anywhere.
test('stop-app CLI: sweeps the port named by the release .run owner note, not just the install .run', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const { stdout } = await stopFrom('release', {
      extra: ({ release }) => {
        rmSync(join(release, '.run', 'server.pid'), { force: true });
        writeFileSync(join(release, '.run', `tts.owner.${port}.json`), JSON.stringify({ pid: 1, port }), 'utf8');
      },
    });
    assert.match(stdout, new RegExp(`\\[WARN\\] still listening on :${port}\\b`), stdout);
    assert.doesNotMatch(stdout, /\[OK\] nothing to stop/, stdout);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

// M5 — pruneOwners runs per dir: a dead server's pid file in <release>/.run
// consumes that dir's server.owner marker, not the install's.
test("stop-app CLI: removes the dead server's owner marker from the same run dir as its pid file", async () => {
  const { afterValue } = await stopFrom('release', {
    extra: async ({ release, child }) => {
      child.kill();
      await new Promise((r) => child.once('exit', r));
      writeFileSync(
        join(release, '.run', 'server.owner.58123.json'),
        JSON.stringify({ pid: child.pid, port: 58123, https: false, startedAt: new Date().toISOString() }),
        'utf8',
      );
    },
    after: ({ release }) => existsSync(join(release, '.run', 'server.owner.58123.json')),
  });
  assert.equal(afterValue, false, 'the dead server\'s marker must be pruned from <release>/.run');
});
