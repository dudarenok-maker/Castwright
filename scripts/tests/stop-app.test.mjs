// scripts/tests/stop-app.test.mjs — PR #3404 review pass 1, yellow finding 4.
//
// stop-app.mjs's killTree() used to trust taskkill's own exit code (the same
// E104 defect fixed in scripts/reap-stale-batteries.mjs): a nonzero exit —
// which `/T` can produce even when the whole target tree is actually gone,
// see reap-stale-batteries.mjs's own E104 comment — made it print
// `[GONE] ... (already exited)` for a tree it had, in fact, just killed
// successfully, and could print `[OK] nothing to stop` right after. Fixed by
// probing liveness BEFORE the kill attempt (to classify "already exited"
// distinctly from "we killed it") and AGAIN afterward (to judge success by
// liveness, not by taskkill's exit code).
//
// Importing stop-app.mjs must NOT stop or sweep anything — that guard is
// pinned in stop-app-import-guard.test.mjs, which deliberately never imports
// stop-app.mjs itself (a test file that statically imports it would run the
// guard's own mutant inside the importing process).
// Discovered by `npm run test:hooks` (node --test scripts/tests/*.test.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { killTree, isStopSummarySuppressed, main, resolveRunDirs } from '../stop-app.mjs';

// killTree is async since PR #3404 review pass 2 (it now waits a bounded
// grace period after the kill attempt — see the file's own module-level
// comment). These four cases resolve `isAlive` to false on the very first
// post-kill check, so the wait inside killTree returns immediately without
// ever calling `sleep` — no real delay, same as before the fix.
const noSleep = async () => {};

test('killTree: pid already dead before the call -> "gone", no kill attempted', async () => {
  let attempted = false;
  const outcome = await killTree(4242, {
    isAlive: () => false,
    kill: () => {
      attempted = true;
    },
  });
  assert.equal(outcome, 'gone');
  assert.equal(attempted, false, 'a pid already confirmed dead must never trigger a kill attempt');
});

test('killTree: kill throws (E104 shape — taskkill exits nonzero) but the pid is actually gone afterward -> "killed"', async () => {
  let calls = 0;
  const outcome = await killTree(4242, {
    isAlive: () => {
      calls += 1;
      return calls === 1; // alive before the attempt, gone after
    },
    kill: () => {
      throw new Error('taskkill exited 128 (E104 shape)');
    },
    sleep: noSleep,
  });
  assert.equal(outcome, 'killed', 'a thrown/nonzero taskkill must not be trusted over the post-kill liveness check');
});

test('killTree: kill throws and the pid never exits -> "failed" after the grace period', async () => {
  // Injected clock advances past the deadline after the first poll — no real
  // wall-clock wait, mirroring restart-after-upgrade.test.mjs's own pattern.
  let t = 0;
  const now = () => (t += 40);
  const outcome = await killTree(4242, {
    isAlive: () => true,
    kill: () => {
      throw new Error('taskkill exited 1');
    },
    graceMs: 20,
    pollIntervalMs: 1,
    sleep: noSleep,
    now,
  });
  assert.equal(outcome, 'failed');
});

test('killTree: kill succeeds (no throw) and the pid is gone afterward -> "killed"', async () => {
  let calls = 0;
  const outcome = await killTree(4242, {
    isAlive: () => {
      calls += 1;
      return calls === 1;
    },
    kill: () => {},
    sleep: noSleep,
  });
  assert.equal(outcome, 'killed');
});

// PR #3404 review pass 2, orange finding 3 — pin the async-exit shape
// directly: the pid stays alive for a few polls (mirroring a real SIGTERM's
// asynchronous shutdown) before going away, and killTree must still report
// 'killed', not 'failed', once it catches up. Injected clock/no-op sleep
// keep this fast — no real wall-clock wait.
test('killTree: pid exits asynchronously after the kill request (dies after a few polls) -> "killed"', async () => {
  let polls = 0;
  let t = 0;
  const outcome = await killTree(4242, {
    isAlive: () => {
      polls += 1;
      return polls <= 3; // alive for the pre-kill check + 2 post-kill polls, then gone
    },
    kill: () => {},
    graceMs: 5000,
    pollIntervalMs: 1,
    sleep: noSleep,
    now: () => (t += 1),
  });
  assert.equal(outcome, 'killed');
  assert.ok(polls >= 4, 'expected multiple post-kill liveness polls before the pid read as gone');
});

