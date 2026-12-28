/* Qwen render pre-flight (#4995 T6, check-only since the fix round). A default Qwen book
   render synthesises through the sidecar's `/synthesize-batch`, whose admission (#6417)
   never refuses and ignores the outside-usage header, and the readiness gate (ensure-sidecar-loaded.ts) deliberately never `/load`s —
   so the Qwen model loads lazily inside a call that can never trigger the outside-usage
   unload. This pre-flight is the one admission-CHECKED question asked before a chapter starts
   synthesising: "would a real Qwen `/load` for this tier be refused because OTHER processes
   hold the card?" If so, it runs the same outside-usage phase `withCapacityRetry` runs for a
   real load (unload only what Castwright's own analyzer endpoints / Ollama hold, never its
   voice models) so the lazy load that follows has the room.

   CHECK-ONLY. It never loads, never evicts the sidecar's models, never reserves, and never
   changes which card Qwen lands on: it posts `/load` with `X-Capacity-Foreign: probe`, which
   a sidecar that advertises `capacity_foreign_probe` on `/health` answers as a dry run. An
   older sidecar would do a REAL load on that header, so without the advertisement the
   pre-flight does nothing at all. The Qwen model then loads lazily exactly as it always did.

   STRICTLY A NO-OP FOR THE RENDER'S OUTCOME. Every failure (no capability, non-2xx, timeout,
   network, malformed health) is caught, logged once at warn with the error CLASS only (never
   a raw message — it can carry a path), and the render goes on. The one exception is a genuine
   abort of the caller's own signal (Pause / cancel), which propagates as AbortError.

   Single-flight per (engine, model): `GEN_WORKERS` chapters starting together share one health
   read + one probe. The shared flight is bounded by its OWN ceiling (a literal `Promise.race`)
   and is tied to no single chapter's signal: each caller races the flight against ITS OWN
   signal, so one chapter's abort (e.g. its stall watchdog) rejects only that chapter. The one
   exception is the LAST waiter: when every chapter waiting on the flight has aborted (the user
   paused), nobody wants its answer, so the flight is aborted too — its signal reaches
   `withCapacityRetry` and the levers, and no further sidecar or lever request starts, and an endpoint
   POST or sidecar request already in flight is cut by the same signal (only an Ollama eviction already under
   way, which takes no signal, or a capacity read runs to completion). Cost when the tier is already loaded: one `GET /health` per
   chapter start (shared by concurrent starters). */

import {
  withCapacityRetry,
  createHardTimeoutAbortReason,
  type CapacityRetryOpts,
} from '../gpu/capacity-retry.js';
import { getResolvedSidecarUrl } from '../workspace/user-settings.js';
import type { QwenPreflightModel } from './qwen-preflight-model.js';

export { qwenPreflightModel, type QwenPreflightModel } from './qwen-preflight-model.js';

/* A /health read is a trivial dict return; this only stops a wedged sidecar
   from spending the whole ceiling on the read. */
const HEALTH_TIMEOUT_MS = 5_000;

/* The shared flight's own bound: the health read (<= 5 s) + the outside-usage phase's 25 s
   budget (OUTSIDE_PHASE_BUDGET_MS) + a small margin. */
export const PREFLIGHT_CEILING_MS = 35_000;

type ProbeCapacity = (
  doPost: (signal?: AbortSignal, headers?: Record<string, string>) => Promise<Response>,
  opts: CapacityRetryOpts & { probeOnly: true },
) => Promise<Response | null>;

export interface QwenPreflightDeps {
  fetchFn?: typeof fetch;
  sidecarUrl?: string;
  withCapacity?: ProbeCapacity;
  ceilingMs?: number;
  warn?: (msg: string) => void;
}

interface Flight {
  done: Promise<void>;
  /** Callers currently waiting on `done` who have not aborted. */
  waiters: number;
  /** Abort the flight itself: its last waiter has left. */
  stop: () => void;
}

const inflight = new Map<string, Flight>();

function abortError(): DOMException {
  return new DOMException('qwen preflight aborted', 'AbortError');
}

/** Pre-flight check for `model`. Resolves in every case except a genuine abort
    of `signal`, which rejects with AbortError. */
