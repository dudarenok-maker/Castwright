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
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidIsAlive } from '../lib/pid-alive.mjs';

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function stopFrom(pidRunDir) {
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
    return { stdout, child, alive: pidIsAlive(child.pid) };
  } finally {
    if (pidIsAlive(child.pid)) spawnSync(process.execPath, ['-e', `process.kill(${child.pid})`], { windowsHide: true });
    rmSync(install, { recursive: true, force: true });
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
