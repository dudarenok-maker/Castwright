/* Plan 43 — spawn the Python TTS sidecar as a child process of the Node
   server, owned by the user's `autoStartSidecar` preference.

   The spawn target is the existing `server/tts-sidecar/start.ps1` (Windows) or
   `start.sh` (POSIX) launcher (venv check, uvicorn bind). Both launchers are
   single-shot and always propagate the real exit code so Node's supervisor
   owns all restart decisions (issue #3121). We propagate `PRELOAD_COQUI`
   derived from `defaultTtsModelKey`, pipe logs, and write the child PID to
   `.run/tts.pid` so the existing `scripts/stop-app.ps1` reaps it the same as before.

   Three early-exit cases:
     1. autoStart === false            → log and return null.
     2. the resolved port (LOCAL_TTS_PORT, default 9000) already listening
                                        → log "skipping spawn" and return
                                          null; a manual `npm run
                                          tts:sidecar` keeps working as
                                          before.
     3. spawn fails (no venv, etc.)    → the child exits non-zero; the
                                          sidecar-health route surfaces the
                                          failure. We never crash the
                                          parent. */

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import * as net from 'node:net';
import { dirname, join } from 'node:path';
import { writeFile } from 'node:fs/promises';

import type { UserSettings } from '../workspace/user-settings.js';
import { qwenVoicesDir, xttsVoicesDir } from '../workspace/paths.js';
import { resolveLogDir, resolveRunDir } from '../app-dirs.js';
import { formatTimestamp } from '../logger.js';
import { allKnobs } from '../config/registry.js';
import { resolveKnob, resolveKnobForSidecarEnv, isEnvValueRejected } from '../config/resolver.js';
import { resolveSidecarPort } from './sidecar-owner.js';
import { killTree } from './kill-tree.js';
import { resolveSidecarVenvDir } from '../diagnostics/venv.js';
import { readStamp } from '../../tts-sidecar/scripts/venv-migration.mjs';
// @ts-expect-error — standalone install scripts ship no .d.ts; pure helpers are plain JS.
import { resolveProfile, ortProviders } from '../../tts-sidecar/scripts/accelerator-profile.mjs';

export type TtsModelKey = UserSettings['defaultTtsModelKey'];

export interface SpawnSidecarOpts {
  autoStart: boolean;
  modelKey: TtsModelKey;
  repoRoot: string;
  /* Override-points for tests. */
  port?: number;
  host?: string;
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  spawnFn?: typeof spawn;
  probeFn?: typeof probeListening;
  /** Defaults to `process.platform`; injectable so tests can exercise the
      POSIX spawn branch without actually running on macOS/Linux. */
  platform?: NodeJS.Platform;
  /* Override-points for the stale-sidecar handshake (side-8) — tests stub
     these so they never touch a real port/process. */
  healthProbeFn?: (host: string, port: number) => Promise<SidecarHealthProbe>;
  findPidFn?: (port: number, onDeadlineExpiry?: () => void) => Promise<number | null>;
  /* D2 (#2037) — the pid of the supervisor's own OWNED child, if any, that
     just exited immediately before this spawn attempt. Log-only: used
     solely to tell "our own just-exited child's socket, still in TCP
     teardown" apart from "a genuinely foreign listener" in the not-ours
     warning below, via one extra `findPidFn` call. Never gates behaviour —
     recovery always comes from the caller retrying on backoff
     (`onSpawnRefused`), regardless of what this comparison finds, and it
     degrades safely to the generic message when null or when `findPidFn`
     itself can't tell (returns null). */
  lastOwnedPid?: number | null;
  /* srv-15 — invoked when the spawned child EXITS on its own (crash, OS
     OOM-kill, or the Python poison self-exit code 42), AFTER the exit is
     logged. The supervisor (createSidecarSupervisor) passes a callback that
     respawns a fresh sidecar with backoff, so a sidecar death no longer
     stalls generation with no recovery. Not called when the child is never
     spawned (autoStart off / reuse / spawn failure returns null). */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /* srv-15 (adopt-supervision) — invoked when an already-listening FRESH
     sidecar is honoured instead of spawning. We don't own that process, so
     `onExit` can never fire for it; the supervisor passes a callback that
     watches the port and respawns an OWNED child once the adopted sidecar
     disappears. Without it, a self-recycle of an adopted sidecar — e.g. after
     a `tsx watch` dev reload re-adopted the orphan (the 2026-06-01 stall) — is
     never recovered and generation wedges on "sidecar not reachable". Only the
     fresh-reuse branch calls this; the not-ours / stale / disabled paths don't,
     so the supervisor never respawns over a process we deliberately left alone. */
  onAdoptExisting?: (info: { host: string; port: number }) => void;
  /* srv-2037 (#2037) — invoked on any of the four NON-benign `return null`
     paths: a listening process that doesn't answer as our sidecar, a stale
     sidecar whose PID couldn't be identified, a killed stale PID whose port
     is still bound, or the OS-level spawn itself failing (threw, or no pid).
     NOT called for the two benign no-spawn paths (autoStart off, healthy
     adopt — those call onAdoptExisting or nothing). The supervisor uses this
     to distinguish "nothing to do" from "a spawn attempt failed", so a
     refusal feeds the same respawn/backoff budget onExit does instead of
     silently ending supervision (the #2037 outage: the port was still held
     by the just-exited child's socket in TCP teardown, and the refusal was
     misread as "no sidecar needed"). */
  onSpawnRefused?: (reason: string) => void;
  /* #4054 — invoked (awaited, never throwing) when this server honours a healthy
     sidecar it owns (autoStart on): POSTs our pid to the sidecar so its parent
     watch switches to us and cancels the grace exit it began when the previous
     server died. Deliberately no default here: the supervisor wires the real
     `rearmSidecarParent`, so a test that adopts never talks to a live sidecar. */
  rearmFn?: (host: string, port: number) => Promise<unknown>;
}

