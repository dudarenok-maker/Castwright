/* #1030 — single-owner guard for the TTS sidecar (LOCAL_TTS_PORT, default :9000).
 *
 * Plan 43 moved sidecar ownership to the Node server, and the srv-15 supervisor
 * kills + respawns any sidecar on that port it judges "unfit" (stale protocol,
 * prod never-adopt policy, ceiling mismatch, leak-saturated). With ONE server
 * that's correct. With TWO server stacks on DIFFERENT HTTP ports (e.g. `npm
 * start` dev on :8080 + `start:lan` on :8443) the existing EADDRINUSE guard
 * never trips, so both boot and share the one sidecar port — and each sees
 * the OTHER's healthy, in-use sidecar as unfit and replaces it, in an
 * endless kill/respawn loop (the recycle storm: generation stalls because
 * the sidecar is killed out from under an in-flight chapter).
 *
 * Fix (Option B, mirroring `listenWithAutoRebind`'s EADDRINUSE handling in
 * crash-logging.ts): the owning server drops a note (.run/tts.owner.<port>.json)
 * recording its pid + parent pid. A second server that finds a LIVE, FOREIGN
 * owner refuses to boot with an actionable message + exit(1) instead of starting
 * a rival supervisor.
 *
 * `ppid` is the lineage key: `tsx watch` (the dev `npm run dev:server` runner)
 * respawns the server child on every save under the SAME watcher parent — new
 * pid, same ppid. Keying conflict on a DIFFERENT ppid lets a reload recognise
 * itself and take over, while a genuinely separate stack is refused. Without
 * this, every dev save would kill the server.
 *
 * #2632 — port resolution: the sidecar port is now resolved from LOCAL_TTS_PORT
 * env var (default 9000), so multiple worktrees can run sidecars concurrently
 * on different ports. The port is read once at startup and passed through to
 * both spawn-sidecar.ts and sidecar-owner.ts so they coordinate on the same port.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

/** Last invalid LOCAL_TTS_PORT value we logged an error for. Prevents duplicate
    error messages when resolveSidecarPort() is called repeatedly with the same
    bad value (deduping pattern borrowed from srv-21 in user-settings.ts). */
let lastWarnedInvalidPort: string | null = null;

/** Resolve the sidecar port from LOCAL_TTS_PORT env var (default 9000).
    Used to support per-worktree port isolation (#2632).

    IMPORTANT: Invalid values are logged as errors and fall through to 9000.
    This is intentional but loud — a typo in LOCAL_TTS_PORT (e.g. 99999 instead
    of 9999) would silently cause cross-worktree adoption, so we warn and fail
    open to :9000 instead of silent divergence. Errors are deduplicated per
    unique invalid value so 100 calls with "99999" log once, not 100 times. */
export function resolveSidecarPort(): number {
  const raw = process.env.LOCAL_TTS_PORT;
  if (raw) {
    // #2632 N28 — require a plain decimal-integer spelling before coercing.
    // Number() silently ACCEPTS non-integer/non-decimal spellings Node
    // parses fine but the shell launchers (start.ps1/.sh, which take the raw
    // string as --port) do not: "9010.9" floors to 9010, "0x2386" parses as
    // 9094, "1e4" as 10000 — all pass the finite/range gate below with NO
    // log line, unlike "99999". The accepted trade (pass 2, srv-21-style
    // dedup) is that a Node-vs-launcher divergence is safe because it is
    // ANNOUNCED at the moment it is created; a silent coercion breaks that
    // premise. Gating on /^\d+$/ first routes every non-plain-integer
    // spelling through the same loud invalid-value path "99999" already
    // takes, restoring the premise without touching the accepted trade.
    const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) {
      return parsed;
    }
    // Invalid value — log error once per unique value, then fall back to default (N3 dedup)
    if (raw !== lastWarnedInvalidPort) {
      lastWarnedInvalidPort = raw;
      console.error(
        `[sidecar-owner] Invalid LOCAL_TTS_PORT="${raw}" (must be 1-65535). Falling back to default 9000. ` +
        `Check for typos (e.g., 99999 instead of 9999) and update server/.env.`,
      );
    }
  }
  return 9000;
}

/** The sidecar port the supervisor manages — resolved from LOCAL_TTS_PORT env var
    (default 9000). Recorded in the note for diagnostics; the guard keys on
    pid/ppid AND port (#2632) — a different port is treated as an independent
    sidecar, not a conflict. */
