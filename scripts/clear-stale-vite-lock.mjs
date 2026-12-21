#!/usr/bin/env node
// vite writes node_modules/.vite/lock/<hash>.json for every `vite` /
// `vite build` / `vite preview` run and refuses to start when a lock's PID
// still looks alive: "Found another Vite dev process ... Pass --bypass-lock".
// A `taskkill /T /F` (stop-app, tree-kill under `concurrently -k`, a
// verify-cache step timeout) skips vite's exit handler, so the file outlives
// the process. vite 8.4.3 fixed the worst of it upstream (vitejs/vite#24421,
// fixing #24417): a recycled PID answering EPERM is now compared against the
// lock's recorded start time (scanCommandLocks in vite/dist/node/cli.js) and
// a mismatch deletes the lock. What this script still adds: vite keeps a lock
// whose start time it cannot read or that records none, while this script
// decides on the process NAME alone (a live vite is always node), needing no
// start time. npm scripts cannot pass --bypass-lock, so this runs before
// every launcher.
//
// WINDOWS ONLY: a no-op on every other platform. On POSIX vite reads the
// recorded PID's start time (/proc/<pid>/stat on Linux, ps on macOS) and discards a dead or recycled PID by
// itself, and `ps -o comm=` names a live node thread `MainThread` on Linux,
// so the name rule below would delete every live vite's lock there.
//
// Rule, independent of ports and of which command/mode wrote the lock: a
// lock file is deleted unless its recorded PID is a live `node` process (a
// live vite is always node). Dead PID -> delete; live non-node PID (a
// recycled PID) -> delete; live node PID -> keep, so a vite of this checkout
// on any port, mode or worktree keeps its lock.
//
// A file that is not valid JSON or has no usable pid is left alone: vite
// itself skips such files (it never blocks on them), and one may be a lock
// another vite is mid-way through writing.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/is-main-module.mjs';

const NODE_NAME = /^node(\.exe)?$/i;

// Returns the executable name of a live PID (Windows), or null when it is gone.
// Throws nothing: an unanswerable lookup is treated as "unknown" -> undefined.
export function processName(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return null;
    // EPERM: exists but not ours to signal; fall through to the name lookup.
  }
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    const m = /^\u0022([^\u0022]+)\u0022,\u0022(\d+)\u0022/m.exec(out);
    return m && Number(m[2]) === pid ? m[1] : null;
  } catch {
    return undefined;
  }
}
// Deletes stale lock files under <repoRoot>/node_modules/.vite/lock and
// returns how many it removed. An absent directory, or any platform other
// than win32, is a no-op.
export function clearStaleViteLock(repoRoot, getName = processName, platform = process.platform) {
  if (platform !== 'win32') return 0;
  const lockDir = join(repoRoot, 'node_modules', '.vite', 'lock');
  let files;
  try {
    files = readdirSync(lockDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const lockPath = join(lockDir, file);
    let pid;
    try {
      pid = JSON.parse(readFileSync(lockPath, 'utf8'))?.pid;
    } catch {
      continue;
    }
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = getName(pid);
    // undefined = lookup failed: keep, never delete on a guess.
    if (name === undefined) continue;
    if (name !== null && NODE_NAME.test(name)) continue;
    try {
      unlinkSync(lockPath);
      removed++;
    } catch {}
  }
  return removed;
}

if (isDirectlyInvoked(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const n = clearStaleViteLock(process.argv[2] ? resolve(process.argv[2]) : root);
  if (n > 0) console.log(`[clear-stale-vite-lock] removed ${n} stale lock file(s)`);
}