export interface SidecarHandle {
  pid: number;
  child: ChildProcess;
  kill: () => Promise<void>;
}

/** Resolved from LOCAL_TTS_PORT env var (default 9000) via resolveSidecarPort.
    Defined as a function here so spawnSidecar can read the current env value
    each time it's called, supporting per-worktree port isolation (#2632). */
function defaultPort(): number {
  return resolveSidecarPort();
}

const DEFAULT_HOST = '127.0.0.1';
const PROBE_TIMEOUT_MS = 250;

/* MUST equal SIDECAR_PROTOCOL_VERSION in server/tts-sidecar/main.py. Bump BOTH
   together whenever a /health or wire-protocol change makes an older sidecar
   incompatible with the current server — that's what lets the startup
   handshake below detect (and replace) a stale process instead of silently
   reusing it. (side-8 — stale-sidecar incident 2026-05-29.) */
const EXPECTED_PROTOCOL_VERSION = 1;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const PORT_FREE_TIMEOUT_MS = 5_000;
const PORT_FREE_POLL_MS = 200;

/* Committed-private ceiling (MB) at or above which a running sidecar is too
   leak-saturated to keep: we kill+respawn a clean process. The 2026-06-02
   "stuck after restart" adopted a ~26 GB orphan and the new server wedged
   driving it. By default this no longer catches an engine of that size: the
   automatic limit is at least 32,000 MB. That is the trade-off, because a
   healthy Qwen render levels off around 20 GB with the 0.6B model and 30 GB
   with the 1.7B, so one fixed number cannot tell healthy from leaking
   (#6793). The sidecar's own reported limit decides, with no margin; null means
   it has its limit off, so there is no check. An older sidecar omits the field
   and gets 20 GB. SIDECAR_ADOPT_MAX_COMMITTED_MB overrides all of this (`0`
   disables the check; empty counts as unset). recycle_pending gates regardless. */
export function adoptCommittedCeilingMb(health: Pick<SidecarHealthProbe, 'memRestartMb'>): number {
  const env = process.env.SIDECAR_ADOPT_MAX_COMMITTED_MB?.trim();
  const raw = env ? Number(env) : NaN;
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  if (health.memRestartMb === null) return 0;
  return health.memRestartMb && health.memRestartMb > 0 ? health.memRestartMb : 20_000;
}

/* The hard recycle ceilings (committed RAM / reserved VRAM, MB) THIS server
   would configure for a sidecar it spawns — resolved from the SAME registry
   knobs buildSidecarEnv injects (so an explicit .env / config override is the
   expectation, while an auto/default knob means "no fixed expectation": both
   sides auto-compute the same value on the same box). null = no expectation;
   'off' = configured -1, so the sidecar must report no ceiling (#6775). */
export function expectedSidecarCeilings(): {
  memRestartMb: number | 'off' | null;
  vramRestartMb: number | 'off' | null;
} {
  const resolve = (key: string): number | 'off' | null => {
    const knob = allKnobs().find((k) => k.key === key);
    if (!knob) return null;
    const st = resolveKnob(knob);
    /* Only a NON-default (env / override) value is a real expectation; a knob
       left at its 0=auto default is injected nowhere, so the sidecar
       auto-computes and we don't second-guess it. */
    if (st.source === 'default') return null;
    const n = Number(st.effective);
    if (!Number.isFinite(n) || n === 0) return null;
    return n < 0 ? 'off' : n;
  };
  return {
    memRestartMb: resolve('sidecar.restartMb'),
    vramRestartMb: resolve('sidecar.vramRestartMb'),
  };
}

