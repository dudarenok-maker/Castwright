// #4054 / #5772 — when did the process now holding a pid start? stop-app.mjs
// uses it to refuse to kill a pid whose process is younger than the pid file
// that names it (a reused pid), mirroring stop-app.ps1's Test-PidFileOwnsProcess
// (scripts/lib/log-utils.psm1). Node has no start-time API, so ask the OS.
//
// Fail-safe: ANY probe failure (no such process, tool missing, unparsable
// output, timeout) is `null` = "unknown", which the caller treats as "proceed".

import { execFileSync } from 'node:child_process';

/** Start time of `pid` in epoch ms, or `null` when it cannot be read. */
export function pidStartTimeMs(pid, { platform = process.platform, exec = execFileSync } = {}) {
  try {
    let out;
    if (platform === 'win32') {
      out = exec(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
        ],
        { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } else {
      out = exec('ps', ['-o', 'lstart=', '-p', String(Number(pid))], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    }
    const ms = Date.parse(String(out).trim());
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}
