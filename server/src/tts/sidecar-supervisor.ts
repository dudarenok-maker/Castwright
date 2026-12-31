/* srv-15 — sidecar respawn supervision.
 *
 * Plan 43 moved TTS-sidecar ownership from start-app.ps1 to the Node server,
 * but the server only LOGGED the child's exit — it never respawned it. So any
 * sidecar death (crash, OS OOM-kill — see the 2026-05-30 host-RAM incident —
 * or the Python CUDA-poison self-exit with code 42) left generation permanently
 * stalled with no recovery. This supervisor owns the sidecar handle and
 * respawns a fresh process on unexpected exit, with backoff and a crash-loop
 * cap, while staying out of the way during intentional shutdown.
 *
 * The supervisor is the SOLE wirer of `spawnSidecar`'s `onExit` callback: each
 * (re)spawn registers a fresh exit handler, so supervision continues across
 * respawns. `buildOpts` is async + re-evaluated per respawn so a settings
 * change (eager-load prefs, model key) is picked up by the next process. */
import type { SidecarHandle, SidecarHealthProbe, SpawnSidecarOpts } from './spawn-sidecar.js';
import {
  spawnSidecar,
  probeListening,
  probeSidecarHealth,
  adoptCommittedCeilingMb,
  rearmSidecarParent,
} from './spawn-sidecar.js';
import { resolveSidecarPort } from './sidecar-owner.js';
import {
  readRestartBreadcrumb,
  RAM_LIMIT_REASON,
  RAM_LIMIT_ADVICE,
  type RestartBreadcrumbDevice,
} from './restart-breadcrumb.js';

/** One code-43 streak trip, as handed to onTrip/tripEvent(). `devices` is the
    sidecar's own pre-crash device enumeration (see restart-breadcrumb.ts) —
    carried through unchanged so a downstream auto-revert can pick a
    different card without needing to ask the (now-dead) sidecar itself. */
export interface RestartTrip {
  card: unknown;
  residentEngines: string[];
  devices?: RestartBreadcrumbDevice[];
  /** Set when the last exit of the streak was the hard RAM limit (#6775). */
  ramLimit?: boolean;
}