test('isStopSummarySuppressed: a failed kill suppresses OK even with nothing still listening', () => {
  assert.equal(isStopSummarySuppressed(true, 0), true);
});

test('isStopSummarySuppressed: a still-listening port suppresses OK even with no failed kill', () => {
  assert.equal(isStopSummarySuppressed(false, 1), true);
});

test('isStopSummarySuppressed: no failure and nothing listening does not suppress', () => {
  assert.equal(isStopSummarySuppressed(false, 0), false);
});

// Pass 2, yellow finding 4a — the default `isAlive` wiring is untested by
// every case above (all four inject it). Two cases, both with NO isAlive
// override, so the default scripts/lib/pid-alive.mjs probe is what actually
// classifies the pid:
test('killTree: default isAlive wiring classifies an already-dead real pid as "gone"', async () => {
  // The pid of a child that has just exited — a real pid that is genuinely
  // dead, unlike a made-up large number (Windows ignores a pid's low two bits,
  // so a fixed "999999" can alias a live pid).
  const definitelyDeadPid = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  let attempted = false;
  const outcome = await killTree(definitelyDeadPid, {
    kill: () => {
      attempted = true;
    },
  });
  assert.equal(outcome, 'gone');
  assert.equal(attempted, false);
});

// The dead-pid case above alone does NOT kill the "default isAlive replaced
// by () => false" mutant — a probe that always reports "gone" happens to
// give the right answer for an already-dead pid too. This one closes that
// gap: THIS process is definitely alive, so the default probe must say so —
// a fail-open `() => false` default would read it as 'gone' and never even
// attempt the (harmless, no-op) kill below. graceMs/pollIntervalMs/sleep/now
// are overridden only to skip the real wall-clock wait; isAlive is left at
// its default on purpose.
test('killTree: default isAlive wiring reports a real live pid as alive, not "gone"', async () => {
  let killAttempted = false;
  let t = 0;
  const outcome = await killTree(process.pid, {
    kill: () => {
      killAttempted = true; // deliberately a no-op — must NOT actually kill this test process
    },
    graceMs: 5,
    pollIntervalMs: 1,
    sleep: noSleep,
    now: () => (t += 1),
  });
  assert.equal(killAttempted, true, 'a real live pid must trigger a kill attempt, not read as already gone');
  assert.equal(outcome, 'failed', 'the no-op kill never actually terminates this process, so it must read as failed');
});

// PR #3404 review pass 3, yellow B — the shipped defaults and main()'s summary
// wiring. Every killTree case above injects `graceMs`, so a default of 0
// (which reads a POSIX SIGTERM that is still shutting down as 'failed')
// survived the whole suite.
test('killTree: the default grace period is a real, non-trivial wait (not 0)', async () => {
  let seen = null;
  const outcome = await killTree(4242, {
    isAlive: () => true,
    kill: () => {},
    wait: async ({ timeoutMs, intervalMs }) => {
      seen = { timeoutMs, intervalMs };
      return true;
    },
  });
  assert.equal(outcome, 'killed');
  assert.ok(seen.timeoutMs >= 1000, `default grace must be >= 1s, got ${seen.timeoutMs}ms`);
  assert.ok(seen.intervalMs > 0 && seen.intervalMs < seen.timeoutMs);
});

