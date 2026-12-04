/* #4568 — a bounded wait for any in-flight voice design to finish, for a render to take
   before it evicts Qwen (the sidecar's Qwen unload takes the design's models with it).
   A variant mint is not waited on: `/unload {engine:'qwen'}` nulls only `_base` (0.6B)
   and `_design`, and a mint reads the 1.7B base and re-ensures the 0.6B itself. It only
   waits and reports; what to do on a timeout is the caller's. */
import { inFlightDesignMintCounts } from '../gpu/active-generation-gate.js';

/* 180 s: a voice design is a minutes-scale op. The wait runs before, and outside, the
   `/unload`'s `withCallTimeout` (default ceiling 600 s) and outside `withHeartbeat`, so
   it counts against the 720 s `CHAPTER_NO_PROGRESS_MS` stall watchdog on its own, and
   the `/unload` then gets its own full ceiling. The two do not share a budget: a
   timed-out wait plus a full-ceiling `/unload` is 180 + 600 = 780 s, which can exceed
   the watchdog. That needs a design holding the count for the whole 180 s AND the
   `/unload` queuing on the sidecar's `_synth_lock` for more than 540 s (longer than any
   observed legitimate batch, ~5 min); then the watchdog aborts the chapter with a
   `generationError` before the fail-soft path is reached. */
export const QWEN_EVICT_DESIGN_WAIT_MS = 180_000;
export const QWEN_EVICT_DESIGN_POLL_MS = 1_000;

export interface DesignWaitOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  /** Test seam; defaults to the leaf gate's `inFlightDesignMintCounts`. A render is
      not a design, so any `design` count above zero is another op's. */
  counts?: () => { design: number; mint: number };
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface DesignWaitResult {
  /** True when at least one voice design was in flight on entry. */
  waited: boolean;
  /** True when the bound elapsed with a voice design still in flight. */
  timedOut: boolean;
  waitedMs: number;
}

/* The signal's own reason (a real AbortError for a bare `controller.abort()`), so the
   caller sees an abort as an abort — as clone-voice-resolver.ts's `abortRejection`. */
function abortRejection(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

/* Resolves after `ms`, or rejects as soon as `signal` fires. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortRejection(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortRejection(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Resolves when no voice design is in flight, or when `timeoutMs`
    elapses, and reports which. Rejects with the signal's reason if aborted. */
export async function waitForDesignIdle(
  opts: DesignWaitOpts = {},
): Promise<DesignWaitResult> {
  const {
    signal,
    timeoutMs = QWEN_EVICT_DESIGN_WAIT_MS,
    pollMs = QWEN_EVICT_DESIGN_POLL_MS,
    counts = inFlightDesignMintCounts,
    sleep = abortableSleep,
    now = Date.now,
  } = opts;
  const busy = () => counts().design > 0;

  if (signal?.aborted) throw abortRejection(signal);
  if (!busy()) return { waited: false, timedOut: false, waitedMs: 0 };

  const startedAt = now();
  for (;;) {
    const remainingMs = timeoutMs - (now() - startedAt);
    if (remainingMs <= 0) return { waited: true, timedOut: true, waitedMs: now() - startedAt };
    await sleep(Math.min(pollMs, remainingMs), signal);
    if (signal?.aborted) throw abortRejection(signal);
    if (!busy()) return { waited: true, timedOut: false, waitedMs: now() - startedAt };
  }
}
