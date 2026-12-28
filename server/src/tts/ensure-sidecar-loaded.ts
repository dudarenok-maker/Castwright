/* READINESS gate (plan 113 follow-up; srv-17 respawn-resilience).
   Before a generation worker dispatches any synth for a chapter, it WAITS until
   the sidecar is reachable — so a cold start (or a supervisor respawn) pauses
   the queue ON THE GATE instead of N workers all firing synth at a sidecar that
   isn't up yet.

   IMPORTANT (2026-06-26): this gate POLLS `GET /health` — it NEVER `/load`s a
   model. The old gate POSTed `/load {engine}`, which (for Qwen) eagerly warmed
   the **0.6B base** as a side effect — so on a pure-1.7B render the 0.6B squatted
   ~1.2 GB of an 8 GB card per chapter and reloaded itself the moment it was
   evicted (#1162). Model loading is now purely lazy: the synth path loads the
   CORRECT tier (`_ensure_base17_loaded` for 1.7B / `_ensure_base_loaded` for
   0.6B) once, under its own single-flight lock, and keeps it warm across the
   book — so the load price is paid on the first chapter only. Preloading a model
   at startup is a separate, opt-in concern (`PRELOAD_QWEN` / `PRELOAD_QWEN_BASE17`).
   VRAM hygiene — evicting a resident tier this run won't use — is the run-start
   `reconcileResidentQwenTiers` below, NOT this per-chapter gate. The outside-usage
   question ("would the lazy Qwen load be refused because OTHER processes hold the
   card?") is asked separately by `qwen-render-preflight.ts`, which is check-only
   and never loads either.

   WHY THIS BLOCKS (srv-17). The host-RAM recycle (plan 143) makes the sidecar
   self-exit; the srv-15 supervisor respawns it with backoff [2s,5s,15s] + a
   fresh model load (~10-30s to be HTTP-ready). During that window the sidecar
   is unreachable. The OLD gate gave up on the first connection-refused and let
   the worker proceed straight into a synth that then failed "sidecar not
   reachable" — and because multiple chapters get claimed back-to-back, that
   produced a BURST of failures that tripped the queue's consecutive-failure
   breaker and paused the whole run (2026-05-30 incident). The gate now POLLS:
   a sidecar that is unreachable (respawning) OR still loading is treated as
   "keep waiting", up to `READINESS_TIMEOUT_MS`, so the worker rides out the
   respawn and never dispatches synth into the gap.

   Best-effort ONLY at the very end: if the sidecar is still not ready after the
   full budget, the gate logs and returns (the per-call lazy load under the
   sidecar's `_base_load_lock` remains a correct fallback) — the gate can help,
   never turn a run that would otherwise proceed into a failure. Idempotent on
   the sidecar (a second /load returns "ready" fast). A run-level abort (pause /
   same-book displacement) cancels the wait promptly. */

import { getResolvedSidecarUrl } from '../workspace/user-settings.js';
import { forceSidecarRecycle, isTtsGivenUp } from './sidecar-supervisor.js';
import type { TtsEngine } from './index.js';
import { fetch as undiciFetch, Agent } from 'undici';
import { setReconcileResidentQwenTiersProvider, type ResidentTtsKeep } from '../gpu/qwen-tier-reconcile-gate.js';

/* Engines whose model lives in the local sidecar and must be loaded before
   synth. Gemini is a cloud API (nothing to preload); unknown engines are left
   to the per-call path. */
export const SIDECAR_ENGINES: ReadonlySet<TtsEngine> = new Set(['qwen', 'kokoro', 'coqui']);

/* Per-/load-attempt timeout. A cold XTTS pull can take ~90s; Qwen/Kokoro are
   far faster but share the ceiling (over-budgeted is safe). */
const LOAD_TIMEOUT_MS = 90_000;

/* Total readiness budget across poll attempts. Must comfortably cover a full
   recycle: the srv-17c DRAIN of in-flight synth (SIDECAR_DRAIN_GRACE_MS, default
   180s) THEN the supervisor respawn (backoff up to 15s on a crash-loop tier)
   PLUS a fresh model load. Set above the 180s drain grace so a SINGLE preload-
   gate wait rides out a worst-case full-grace drain — otherwise the gate times
   out mid-drain, falls back to a lazy-load synth, and eats another 503 (the
   2026-05-31 cascade). Now that /load honors the drain fence, this budget is
   what the gate actually spends polling through it. */
const READINESS_TIMEOUT_MS = 210_000;

/* Gap between poll attempts when the sidecar is unreachable / still loading. */
const POLL_INTERVAL_MS = 1_500;