function sidecarPort(): number {
  return resolveSidecarPort();
}

export interface SidecarOwnerNote {
  /** PID of the server process that owns (supervises) the sidecar. */
  pid: number;
  /** Parent PID — the lineage key that survives a `tsx watch` reload. -1 when a
      legacy/partial note omitted it (then only the pid match suppresses a
      self-conflict). */
  ppid: number;
  /** The sidecar port this owner manages (from LOCAL_TTS_PORT env var, default 9000). */
  port: number;
  /** ISO timestamp ownership was claimed (informational/diagnostic). */
  startedAt: string;
  /** The owner process's raw start identity (`getProcessStartId`), recorded at
      claim (#5531). Unlike `startedAt` it is not wall-clock-derived, so a clock
      step cannot move it. Absent on notes written by older versions. */
  procStart?: string;
}

export function sidecarOwnerPath(runDir: string, port: number): string {
  return join(runDir, `tts.owner.${port}.json`);
}

/** Legacy fixed-name path (pre-#2641): `.run/tts.owner.json`. Used for
    cross-version conflict detection — when upgrading from an old version to
    a port-keyed one, the legacy note must not be missed. Exported for testing. */
export function legacySidecarOwnerPath(runDir: string): string {
  return join(runDir, 'tts.owner.json');
}

/** Read + parse the owner note, or null when absent / unreadable / malformed.
    A note without a valid positive pid is treated as absent. */
export function readSidecarOwner(runDir: string, port: number): SidecarOwnerNote | null {
  let raw: string;
  try {
    raw = readFileSync(sidecarOwnerPath(runDir, port), 'utf8');
  } catch {
    return null; // absent
  }
  try {
    const p = JSON.parse(raw) as Partial<SidecarOwnerNote>;
    if (typeof p.pid !== 'number' || !Number.isInteger(p.pid) || p.pid <= 0) return null;
    return {
      pid: p.pid,
      ppid: typeof p.ppid === 'number' ? p.ppid : -1,
      port: typeof p.port === 'number' ? p.port : port,
      startedAt: typeof p.startedAt === 'string' ? p.startedAt : '',
      ...(typeof p.procStart === 'string' && p.procStart ? { procStart: p.procStart } : {}),
    };
  } catch {
    return null; // corrupt JSON
  }
}

/** Read the legacy fixed-name owner note (pre-#2641), or null when absent /
    unreadable / malformed. Used for cross-version conflict detection. */
function readLegacySidecarOwner(runDir: string): SidecarOwnerNote | null {
  let raw: string;
  try {
    raw = readFileSync(legacySidecarOwnerPath(runDir), 'utf8');
  } catch {
    return null; // absent
  }
  try {
    const p = JSON.parse(raw) as Partial<SidecarOwnerNote>;
    if (typeof p.pid !== 'number' || !Number.isInteger(p.pid) || p.pid <= 0) return null;
    return {
      pid: p.pid,
      ppid: typeof p.ppid === 'number' ? p.ppid : -1,
      port: typeof p.port === 'number' ? p.port : 9000,
      startedAt: typeof p.startedAt === 'string' ? p.startedAt : '',
      ...(typeof p.procStart === 'string' && p.procStart ? { procStart: p.procStart } : {}),
    };
  } catch {
    return null; // corrupt JSON
  }
}

/** True if `pid` names a live process. Uses signal 0 (no signal delivered, just
    an existence + permission probe). ESRCH ⇒ dead; EPERM ⇒ alive but owned by
    another user (treat as alive, so we err toward refusing rather than stomping
    an unknown live process). */
export function isProcessAlive(pid: number, killFn: typeof process.kill = process.kill): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Hard bound on the FIRST start-time lookup attempt, so it can never hang
    start-up. The default lookups (`getProcessStartIdWithRetry` /
    `getProcessStartMsWithRetry`) retry once, only after a null, within
    `START_LOOKUP_RETRY_TIMEOUT_MS`, so a refusing boot spends at most about
    20 s per lookup. */
const START_TIME_TIMEOUT_MS = 5000;

/** Budget of the single retry taken when the first start-time lookup answered
    null (#5908): a cold PowerShell on a loaded box can exceed the first bound. */
