/* Pins scripts/clear-stale-vite-lock.mjs (PR #5004): a vite lock file is
   deleted unless its PID is a live `node` process, and every npm script /
   launcher that starts vite runs it first. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearStaleViteLock } from '../clear-stale-vite-lock.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'vite-lock-'));
  const lockDir = join(root, 'node_modules', '.vite', 'lock');
  mkdirSync(lockDir, { recursive: true });
  return { root, lockDir };
}
function writeLock(lockDir, name, pid) {
  const p = join(lockDir, name);
  writeFileSync(p, JSON.stringify({ command: 'dev', root: 'x', mode: 'development', pid }));
  return p;
}
function longLived(cmd, args) {
  const c = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
  return c;
}
const sleepNode = ['-e', 'setTimeout(()=>{}, 60000)'];

test('dead PID -> lock deleted', () => {
  const { root, lockDir } = fixture();
  try {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const p = writeLock(lockDir, 'a.json', dead);
    assert.equal(clearStaleViteLock(root), 1);
    assert.equal(existsSync(p), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('live node PID -> lock kept', async () => {
  const { root, lockDir } = fixture();
  const child = longLived(process.execPath, sleepNode);
  try {
    await new Promise((r) => child.once('spawn', r));
    const p = writeLock(lockDir, 'a.json', child.pid);
    assert.equal(clearStaleViteLock(root), 0);
    assert.equal(existsSync(p), true);
  } finally { child.kill(); rmSync(root, { recursive: true, force: true }); }
});

test('live non-node PID -> lock deleted', async () => {
  const { root, lockDir } = fixture();
  const win = process.platform === 'win32';
  const child = win
    ? longLived('ping', ['-n', '60', '127.0.0.1'])
    : longLived('sleep', ['60']);
  try {
    await new Promise((r) => child.once('spawn', r));
    const p = writeLock(lockDir, 'a.json', child.pid);
    assert.equal(clearStaleViteLock(root), 1);
    assert.equal(existsSync(p), false);
  } finally { child.kill(); rmSync(root, { recursive: true, force: true }); }
});

test('absent lock dir -> no-op', () => {
  const root = mkdtempSync(join(tmpdir(), 'vite-lock-'));
  try {
    assert.equal(clearStaleViteLock(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('malformed or pid-less file -> kept (vite itself skips it; may be mid-write)', () => {
  const { root, lockDir } = fixture();
  try {
    const bad = join(lockDir, 'bad.json');
    const nopid = join(lockDir, 'nopid.json');
    writeFileSync(bad, '{not json');
    writeFileSync(nopid, JSON.stringify({ command: 'dev' }));
    assert.equal(clearStaleViteLock(root), 0);
    assert.equal(existsSync(bad), true);
    assert.equal(existsSync(nopid), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('unanswerable process lookup -> kept, never deleted on a guess', () => {
  const { root, lockDir } = fixture();
  try {
    const p = writeLock(lockDir, 'a.json', 4242);
    assert.equal(clearStaleViteLock(root, () => undefined), 0);
    assert.equal(existsSync(p), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI entry point deletes a dead-PID lock in the given root', () => {
  const { root, lockDir } = fixture();
  try {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const p = writeLock(lockDir, 'a.json', dead);
    const r = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'clear-stale-vite-lock.mjs'), root], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(existsSync(p), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// P2-3: the call sites. Deleting the invocation from any launcher brings the
// "refused by a stale lock" bug back with every unit test above still green.
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const CLEAR = 'scripts/clear-stale-vite-lock.mjs';

test('every npm script that starts vite clears the lock first', () => {
  const launchers = ["dev", "dev:frontend", "dev:frontend:mock", "dev:mock", "dev:lan", "build", "preview"];
  for (const name of launchers) {
    const pre = pkg.scripts[`pre${name}`] ?? '';
    const own = pkg.scripts[name] ?? '';
    assert.ok(
      pre.includes(CLEAR) || own.includes(CLEAR),
      `npm script "${name}" must run ${CLEAR} (in itself or its pre${name} hook)`,
    );
  }
});

test('playwright webServer clears the lock before vite', () => {
  const src = readFileSync(join(repoRoot, 'playwright.config.ts'), 'utf8');
  assert.match(src, /clear-stale-vite-lock\.mjs[^`]*&&\s*npx vite/);
});

test('start-app.ps1 runs the node script before spawning services, not the old port-based module', () => {
  const src = readFileSync(join(repoRoot, 'scripts', 'start-app.ps1'), 'utf8');
  const call = src.indexOf('clear-stale-vite-lock.mjs');
  const spawnLoop = src.indexOf('foreach ($svc in $toStart)');
  assert.ok(call > 0, 'start-app.ps1 must invoke clear-stale-vite-lock.mjs');
  assert.ok(spawnLoop > 0 && call < spawnLoop, 'the clear must come before the spawn loop');
  assert.doesNotMatch(src, /vite-lock\.psm1|Clear-StaleViteLock/);
});