export interface EnsureReadyOpts {
  /** Override the total readiness budget (tests use a small value). */
  timeoutMs?: number;
  /** Override the inter-poll gap (tests use a small value). */
  pollIntervalMs?: number;
}

type LoadOutcome = { ready: true } | { ready: false; reason: string };

/** #6426 — the sidecar is not ready and the supervisor has given up on it. */
export class SidecarDownError extends Error {
  constructor() {
    super(
      'Local TTS sidecar not reachable: the voice engine gave up restarting (TTS is down). ' +
        'Restart the voice engine, then retry.',
    );
    this.name = 'SidecarDownError';
  }
}

/** GET `/health` once. Returns `{ready:true}` when the sidecar is reachable and
    settled (not mid-recycle, not poisoned, this engine's package installed) —
    NO model load. A connection failure (sidecar down / respawning), a non-ok
    response, a pending recycle, or a poisoned process are all `{ready:false}` so
    the caller keeps waiting. Re-throws AbortError so a run-level stop propagates
    cleanly. The actual model is lazy-loaded by the first synth (correct tier,
    single-flight) — this gate only proves the sidecar is up. */
async function tryReadyOnce(
  healthUrl: string,
  engine: TtsEngine,
  signal: AbortSignal | undefined,
): Promise<LoadOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOAD_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(healthUrl, { method: 'GET', signal: controller.signal });
    if (!res.ok) return { ready: false, reason: `/health returned ${res.status}` };
    const h = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    /* Honour the recycle drain fence: a sidecar that is reachable but draining /
       respawning is NOT ready for new synth — keep waiting (mirrors the old
       gate's /load drain fence). */
    if (h.recycle_pending === true) return { ready: false, reason: 'recycle pending' };
    if (h.poisoned === true) return { ready: false, reason: 'poisoned' };
    if (h[`${engine}_package_installed`] === false) {
      return { ready: false, reason: `${engine} package not installed` };
    }
    return { ready: true };
  } catch (e) {
    /* A run-level abort propagates as a clean stop. A timeout / connection
       error (sidecar down or respawning) is a "keep waiting" signal, NOT a
       stop. */
    if (signal?.aborted) throw new DOMException('preload aborted', 'AbortError');
    return { ready: false, reason: (e as Error).message };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Preload `engine`'s sidecar model and resolve once it reports ready. Polls
    through a respawn (unreachable / loading) until ready or the readiness
    budget is exhausted; on exhaustion it returns best-effort (lazy load is a
    correct fallback). Throws on a run-level abort, so the caller's AbortError
    handling treats it as a clean stop, and throws `SidecarDownError` when the
    sidecar is not ready and the supervisor has given up (#6426). */
export async function ensureSidecarEngineReady(
  engine: TtsEngine,
  signal?: AbortSignal,
  opts: EnsureReadyOpts = {},
): Promise<void> {
  if (!SIDECAR_ENGINES.has(engine)) return; // cloud / unknown — nothing to load
  if (signal?.aborted) throw new DOMException('preload aborted', 'AbortError');

  const { withGpuLoad } = await import('../gpu/gpu-load.js');
  const { engineDeviceIsGpu } = await import('../gpu/engine-device.js');
  const target = `${getResolvedSidecarUrl()}/health`;
  const timeoutMs = opts.timeoutMs ?? READINESS_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'unknown';

  /* withGpuLoad wraps the wait. Under the `SEG_CAPACITY_ADMISSION=0` opt-out it
     runs the coarse path, so a live analysis on a constrained card surfaces here
     as a GpuBusyError → user-facing "Generation paused". With admission ON (the
     default since #1720) withGpuLoad short-circuits to the callback — sidecar
     admission is the single authority — so contention no longer surfaces at this
     preload poll; it surfaces at synth time as a NoCapacityError (bounded poll →
     evict-and-retry) instead. Either way the poll itself is a cheap GET — it
     loads nothing. */
  await withGpuLoad(async () => {
    for (;;) {
      if (signal?.aborted) throw new DOMException('preload aborted', 'AbortError');
      const outcome = await tryReadyOnce(target, engine, signal);
      if (outcome.ready) return; // resolves the withGpuLoad callback; ensureSidecarEngineReady then returns void
      lastReason = outcome.reason;
      if (isTtsGivenUp()) throw new SidecarDownError();
      if (Date.now() >= deadline) {
        console.warn(
          `[generation] readiness ${engine}: sidecar not ready after ${timeoutMs}ms (last: ${lastReason}) — proceeding to lazy load.`,
        );
        await forceSidecarRecycle(
          `readiness poll for ${engine} exhausted ${timeoutMs}ms (last: ${lastReason})`,
        );
        return;
      }
      await sleep(pollIntervalMs, signal);
    }
  }, engineDeviceIsGpu(engine));

  // fs-45 v1: sample this engine's reserved footprint (env-gated + clean-process
  // gate inside maybeSampleSidecarEngine). Best-effort, record-only. The gate no
  // longer triggers the load, so this captures the CURRENT resident footprint
  // (whatever tier is warm) rather than a just-loaded one.
  if (engine === 'qwen' || engine === 'coqui') {
    const { maybeSampleSidecarEngine } = await import('../gpu/sidecar-vram-sample.js');
    await maybeSampleSidecarEngine(engine === 'qwen' ? 'qwen:synth' : 'coqui');
  }
}

/** Run-start VRAM hygiene (2026-06-26). Evict any resident Qwen base TIER this
    run will not use, so only the needed tier occupies the GPU — a pure-1.7B
    render no longer co-resides the 0.6B base (and vice-versa). Runs on each
    chapter POST of a run (the tier target is the same every time), so the in-use
    tier is never evicted between chapters — the load price is paid on the first
    chapter only. Two first POSTs arriving together can both see no sibling job
    and both apply the Kokoro drop (#4066). Bounded cost, not a no-op: the
    second drop can unload a Kokoro the first job just reloaded for a fallback
    line; that line then fails and goes through the transient retry. The
    needed tiers come from the run's cast (per-character `ttsModelKey` + the run
    default), so a genuinely mixed-tier book keeps both. Best-effort: a sidecar
    that is down / mid-recycle just skips (the next run reconciles).

    `keep06` / `keep17` = "this run uses the 0.6B / 1.7B base tier". Returns
    `true` only when every issued `/unload` for a non-kept, resident tier
    actually succeeded (per `res.ok`) — `false` if any issue failed (sidecar
    returned an error, e.g. base17 in-flight contention; or a network error/
    timeout/abort) as well as for every other non-issuing outcome (sidecar
    unreachable, mid-recycle, or the tier(s) not kept were never resident to
    begin with, e.g. a fresh sidecar). #1839's `evictIdleQwenBase` lever
    (`gpu/evict-idle-tts.ts`, via `gpu/qwen-tier-reconcile-gate.ts`) threads
    this value through so it can honestly report whether it freed anything,
    instead of reporting success just because it was called. */
/* Seventh instance of #2287's defect, and the same endpoint as the sixth
   (synthesise-chapter.ts's EVICT_DISPATCHER). /unload dispatches to
   QwenEngine.unload() / unload_base17(), both of which take `_synth_lock`
   before nulling, and FastAPI's `await asyncio.to_thread(...)` withholds
   response headers until that thread returns — so headers wait on the lock,
   which a wide Qwen batch or a clone_voice distil can hold for well over
   300s.

   Left on the global fetch this failed WORSE than the sixth site, because the
   failure used to be invisible: the catch below swallowed it, Promise.allSettled
   discarded the rejection, and the function returned `true` regardless. The
   caller was therefore told the tier was evicted when it was not — so
   generation.ts would load the 1.7B on top of a still-resident 0.6B, the 8 GB
   OOM its own comment warns about. It also fed gpu/evict-idle-tts.ts, where a
   bogus `true` made withCapacityRetry burn a retry attempt on an eviction that
   freed nothing.

   CLOSED (PR #2790 / #2752): `unload`'s inner `try` now checks `res.ok` and
   the outer `try`'s `catch` sets `allEvicted = false` on any network error too
   (see the `unload` closure above), so the swallow-and-return-`true` path no
   longer exists — a failed `/unload` (a 500 from base17 contention, a network
   error, a timeout) now surfaces as a `false` return rather than a silent
   success. The only caller that mattered for this decision, `evictIdleQwenBase`
   (`gpu/evict-idle-tts.ts`), reads it exactly this way: a bounded poll on
   `false` instead of burning an immediate retry on a phantom success.

   BOTH production callers (generation.ts:194 and :1069) pass no signal, so
   the hidden 300s cap was the only bound in existence — meaning a dispatcher
   alone would reproduce the round-4 persona regression verbatim. Hence a
   ceiling as well, matching the 600_000 used by SYNTH_CALL_TIMEOUT_MS,
   DESIGN_ABSOLUTE_MAX_MS, PERSONA_ABSOLUTE_MAX_MS and DERIVE_ABSOLUTE_MAX_MS.
   A caller-supplied signal still wins. */
export const UNLOAD_DISPATCHER = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  connectTimeout: 10_000,
});
const UNLOAD_ABSOLUTE_MAX_MS = 600_000;

