// #4443 — enforceNodeRuntime is the one entry both the server boot module and
// scripts/start-app-prod.mjs call. The pure helpers are pinned by
// server/src/node-runtime-guard.test.ts; this pins the refuse/continue seam.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultLogDir, enforceNodeRuntime } from '../lib/node-runtime-guard.mjs';

const SCRATCH = mkdtempSync(join(tmpdir(), 'nrg-default-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function run(over) {
  const out = { stderr: [], exits: [], warns: [] };
  enforceNodeRuntime({
    env: {},
    logDir: join(SCRATCH, 'logs'),
    execPath: 'C:/Program Files/nodejs/node.exe',
    stderr: (t) => out.stderr.push(t),
    exit: (c) => out.exits.push(c),
    warn: (t) => out.warns.push(t),
    ...over,
  });
  return out;
}

test('Windows Node 24.15.0 writes the refusal to stderr and exits 1', () => {
  const o = run({ version: 'v24.15.0', platform: 'win32' });
  assert.deepEqual(o.exits, [1]);
  assert.match(o.stderr.join(''), /Install Node v24\.16\.0 or newer/);
});

test('a fixed Node, or any non-Windows platform, starts', () => {
  assert.deepEqual(run({ version: 'v24.16.0', platform: 'win32' }).exits, []);
  assert.deepEqual(run({ version: 'v24.15.0', platform: 'linux' }).exits, []);
});

test('a guard that throws while checking warns and continues', () => {
  const o = run({ version: 'v24.15.0', platform: 'win32', env: null });
  assert.deepEqual(o.exits, []);
  assert.equal(o.warns.length, 1);
});

// The guard resolves package.json from its own location (REPO_ROOT), so a copy
// of the file in a scratch tree reads that tree's package.json instead.
async function guardInTree(packageJson) {
  const root = mkdtempSync(join(tmpdir(), 'nrg-tree-'));
  const dir = join(root, 'scripts', 'lib');
  mkdirSync(dir, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../lib/node-runtime-guard.mjs', import.meta.url)), join(dir, 'guard.mjs'));
  copyFileSync(fileURLToPath(new URL('../lib/install-root.mjs', import.meta.url)), join(dir, 'install-root.mjs'));
  if (packageJson !== null) writeFileSync(join(root, 'package.json'), packageJson);
  const mod = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
  return { root, enforce: mod.enforceNodeRuntime };
}

for (const [name, packageJson, detail] of [
  ['a missing package.json', null, /ENOENT/],
  ['a malformed package.json', '{ not json', /JSON/],
  ['a package.json without the range list', JSON.stringify({ engines: { node: '>=24.16.0' } }), /windowsLoopbackCrash missing/],
]) {
  test(`${name} warns and continues`, async () => {
    const { root, enforce } = await guardInTree(packageJson);
    try {
      const o = { stderr: [], exits: [], warns: [] };
      enforce({
        version: 'v24.15.0',
        platform: 'win32',
        env: {},
        logDir: join(root, 'logs'),
        stderr: (t) => o.stderr.push(t),
        exit: (c) => o.exits.push(c),
        warn: (t) => o.warns.push(t),
      });
      assert.deepEqual(o.exits, []);
      assert.deepEqual(o.stderr, []);
      assert.equal(o.warns.length, 1);
      assert.match(o.warns[0], detail);
      assert.equal(existsSync(join(root, 'logs')), false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

// The in-app Upgrade & restart path (restart-after-upgrade.mjs -> launch.mjs ->
// start-app-prod.mjs) runs the launcher with stdio ignored, so the stderr line
// reaches nobody and the refusal returns before logDir exists. The refusal must
// also land in a file under logs/.
test('a refusal also lands in logs/node-refused.log, creating the folder', () => {
  const logDir = join(mkdtempSync(join(tmpdir(), 'nrg-')), 'logs');
  try {
    const o = run({ version: 'v24.15.0', platform: 'win32', logDir });
    assert.deepEqual(o.exits, [1]);
    const text = readFileSync(join(logDir, 'node-refused.log'), 'utf8');
    assert.match(text, /Install Node v24\.16\.0 or newer/);
  } finally {
    rmSync(join(logDir, '..'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a fixed Node writes no refusal file', () => {
  const logDir = join(mkdtempSync(join(tmpdir(), 'nrg-')), 'logs');
  try {
    run({ version: 'v24.16.0', platform: 'win32', logDir });
    assert.equal(existsSync(join(logDir, 'node-refused.log')), false);
  } finally {
    rmSync(join(logDir, '..'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an unwritable log folder does not stop the refusal', () => {
  const root = mkdtempSync(join(tmpdir(), 'nrg-'));
  try {
    const blocker = join(root, 'file');
    writeFileSync(blocker, 'x');
    const o = run({ version: 'v24.15.0', platform: 'win32', logDir: join(blocker, 'logs') });
    assert.deepEqual(o.exits, [1]);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a launcher with stdio ignored (the in-app upgrade) still leaves the refusal on disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'nrg-'));
  try {
    const guard = pathToFileURL(fileURLToPath(new URL('../lib/node-runtime-guard.mjs', import.meta.url))).href;
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { enforceNodeRuntime } from ${JSON.stringify(guard)};` +
          `enforceNodeRuntime({ version: 'v24.15.0', platform: 'win32' });`,
      ],
      { env: { ...process.env, APP_LOG_DIR: join(root, 'logs') }, stdio: 'ignore', windowsHide: true },
    );
    assert.equal(r.status, 1);
    assert.match(readFileSync(join(root, 'logs', 'node-refused.log'), 'utf8'), /Install Node v24\.16\.0 or newer/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// #5784 — with no logDir and no APP_LOG_DIR, a by-hand start inside a versioned
// release folder must not write into the release (the next upgrade replaces
// it): the default is <install>/logs. Real filesystem, guard copied into the
// layout under test.
const VALID_PKG = JSON.stringify({
  engines: { node: '>=24.16.0' },
  castwright: { node: { windowsLoopbackCrash: [{ from: '0.0.0', toExclusive: '24.16.0' }] } },
});

async function refuseInLayout({ install, withLaunch, env = {} }) {
  const base = mkdtempSync(join(tmpdir(), 'nrg-layout-'));
  const releaseRoot = install ? join(base, 'releases', 'v1.0.0') : base;
  const installRoot = install ? base : null;
  const dir = join(releaseRoot, 'scripts', 'lib');
  mkdirSync(dir, { recursive: true });
  copyFileSync(fileURLToPath(new URL('../lib/node-runtime-guard.mjs', import.meta.url)), join(dir, 'guard.mjs'));
  copyFileSync(fileURLToPath(new URL('../lib/install-root.mjs', import.meta.url)), join(dir, 'install-root.mjs'));
  writeFileSync(join(releaseRoot, 'package.json'), VALID_PKG);
  if (install && withLaunch) writeFileSync(join(installRoot, 'launch.mjs'), '');
  const mod = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
  const exits = [];
  mod.enforceNodeRuntime({
    version: 'v24.15.0',
    platform: 'win32',
    env,
    execPath: 'C:/Program Files/nodejs/node.exe',
    stderr: () => {},
    exit: (c) => exits.push(c),
  });
  return { base, releaseRoot, installRoot, exits };
}

test('from a versioned release the refusal log defaults to <install>/logs', async () => {
  const r = await refuseInLayout({ install: true, withLaunch: true });
  try {
    assert.deepEqual(r.exits, [1]);
    assert.match(readFileSync(join(r.installRoot, 'logs', 'node-refused.log'), 'utf8'), /Install Node v24\.16\.0 or newer/);
    assert.equal(existsSync(join(r.releaseRoot, 'logs')), false);
  } finally {
    rmSync(r.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('from a dev checkout the refusal log defaults to <repo>/logs', async () => {
  const r = await refuseInLayout({ install: false });
  try {
    assert.deepEqual(r.exits, [1]);
    assert.equal(existsSync(join(r.releaseRoot, 'logs', 'node-refused.log')), true);
  } finally {
    rmSync(r.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('APP_LOG_DIR still wins in the versioned layout', async () => {
  const elsewhere = mkdtempSync(join(tmpdir(), 'nrg-elsewhere-'));
  const r = await refuseInLayout({ install: true, withLaunch: true, env: { APP_LOG_DIR: elsewhere } });
  try {
    assert.equal(existsSync(join(elsewhere, 'node-refused.log')), true);
    assert.equal(existsSync(join(r.installRoot, 'logs')), false);
  } finally {
    rmSync(r.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(elsewhere, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a releases/vX layout with no <install>/launch.mjs logs to the release folder', async () => {
  const r = await refuseInLayout({ install: true, withLaunch: false });
  try {
    assert.equal(existsSync(join(r.releaseRoot, 'logs', 'node-refused.log')), true);
    assert.equal(existsSync(join(r.installRoot, 'logs')), false);
  } finally {
    rmSync(r.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('defaultLogDir pins both layouts with an injected exists()', () => {
  const release = join(tmpdir(), 'inst', 'releases', 'v2');
  const install = join(tmpdir(), 'inst');
  assert.equal(defaultLogDir({ env: {}, repoRoot: release, exists: () => true }), join(install, 'logs'));
  assert.equal(defaultLogDir({ env: {}, repoRoot: release, exists: () => false }), join(release, 'logs'));
  assert.equal(defaultLogDir({ env: { APP_LOG_DIR: 'x' }, repoRoot: release, exists: () => true }), resolve('x'));
});
