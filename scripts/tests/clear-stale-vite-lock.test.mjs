/* Pins scripts/clear-stale-vite-lock.mjs (PR #5004): a vite lock file is
   deleted unless its PID is a live `node` process (Windows only; a no-op on
   every other platform), and every npm script / launcher that starts vite
   runs it first. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';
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
// The real-process lookup uses tasklist; the script is a no-op off Windows.
const winOnly =
  process.platform !== 'win32' &&
  'real-process lookup is Windows-only (the script is a no-op elsewhere)';

test('dead PID -> lock deleted', { skip: winOnly }, () => {
  const { root, lockDir } = fixture();
  try {
    const dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }).pid;
    const p = writeLock(lockDir, 'a.json', dead);
    assert.equal(clearStaleViteLock(root), 1);
    assert.equal(existsSync(p), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live node PID -> lock kept', { skip: winOnly }, async () => {
  const { root, lockDir } = fixture();
  const child = longLived(process.execPath, sleepNode);
  try {
    await new Promise((r) => child.once('spawn', r));
    const p = writeLock(lockDir, 'a.json', child.pid);
    assert.equal(clearStaleViteLock(root), 0);
    assert.equal(existsSync(p), true);
  } finally {
    child.kill();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live non-node PID -> lock deleted', { skip: winOnly }, async () => {
  const { root, lockDir } = fixture();
  const win = process.platform === 'win32';
  const child = win ? longLived('ping', ['-n', '60', '127.0.0.1']) : longLived('sleep', ['60']);
  try {
    await new Promise((r) => child.once('spawn', r));
    const p = writeLock(lockDir, 'a.json', child.pid);
    assert.equal(clearStaleViteLock(root), 1);
    assert.equal(existsSync(p), false);
  } finally {
    child.kill();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('absent lock dir -> no-op', () => {
  const root = mkdtempSync(join(tmpdir(), 'vite-lock-'));
  try {
    // 'win32' explicit: the default platform gate would return 0 before the
    // directory is read on Linux/macOS.
    assert.equal(clearStaleViteLock(root, undefined, 'win32'), 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('malformed or pid-less file -> kept (vite itself skips it; may be mid-write)', () => {
  const { root, lockDir } = fixture();
  try {
    const bad = join(lockDir, 'bad.json');
    const nopid = join(lockDir, 'nopid.json');
    writeFileSync(bad, '{not json');
    writeFileSync(nopid, JSON.stringify({ command: 'dev' }));
    assert.equal(clearStaleViteLock(root, undefined, 'win32'), 0);
    assert.equal(existsSync(bad), true);
    assert.equal(existsSync(nopid), true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('unanswerable process lookup -> kept, never deleted on a guess', () => {
  const { root, lockDir } = fixture();
  try {
    const p = writeLock(lockDir, 'a.json', 4242);
    assert.equal(
      clearStaleViteLock(root, () => undefined, 'win32'),
      0,
    );
    assert.equal(existsSync(p), true);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CLI entry point deletes a dead-PID lock in the given root', { skip: winOnly }, () => {
  const { root, lockDir } = fixture();
  try {
    const dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }).pid;
    const p = writeLock(lockDir, 'a.json', dead);
    const r = spawnSync(
      process.execPath,
      [join(repoRoot, 'scripts', 'clear-stale-vite-lock.mjs'), root],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(r.status, 0);
    assert.equal(existsSync(p), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('non-win32 platform -> no-op: a lock is never deleted (P3-1: ps names a live node MainThread on Linux)', () => {
  const { root, lockDir } = fixture();
  try {
    const p = writeLock(lockDir, 'a.json', 4242);
    // A lookup that calls every PID dead would delete the lock on win32.
    for (const platform of ['linux', 'darwin']) {
      assert.equal(
        clearStaleViteLock(root, () => null, platform),
        0,
      );
      assert.equal(existsSync(p), true);
    }
    assert.equal(
      clearStaleViteLock(root, () => null, 'win32'),
      1,
    );
    assert.equal(existsSync(p), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CLI entry point with no lock directory (fresh checkout) -> exit 0, silent', () => {
  const root = mkdtempSync(join(tmpdir(), 'vite-lock-'));
  try {
    const r = spawnSync(
      process.execPath,
      [join(repoRoot, 'scripts', 'clear-stale-vite-lock.mjs'), root],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
// P2-3: the call sites. Deleting the invocation from any launcher brings the
// "refused by a stale lock" bug back with every unit test above still green.
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const CLEAR = 'scripts/clear-stale-vite-lock.mjs';

// P3-3: launchers are DISCOVERED, not hand-listed -- a new vite launcher that
// skips the clear fails here instead of passing a stale list.
// Spellings caught: `vite`, `npx vite`, `vite@<ver>`, `vite/bin/vite.js`.
// NOT caught (P4-2): a vite command held in a variable (`command: cmd`) or
// built at runtime, and a webServer entry that is not a literal `command:`.
const VITE_RE =
  /(^|[\s\u0022\u0027\u0060&;|(/])vite(@[\w.^~-]+)?(\.js)?(\s|$|[\u0022\u0027\u0060)])/;
const runsVite = (cmd) => VITE_RE.test(cmd);
// Index of the vite invocation in cmd, or -1.
const viteIndex = (cmd) => {
  const m = VITE_RE.exec(cmd);
  return m ? m.index : -1;
};
// The clear must come BEFORE vite: a clear after a long-running vite never runs.
const clearsFirst = (cmd) => {
  const c = cmd.indexOf(CLEAR);
  return c !== -1 && c < viteIndex(cmd);
};

// A pre/post hook is a script named pre<other>/post<other> where <other> exists
// (`preview` is a launcher, not a hook of `view`).
const isHook = (name) =>
  /^(pre|post)/.test(name) && name.slice(name.startsWith('pre') ? 3 : 4) in pkg.scripts;

test('every npm script that runs vite clears the lock first', () => {
  const launchers = Object.entries(pkg.scripts)
    .filter(([name, cmd]) => !isHook(name) && runsVite(cmd))
    .map(([name]) => name);
  // Sanity: discovery must find the known launchers or the regex has rotted.
  for (const known of ['dev:frontend', 'dev:frontend:mock', 'dev:lan', 'build', 'preview']) {
    assert.ok(launchers.includes(known), `discovery missed ${known}`);
  }
  for (const name of launchers) {
    const pre = pkg.scripts[`pre${name}`] ?? '';
    const own = pkg.scripts[name] ?? '';
    // A pre hook runs before the script by construction; an inline clear must
    // precede the vite invocation.
    assert.ok(
      pre.includes(CLEAR) || clearsFirst(own),
      `npm script "${name}" runs vite and must run ${CLEAR} before it (inline, or in its pre${name} hook)`,
    );
  }
});

test('every root *.config.{ts,mts} webServer.command that runs vite clears the lock first', () => {
  const configs = readdirSync(repoRoot).filter((f) => /\.config\.m?ts$/.test(f));
  const found = new Set();
  for (const file of configs) {
    const src = readFileSync(join(repoRoot, file), 'utf8');
    for (const m of src.matchAll(
      /command:\s*(\u0060[^\u0060]*\u0060|\u0027[^\u0027]*\u0027|\u0022[^\u0022]*\u0022)/g,
    )) {
      if (!runsVite(m[1])) continue;
      found.add(file);
      assert.ok(
        clearsFirst(m[1]),
        `${file} webServer.command runs vite and must run ${CLEAR} before it: ${m[1]}`,
      );
    }
  }
  // Sanity: both Playwright configs launch vite.
  assert.deepEqual([...found].sort(), ['playwright.config.ts', 'playwright.marketing.config.ts']);
});
test('start-app.ps1 runs the node script before spawning services, not the old port-based module', () => {
  const src = readFileSync(join(repoRoot, 'scripts', 'start-app.ps1'), 'utf8');
  const call = src.indexOf('clear-stale-vite-lock.mjs');
  const spawnLoop = src.indexOf('foreach ($svc in $toStart)');
  assert.ok(call > 0, 'start-app.ps1 must invoke clear-stale-vite-lock.mjs');
  assert.ok(spawnLoop > 0 && call < spawnLoop, 'the clear must come before the spawn loop');
  assert.doesNotMatch(src, /vite-lock\.psm1|Clear-StaleViteLock/);
});