/* #1393 — `keep` is either a plain object (read now) or a function read
   synchronously right after `GET /health` resolves, immediately before the
   evictions are built. A job that registers during the health round trip is
   invisible to a keep computed before it; the function narrows that window to
   the unload's own flight (narrowed, not closed). A function returning `null`
   means "skip": no `/unload`, and the reconcile returns `false`. */
export async function reconcileResidentQwenTiers(
  keepArg: ResidentTtsKeep | (() => ResidentTtsKeep | null),
  signal?: AbortSignal,
  freedOut?: string[],
): Promise<boolean> {
  const base = getResolvedSidecarUrl();
  let h: Record<string, unknown> | null = null;
  try {
    const res = await fetch(`${base}/health`, { method: 'GET', signal });
    h = res.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
  } catch {
    return false; // sidecar unreachable — nothing to reconcile
  }
  if (!h || h.recycle_pending === true) return false;
  const keep = typeof keepArg === 'function' ? keepArg() : keepArg;
  if (keep === null) return false; // the caller's post-/health re-check says skip

  const budget = AbortSignal.timeout(UNLOAD_ABSOLUTE_MAX_MS);
  const bounded = signal ? AbortSignal.any([budget, signal]) : budget;
  let allEvicted = true; // track whether all evictions succeeded
  const unload = async (model?: '1.7b' | 'kokoro'): Promise<void> => {
    try {
      const res = await undiciFetch(`${base}/unload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          model === 'kokoro' ? { engine: 'kokoro' } : model ? { engine: 'qwen', model } : { engine: 'qwen' },
        ),
        signal: bounded,
        dispatcher: UNLOAD_DISPATCHER,
      });
      if (res.ok) {
        freedOut?.push(model === 'kokoro' ? 'Kokoro' : model ? 'Qwen 1.7B' : 'Qwen 0.6B');
      } else {
        /* Sidecar returned an error (e.g. 500 from base17 in-flight contention).
           Mark the eviction as failed and log it for visibility (the sidecar
           already logged the root cause). Callers interpret the return value as
           "the tier has been freed", so return false if any eviction failed. */
        allEvicted = false;
        console.warn(
          `[generation] failed to unload ${model === 'kokoro' ? 'Kokoro' : `Qwen ${model || '0.6B'}`}: sidecar returned ${res.status}`,
        );
      }
    } catch (err) {
      /* best-effort — network error, timeout, abort, etc. Logged like the
         non-ok branch above, so a failed unload is never silent (#4066). */
      allEvicted = false;
      console.warn(
        `[generation] failed to unload ${model === 'kokoro' ? 'Kokoro' : `Qwen ${model || '0.6B'}`}: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  };

  const evictions: Promise<void>[] = [];
  if (h.qwen_loaded === true && !keep.keep06) evictions.push(unload()); // drop the 0.6B base
  if (h.qwen_base17_loaded === true && !keep.keep17) evictions.push(unload('1.7b')); // drop the 1.7B base
  /* #4066 — only an explicit `keepKokoro: false` (the admission lever for a
     voice design or a Quality op, and `keepForRunStart`'s run-start target
     for a run that loads the 1.7B base while nothing else is live) drops Kokoro; absent means keep. */
  const dropKokoro = keep.keepKokoro === false && h.kokoro_loaded === true;
  if (dropKokoro) evictions.push(unload('kokoro'));
  if (evictions.length === 0) return false;
  const tiers = [
    !keep.keep06 && h.qwen_loaded ? '0.6B' : '',
    !keep.keep17 && h.qwen_base17_loaded ? '1.7B' : '',
    dropKokoro ? 'Kokoro' : '',
  ].filter(Boolean);
  console.info(`[generation] VRAM reconcile: evicting unused Qwen tier(s) [${tiers.join(' ')}]`);
  await Promise.allSettled(evictions);
  return allEvicted;
}

/* Register this module's own reconciler into the stateless leaf gate
   (../gpu/qwen-tier-reconcile-gate.ts) so gpu/evict-idle-tts.ts can free an
   idle Qwen base without statically importing this module — this module's
   OTHER exports reach gpu/engine-device.ts (dynamic import) ->
   gpu/engine-device-state.ts -> routes/sidecar-health.ts, which closes a
   cycle back through tts/index.ts. See qwen-tier-reconcile-gate.ts's file
   header for the fail-closed contract this registration satisfies. */
setReconcileResidentQwenTiersProvider(reconcileResidentQwenTiers);

/* Abort-aware sleep — resolves after `ms`, or rejects promptly if `signal`
   fires (so a run-level Stop tears down the wait without serving the full gap). */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('preload aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}