export async function preflightQwenLoad(
  model: QwenPreflightModel,
  signal?: AbortSignal,
  deps: QwenPreflightDeps = {},
): Promise<void> {
  if (signal?.aborted) throw abortError();
  const key = `qwen:${model}`;
  let flight = inflight.get(key);
  if (!flight) {
    const stopped = new AbortController();
    const created: Flight = {
      done: undefined as unknown as Promise<void>,
      waiters: 0,
      stop: () => {
        if (inflight.get(key) === created) inflight.delete(key); // the next chapter starts a fresh flight
        stopped.abort(abortError());
      },
    };
    created.done = runPreflight(model, deps, stopped.signal).finally(() => {
      if (inflight.get(key) === created) inflight.delete(key);
    });
    inflight.set(key, created);
    flight = created;
  }
  const f = flight;
  f.waiters++;
  /* Each caller honours its OWN signal while waiting on the shared flight. */
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      if (--f.waiters === 0) f.stop();
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    f.done.then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort));
  });
  if (signal?.aborted) throw abortError();
}

/* Never rejects. Everything that can throw is inside the try. */
async function runPreflight(
  model: QwenPreflightModel,
  deps: QwenPreflightDeps,
  stopped: AbortSignal,
): Promise<void> {
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const ceiling = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const doFetch = deps.fetchFn ?? fetch;
    const base = deps.sidecarUrl ?? getResolvedSidecarUrl();
    timer = setTimeout(
      () => ceiling.abort(createHardTimeoutAbortReason('Qwen pre-flight ceiling')),
      deps.ceilingMs ?? PREFLIGHT_CEILING_MS,
    );
    const ceilingHit = new Promise<never>((_resolve, reject) => {
      ceiling.signal.addEventListener('abort', () => reject(ceiling.signal.reason), { once: true });
    });
    const work = check(model, base, doFetch, AbortSignal.any([ceiling.signal, stopped]), deps, warn);
    work.catch(() => {}); // if the ceiling wins the race, a late failure of the work is not unhandled
    await Promise.race([work, ceilingHit]);
  } catch (e) {
    if (stopped.aborted) return; // every waiter paused: nobody wants a verdict, so there is nothing to log
    const why = ceiling.signal.aborted
      ? 'timed out'
      : ((e as { name?: string } | null)?.name ?? 'Error');
    warn(`[generation] Qwen ${model} pre-flight check failed (${why}); rendering proceeds.`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function check(
  model: QwenPreflightModel,
  base: string,
  doFetch: typeof fetch,
  signal: AbortSignal,
  deps: QwenPreflightDeps,
  warn: (msg: string) => void,
): Promise<void> {
  const health = await doFetch(`${base}/health`, {
    method: 'GET',
    signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
  });
  if (!health.ok) {
    await health.body?.cancel();
    warn(`[generation] Qwen ${model} pre-flight skipped: /health returned ${health.status}.`);
    return;
  }
  const h = (await health.json()) as Record<string, unknown> | null;
  if (signal.aborted) return; // stopped while the body was read
  if (!h || typeof h !== 'object') {
    warn(`[generation] Qwen ${model} pre-flight skipped: /health body was not an object.`);
    return;
  }
  /* A sidecar that does not advertise the probe would perform a REAL `/load` on it. */
  if (h.capacity_foreign_probe !== true) return;
  const loaded = model === '1.7b' ? h.qwen_base17_loaded === true : h.qwen_loaded === true;
  if (loaded || h.qwen_loading === true) return;
  /* A draining / poisoned / not-installed sidecar is the readiness gate's
     business, and a probe into it would only fail. */
  if (h.recycle_pending === true || h.poisoned === true || h.qwen_package_installed === false)
    return;

  const withCapacity = deps.withCapacity ?? withCapacityRetry;
  const res = await withCapacity(
    (s, capacityHeaders) =>
      doFetch(`${base}/load`, {
        method: 'POST',
        signal: s,
        headers: { 'Content-Type': 'application/json', ...capacityHeaders },
        body: JSON.stringify({ engine: 'qwen', model }),
      }),
    { engine: 'qwen', signal, probeOnly: true },
  );
  if (res === null) return; // outside usage nothing more could free: logged by withCapacityRetry
  /* Not awaited: the response may be one half of a tee (withCapacityRetry clones it to peek at a
     refusal), and a tee branch's cancel() settles only once the OTHER branch is cancelled too. */
  res.body?.cancel().catch(() => {});
  if (!res.ok)
    warn(`[generation] Qwen ${model} pre-flight probe returned ${res.status}; rendering proceeds.`);
}