async function defaultRecycleSidecar(host: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/recycle`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
const DEFAULT_DRAIN_WAIT_MS = 185_000;

/* Child-lifetime threshold, nothing more: the crash-loop cap counts only a
   child that died faster than this. One that lived longer is a fresh incident
   and resets the counter — a sidecar that runs fine for an hour and then dies
   once still gets respawned even if an earlier boot had flaked. The refusal
   path never consults this value: a slow spawn attempt is attempt latency,
   not child lifetime, and must not masquerade as a long-lived child
   (#2106 step 2). */
const QUICK_DEATH_MS = 30_000;
const DEFAULT_BACKOFFS_MS = [2_000, 5_000, 15_000];
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
/* A code-43-SPECIFIC streak, independent of `consecutiveFailures` above: that
   counter resets whenever a child lives past QUICK_DEATH_MS, so a structurally
   -too-small device assignment that loads fine for 35s and then dies every
   time would never trip the give-up branch (it keeps resetting). This counter
   tracks code-43 self-exits ONLY, on a pure time-window basis, regardless of
   how long each child lived (§W2.5).

   Intentionally metric-agnostic: it counts every code-43 exit — a per-card
   VRAM/floor breach (Wave 2 §W2.2), a host-RAM ceiling breach, or a manual
   or chapter-boundary POST /recycle — except the one the generation route
   asks for between two batches (#6728, see setPlannedRecycle): that is at most
   one per chapter, and counting it let healthy renders reach the trip. So a
   cluster of 3 otherwise-healthy counted recycles in the 10-minute window
   trips the same hold-down as a genuinely undersized device pin. This is
   deliberate (see the plan's Task 9 on-box checklist, which exercises the
   non-card-specific trigger explicitly) and low-risk (3 such recycles in 10
   minutes is itself abnormal) — not a bug if a recycle-storm trips this. */
const RESTART43_STREAK_WINDOW_MS = 600_000; // 10 min
const RESTART43_STREAK_TRIP_COUNT = 3;
/* How often to poll an ADOPTED (already-listening, not-owned) sidecar for
   disappearance. Short enough that a self-recycle is detected and a fresh
   owned child respawned inside the generation path's ride-out window, but not
   so chatty that it spams the port during a normal multi-minute drain. */
const DEFAULT_ADOPTED_POLL_MS = 1_500;
/* How often to /health-poll an adopted sidecar for FITNESS (recycle_pending /
   committed over the adopt ceiling), on top of the cheap TCP disappearance
   probe. Slower cadence — a leak builds over minutes, and /health is heavier
   than a TCP connect. The 2026-06-02 incident left a fresh server bolted onto a
   leak-saturated adopted orphan with no replacement because the watchdog only
   watched for EXIT; this catches the alive-but-unfit case. */
const DEFAULT_ADOPTED_HEALTH_POLL_MS = 20_000;

export interface SidecarSupervisorOpts {
  /** Builds the base spawn opts for each (re)spawn. Async so it can re-read
      user settings each time. Any `onExit` it returns is overwritten — the
      supervisor owns that callback. */
  buildOpts: () => Promise<Omit<SpawnSidecarOpts, 'onExit'>>;
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  /* Test seams. */
  spawnFn?: (opts: SpawnSidecarOpts) => Promise<SidecarHandle | null>;
  delayFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  backoffsMs?: number[];
  maxConsecutiveFailures?: number;
  /* Probe whether something still holds the adopted sidecar's port. */
  probeFn?: (host: string, port: number) => Promise<boolean>;
  /* /health probe used by the adopted-sidecar FITNESS watchdog. */
  healthProbeFn?: (host: string, port: number) => Promise<SidecarHealthProbe>;
  /* Poll interval for the adopted-sidecar disappearance watchdog. */
  adoptedPollMs?: number;
  /* Poll interval for the adopted-sidecar fitness (/health) watchdog. */
  adoptedHealthPollMs?: number;
  /** Graceful drain: POST /recycle so the sidecar drains in-flight synth and
      self-exits, instead of a hard kill. Resolves true on a 2xx, false otherwise. */
  recycleSidecarFn?: (host: string, port: number) => Promise<boolean>;
  /** Max ms to wait for the port to free after a graceful recycle before
      falling through to the hard-kill replace. Default 185_000 (180s drain + margin). */
  drainWaitMs?: number;
  /** Max ms withSidecarHeld() waits for the killed child's exit event after
      kill() resolves, before rolling the hold back. Default 30_000. */
  heldExitWaitMs?: number;
  /** Fired synchronously, exactly once per trip, the instant a code-43 streak
      trips (restart43Trip transitions from null to set) — i.e. right where
      `tripEvent()` would first start returning non-null. Task 16/16.5's
      auto-revert route (server/src/gpu/auto-revert.ts) is the real caller:
      it decides whether the trip is card-specific (revert the offending
      pin + resetAndRespawn()) or not (leave TTS held down, distinct
      "unrevertable" toast). Not awaited — the caller fires-and-forgets its
      own async work; this callback itself must not throw. */
  onTrip?: (trip: RestartTrip) => void;
}

/** A `withSidecarHeld` refusal (thrown before `fn` runs and before anything
    moved), and `resetAndRespawn` while a hold or fence is in force. Every
    message is a fixed, path-free sentence safe to show a LAN client. */
export class SidecarHoldRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SidecarHoldRefusedError';
  }
}

/** #433 — why the engine is parked while its runtime is missing. The reason
    doubles as the refusal message, so it is fixed and path-free. */
export const PARKED_RUNTIME_MISSING = 'The voice engine runtime is not installed yet.';

export interface SidecarSupervisor {
  /** Spawn the initial sidecar and begin supervising. */
  start: () => Promise<void>;
  /** Stop supervising and reap the current child. After this, an exit never
      triggers a respawn (so it's safe to call during server shutdown). */
  stop: () => Promise<void>;
  /** The current live handle, or null before first spawn / between respawns /
      when no spawn was needed (autoStart off, reuse). */
  current: () => SidecarHandle | null;
  /** True while a respawn or drain-wait is in progress (i.e. no sidecar is
      currently ready to accept requests). False once the initial spawn
      completes successfully — whether via an owned child or a healthy adopt.
      Use this to gate the queue dispatcher; do NOT use `current() == null`
      which is permanently true for adopted sidecars. */
  recycling: () => boolean;
  /** Non-null once 3+ code-43 self-exits happened within RESTART43_STREAK_
      WINDOW_MS — the assignment looks structurally too small. The supervisor
      stops respawning once this trips (TTS held down); Plan 2's auto-revert
      route (Task 16) reads this to rewrite the offending knob, then calls
      resetAndRespawn() to actually bring TTS back. */
  tripEvent: () => RestartTrip | null;
  /** True once consecutiveFailures has exceeded maxConsecutiveFailures and the
      supervisor gave up respawning (the plain, non-code-43 give-up path).
      Computed live from consecutiveFailures — clears the instant
      resetAndRespawn() zeroes it, with no separate flag to forget to clear. */
  exhaustedEvent: () => boolean;
  /** The way back from EITHER give-up state (a code-43 trip or plain
      consecutive-failure exhaustion) — resets whichever streak/counter is
      set and spawns a fresh child. While a hold or fence (withSidecarHeld) is
      in force it REJECTS with SidecarHoldRefusedError instead — nothing is
      reset or spawned, so a caller can tell the click did nothing. Has no internal guard against concurrent
      calls: safety for that comes from every CALLER re-checking
      exhaustedEvent()/tripEvent() synchronously, with no intervening await,
      immediately before calling (see the /restart route in
      sidecar-health.ts). Safe to call when nothing is tripped/exhausted —
      resets an empty streak and respawns as normal (when not held). */
  resetAndRespawn: () => Promise<void>;
  /** #6728 — one-shot: true keeps the NEXT child exit, if it is code 43, off the
      code-43 streak. Set before POSTing /recycle; false withdraws it when the
      POST was not accepted. Any child exit or new spawn/adopt clears it. */
  setPlannedRecycle: (expected: boolean) => void;
  /** #433 — park the engine because its runtime is missing or being worked on.
      While parked nothing spawns and nothing counts as a failure,
      withSidecarHeld and resetAndRespawn reject with `reason`, and recycling()
      reads true so the queue waits. It does not kill a running child: call it
      before the first start, or from inside a hold. */
  park: (reason: string) => void;
  /** #433 — leave the parked state and start through resetAndRespawn(), which
      also clears a give-up state. With auto-start off nothing is started. */
  unparkAndStart: () => Promise<void>;
  /** The reason the engine is parked, or null. */
  parked: () => string | null;
  /** #2192 / #3039 — run `fn` with the sidecar held DOWN for a maintenance
      window (a pip install into the live venv cannot replace a DLL the
      sidecar has memory-mapped — WinError 5). Kills the current child with
      auto-respawn suppressed, waits for its actual exit, holds the queue
      (`recycling()` reads true throughout), runs `fn`, then ALWAYS brings the
      sidecar back. Deliberately NOT `stop()`+`start()`: those own the
      supervisor's permanent shutdown state, and a caller that failed between
      them would leave the sidecar unrecoverable. The hold is a separate,
      call-scoped flag, released synchronously in this call's own `finally`
      BEFORE the respawn is attempted — so no outcome of `fn`, and no outcome
      of the respawn, can leave it set. `fn`'s value/rejection passes through
      unchanged; a failed respawn is logged and left to the supervisor's
      normal recovery, never surfaced as `fn`'s failure.
      Throws (before touching anything) when the sidecar is not ours to stop:
      an adopted process (`onAdopt` watching), a code-43 hold-down, plain
      exhaustion, a respawn already in flight, supervision stopped, or a hold
      already in progress. When no child exists and none is wanted (autoStart
      off) it runs `fn` under the queue hold and respawns per settings after.
      In a give-up state (code-43 trip / exhaustion) the port is probed first:
      a live answer always refuses. With nothing on the port it refuses, unless
      `fenceIfDown` is set — then `fn` runs as a FENCE: nothing is killed,
      `held` blocks every spawn path (`spawnOnce` silently, `resetAndRespawn`
      by rejecting) for the whole of `fn`, and on release the
      give-up state is left exactly as found (no respawn). */
  withSidecarHeld: <T>(fn: () => Promise<T>, opts?: { fenceIfDown?: boolean }) => Promise<T>;
}

const DEFAULT_HELD_EXIT_WAIT_MS = 30_000;

/** Resolve true once `p` settles, false if `ms` elapses first. A real timer,
    not the injectable delayFn: the test seam's instant delay would turn this
    safety net into a guaranteed timeout. */
function settledWithin(p: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    /* unref'd: a pending exit-wait must never be the reason the process
       refuses to exit at shutdown (#3043 M1). */
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    void p.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/* Module-level registry so the POST /api/sidecar/restart route can reach the
   live supervisor without importing index.ts. Set once at boot via
   registerActiveSupervisor; cleared on stop. */
let _activeSupervisor: SidecarSupervisor | null = null;

/** Register (or clear) the active supervisor. Called by index.ts after
    createSidecarSupervisor + .start(). */
export function registerActiveSupervisor(s: SidecarSupervisor | null): void {
  _activeSupervisor = s;
}

/** Returns the supervisor registered at boot, or null when none has been
    registered yet. index.ts registers unconditionally — INCLUDING with
    autoStart off, where the supervisor still probes, adopts and watches an
    externally-started sidecar — so in the running server this is null only
    before registerActiveSupervisor has been called (boot is not finished) or
    after it has been cleared with null at shutdown. It is NOT a proxy for
    "a sidecar exists": use current() / recycling() for that. (#3043 M4) */
export function getActiveSupervisor(): SidecarSupervisor | null {
  return _activeSupervisor;
}

/** #6426 — true once the supervisor has stopped trying to bring the sidecar
    back (respawn budget spent, or the code-43 streak held it down), so waiting
    for readiness cannot succeed until someone restarts the voice engine. */
export function isTtsGivenUp(supervisor = getActiveSupervisor()): boolean {
  return supervisor !== null && (supervisor.exhaustedEvent() || supervisor.tripEvent() !== null);
}

/* Synchronous in-flight guard (module-level). Set before the first `await`
   below and cleared in `finally` — because JS has no preemption between
   awaits, this closes a race a `supervisor.recycling()`-only check would
   leave open (that flag flips inside the async onChildExit handler, AFTER
   kill() is called, not synchronously with it). */
let recycleInFlight = false;

/** Force-kill the current supervised sidecar child so the existing
    onChildExit → backoff → respawn path brings up a fresh process. Used when
    the caller has strong evidence the sidecar is wedged (not merely slow) —
    a readiness-poll exhausted its full budget, a chapter made zero progress
    for the full stall window, or in-loop recovery attempts were exhausted
    (RecycleStormError). Reuses the exact primitive `POST /api/sidecar/restart`
    already uses (`handle.kill()`), so the existing crash-loop cap applies
    automatically — this function adds no new cap logic. Returns false
    (no-op) when there's no active supervisor, a recycle is already in
    flight, or one is already known to be recovering — so concurrent callers
    don't pile up redundant kills on the same dying process. */
export async function forceSidecarRecycle(
  reason: string,
  warn: (...args: unknown[]) => void = console.warn,
): Promise<boolean> {
  if (recycleInFlight) return false;
  const supervisor = getActiveSupervisor();
  if (!supervisor || supervisor.recycling()) return false;
  const handle = supervisor.current();
  if (!handle) return false;
  recycleInFlight = true;
  try {
    warn(`[sidecar] forced recycle: ${reason}`);
    await handle.kill();
    return true;
  } finally {
    recycleInFlight = false;
  }
}

export function createSidecarSupervisor(opts: SidecarSupervisorOpts): SidecarSupervisor {
  const {
    buildOpts,
    log = console.log,
    warn = console.warn,
    spawnFn = spawnSidecar,
    delayFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowFn = () => Date.now(),
    backoffsMs = DEFAULT_BACKOFFS_MS,
    maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
    probeFn = probeListening,
    healthProbeFn = probeSidecarHealth,
    adoptedPollMs = DEFAULT_ADOPTED_POLL_MS,
    adoptedHealthPollMs = DEFAULT_ADOPTED_HEALTH_POLL_MS,
    recycleSidecarFn = defaultRecycleSidecar,
    drainWaitMs = DEFAULT_DRAIN_WAIT_MS,
    heldExitWaitMs = DEFAULT_HELD_EXIT_WAIT_MS,
    onTrip,
  } = opts;

  let stopped = false;
  /* True only inside withSidecarHeld(): the child is down ON PURPOSE and must
     not be respawned by onChildExit / a pending retry / resetAndRespawn until
     the hold's own finally releases it. Never set anywhere else, and never
     survives the call that set it (see withSidecarHeld). */
  let held = false;
  /* Non-null while parked (#433). Separate from `held`: a hold is call-scoped
     and refuses an engine that never started; parked lasts until unpark. */
  let parkedReason: string | null = null;
  /* Resolver for the held child's exit event. kill() settles when taskkill /
     SIGTERM has been SENT, not when the child has gone — the hold waits on
     this so `fn` never starts with the process (and its DLLs) still alive,
     and so the exit is consumed BEFORE the resume spawns a new child (a late
     exit landing afterwards would null the NEW handle and schedule a
     duplicate respawn). */
  let heldExitResolve: (() => void) | null = null;
  let handle: SidecarHandle | null = null;
  let consecutiveFailures = 0;
  let lastSpawnAt = 0;
  /* code-43-specific streak state — see RESTART43_STREAK_WINDOW_MS above. */
  let restart43Timestamps: number[] = [];
  let restart43Trip: RestartTrip | null = null;
  /* #6728 — see setPlannedRecycle. */
  let plannedRecycle = false;
  /* True while a watchdog loop is polling an adopted sidecar's port. Guards
     against starting a second loop if the adopt callback fires again before
     the first loop has released. */
  let adoptedWatching = false;
  /* True until the first successful spawn/adopt completes, and again whenever
     a child exits or a drain-wait begins.  Set false once a sidecar is
     confirmed ready (owned child spawned OR healthy sidecar adopted).
     This is the authoritative "not ready" signal for the queue dispatcher —
     do NOT derive it from `handle == null` which is permanently true for
     adopted sidecars throughout their lifetime. */
  let isRecycling = true;

  /* Shared "increment → check cap → log → delay → respawn" tail — used both
     when an owned child EXITS (onChildExit) and when a spawn attempt is
     REFUSED (spawnOnce, below — srv-2037 / #2037). A refusal (a foreign-
     looking listener still on the port, an unidentifiable/unkillable stale
     PID, or the OS-level spawn itself failing) is a failure, not a benign
     no-spawn: it must feed the SAME consecutiveFailures budget an exit does
     (D1 — no new cap, no second unbounded retry loop), so exhaustion still
     surfaces through exhaustedEvent(). Callers must already have set
     handle = null and isRecycling = true before calling this. */
  function scheduleRespawnAttempt(
    attemptLabel: string,
    giveUpLabel: string,
    /* Whether this attempt follows a child that RAN A WHILE before dying — the
       caller's judgement, because only it knows which meaning `lived` has on
       its path. True resets the crash-loop counter (a child that died after a
       healthy life is a fresh incident, not part of the loop). False accretes
       it — a refused respawn is the same foreign process still holding the
       port, so a slow attempt (> QUICK_DEATH_MS) must never be read as a
       long-lived child and silently wipe the budget (#2106 step 2). */
    freshIncident: boolean,
    /* D2 (#2037) — the pid of our own owned child that just exited, if this
       retry chain started from an exit. Threaded through (not stored on the
       supervisor) so it only ever describes the SPECIFIC exit this chain is
       recovering from, and it lapses naturally the moment a fresh spawn
       succeeds — a later, unrelated exit starts its own chain with its own
       pid. Purely a hint for spawnSidecar's log message (D2); it never gates
       recovery, which is this function's own backoff/cap regardless. */
    expectedOwnedPid: number | null = null,
  ): void {
    if (parkedReason !== null) return; // parked: not a failure, nothing to retry.
    if (freshIncident) consecutiveFailures = 0;
    consecutiveFailures += 1;
    if (consecutiveFailures > maxConsecutiveFailures) {
      warn(
        `[sidecar] supervisor: ${consecutiveFailures} rapid ${giveUpLabel} in a row — ` +
          `giving up respawn. TTS is DOWN; restart the server to recover.`,
      );
      return;
    }
    const delayMs = backoffsMs[Math.min(consecutiveFailures - 1, backoffsMs.length - 1)];
    log(
      `[sidecar] supervisor: ${attemptLabel}; respawning in ${delayMs}ms ` +
        `(attempt ${consecutiveFailures}/${maxConsecutiveFailures}).`,
    );
    void (async () => {
      await delayFn(delayMs);
      if (stopped) return; // stop() raced during the backoff window.
      try {
        await spawnOnce(expectedOwnedPid);
      } catch (err) {
        warn(`[sidecar] supervisor: respawn failed (${(err as Error).message}).`);
      }
    })();
  }

  async function spawnOnce(expectedOwnedPid: number | null = null): Promise<void> {
    if (stopped || held || parkedReason !== null) return;
    plannedRecycle = false; // meant for an earlier process.
    const base = await buildOpts();
    if (parkedReason !== null) return; // parked while the settings were being read.
    /* spawnSidecar returns null for several distinct reasons. The BENIGN
       no-spawns are: an already-listening HEALTHY sidecar we adopt (which
       invokes onAdoptExisting first, so the watchdog below can respawn an
       owned child once that process disappears), and every autoStart===false
       path — with autoStart off spawnSidecar takes no ownership action at all
       (#3043 B1): it adopts a healthy listener, warns and leaves anything else
       alone, and fires no refusal either way, because there is no spawn for a
       retry to reach.
       The REFUSALS (srv-2037 / #2037) all come from autoStart-on paths: a listening process
       that doesn't answer as ours, a stale sidecar whose PID couldn't be
       identified, a killed stale PID whose port is still bound, or the
       OS-level spawn itself failing. Those are failures, not "nothing to
       do" — spawnSidecar fires onSpawnRefused for them so this function can
       retry on the same backoff/cap onChildExit uses, instead of the old
       unconditional `isRecycling = false` that silently declared a
       nonexistent sidecar ready (the #2037 outage). */
    let refusedReason: string | null = null;
    handle = await spawnFn({
      ...base,
      onExit: onChildExit,
      /* base.autoStart decides which watch arms: the full replace-on-unfit
         watchdog when we own the port, an observe-only one when we do not
         (#3043 B1 — draining a sidecar we did not start is an ownership
         action, and there is no respawn behind it). */
      onAdoptExisting: (info) => onAdopt(info, base.autoStart),
      /* #4054 — adopting a healthy owned sidecar re-arms its parent watch on us. */
      rearmFn: rearmSidecarParent,
      /* D2 (#2037) — lets spawnSidecar's not-ours warning tell "our own
         just-exited child, still tearing down" from "a genuinely foreign
         listener" (one extra findPidFn call, log-only). */
      lastOwnedPid: expectedOwnedPid,
      onSpawnRefused: (reason) => {
        refusedReason = reason;
      },
    });
    /* Stamp the spawn time only for successful OWNED spawns (handle !== null).
       This captures the child's actual lifetime later when onChildExit reads it.
       Refusal paths never read this value (they pass false for freshIncident),
       and adoption paths set it when a fresh owned child is spawned after the
       adopted process disappears. */
    if (handle !== null) {
      lastSpawnAt = nowFn();
    }
    if (refusedReason !== null) {
      /* stop() can race in while spawnFn was still in flight (awaited just
         above) — mirrors onChildExit's own stopped guard. Without this, a
         refusal that resolves AFTER shutdown still increments
         consecutiveFailures and logs a "respawning in …ms" line before the
         eventual respawn's own `if (stopped) return;` (further down, inside
         scheduleRespawnAttempt's delayed continuation) bails — i.e. the
         counter/log noise happens even though nothing will ever respawn. */
      if (stopped) return;
      isRecycling = true; // refused — no sidecar exists; keep dispatch held.
      scheduleRespawnAttempt(
        `spawn refused: ${refusedReason}`,
        `spawn refusals (${refusedReason})`,
        /* A refusal is never a fresh incident — it is the same foreign process
           still holding the port. Pass false so the attempt latency of a slow
           spawn (one that outlives QUICK_DEATH_MS, e.g. a hung teardown probe)
           can never masquerade as a long-lived child and reset the budget. */
        false,
        expectedOwnedPid,
      );
      return;
    }
    /* A sidecar is now ready: either an owned child (handle non-null) or a
       healthy adopt (handle null, onAdoptExisting fired).  Either way the
       queue can dispatch.  The autoStart-off null path also lands here — no
       sidecar is wanted, so isRecycling=false is the right signal there too.
       This supervisor IS registered via registerActiveSupervisor regardless
       of autoStart (index.ts calls start() then registerActiveSupervisor()
       unconditionally; only enforceSingleSidecarOwner is autoStart-gated) —
       so queue.ts:60 reads this flag straight off the real, active
       supervisor, not via some autoStart-off short-circuit. */
    isRecycling = false;
  }

  /* Watch an adopted (already-listening, not-owned) sidecar on two axes:
       1. DISAPPEARANCE (cheap TCP probe each tick) — e.g. the committed-memory
          soft-recycle self-exit (code 43); and
       2. FITNESS (a slower /health poll) — recycle_pending, or committed memory
          over the adopt ceiling. The 2026-06-02 "stuck after restart" left a
          fresh server bolted onto a leak-saturated adopted orphan that never
          EXITED, so a disappearance-only watch never replaced it.
     Either trigger brings up a fresh OWNED child via spawnOnce — whose
     spawnSidecar adopt-gate kills the unfit process and spawns clean, then
     re-establishes full onExit supervision (or re-arms this watch if it adopts
     a now-fit process). */
  function onAdopt(info: { host: string; port: number }, autoStart = true): void {
    if (stopped || adoptedWatching) return;
    adoptedWatching = true;
    if (!autoStart) {
      /* We do not own this port, and `if (!autoStart) return null` means no
         respawn will ever follow. So watch on the ONE axis we can act on —
         disappearance, which just clears the flag so a later install hold is
         no longer refused against a sidecar that is gone. No /recycle drain,
         no kill, no spawn (#3043 B1). isRecycling stays as it is: with
         autoStart off no sidecar is ever wanted from us, and flipping it true
         would hold the queue with nothing on the way to release it. */
      log(
        `[sidecar] supervisor: observing the sidecar on :${info.port} ` +
          '(auto-start disabled — not ours to restart or replace).',
      );
      void (async () => {
        while (!stopped) {
          await delayFn(adoptedPollMs);
          if (stopped) break;
          if (!(await probeFn(info.host, info.port))) {
            warn(`[sidecar] supervisor: the externally-started sidecar on :${info.port} is gone — auto-start is off, so nothing will replace it.`);
            break;
          }
        }
        adoptedWatching = false;
      })();
      return;
    }
    log(
      `[sidecar] supervisor: watching adopted sidecar on :${info.port} ` +
        `(not our child) — will respawn an owned process if it exits or becomes unfit.`,
    );
    void (async () => {
      const respawn = async (why: string): Promise<void> => {
        isRecycling = true; // adopted sidecar gone — hold dispatch until replacement is ready.
        /* Release the flag BEFORE respawning so a re-adopt inside spawnOnce can
           arm a fresh watch. */
        adoptedWatching = false;
        warn(`[sidecar] supervisor: adopted sidecar on :${info.port} ${why} — respawning a supervised child.`);
        try {
          await spawnOnce();
        } catch (err) {
          warn(`[sidecar] supervisor: respawn after adopted ${why} failed (${(err as Error).message}).`);
        }
      };
      /* Fitness-triggered replace: ask the sidecar to drain first via POST
         /recycle, poll until the port frees (self-exit), then bring up a
         replacement.  If drain fails or the port never frees within drainWaitMs,
         fall through to the hard-kill respawn so we never stall indefinitely. */
      const drainThenRespawn = async (why: string): Promise<void> => {
        isRecycling = true; // draining in-flight synth — hold dispatch until replacement is ready.
        warn(`[sidecar] supervisor: adopted sidecar on :${info.port} ${why} — requesting graceful drain before replacing.`);
        let drained = false;
        try {
          drained = await recycleSidecarFn(info.host, info.port);
        } catch (err) {
          warn(`[sidecar] graceful recycle threw (${(err as Error).message}) — hard-replacing.`);
        }
        if (drained) {
          /* Poll until the port frees (sidecar self-exited after drain) or the
             drain budget is exhausted. */
          let waited = 0;
          while (waited < drainWaitMs) {
            await delayFn(adoptedPollMs);
            waited += adoptedPollMs;
            if (!(await probeFn(info.host, info.port))) break; // port freed
          }
        }
        await respawn(why);
      };
      let sinceHealthMs = 0;
      while (!stopped) {
        await delayFn(adoptedPollMs);
        if (stopped) break;
        if (!(await probeFn(info.host, info.port))) {
          await respawn('disappeared (likely a self-recycle)');
          return;
        }
        sinceHealthMs += adoptedPollMs;
        if (sinceHealthMs < adoptedHealthPollMs) continue;
        sinceHealthMs = 0;
        const health = await healthProbeFn(info.host, info.port);
        if (!health.reachable || !health.looksLikeSidecar) continue; // transient /health miss — let TCP own liveness
        const ceiling = adoptCommittedCeilingMb(health);
        const overCeiling =
          ceiling > 0 && health.committedMb !== null && health.committedMb >= ceiling;
        if (health.recyclePending || overCeiling) {
          await drainThenRespawn(
            health.recyclePending
              ? 'reports recycle_pending'
              : `is leak-saturated (committed ${Math.round(health.committedMb ?? 0)}MB ≥ ${Math.round(ceiling)}MB)`,
          );
          return;
        }
      }
      adoptedWatching = false;
    })();
  }

  function onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    /* D2 (#2037) — capture the exiting child's own pid before `handle` is
       nulled below, so the next spawn attempt can tell spawnSidecar "this is
       the pid you should expect to still see tearing down :port" (log-only,
       see spawnOnce/scheduleRespawnAttempt). */
    const exitedPid = handle?.pid ?? null;
    const planned = plannedRecycle;
    plannedRecycle = false;
    if (stopped) {
      /* Shutdown — don't resurrect. But a hold's exit-wait may still be
         pending: stop() during an install hold sets `stopped` and the held
         child's real exit then lands here. Settling the waiter is not a
         respawn, and swallowing it made the hold time out 30s later and take
         its rollback path — restoring a handle to a dead child and marking a
         shut-down supervisor queue-ready (#3043 M1). */
      heldExitResolve?.();
      heldExitResolve = null;
      return;
    }
    if (held) {
      /* withSidecarHeld() killed it on purpose: consume the exit, keep the
         queue held, and let the hold's own finally bring the sidecar back. */
      handle = null;
      isRecycling = true;
      heldExitResolve?.();
      heldExitResolve = null;
      return;
    }
    if (parkedReason !== null) {
      handle = null;
      isRecycling = true;
      return;
    }
    if (restart43Trip !== null) {
      // Already tripped — hold TTS down. Ignore any further exit (nothing
      // should be running to exit, but a belt-and-suspenders guard here means
      // even a stray callback can never sneak in another respawn attempt).
      handle = null;
      isRecycling = true;
      return;
    }
    if (code === 43 && !planned) {
      const now = nowFn();
      restart43Timestamps = restart43Timestamps.filter((t) => now - t <= RESTART43_STREAK_WINDOW_MS);
      restart43Timestamps.push(now);
      if (restart43Timestamps.length >= RESTART43_STREAK_TRIP_COUNT) {
        const breadcrumb = readRestartBreadcrumb();
        restart43Trip = {
          card: breadcrumb?.card ?? null,
          residentEngines: breadcrumb?.residentEngines ?? [],
          devices: breadcrumb?.devices,
          ...(breadcrumb?.reason === RAM_LIMIT_REASON ? { ramLimit: true } : {}),
        };
        handle = null;
        isRecycling = true;
        warn(
          `[sidecar] supervisor: ${restart43Timestamps.length} code-43 self-exits in ` +
            `${RESTART43_STREAK_WINDOW_MS / 60_000} minutes (card=${JSON.stringify(restart43Trip.card)}) — ` +
            (restart43Trip.ramLimit
              ? `the last one was the RAM limit. Holding TTS down (no further respawn ` +
                `attempts). ${RAM_LIMIT_ADVICE}`
              : `this device assignment looks structurally too small. Holding TTS down (no further ` +
                `respawn attempts) until the assignment changes and the server restarts.`),
        );
        try {
          onTrip?.(restart43Trip);
        } catch (e) {
          warn('[sidecar] supervisor: onTrip callback threw', e);
        }
        return; // hold TTS down — no respawn.
      }
    }
    handle = null;
    isRecycling = true; // sidecar gone — hold dispatch until the respawn completes.
    /* EXIT path: lastSpawnAt was set when the handle was created in spawnOnce(),
       after spawnFn successfully returned, so `lived` here is child lifetime only
       (not attempt latency) — the only place QUICK_DEATH_MS still means that. A
       child that ran a while and then died is a fresh incident and resets the
       crash-loop counter; one that dies fast is part of the loop. */
    const freshIncident = nowFn() - lastSpawnAt >= QUICK_DEATH_MS;
    scheduleRespawnAttempt(
      `child exited (code=${code} signal=${signal})`,
      `sidecar exits (last code=${code} signal=${signal})`,
      freshIncident,
      exitedPid,
    );
  }

  function resetAndRespawn(): Promise<void> {
    if (parkedReason !== null) {
      return Promise.reject(new SidecarHoldRefusedError(parkedReason));
    }
    /* A hold (or fence) owns the spawn path. Reject rather than resolve as a
       no-op, so the /restart route and auto-revert see that nothing happened
       (a silent success would be reported as a restart that never started);
       the give-up state a fence protects is left untouched. */
    if (held) {
      return Promise.reject(
        new SidecarHoldRefusedError('The voice engine is held for an install or update — wait for it to finish, then retry.'),
      );
    }
    restart43Trip = null;
    restart43Timestamps = [];
    consecutiveFailures = 0;
    return spawnOnce();
  }

  async function withSidecarHeld<T>(fn: () => Promise<T>, holdOpts: { fenceIfDown?: boolean } = {}): Promise<T> {
    /* Every refusal is decided before any state moves, so a refused call leaves
       the supervisor exactly as it found it. */
    if (parkedReason !== null) throw new SidecarHoldRefusedError(parkedReason);
    if (held) {
      throw new SidecarHoldRefusedError('The voice engine is already held for another maintenance task — wait for it to finish, then retry.');
    }
    if (stopped) throw new SidecarHoldRefusedError('The server is shutting down; the voice engine cannot be held.');
    if (restart43Trip !== null || consecutiveFailures > maxConsecutiveFailures) {
      const tripped = restart43Trip !== null;
      /* A give-up state does not mean no process: a spawn refusal counts toward
         exhaustion and can leave our own unfit sidecar on the port. Claim the
         hold before awaiting (nothing can spawn or enter during the probe),
         then let the port decide — a live answer always wins. */
      held = true;
      let live = true; // the port could not be checked -> assume alive, the safe answer
      let probed = false;
      try {
        const base = await buildOpts();
        live = await probeFn(base.host ?? '127.0.0.1', base.port ?? resolveSidecarPort());
        probed = true;
      } catch (err) {
        warn(`[sidecar] supervisor: port probe before the maintenance hold failed (${(err as Error).message}).`);
      }
      if (live) {
        held = false;
        throw new SidecarHoldRefusedError(
          probed
            ? 'A voice engine is still running on its port, so it cannot be stopped for the install. ' +
                'Use "Restart sidecar" (or restart the server), then retry.'
            : "The voice engine's port could not be checked, so it cannot be held for the install. " +
                'Use "Restart sidecar" (or restart the server), then retry.',
        );
      }
      if (!holdOpts.fenceIfDown) {
        held = false;
        throw new SidecarHoldRefusedError(
          tripped
            ? 'The voice engine is held down after repeated crash-loop exits (code-43 streak) — ' +
                (restart43Trip?.ramLimit
                  ? `the last one was the RAM limit. Before installing: ${RAM_LIMIT_ADVICE}`
                  : 'fix the device assignment and restart the server before installing.')
            : 'The voice engine gave up restarting after repeated failures — ' +
                'use "Restart sidecar" (or restart the server) before installing.',
        );
      }
      /* Fence: nothing to kill and nothing to bring back. The give-up state
         (trip / exhaustion) is untouched and stays in force after release. */
      try {
        return await fn();
      } finally {
        held = false;
      }
    }
    /* adoptedWatching is the ONLY state that means "a sidecar is running that
       we did not spawn": current() is null for it AND for the autoStart-off
       and mid-respawn states, and recycling() is false for it AND for
       autoStart-off — neither accessor can tell them apart on its own. */
    if (adoptedWatching) {
      throw new SidecarHoldRefusedError(
        'The voice engine on this port was started outside Castwright, so it cannot be ' +
          'stopped for the install. Stop that process yourself, then retry.',
      );
    }
    if (handle === null && isRecycling) {
      throw new SidecarHoldRefusedError('The voice engine is still starting or restarting — wait a moment, then retry.');
    }

    held = true;
    isRecycling = true; // queue holds from here — before the kill, never after it.
    const h = handle;
    handle = null;
    if (h) {
      /* Arm the exit resolver BEFORE kill(): the exit can land while kill()
         is still being awaited. */
      const exited = new Promise<void>((r) => {
        heldExitResolve = r;
      });
      try {
        await h.kill();
      } catch (err) {
        /* killTree never rejects today; if a future one does, the exit wait
           below is still the authority on whether the child is gone. */
        warn(`[sidecar] supervisor: kill during the maintenance hold threw (${(err as Error).message}).`);
      }
      if (!(await settledWithin(exited, heldExitWaitMs))) {
        /* Roll back: the child is still alive and still ours. Restoring the
           handle puts every normal path (restart route, onChildExit) back in
           charge of it; nothing was installed, so nothing to undo. */
        held = false;
        heldExitResolve = null;
        handle = h;
        isRecycling = false;
        throw new SidecarHoldRefusedError(
          `The voice engine did not stop within ${Math.round(heldExitWaitMs / 1000)}s — ` +
            'it is still running. Retry in a moment.',
        );
      }
    }
    try {
      return await fn();
    } finally {
      /* Release FIRST, synchronously — the respawn below is the one thing here
         that can still fail, and it must not be able to leave the hold set. */
      held = false;
      heldExitResolve = null;
      try {
        await spawnOnce();
      } catch (err) {
        warn(
          `[sidecar] supervisor: respawn after the maintenance hold failed (${(err as Error).message}) — ` +
            'use POST /api/sidecar/restart to bring the sidecar back.',
        );
      }
    }
  }

  return {
    async start() {
      stopped = false;
      consecutiveFailures = 0;
      await spawnOnce();
    },
    async stop() {
      stopped = true;
      const h = handle;
      handle = null;
      await h?.kill();
    },
    current() {
      return handle;
    },
    recycling() {
      return isRecycling || parkedReason !== null;
    },
    tripEvent() {
      return restart43Trip;
    },
    exhaustedEvent() {
      return consecutiveFailures > maxConsecutiveFailures;
    },
    resetAndRespawn,
    setPlannedRecycle(expected) {
      plannedRecycle = expected;
    },
    withSidecarHeld,
    park(reason) {
      parkedReason = reason;
      isRecycling = true;
    },
    unparkAndStart() {
      parkedReason = null;
      return resetAndRespawn();
    },
    parked() {
      return parkedReason;
    },
  };
}