// Drive main() end-to-end with an injected kill outcome per pidfile, so the
// failedAny / stillListening summary wiring is exercised at its call site.
async function runMain({ server, tts }) {
  const runDir = mkdtempSync(join(tmpdir(), 'stop-app-main-'));
  const outcomeByPid = { 1111: server, 2222: tts };
  if (server) writeFileSync(join(runDir, 'server.pid'), '1111', 'utf8');
  if (tts) writeFileSync(join(runDir, 'tts.pid'), '2222', 'utf8');
  const lines = [];
  let exitCode = null;
  try {
    await main({
      kill: async (pid) => outcomeByPid[pid],
      runDirPath: runDir,
      probe: async () => false,
      log: (l) => lines.push(l),
      exit: (c) => {
        exitCode = c;
      },
    });
  } finally {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return { out: lines.join('\n'), exitCode };
}

test('main: a failed kill is reported and never co-prints [OK] nothing to stop', async () => {
  const { out, exitCode } = await runMain({ server: 'failed' });
  assert.match(out, /\[WARN\] server pid=1111 could not be stopped/);
  assert.doesNotMatch(out, /\[OK\]/);
  assert.equal(exitCode, 0);
});

test('main: a failed kill stays sticky across a later pid that was already gone', async () => {
  const { out } = await runMain({ server: 'failed', tts: 'gone' });
  assert.match(out, /\[GONE\] tts pid=2222/);
  assert.doesNotMatch(out, /\[OK\]/);
});

test('main: positive control — every pid already gone prints [GONE] and the OK summary', async () => {
  const { out } = await runMain({ server: 'gone', tts: 'gone' });
  assert.match(out, /\[GONE\] server pid=1111/);
  assert.match(out, /\[OK\] nothing to stop/);
});

// #3264 — taskkill /F never runs the server's own marker release, so the stop
// prunes the dead server's owner marker itself, while its pid is freshly dead.
async function pruneCalls({ server, tts }) {
  const runDir = mkdtempSync(join(tmpdir(), 'stop-app-prune-'));
  if (server) writeFileSync(join(runDir, 'server.pid'), '1111', 'utf8');
  if (tts) writeFileSync(join(runDir, 'tts.pid'), '2222', 'utf8');
  const calls = [];
  try {
    await main({
      kill: async (pid) => ({ 1111: server, 2222: tts })[pid],
      runDirPath: runDir,
      probe: async () => false,
      log: () => {},
      exit: () => {},
      pruneOwners: (d) => calls.push(d),
    });
  } finally {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return { calls, runDir };
}

test('main: a killed server prunes its dead owner marker', async () => {
  const { calls, runDir } = await pruneCalls({ server: 'killed' });
  assert.deepEqual(calls, [runDir]);
});

test('main: an already-gone server prunes its leftover owner marker', async () => {
  const { calls, runDir } = await pruneCalls({ server: 'gone' });
  assert.deepEqual(calls, [runDir]);
});

test('main: a server that could not be stopped prunes nothing', async () => {
  const { calls } = await pruneCalls({ server: 'failed' });
  assert.deepEqual(calls, []);
});

test('main: a stopped sidecar alone prunes nothing', async () => {
  const { calls } = await pruneCalls({ tts: 'killed' });
  assert.deepEqual(calls, []);
});

test('main: a killed pid prints [STOP] and no OK summary', async () => {
  const { out } = await runMain({ server: 'killed' });
  assert.match(out, /\[STOP\] server pid=1111/);
  assert.doesNotMatch(out, /\[OK\]/);
});

// #5772 — stop:prod run from <install>/releases/vX.Y.Z must look in the
// install's .run (where launch.mjs's APP_RUN_DIR points) AND the release's own
// .run (where `npm run start:prod` from that folder writes its pid files).
test('resolveRunDirs: an explicit APP_RUN_DIR wins exclusively', () => {
  const got = resolveRunDirs({
    appRunDir: join('x', 'custom-run'),
    repoRoot: join('install', 'releases', 'v1.2.3'),
    exists: () => true,
  });
  assert.deepEqual(got, [resolve('x', 'custom-run')]);
});

test('resolveRunDirs: release folder of a versioned install -> <install>/.run then <release>/.run', () => {
  const install = join('tmp', 'install');
  const repoRoot = join(install, 'releases', 'v1.2.3');
  const got = resolveRunDirs({
    appRunDir: undefined,
    repoRoot,
    exists: (p) => p === join(install, 'launch.mjs'),
  });
  assert.deepEqual(got, [join(install, '.run'), join(repoRoot, '.run')]);
});

test('resolveRunDirs: releases/vX folder without launch.mjs is just <repoRoot>/.run', () => {
  const repoRoot = join('tmp', 'install', 'releases', 'v1.2.3');
  const got = resolveRunDirs({ appRunDir: undefined, repoRoot, exists: () => false });
  assert.deepEqual(got, [join(repoRoot, '.run')]);
});

test('resolveRunDirs: an ordinary checkout is just <repoRoot>/.run', () => {
  const repoRoot = join('work', 'Audiobook-Generator');
  const got = resolveRunDirs({ appRunDir: undefined, repoRoot, exists: () => true });
  assert.deepEqual(got, [join(repoRoot, '.run')]);
});

test('main: stops pid files found in every run dir it is given', async () => {
  const a = mkdtempSync(join(tmpdir(), 'stop-app-multi-a-'));
  const b = mkdtempSync(join(tmpdir(), 'stop-app-multi-b-'));
  writeFileSync(join(a, 'server.pid'), '1111');
  writeFileSync(join(b, 'tts.pid'), '2222');
  const out = [];
  const killed = [];
  try {
    await main({
      kill: async (pid) => (killed.push(pid), 'killed'),
      runDirPath: [a, b],
      probe: async () => false,
      log: (m) => out.push(m),
      exit: () => {},
      pruneOwners: () => {},
    });
  } finally {
    rmSync(a, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(b, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  assert.deepEqual(killed, [1111, 2222]);
});

// #4054 / #5772 — the pid-reuse guard, driven with injected liveness and start
// time so no real process (and no PowerShell probe) is involved. The pid file's
// mtime is the "written" instant; the 5 s slack is strict (`>`), and an unknown
// start time keeps the old kill-it behaviour.
async function reuseGuard(startTimeOf) {
  const runDir = mkdtempSync(join(tmpdir(), 'stop-app-reuse-'));
  const pidPath = join(runDir, 'server.pid');
  writeFileSync(pidPath, '1111');
  const writtenMs = statSync(pidPath).mtimeMs;
  const lines = [];
  const killed = [];
  try {
    await main({
      kill: async (pid) => (killed.push(pid), 'killed'),
      runDirPath: runDir,
      probe: async () => false,
      log: (l) => lines.push(l),
      exit: () => {},
      pruneOwners: () => {},
      isAlive: () => true,
      startTimeOf: () => startTimeOf(writtenMs),
    });
  } finally {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return { killed, out: lines.join('\n') };
}

test('main: a live pid whose start time cannot be read is still killed', async () => {
  const { killed } = await reuseGuard(() => null);
  assert.deepEqual(killed, [1111]);
});

test('main: a live pid started within the 5 s slack of the pid file is killed', async () => {
  const { killed } = await reuseGuard((w) => w + 3000);
  assert.deepEqual(killed, [1111]);
});

test('main: a live pid started more than 5 s after the pid file is skipped, not killed', async () => {
  const { killed, out } = await reuseGuard((w) => w + 6000);
  assert.deepEqual(killed, []);
  assert.match(out, /\[SKIP\] server pid=1111 was started after its pid file was written/);
});

// #6509 — a busy computer: stop is held up past the port probe's time limit, so
// the overdue timer runs before node reads the network. A listener must still be
// warned about, not reported as "nothing to stop". PORT / LOCAL_TTS_PORT point
// the sweep at test ports only.
test('main: a listener is still warned about when the event loop is blocked past the probe time limit', async (t) => {
  const listen = async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return server;
  };
  const server = await listen();
  const { port } = server.address();
  // A closed port below every system's ephemeral range, so no listen(0) in a test
  // file running alongside is given it.
  let closed;
  do {
    closed = 20000 + Math.floor(Math.random() * 10000);
  } while (
    await new Promise((resolve) => {
      const socket = net.connect(closed, '127.0.0.1');
      socket.once('error', () => resolve(false));
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
    })
  );
  const runDir = mkdtempSync(join(tmpdir(), 'stop-app-probe-'));
  const before = { PORT: process.env.PORT, LOCAL_TTS_PORT: process.env.LOCAL_TTS_PORT };
  t.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await new Promise((r) => server.close(r));
  });
  process.env.PORT = String(port);
  process.env.LOCAL_TTS_PORT = String(closed);

  const lines = [];
  // Start from setImmediate so the timer is the next thing the loop reaches.
  await new Promise((r) => setImmediate(r));
  const run = main({ runDirPath: runDir, log: (l) => lines.push(l), exit: () => {} });
  await new Promise((r) => process.nextTick(r)); // the connect is sent before the hold
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
  await run;

  assert.match(lines.join('\n'), new RegExp(`still listening on :${port} `));
});

test('main: the port sweep gives up on a connection that never answers', async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), 'stop-app-limit-'));
  const before = { PORT: process.env.PORT, LOCAL_TTS_PORT: process.env.LOCAL_TTS_PORT };
  t.mock.method(net.Socket.prototype, 'connect', function () {
    return this; // never connects
  });
  // The socket's own timer does not keep the event loop alive.
  const alive = setInterval(() => {}, 1000);
  let guard;
  const noAnswer = new Promise((r) => (guard = setTimeout(r, 5000, 'no answer')));
  t.after(() => {
    clearInterval(alive);
    clearTimeout(guard);
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  process.env.PORT = '1';
  process.env.LOCAL_TTS_PORT = '2';

  const lines = [];
  const run = main({ runDirPath: runDir, log: (l) => lines.push(l), exit: () => {} });
  assert.equal(await Promise.race([run.then(() => 'answered'), noAnswer]), 'answered');
  assert.deepEqual(lines, ['[OK] nothing to stop']);
});
