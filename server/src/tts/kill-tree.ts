/* Cross-platform process-tree teardown. A leaf module (node builtins only) so
 * both spawn-sidecar.ts and install-bootstrap-shared.ts can use it without an
 * import cycle (#4961 review S3).
 *
 * On Windows the child is often a shell/launcher whose real work runs in a
 * grandchild (`powershell.exe` → `python.exe`; `node install-coqui.mjs` → pip).
 * A plain `process.kill(pid)` only reaps the parent, orphaning the grandchild.
 * `taskkill /T /F` walks the tree. On POSIX, when `ownGroup=true` (our own
 * detached child is the group leader) we send SIGTERM to `-pid` (negative =
 * whole group) so the parent AND its grandchildren are reaped. For foreign PIDs
 * (stale-sidecar replace) `ownGroup` is false and we send to the PID directly.
 * The spawn function is injectable so tests can observe the kill call. */

import type { spawn } from 'node:child_process';

export function killTree(pid: number, spawnFn: typeof spawn, ownGroup = false): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const killer = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('exit', () => resolve());
      killer.once('error', () => resolve());
    } else {
      try {
        // Negative pid = the whole process group (our child is spawned detached,
        // so it leads its own group) — reaps bash start.sh AND its uvicorn child.
        if (ownGroup) process.kill(-pid, 'SIGTERM');
        else process.kill(pid, 'SIGTERM');
      } catch {
        try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
      }
      resolve();
    }
  });
}