export function expectedFreeFloorMb(): number | null {
  const knob = allKnobs().find((k) => k.key === 'sidecar.vramFreeFloorMb');
  if (!knob) return null;
  const st = resolveKnob(knob);
  if (st.source === 'default') return null;
  const n = Number(st.effective);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/* True when the live sidecar's effective ceiling disagrees with what this
   server would configure (beyond a 1 MB float-rounding tolerance). Only
   compares dimensions where BOTH an expectation and a reported value exist —
   a missing field (older sidecar) or an auto/default config is never a
   mismatch, so the guard can't false-fire. An 'off' expectation is met by a
   missing or null ceiling, which is what a sidecar spawned with -1 reports.
   For the committed-RAM and reserved-VRAM ceilings, a reported null (limit off)
   is a value too: it is a mismatch when this server configures a number
   (#6793). */
export function sidecarCeilingMismatch(health: SidecarHealthProbe): string | null {
  const expected = expectedSidecarCeilings();
  const off = (exp: number | 'off' | null, got: number | null | undefined): boolean => {
    if (exp === null || got === undefined) return false;
    if (got === null) return exp !== 'off';
    return exp === 'off' ? got > 0 : Math.abs(got - exp) > 1;
  };
  const reported = (got: number | null): string => (got === null ? 'off' : `${Math.round(got)}MB`);
  const shown = (exp: number | 'off' | null): string => (exp === 'off' ? 'off' : `${exp}MB`);
  if (off(expected.memRestartMb, health.memRestartMb)) {
    return `committed-RAM recycle ceiling ${reported(health.memRestartMb ?? null)} != configured ${shown(expected.memRestartMb)}`;
  }
  if (off(expected.vramRestartMb, health.vramRestartMb)) {
    return `reserved-VRAM recycle ceiling ${reported(health.vramRestartMb ?? null)} != configured ${shown(expected.vramRestartMb)}`;
  }
  const expectedFloor = expectedFreeFloorMb();
  for (const g of health.gpus ?? []) {
    /* A null floor here means the field was missing: no verdict. */
    if (off(expectedFloor, g.freeFloorMb ?? undefined)) {
      return `card ${g.idx} free-VRAM floor ${g.freeFloorMb}MB != configured ${expectedFloor}MB`;
    }
  }
  return null;
}

/* Prod never adopts a pre-existing sidecar: at boot there is no in-flight synth,
   so a clean owned process (governed by the graceful soft/hard recycle path) is
   strictly safer than bolting onto an orphan of unknown leak/build. Dev keeps
   adopt-if-healthy so `tsx watch` HMR doesn't reload the model every save.
   Override with SIDECAR_NEVER_ADOPT=1/0. */
export function neverAdoptSidecar(): boolean {
  const raw = process.env.SIDECAR_NEVER_ADOPT;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

export interface SidecarHealthProbe {
  /** TCP-reachable AND returned an HTTP 2xx. */
  reachable: boolean;
  /** Responded with OUR sidecar's /health shape (`ok` + an `engines` array),
      vs. some unrelated process that happens to hold the port. We only ever
      replace a process that positively identifies as our sidecar. */
  looksLikeSidecar: boolean;
  /** Reported `protocol_version`, or null when absent — an older (pre-side-8)
      sidecar omits it, which reads as "stale". */
  protocolVersion: number | null;
  /** Committed-private memory (MB) the sidecar reports in /health, or null when
      absent/unparseable. Drives the adopt-fitness gate (don't inherit a
      leak-saturated orphan). */
  committedMb: number | null;
  /** The sidecar's SOFT recycle signal — true once it has crossed the soft
      committed/VRAM ceiling and intends to recycle at the next gap between
      batches or chapters. An adopt target reporting this is about to self-exit, so we replace it. */
  recyclePending: boolean;
  /** The sidecar's EFFECTIVE hard recycle ceilings (committed RAM / reserved
      VRAM, MB) — what it will actually self-exit at, after resolving its env +
      auto defaults. null = that ceiling is off. Optional: an older sidecar omits
      them; that stays undefined, which is not the same as null (#6793). The
      adopt gate compares these against the server's
      configured ceilings to detect a sidecar started under a DIFFERENT config
      (e.g. a dev launch with no .env → auto ceiling) that must not silently
      serve this server, and judges committed RAM against `memRestartMb`. */
  memRestartMb?: number | null;
  vramRestartMb?: number | null;
  /** Per-card free-VRAM floor as reported by /health gpus[] (Wave 2 §W2.2).
      Absent on an older sidecar or when CUDA is unavailable. */
  gpus?: Array<{ idx: number; freeFloorMb: number | null }>;
}

/** #4054 — tell an adopted sidecar which server now owns it: `POST /parent
    {pid, startMs}`. The sidecar re-arms its parent watch on this process and
    cancels the grace exit it began when the previous server died, so a dev
    reload keeps the loaded models. `armed:false` when the sidecar has no such
    route or no watcher (older or hand-launched); never throws. `reason` says
    which: `armed`, `no-watcher` (200 but nothing to arm: hand-launched),
    `exiting` (200 but the sidecar's grace already ran out), `http-<n>` (older sidecar, or the loopback refusal) or `error` (transport). */
export async function rearmSidecarParent(
  host: string,
  port: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<{ armed: boolean; reason: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://${host}:${port}/parent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pid: process.pid, startMs: Math.round(performance.timeOrigin) }),
      signal: controller.signal,
    });
    if (!res.ok) return { armed: false, reason: `http-${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { armed?: unknown; reason?: unknown };
    if (body.armed === true) return { armed: true, reason: 'armed' };
    return { armed: false, reason: body.reason === 'exiting' ? 'exiting' : 'no-watcher' };
  } catch {
    return { armed: false, reason: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

/** Probe a listening process's /health to decide whether it's the CURRENT
    sidecar build (safe to reuse) or a stale one (replace) or not ours at all
    (leave alone). Never throws — any failure resolves to a not-ours verdict so
    the caller errs toward leaving an unknown process untouched. */
export async function probeSidecarHealth(
  host: string,
  port: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<SidecarHealthProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`http://${host}:${port}/health`, { signal: controller.signal });
    if (!res.ok)
      return {
        reachable: true,
        looksLikeSidecar: false,
        protocolVersion: null,
        committedMb: null,
        recyclePending: false,
      };
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const looksLikeSidecar = body.ok === true && Array.isArray(body.engines);
    const protocolVersion =
      typeof body.protocol_version === 'number' ? body.protocol_version : null;
    const committedMb = typeof body.committed_mb === 'number' ? body.committed_mb : null;
    const recyclePending = body.recycle_pending === true;
    /* A number, null (limit off) or undefined (not reported). */
    const limit = (v: unknown): number | null | undefined =>
      typeof v === 'number' ? v : v === null ? null : undefined;
    const memRestartMb = limit(body.mem_restart_mb);
    const vramRestartMb = limit(body.vram_restart_mb);
    const gpusRaw = Array.isArray(body.gpus) ? body.gpus : [];
    const gpus = gpusRaw
      .filter((g): g is Record<string, unknown> => typeof g === 'object' && g !== null)
      .map((g) => ({
        idx: typeof g.idx === 'number' ? g.idx : -1,
        freeFloorMb: typeof g.free_floor_mb === 'number' ? g.free_floor_mb : null,
      }));
    return {
      reachable: true,
      looksLikeSidecar,
      protocolVersion,
      committedMb,
      recyclePending,
      memRestartMb,
      vramRestartMb,
      gpus,
    };
  } catch {
    return {
      reachable: false,
      looksLikeSidecar: false,
      protocolVersion: null,
      committedMb: null,
      recyclePending: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Bound on how long `findListenerPid` may wait for its child. If the spawned
    probe (`powershell ... Get-NetTCPConnection`, `sh -c lsof`) never exits, an
    unsupervised `findListenerPid` promise never settles — so on expiry we kill
    the probe child and resolve `null` ("can't tell"), which every caller already
    handles by leaving the process in place. */
export const LISTENER_PID_DEADLINE_MS = 5000;

/** Best-effort cross-platform "which PID is listening on this port". Returns
    null when it can't tell (no tool, parse miss, error, or deadline expiry) — the caller then
    leaves the process in place rather than killing the wrong thing. The PID
    file (`.run/tts.pid`) is NOT used here: a stale sidecar is often a process
    we did NOT spawn (orphan across a `tsx watch` reload, or a manual launch),
    so its PID differs from the last one we recorded. */
export function findListenerPid(
  port: number,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
  deadlineMs: number = LISTENER_PID_DEADLINE_MS,
  onDeadlineExpiry?: () => void,
): Promise<number | null> {
  const cmd =
    platform === 'win32'
      ? {
          file: 'powershell.exe',
          args: [
            '-NoProfile',
            '-Command',
            `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`,
          ],
        }
      : {
          file: 'sh',
          args: [
            '-c',
            // Must be a single simple command (no pipeline). `sh -c` execs it in place,
            // so the deadline's child.kill() reaches lsof directly. A pipeline like
            // `lsof … | head` would keep sh as the parent, so kill() signals sh and
            // orphans the hung lsof. The split(/\s+/) parse below already takes the
            // first PID out of multi-line output, so the pipe is redundant and unsafe.
            `lsof -ti tcp:${port} -sTCP:LISTEN 2>/dev/null`,
          ],
        };
  return new Promise((resolve) => {
    let out = '';
    let child: ChildProcess;
    try {
      child = spawnFn(cmd.file, cmd.args, { windowsHide: true });
    } catch {
      return resolve(null);
    }
    let settled = false;
    const settle = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    child.stdout?.on('data', (d) => {
      out += String(d);
    });
    child.once('error', () => settle(null));
    child.once('exit', () => {
      const pid = parseInt(out.trim().split(/\s+/)[0] ?? '', 10);
      settle(Number.isInteger(pid) && pid > 0 ? pid : null);
    });
    const timer = setTimeout(() => {
      onDeadlineExpiry?.();
      settle(null);
      child.kill();
    }, deadlineMs);
  });
}

/** Poll until the port stops accepting connections (the killed process let go)
    or we give up. Returns true iff the port is free. */
async function waitForPortFree(
  host: string,
  port: number,
  probeFn: typeof probeListening,
  timeoutMs = PORT_FREE_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeFn(host, port))) return true;
    await new Promise((r) => setTimeout(r, PORT_FREE_POLL_MS));
  }
  return !(await probeFn(host, port));
}

/** Resolve true iff something is already accepting TCP on host:port within
    PROBE_TIMEOUT_MS. Used to detect a manually-started sidecar before we
    try to spawn over the top of it. Resolves false on timeout, refused
    connect, or any other socket error — i.e. "port looks free". */
export function probeListening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (listening: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    // A held-up process runs this timer before it reads the network, so give a
    // finished connect one more loop turn to count (#6509).
    socket.once('timeout', () => setImmediate(finish, false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

/** Open an append-only log file and return its raw file descriptor.
    If the canonical path is locked (OneDrive / antivirus on Windows can
    hold the file open after a previous run rotated to a new one), fall
    back to a timestamped sibling so the server boot doesn't crash.
    Mirrors the `New-FreshLog` trick scripts/lib/log-utils.psm1 already uses.

    We hand this fd straight to the child's stdio (see spawnSidecar) instead
    of piping `child.stdout`/`stderr` through a Node WriteStream. The pipe
    approach broke the sidecar's logging the moment the Node parent died
    (e.g. a `tsx watch` dev reload that restarts the server but ORPHANS the
    long-lived sidecar): the pipe's read end belonged to the dead parent, so
    the orphaned sidecar's next stdout/stderr write — notably the
    huggingface `from_pretrained` tqdm progress bar during a model /load —
    raised `OSError: [Errno 22] Invalid argument`, surfacing as an opaque
    `/load` 500 and a TTS pill that reverts to idle. An inherited file
    descriptor is the child's OWN OS handle to the file, so it stays valid
    regardless of the parent's lifetime. */
function openLogFd(canonicalPath: string): number {
  mkdirSync(dirname(canonicalPath), { recursive: true });
  try {
    return openSync(canonicalPath, 'a');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EBUSY') throw err;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fallback = canonicalPath.replace(/\.log$/, `.${stamp}.log`);
    return openSync(fallback, 'a');
  }
}

/** The accelerator profile the sidecar RUNS with for the venv at `venvDir`:
    the venv stamp's profile (what the venv was built for), overridable by
    ACCELERATOR, defaulting to cpu when neither exists (a no-GPU / un-stamped
    box). No hardware probe — that belongs to the install/upgrade path
    (`resolveInstallProfile`), not to "what is this venv already". Shared by
    buildSidecarEnv (below) and the in-app Qwen installer's post-install ORT
    restore (tts/qwen-install-bootstrap.ts), so the runtime the installer
    puts back is exactly the one the respawned sidecar will be told to use. */
export function resolveVenvRuntimeProfile(venvDir: string): string {
  return resolveProfile({
    envOverride: process.env.ACCELERATOR ?? null,
    wizardChoice: readStamp(venvDir)?.profile ?? null, // stamp = the installed profile
    detected: 'cpu',
  });
}

/** Options for {@link buildSidecarEnv}. Mirrors the subset of
    {@link SpawnSidecarOpts} that the env construction actually needs,
    separated so callers and tests can invoke it without an `autoStart`
    flag or async probe helpers. */
export interface BuildSidecarEnvOpts {
  modelKey: TtsModelKey;
  repoRoot: string;
}

/** Build the child-process env object for a sidecar spawn. Extracted as
    a pure (synchronous) function so it can be unit-tested independently of
    the async spawn logic and used by POST /api/sidecar/restart without
    duplicating the env assembly.

    Construction is two layers:
      1. `...process.env` — parent env pass-through (fs-1 weight-path vars,
         PYTORCH_CUDA_ALLOC_CONF default, etc.).
      2. PRELOAD_COQUI + QWEN_VOICES_DIR derived from modelKey.
      3. Registry override loop — any restart-sidecar knob whose effective
         source is NOT 'default' (i.e. an explicit env var or an app override)
         is injected as a string. This is the ONLY place PRELOAD_QWEN /
         PRELOAD_QWEN_BASE17 / PRELOAD_KOKORO come from — each is a flat,
         engine-independent boolean (Advanced Settings' tts.preload.* knobs);
         when left at its registry default, it's intentionally omitted here
         so the sidecar's own Python default applies (no default-coupling to
         whichever engine is currently the resolved default). */
export function buildSidecarEnv(opts: BuildSidecarEnvOpts): NodeJS.ProcessEnv {
  const { modelKey, repoRoot } = opts;

  /* The `...process.env` spread carries the parent's full environment —
     including KOKORO_MODEL_PATH / KOKORO_VOICES_PATH for fs-1 shared weights.
     Keep that spread: replacing it with an allowlist would orphan the weights
     inside the per-release tree on every upgrade. */
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PRELOAD_COQUI: modelKey === 'coqui-xtts-v2' ? '1' : '0',
    /* Park the Qwen designed-voice embedding cache in the per-workspace
       tree (sibling to voices.json), not the sidecar's __file__-relative
       dir. A sidecar restart / cwd change / workspace move can't orphan a
       designed voice (a latent ENOENT on torch.load at synth time). */
    QWEN_VOICES_DIR: qwenVoicesDir(),
    /* Cloned-voice latents (fs-38 Wave 3c) — same per-workspace-tree
       rationale as QWEN_VOICES_DIR above, sibling directory. */
    XTTS_VOICES_DIR: xttsVoicesDir(),
    /* Fight CUDA allocator fragmentation. PyTorch's default caching allocator
       uses fixed cudaMalloc blocks; over a long run the variable-length Qwen
       batches fragment VRAM until a wide (e.g. 32-item) batch can't find a
       contiguous block and 500s with `CUDA error: out of memory` even though
       total usage is modest — the 2026-05-30 mid-run sidecar OOM. */
    PYTORCH_CUDA_ALLOC_CONF:
      process.env.PYTORCH_CUDA_ALLOC_CONF ??
      'expandable_segments:True,max_split_size_mb:256,garbage_collection_threshold:0.8',
  };

  /* Layer 1.5: an ambient env var that the resolver did NOT use — either it
     FAILED validation (e.g. ASR_DEVICE=cuda1 against qa.asr.device's pattern)
     or it's blank/whitespace-only (e.g. a half-restored GPU_RESERVE_MB=)
     which resolveKnobInner treats identically to unset — survives the
     `...process.env` spread above verbatim even though the server itself
     resolved something else (an override, or the registry default) — the
     #2207 divergence. Delete it here, before the layer-2 loop runs, so a
     resolved override for the same knob still wins (layer 2 sets it back).

     The `env[knob.env] === process.env[knob.env]` guard matters for exactly
     one knob: PRELOAD_COQUI is also written by the base block above (line
     468, derived from `modelKey`), so by the time this loop runs `env`'s
     copy is no longer the ambient value the resolver rejected — it's
     already been overwritten with the correct modelKey-derived one. Without
     this guard, an ambient `PRELOAD_COQUI` the resolver rejects (anything
     outside 1/true/yes/on/0/false/no/off) would delete that freshly-computed
     value on the strength of a stale one that had already been neutralised
     (independent review of PR #2219, finding F1). */
  for (const knob of allKnobs()) {
    if (knob.apply !== 'restart-sidecar' || !knob.env) continue;
    if (isEnvValueRejected(knob) && env[knob.env] === process.env[knob.env]) delete env[knob.env];
  }

  /* Layer 2: inject any restart-sidecar knob whose value is NOT the registry
     default (source==='env' or source==='override'). Knobs still at their
     default are intentionally left unset — the sidecar applies its own Python
     default, avoiding double-defaulting drift.

     Precedence note: this loop runs AFTER the base env block above, so an
     explicit registry override for tts.preload.coqui WINS over the
     modelKey-derived PRELOAD_COQUI '0'/'1' set there. tts.preload.kokoro /
     .qwen / .qwenBase17 have no base-block value to win over any more — this
     loop is their ONLY source (see the buildSidecarEnv docblock above).

     Device knobs resolve through resolveKnobForSidecarEnv, NOT resolveKnob: a
     'cuda-uuid:' pin is handed to the sidecar VERBATIM so it resolves against
     live enumeration on every spawn, rather than freezing an index a later
     respawn can't correct. See that function's docblock (#1857). The two
     ceiling helpers earlier in this file (expectedSidecarCeilings,
     expectedFreeFloorMb) deliberately keep using resolveKnob — their knobs are
     numeric, so the distinction is moot there, and they answer a different
     question ("what would THIS server configure", for the adopt/recycle
     mismatch check). */
  for (const knob of allKnobs()) {
    if (knob.apply !== 'restart-sidecar' || !knob.env) continue;
    const st = resolveKnobForSidecarEnv(knob);
    if (st.source === 'default') continue;
    // Emit booleans as '1'/'0' — the canonical form every sidecar env reader
    // accepts. Some main.py reads use a bare `== "1"` check that would reject
    // the string 'true' (e.g. PRELOAD_COQUI), silently dropping the override.
    env[knob.env] = knob.type === 'boolean' ? (st.effective ? '1' : '0') : String(st.effective);
  }

  /* Accelerator profile (AMD phase 2). The sidecar must run with the SAME profile
     its venv was built for, so the runtime profile is the venv stamp's profile —
     overridable by ACCELERATOR, defaulting to cpu when neither exists (a no-GPU /
     un-stamped box). We inject the profile + the Kokoro ORT provider list (JSON)
     so main.py never re-derives them; an absent venv stamp + no override yields
     cpu + ['CPUExecutionProvider'] (today's auto-detect-safe behaviour). */
  /* Through the shared resolver, not a second inlined `SIDECAR_VENV_DIR ??` —
     the profile below is DERIVED from this path, so a drift here would silently
     drift the profile the sidecar runs with away from the one the installer
     restored against (#3043 M5). */
  const venvDir = resolveSidecarVenvDir(repoRoot);
  const profile = resolveVenvRuntimeProfile(venvDir);
  env.CASTWRIGHT_ACCELERATOR_PROFILE = profile;
  env.KOKORO_ORT_PROVIDERS = JSON.stringify(ortProviders(profile, process.platform));

  /* #4054 — the sidecar holds a handle on this pid, logs our exit code when we
     die, waits a grace period and exits unless a new server re-arms it (see
     rearmSidecarParent). Always OURS, in every launcher: overrides a value
     inherited from a grandparent. The start time lets it tell a reused pid from
     us. On Windows a `tsx watch` reload re-adopts within the grace, so models stay
     loaded; on POSIX the reload's SIGTERM makes our shutdown stop the sidecar. */
  env.SIDECAR_PARENT_PID = String(process.pid);
  env.SIDECAR_PARENT_START_MS = String(Math.round(performance.timeOrigin));
  return env;
}

/** Spawn the TTS sidecar if the user preference says so and nothing is
    already listening on its port. Returns a handle whose `kill()` reaps
    the whole process tree, or `null` when no spawn happened. Never
    throws — pre-existing TTS-down behaviour stays the contract. */
export async function spawnSidecar(opts: SpawnSidecarOpts): Promise<SidecarHandle | null> {
  const {
    autoStart,
    modelKey,
    repoRoot,
    port = defaultPort(),
    host = DEFAULT_HOST,
    log = console.log,
    warn = console.warn,
    spawnFn = spawn,
    probeFn = probeListening,
    healthProbeFn = (h, p) => probeSidecarHealth(h, p),
    findPidFn = (p, onExpiry) => findListenerPid(p, undefined, undefined, undefined, onExpiry),
    onExit,
    onAdoptExisting,
    onSpawnRefused,
    rearmFn,
    lastOwnedPid = null,
    platform = process.platform,
  } = opts;

  if (await probeFn(host, port)) {
    /* Something already holds :port. Before honouring it (the old behaviour),
       handshake on /health so a STALE sidecar — an older build whose protocol
       predates the current server — can't be silently reused. A stale process
       drifts the whole app's behaviour invisibly (the 2026-05-29 incident: its
       /health omitted qwen_install_state, so every Qwen book fell back to
       Kokoro). side-8: detect & replace, don't just reuse. */
    const health = await healthProbeFn(host, port);
    const freshProtocol =
      health.looksLikeSidecar &&
      health.protocolVersion !== null &&
      health.protocolVersion >= EXPECTED_PROTOCOL_VERSION;
    /* Even a protocol-fresh sidecar is UNFIT to adopt if it is leak-saturated or
       already intends to recycle: inheriting it bolts a fresh server onto a
       dying process (the 2026-06-02 "stuck after restart"). Replace it with a
       clean process instead. The ~26 GB orphan of that day is under today's
       default limit (at least 32,000 MB), so by default it would be adopted. */
    const adoptCeiling = adoptCommittedCeilingMb(health);
    /* A sidecar whose effective recycle ceiling disagrees with this server's
       config was started under a DIFFERENT config (a dev launch / stale-worktree
       process with no .env → auto ceiling). Adopting it lets it recycle at the
       wrong threshold and silently serve us — the exact "dev sidecar adopted by
       prod" trigger behind the bulk-design failures. Treat it as unfit (A1). */
    const ceilingMismatch = health.looksLikeSidecar ? sidecarCeilingMismatch(health) : null;
    const unfitReason = !health.looksLikeSidecar
      ? null // not-ours is handled separately below
      : health.recyclePending
        ? 'reports recycle_pending (about to self-recycle)'
        : adoptCeiling > 0 && health.committedMb !== null && health.committedMb >= adoptCeiling
          ? `committed ${Math.round(health.committedMb)}MB ≥ the ${Math.round(adoptCeiling)}MB adopt ceiling (leak-saturated)`
          : ceilingMismatch
            ? `config mismatch: ${ceilingMismatch} — started under a different config (likely a dev/stale sidecar)`
            : null;
    const policyReplace = neverAdoptSidecar() && freshProtocol && unfitReason === null;
    const fresh = freshProtocol && unfitReason === null && !policyReplace;
    if (fresh) {
      log(
        `[sidecar] already listening on :${port} (protocol v${health.protocolVersion}), skipping spawn (current sidecar honoured)`,
      );
      onAdoptExisting?.({ host, port });
      /* #4054: the previous server's death started the sidecar's grace timer;
         saying so here is what cancels it (see rearmSidecarParent). */
      try {
        // not ours to re-arm when auto-start is off
        const rearmed = autoStart ? ((await rearmFn?.(host, port)) as { reason?: string } | undefined) : undefined;
        if (rearmed?.reason && rearmed.reason !== 'armed' && rearmed.reason !== 'no-watcher') {
          warn(
            `[sidecar] the adopted sidecar did not re-arm its parent watch (${rearmed.reason}); if it was watching the previous server it will exit after its grace period.`,
          );
        }
      } catch (err) {
        warn(`[sidecar] could not re-arm the adopted sidecar's parent watch (${(err as Error).message}).`);
      }
      return null;
    }
    /* autoStart off means "this server does not own the sidecar on this port".
       Probing is still worth doing — a healthy external sidecar is exactly what
       the operator turned autoStart off to run, and onAdoptExisting arms the
       watchdog that makes an install hold REFUSE rather than pip into a live
       venv (#3043 pass 1). But every OWNERSHIP ACTION below is off-limits here:
       killTree would reap a process we did not start, and onSpawnRefused would
       drive a retry/backoff loop toward a spawn that `if (!autoStart)` will
       never perform, holding isRecycling true and the queue with it. So this
       returns either way — adopt a healthy one, leave anything else strictly
       alone (#3043 B1).
       An UNFIT (or unrecognised) process on the port still gets onAdoptExisting
       — not because we'd ever treat it as our sidecar, but because whatever it
       is, it is a live process sitting on this venv's port, and withSidecarHeld
       must refuse an install against it exactly as it would a healthy adopted
       one (#3043 B2/Door-1: the earlier version only armed the watchdog for the
       fit case, leaving withSidecarHeld free to pip-install straight into a
       venv still held open by an unfit-but-live sidecar). */
    if (!autoStart) {
      if (freshProtocol && unfitReason === null) {
        log(
          `[sidecar] already listening on :${port} (protocol v${health.protocolVersion}), adopting it ` +
            '(auto-start disabled — this server does not own the sidecar).',
        );
      } else {
        warn(
          `[sidecar] something is listening on :${port} that we would not adopt ` +
            `(${
              !health.looksLikeSidecar
                ? 'it does not look like our sidecar'
                : !freshProtocol
                  ? `protocol ${health.protocolVersion === null ? 'missing' : `v${health.protocolVersion}`} < v${EXPECTED_PROTOCOL_VERSION}`
                  : (unfitReason ?? 'unfit')
            }), but auto-start is disabled — ` +
            'NOT touching it. TTS may be unavailable until it is restarted manually.',
        );
      }
      onAdoptExisting?.({ host, port });
      return null;
    }
    if (!health.looksLikeSidecar) {
      /* Reachable-but-not-ours, or hung/non-HTTP. Never kill an unknown
         process — leave it and let the health route surface TTS-down. This is
         also the path a just-exited OWNED child's socket takes while it's
         still in TCP teardown (its /health no longer answers correctly) — the
         guard is correct to refuse here regardless; refusal is retried on the
         supervisor's backoff (see onSpawnRefused), not treated as terminal.
         D2 (#2037): when the caller tells us which pid it just reaped, spend
         one findPidFn call to see whether THAT pid still owns the port — if
         so this is our own child's socket in teardown, not a foreign
         process, and the log should say so. Log-only: the outcome below is
         identical either way (refuse, don't touch it, let the retry handle
         it) — only the wording changes. */
      const listenerPid = lastOwnedPid !== null ? await findPidFn(port) : null;
      const reason =
        listenerPid !== null && listenerPid === lastOwnedPid
          ? `the just-exited child (pid=${listenerPid}) is still tearing down its socket on :${port}`
          : `something is listening on :${port} but it does not look like our sidecar`;
      warn(`[sidecar] ${reason} — NOT touching it. TTS may be unavailable until the port is freed.`);
      onSpawnRefused?.(reason);
      return null;
    }
    /* It IS our sidecar, but unfit to adopt — stale protocol OR leak-saturated /
       recycle-pending OR prod policy. Replace it with a fresh process. */
    const reason = policyReplace
      ? 'prod policy: spawning a fresh owned sidecar instead of adopting a pre-existing one'
      : !freshProtocol
        ? `protocol ${health.protocolVersion === null ? 'missing' : `v${health.protocolVersion}`} < v${EXPECTED_PROTOCOL_VERSION}`
        : (unfitReason ?? 'unfit');
    warn(
      `[sidecar] UNFIT sidecar on :${port} (${reason}) — replacing it with a fresh process to avoid inheriting a stale build or a leak-saturated/recycling one.`,
    );
    let deadlineExpired = false;
    const stalePid = await findPidFn(port, () => { deadlineExpired = true; });
    if (stalePid === null) {
      if (deadlineExpired) {
        const reason = `probe for the PID on :${port} timed out`;
        warn(
          `[sidecar] ${reason} — the supervisor will retry on backoff. Monitor logs if this persists.`,
        );
        onSpawnRefused?.(reason);
      } else {
        const reason = `could not identify the PID on :${port} to replace the stale sidecar`;
        warn(
          `[sidecar] ${reason} — leaving it in place. Restart the sidecar manually to pick up the current build.`,
        );
        onSpawnRefused?.(reason);
      }
      return null;
    }
    await killTree(stalePid, spawnFn);
    if (!(await waitForPortFree(host, port, probeFn))) {
      const reason = `killed stale pid=${stalePid} but :${port} is still bound`;
      warn(`[sidecar] ${reason} — not spawning over it. Restart manually.`);
      onSpawnRefused?.(reason);
      return null;
    }
    log(`[sidecar] replaced stale sidecar (killed pid=${stalePid}); spawning current build.`);
    /* fall through to the normal spawn below */
  }

  if (!autoStart) {
    log('[sidecar] auto-start disabled (user pref or DISABLE_AUTOSTART_SIDECAR=1)');
    return null;
  }

  const isWindows = platform === 'win32';
  const startScript = join(
    repoRoot, 'server', 'tts-sidecar', isWindows ? 'start.ps1' : 'start.sh',
  );
  /* logs/ + .run/ default to repoRoot but honour APP_LOG_DIR / APP_RUN_DIR so
     a versioned-dir install (fs-1) parks them in a shared sibling — otherwise
     tts.pid lands inside the per-release tree that an upgrade swaps out. */
  const logDir = resolveLogDir(repoRoot);
  const runDir = resolveRunDir(repoRoot);

  /* Build the child env via the shared pure function so registry overrides
     for restart-sidecar knobs are injected here too (Task B). The spawn-sidecar
     tests pin the produced env values; sidecar-env.test.ts pins the override-
     injection contract. */
  const env = buildSidecarEnv({ modelKey, repoRoot });

  /* Open the sidecar's log files (tts.log / tts.err.log, the same convention
     start-app.ps1 uses) and hand the child their raw file descriptors as
     stdout/stderr. The child inherits them as its OWN OS handles, so its
     logging survives the Node parent dying — the orphaned-sidecar [Errno 22]
     bug openLogFd documents. Logging is non-fatal: if the files can't be
     opened, fall back to discarding the child's output rather than refusing
     to spawn. */
  let outFd: number | null = null;
  let errFd: number | null = null;
  try {
    outFd = openLogFd(join(logDir, 'tts.log'));
    errFd = openLogFd(join(logDir, 'tts.err.log'));
  } catch (err) {
    warn('[sidecar] log file open failed (output discarded):', err);
    if (outFd !== null) closeSync(outFd);
    outFd = null;
    errFd = null;
  }

  let child: ChildProcess;
  try {
    child = isWindows
      ? spawnFn('powershell.exe',
          ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-File', startScript],
          { env, windowsHide: true, stdio: ['ignore', outFd ?? 'ignore', errFd ?? 'ignore'] })
      : spawnFn('bash', [startScript],
          // detached → new process group so killTree can reap the uvicorn grandchild
          // that `bash start.sh` spawns (a plain SIGTERM to bash would orphan it).
          { env, windowsHide: true, stdio: ['ignore', outFd ?? 'ignore', errFd ?? 'ignore'], detached: true });
  } catch (err) {
    warn('[sidecar] spawn failed:', err);
    onSpawnRefused?.(`spawn failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    /* The child dup'd the fds into its own process during spawn, so close
       the parent's copies — otherwise the Node server keeps the log files
       open (blocking rotation) and leaks a handle per spawn. Closing here is
       safe whether spawn succeeded or threw; the child's handles are
       independent of ours. */
    if (outFd !== null) closeSync(outFd);
    if (errFd !== null) closeSync(errFd);
  }

  const pid = child.pid;
  if (typeof pid !== 'number') {
    warn('[sidecar] spawn returned no pid; child may not have started');
    onSpawnRefused?.('spawn returned no pid; child may not have started');
    return null;
  }

  /* Write PID to .run/tts.pid so scripts/stop-app.ps1's taskkill loop
     finds it. The .run/ dir is the same one start-app.ps1 uses. */
  try {
    mkdirSync(runDir, { recursive: true });
    await writeFile(join(runDir, 'tts.pid'), String(pid), 'utf8');
  } catch (err) {
    warn('[sidecar] pid file write failed (non-fatal):', err);
  }

  log(
    `[sidecar] spawned pid=${pid} (PRELOAD_COQUI=${env.PRELOAD_COQUI}, ` +
      `PRELOAD_QWEN=${env.PRELOAD_QWEN ?? 'sidecar-default'}, ` +
      `PRELOAD_KOKORO=${env.PRELOAD_KOKORO ?? 'sidecar-default'}, modelKey=${modelKey})`,
  );

  /* If the child exits on its own (e.g. start.ps1/start.sh venv check failed),
     surface that as a single warning so the user knows TTS won't be
     available. The launchers are single-shot and always propagate the real exit
     code; Node's supervisor (sidecar-supervisor.ts) handles all transient
     restarts. An exit here means the launcher itself terminated or a real
     sidecar exit (code 42, 43, 0, 1, etc.) — the supervisor owns the restart
     decision. Use a once-guard so an 'error' event followed by a synthetic
     'exit' (or vice-versa) only fires onExit once. */
  let exitNotified = false;
  const notifyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exitNotified) return;
    exitNotified = true;
    onExit?.(code, signal);
  };
  /* An async spawn failure (ENOENT: bash/powershell missing) emits 'error', NOT a
     thrown exception — without this handler it crashes the Node server (the macOS
     boot crash). Swallow, log once, and route to the supervisor as an exit so it
     can apply its backoff/respawn policy. */
  child.once('error', (err) => {
    warn('[sidecar] spawn error — TTS will be unavailable:', err);
    notifyExit(null, null);
  });
  child.once('exit', (code, signal) => {
    warn(`[sidecar] child exited (code=${code}, signal=${signal}) at ${formatTimestamp(new Date())}`);
    /* srv-15 — hand the exit to the supervisor so it can respawn. Plan 43
       moved sidecar ownership to the Node server and start-app.ps1 no longer
       supervises it, so without this a crash / OOM-kill / poison-exit (code
       42) would leave generation permanently stalled. */
    notifyExit(code, signal);
  });

  return {
    pid,
    child,
    kill: () => killTree(pid, spawnFn, true),
  };
}