export const START_LOOKUP_RETRY_TIMEOUT_MS = 15_000;

/** How far after the note's `startedAt` a pid's holder must have started
    before a note WITHOUT `procStart` (written by an older version) is treated
    as stale. Covers the 1 s granularity of `ps -o lstart` / `/proc` only: it
    does NOT absorb a wall-clock step. A forward step between the owner's start
    and a later check can read a live owner as reused, which is why a note
    records a clock-step-proof `procStart` and only legacy notes use this rule.
    A reuse inside the margin is refused (fail closed). */
export const START_TIME_MARGIN_MS = 2000;

/** Clock ticks per second assumed for `/proc/<pid>/stat` when `getconf
    CLK_TCK` is unavailable (the value on every mainstream Linux). */
const DEFAULT_CLK_TCK = 100;

/** Offset between the Windows FILETIME epoch (1601) and the Unix epoch, in ms. */
const FILETIME_UNIX_OFFSET_MS = 11644473600000;

const runCapture = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = START_TIME_TIMEOUT_MS,
): string =>
  execFileSync(file, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env,
  });

/** The holder's RAW start identity, as the platform reports it (throws when it
    can't): Linux `/proc/<pid>/stat` field 22 (boot-relative ticks); Windows the
    CIM `Win32_Process.CreationDate` as a FILETIME (CIM answers for processes of
    other accounts, where `Get-Process` is access-denied); macOS the `ps -o
    lstart=` string under `LC_ALL=C` and `TZ=UTC` (BSD ps formats it with the
    locale and in the reader's time zone: `Date.parse` cannot read e.g. German
    or French, and a zone change between a claim and a check would make one
    process read as two identities). */
export function readRawStart(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: typeof runCapture = runCapture,
  readFile: (path: string, enc: 'utf8') => string = readFileSync,
): string {
  if (platform === 'linux') {
    const stat = readFile(`/proc/${pid}/stat`, 'utf8');
    // `comm` (field 2) may hold spaces and parens, so split after the LAST ')':
    // the remainder begins at field 3, which puts field 22 (starttime) at index 19.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  }
  if (platform === 'win32') {
    const powershell = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    // No such process -> null -> the method call throws -> non-zero exit.
    return run(powershell, [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop).CreationDate.ToFileTimeUtc()`,
    ]).trim();
  }
  // macOS / BSD: `lstart` has one-second resolution; UTC pins its zone.
  return run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    ...process.env,
    LC_ALL: 'C',
    TZ: 'UTC',
  }).trim();
}

/** Epoch ms of the raw start identity `raw`, or NaN when it can't be told. */
export function rawStartToMs(raw: string, platform: NodeJS.Platform = process.platform): number {
  if (platform === 'linux') {
    let clk = DEFAULT_CLK_TCK;
    try {
      const got = Number(runCapture('getconf', ['CLK_TCK']).trim());
      if (got > 0) clk = got;
    } catch {
      /* keep the default */
    }
    const btime = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
    return (btime + Number(raw) / clk) * 1000;
  }
  if (platform === 'win32') return Number(raw) / 10_000 - FILETIME_UNIX_OFFSET_MS;
  return Date.parse(`${raw} UTC`); // read under TZ=UTC (see readRawStart)
}

/** The raw, clock-step-proof start identity of the process now holding `pid`
    (see `readRawStart`), or null when it can't be told (no such process,
    access denied, lookup failed or timed out). Two reads of the same process
    compare equal; a reused pid reads differently. Synchronous because the
    ownership check runs synchronously at boot. */
export function getProcessStartId(
  pid: number,
  readRaw?: (pid: number) => string,
  timeoutMs: number = START_TIME_TIMEOUT_MS,
  run: typeof runCapture = runCapture,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    const raw = readRaw
      ? readRaw(pid)
      : readRawStart(pid, platform, (file, args, env) => run(file, args, env, timeoutMs));
    return typeof raw === 'string' && raw !== '' ? raw : null;
  } catch {
    return null;
  }
}

/** When the process now holding `pid` started (epoch ms; wall-clock-derived on
    Linux), or null when it can't be told. `timeoutMs` bounds the PowerShell /
    `ps` spawn (a test on a loaded runner widens it; production keeps the
    default). Linux reads /proc, and its `getconf` spawn in `rawStartToMs` keeps
    the fixed bound and falls back to CLK_TCK=100 rather than answering null. */
export function getProcessStartMs(
  pid: number,
  timeoutMs: number = START_TIME_TIMEOUT_MS,
  run: typeof runCapture = runCapture,
  platform: NodeJS.Platform = process.platform,
): number | null {
  try {
    const ms = rawStartToMs(
      readRawStart(pid, platform, (file, args, env) => run(file, args, env, timeoutMs)),
      platform,
    );
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/** `getProcessStartId` with ONE retry on a longer budget (#5908, owner
    decision: retry once, only on the slow path). Retries on `null` alone,
    because the underlying lookup cannot tell a timeout from any other failure;
    that is safe since callers reach it only for a pid already known alive.
    Costs nothing when the first lookup answers; a second null stays null, so
    the caller still fails closed. */
export function getProcessStartIdWithRetry(
  pid: number,
  read: typeof getProcessStartId = getProcessStartId,
): string | null {
  return read(pid) ?? read(pid, undefined, START_LOOKUP_RETRY_TIMEOUT_MS);
}

/** `getProcessStartMs` with ONE retry on a longer budget; same contract as
    `getProcessStartIdWithRetry` (#5908). */
export function getProcessStartMsWithRetry(
  pid: number,
  read: typeof getProcessStartMs = getProcessStartMs,
): number | null {
  return read(pid) ?? read(pid, START_LOOKUP_RETRY_TIMEOUT_MS);
}

/** True only when the live holder of `pid` PROVABLY is not the process that
    wrote the note (#5531): the OS has since handed the pid to a new process.
    Never looks at an executable name.
    - A note with `procStart`: the holder's raw start identity must DIFFER. An
      unreadable identity (after the default lookup's single longer retry)
      leaves the pid standing as the owner.
    - A legacy note (no `procStart`): the holder must have started more than
      `START_TIME_MARGIN_MS` after the note's `startedAt`. A genuine owner
      always started before it wrote its note.
    Every doubt (unparseable `startedAt`, unknown start, a throwing lookup)
    leaves the pid standing as the owner. */
function isReusedPid(
  note: SidecarOwnerNote,
  startTimeFn: (pid: number) => number | null,
  startIdFn: (pid: number) => string | null,
): boolean {
  try {
    if (note.procStart) {
      const id = startIdFn(note.pid);
      return id !== null && id !== note.procStart;
    }
    const noted = Date.parse(note.startedAt);
    if (!Number.isFinite(noted)) return false;
    const started = startTimeFn(note.pid);
    return started !== null && Number.isFinite(started) && started > noted + START_TIME_MARGIN_MS;
  } catch {
    return false;
  }
}

/** True if some process is currently accepting connections on `port` on this
    host. Used ONLY to gate safe reaping of a stale owner note (#2792): a dead
    recorded server pid does NOT prove the port is free, because the sidecar
    subprocess that server spawned may have survived as an orphan still bound
    there.

    Connects rather than binds: a bind probe only tests availability of the
    exact address it binds to, so a probe bound to `127.0.0.1` fails to
    detect a listener on `0.0.0.0` (wildcard) or another specific interface —
    measured, not assumed, and reachable via this app's own config
    (`LOCAL_TTS_HOST`, `start.ps1`/`start.sh`). A connection attempt to
    `127.0.0.1`, by contrast, succeeds against a listener bound to EITHER
    `127.0.0.1` or `0.0.0.0` (wildcard binds accept loopback connections
    too), which covers every host shape this app's sidecar actually uses.

    Fails CLOSED on ambiguity, mirroring `isProcessAlive`'s EPERM-as-alive
    convention ("err toward refusing rather than stomping" the only record
    of a possible orphan): only `ECONNREFUSED` — the one error that
    unambiguously means nothing is listening there — resolves `false`. A
    timeout, `EHOSTUNREACH`, or any other outcome resolves `true` (treat as
    listening, leave the note alone) rather than risking a wrong delete. */
export function isPortListening(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(true)); // ambiguous -- fail closed
    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish(err.code !== 'ECONNREFUSED'); // only a refusal proves nothing is listening
    });
    socket.setTimeout(1000);
  });
}

/** Reap OTHER ports' stale owner notes, safely (#2792). A note is deleted
    only when BOTH: its recorded pid is no longer alive, AND nothing is
    actually listening on the port it names. The second check is what makes
    this safe where the earlier write-side pruning attempt (reverted in
    #2754) was not — a dead server pid alone does not mean the port is free,
    since the orphaned sidecar it spawned may still be bound there, and that
    note is the only record of it. Never touches the note for `currentPort`.

    Re-reads and compares the note immediately before deleting it (mirroring
    `releaseSidecarOwnership`'s "delete iff we still own it" idiom): the port
    probe above is the one genuinely slow, awaited step in this function, and
    a legitimate server can claim that exact port during that window. Without
    the re-check, this function would delete that FRESH, live claim's note —
    the same class of harm #2792 exists to prevent, just arriving through a
    race instead of a bad liveness signal.

    Best-effort: any I/O error on a given note is swallowed and that note is
    left alone rather than risking a wrong delete. */
export async function pruneStaleNotesSafely(
  runDir: string,
  currentPort: number,
  aliveFn: (pid: number) => boolean = isProcessAlive,
  portListeningFn: (port: number) => Promise<boolean> = isPortListening,
): Promise<void> {
  let entries: string[];
  try {
    entries = readdirSync(runDir);
  } catch {
    return; // runDir doesn't exist yet — nothing to prune
  }
  const noteFiles = entries.filter((name) => /^tts\.owner\.\d+\.json$/.test(name));
  for (const fileName of noteFiles) {
    const match = fileName.match(/^tts\.owner\.(\d+)\.json$/);
    if (!match) continue;
    const port = Number(match[1]);
    if (port === currentPort) continue; // about to be/just been overwritten — not this function's job

    const owner = readSidecarOwner(runDir, port);
    if (!owner) continue; // already gone or unreadable
    if (aliveFn(owner.pid)) continue; // recorded server still alive — not stale

    try {
      if (await portListeningFn(port)) continue; // an orphan is still bound there — this note is its only record

      // Re-check immediately before deleting: a legitimate new claim could have
      // overwritten this note during the async port probe above (TOCTOU).
      const stillSameOwner = readSidecarOwner(runDir, port);
      if (
        !stillSameOwner ||
        stillSameOwner.pid !== owner.pid ||
        stillSameOwner.startedAt !== owner.startedAt
      ) {
        continue; // the note changed under us — a fresh claim landed, leave it alone
      }
      unlinkSync(sidecarOwnerPath(runDir, port));
    } catch {
      /* already gone, inaccessible, or the port probe failed — leave the note, best-effort only */
    }
  }
}

export interface ClaimOpts {
  runDir: string;
  pid?: number;
  ppid?: number;
  port?: number;
  nowIso?: () => string;
  aliveFn?: (pid: number) => boolean;
  startTimeFn?: (pid: number) => number | null;
  startIdFn?: (pid: number) => string | null;
  /** This server's own start identity, already read by the caller. Passed in so
      the slow lookup happens before the conflict check, not between it and the
      note write. Omitted: the claim reads it itself. */
  procStart?: string | null;
  portListeningFn?: (port: number) => Promise<boolean>;
}

/** The calling server's own start identity. Only its own pid is worth a real
    lookup by default (a foreign pid passed in a test would just cost one). */
function readOwnStartId(pid: number, startIdFn?: (pid: number) => string | null): string | null {
  try {
    if (startIdFn) return startIdFn(pid);
    return pid === process.pid ? getProcessStartIdWithRetry(pid) : null;
  } catch {
    return null; // no identity: the note is written without procStart
  }
}

/** Write the owner note, claiming sidecar ownership for this server. Creates
    `runDir` if needed. Port defaults to the resolved sidecar port.

    Also cleans up the legacy note (.run/tts.owner.json) if its recorded port
    matches the port being claimed AND the legacy note's pid is safe to delete
    (#2754 N3b). This fixes the PID-recycle defect: if an old server crashed
    with the legacy note still present, and the OS later recycled its PID, the
    legacy note's stale PID check would block the new owner.

    The legacy note is deleted ONLY if one of these is true:
    - Its pid is our own pid
    - Its ppid matches our lineage (same parent, e.g. tsx watch reload)
    - Its pid is no longer alive, or now belongs to a process that started after the note (#5531)

    This check is independent (not derived from findConflictingOwner's side effects),
    ensuring we never delete a live, foreign legacy owner's only record.
    Also writes the port-keyed note FIRST, then deletes the legacy note, to avoid
    losing our ownership record if a crash occurs between the two operations.

    Also fires (fire-and-forget) pruneStaleNotesSafely for OTHER ports' notes
    (#2792) — a best-effort background reap, gated by both dead-pid AND
    nothing-listening, so it never destroys an orphan's only record. This is
    genuinely fire-and-forget: any error is swallowed, and callers do not
    wait on it, since claimSidecarOwnership's own contract (write the note,
    decide the fast synchronous return) must not depend on network I/O. */
export function claimSidecarOwnership(opts: ClaimOpts): void {
  const {
    runDir,
    pid = process.pid,
    ppid = process.ppid,
    port = sidecarPort(),
    nowIso = () => new Date().toISOString(),
    aliveFn = isProcessAlive,
    startTimeFn = getProcessStartMsWithRetry,
    // Judges a legacy note's pid holder, as findConflictingOwner does.
    startIdFn = getProcessStartIdWithRetry,
    portListeningFn = isPortListening,
  } = opts;
  mkdirSync(runDir, { recursive: true });

  // Write the port-keyed note FIRST, before any cleanup of the legacy note.
  // This ensures we always have a record of ownership, even if cleanup fails or
  // a crash occurs during this function.
  const procStart = opts.procStart !== undefined ? opts.procStart : readOwnStartId(pid, opts.startIdFn);
  const note: SidecarOwnerNote = {
    pid,
    ppid,
    port,
    startedAt: nowIso(),
    ...(procStart ? { procStart } : {}),
  };
  writeFileSync(sidecarOwnerPath(runDir, port), JSON.stringify(note), 'utf8');

  // #2754 N3b: Clean up the legacy note if its port matches AND it's safe to delete.
  // The legacy note is now superseded by the port-keyed note we just wrote.
  const legacyOwner = readLegacySidecarOwner(runDir);
  if (legacyOwner && legacyOwner.port === port) {
    // Independent safety check: only delete if the legacy note's pid is ours, same lineage, dead, or reused.
    // This ensures we never delete a live foreign owner's only record, even if findConflictingOwner
    // didn't perform its full check (e.g., due to early exits on self/lineage paths).
    const isSafeToDelete =
      legacyOwner.pid === pid ||
      (legacyOwner.ppid > 0 && legacyOwner.ppid === ppid) ||
      !aliveFn(legacyOwner.pid) ||
      isReusedPid(legacyOwner, startTimeFn, startIdFn);

    if (isSafeToDelete) {
      try {
        unlinkSync(legacySidecarOwnerPath(runDir));
      } catch {
        /* already gone or inaccessible — best-effort cleanup */
      }
    }
  }

  // #2792 — best-effort background reap of OTHER ports' stale notes. Never
  // awaited: a claim must not block on a network probe, and a rejection here
  // must never surface as an unhandled rejection.
  void pruneStaleNotesSafely(runDir, port, aliveFn, portListeningFn).catch(() => {});
}

/** Delete the owner note iff WE still own it (pid matches). A no-op when the
    note is absent or has been taken over by another lineage — safe to call
    unconditionally on shutdown. */
export function releaseSidecarOwnership(
  runDir: string,
  pid: number = process.pid,
  port: number = sidecarPort(),
): void {
  const owner = readSidecarOwner(runDir, port);
  if (owner && owner.pid === pid) {
    try {
      unlinkSync(sidecarOwnerPath(runDir, port));
    } catch {
      /* already gone */
    }
  }
}

export interface ConflictCheckOpts {
  runDir: string;
  pid?: number;
  ppid?: number;
  port?: number;
  aliveFn?: (pid: number) => boolean;
  startTimeFn?: (pid: number) => number | null;
  startIdFn?: (pid: number) => string | null;
}

/** A LIVE, FOREIGN owner, or null. Not a conflict when: there is no note; the
    note is our own pid; the note shares our lineage (a `tsx watch` reload — same
    ppid, new pid); or the note is stale: its pid is dead, or now belongs to a
    process that started after the note was written (#5531).

    Checks both the port-keyed note and the legacy fixed-name note (pre-#2641)
    to detect conflicts across version upgrades. A legacy note is only a conflict
    if its recorded port matches the current port. */
export function findConflictingOwner(opts: ConflictCheckOpts): SidecarOwnerNote | null {
  const {
    runDir,
    pid = process.pid,
    ppid = process.ppid,
    port = sidecarPort(),
    aliveFn = isProcessAlive,
    startTimeFn = getProcessStartMsWithRetry,
    startIdFn = getProcessStartIdWithRetry,
  } = opts;
  const isLiveOwner = (note: SidecarOwnerNote) =>
    aliveFn(note.pid) && !isReusedPid(note, startTimeFn, startIdFn);

  // Check the port-keyed note (current version)
  const owner = readSidecarOwner(runDir, port);
  if (owner) {
    if (owner.pid === pid) return null; // our own note
    if (owner.ppid > 0 && owner.ppid === ppid) return null; // same stack reloading (tsx watch)
    if (isLiveOwner(owner)) return owner;
  }

  // Check the legacy fixed-name note (pre-#2641 versions) for cross-version conflict detection.
  // A legacy note is only a conflict if (a) its port field matches our port, and (b) it names
  // a live process. This handles the upgrade scenario: old server running on port 9000 with
  // legacy .run/tts.owner.json, new server starting on port 9000 with port-keyed filename.
  const legacyOwner = readLegacySidecarOwner(runDir);
  if (legacyOwner && legacyOwner.port === port) {
    if (legacyOwner.pid === pid) return null; // our own legacy note
    if (legacyOwner.ppid > 0 && legacyOwner.ppid === ppid) return null; // same stack reloading
    if (isLiveOwner(legacyOwner)) return legacyOwner;
  }

  return null;
}

export interface EnforceOwnerOpts {
  runDir: string;
  pid?: number;
  ppid?: number;
  port?: number;
  aliveFn?: (pid: number) => boolean;
  startTimeFn?: (pid: number) => number | null;
  startIdFn?: (pid: number) => string | null;
  portListeningFn?: (port: number) => Promise<boolean>;
  log?: (msg: string) => void;
  exit?: (code: number) => void;
  nowIso?: () => string;
}

/** Enforce single-ownership of the sidecar. If another LIVE, FOREIGN
    server already owns it, log an actionable FATAL line and exit(1) (mirroring
    `listenWithAutoRebind`'s EADDRINUSE behaviour) — returning false WITHOUT
    clobbering the incumbent's note. Otherwise claim ownership for this server
    and return true. `log`/`exit` default to console.error / process.exit and
    are injectable for tests. */
export function enforceSingleSidecarOwner(opts: EnforceOwnerOpts): boolean {
  const {
    runDir,
    pid = process.pid,
    ppid = process.ppid,
    port = sidecarPort(),
    aliveFn,
    startTimeFn,
    startIdFn,
    portListeningFn,
    log = (m) => console.error(m),
    exit = (c) => process.exit(c),
    nowIso,
  } = opts;
  // Read our own identity BEFORE the check: the lookup is slow (a PowerShell spawn
  // on Windows; a null read is retried once, so up to ~20 s on a slow box), and a
  // rival claiming inside a check-to-write window would be overwritten.
  const procStart = readOwnStartId(pid, startIdFn);
  const conflict = findConflictingOwner({ runDir, pid, ppid, port, aliveFn, startTimeFn, startIdFn });
  if (conflict) {
    // #2754 N3a: Determine which file the conflict came from (port-keyed vs legacy)
    // so the FATAL message names the correct file for deletion.
    const portKeyedOwner = readSidecarOwner(runDir, port);
    const conflictPath = portKeyedOwner && portKeyedOwner.pid === conflict.pid
      ? sidecarOwnerPath(runDir, port)
      : legacySidecarOwnerPath(runDir);

    log(
      `[server] FATAL: another Castwright server (pid ${conflict.pid}) already owns the TTS ` +
        `sidecar on :${conflict.port}. Two servers managing one sidecar fight over it ` +
        `(recycle storm — generation stalls). Stop the other instance first, then restart. ` +
        `If you are certain no other server is running, delete ${conflictPath} and retry.`,
    );
    exit(1);
    return false; // reached only in tests where `exit` does not terminate
  }
  claimSidecarOwnership({
    runDir,
    pid,
    ppid,
    port,
    nowIso,
    aliveFn,
    startTimeFn,
    startIdFn,
    procStart,
    portListeningFn,
  });
  return true;
}
