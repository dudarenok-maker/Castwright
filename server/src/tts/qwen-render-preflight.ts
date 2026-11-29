/* Qwen render pre-flight (#4995 T6). A default Qwen book render synthesises
   through the sidecar's `/synthesize-batch`, which has NO capacity admission,
   and the readiness gate (ensure-sidecar-loaded.ts) deliberately never `/load`s
   — so the Qwen model loads lazily inside a call that can never trigger the
   outside-usage unload. This is the one admission-checked `/load` that closes
   that gap: before a chapter starts synthesising, if the sidecar reports the
   Qwen tier this render uses as neither loaded nor loading, POST `/load` for it
   through `withCapacityRetry`.

   STRICTLY A NO-OP FOR THE RENDER'S OUTCOME. Every failure (no capacity, non-2xx,
   timeout, network, malformed health) is caught, logged once at warn with the
   error CLASS only (never a raw message — it can carry a path), and the render
   goes on down today's lazy-load path. The one exception is a genuine abort of
   the render's own signal (Pause / cancel), which propagates as AbortError.

   Single-flight per (engine, model): `GEN_WORKERS` chapters starting together
   share one health read + one `/load`. The flight is bounded by the same 90 s
   ceiling `/api/sidecar/load` uses, and is not tied to any one chapter's signal
   except the starter's (a joiner whose starter aborts simply proceeds without
   the pre-flight, as it would have before). Cost when the tier is already
   loaded: one `GET /health` per chapter start (shared by concurrent starters). */

import { withCapacityRetry, createHardTimeoutAbortReason } from '../gpu/capacity-retry.js';
import { LOAD_TIMEOUT_MS } from '../routes/sidecar-health.js';
import { getResolvedSidecarUrl } from '../workspace/user-settings.js';
import type { TtsModelKey } from './model-keys.js';

export type QwenPreflightModel = '0.6b' | '1.7b';

/* A /health read is a trivial dict return; this only stops a wedged sidecar
   from spending the whole load ceiling on the read. */
const HEALTH_TIMEOUT_MS = 5_000;

export interface QwenPreflightDeps {
  fetchFn?: typeof fetch;
  sidecarUrl?: string;
  withCapacity?: typeof withCapacityRetry;
  loadCeilingMs?: number;
  warn?: (msg: string) => void;
}

/** The tier a render needs: the single needed one, else (both) the run default.
    `null` = this render uses no Qwen tier, so nothing to pre-flight. */
export function qwenPreflightModel(
  tiers: { keep06: boolean; keep17: boolean },
  runDefaultModelKey: TtsModelKey,
): QwenPreflightModel | null {
  if (tiers.keep17 && !tiers.keep06) return '1.7b';
  if (tiers.keep06 && !tiers.keep17) return '0.6b';
  if (!tiers.keep06 && !tiers.keep17) return null;
  return runDefaultModelKey === 'qwen3-tts-1.7b' ? '1.7b' : '0.6b';
}

const inflight = new Map<string, Promise<void>>();

function abortError(): DOMException {
  return new DOMException('qwen preflight aborted', 'AbortError');
}

/** Pre-flight `/load` for `model`. Resolves in every case except a genuine abort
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
    flight = runPreflight(model, signal, deps).finally(() => inflight.delete(key));
    inflight.set(key, flight);
  }
  /* Each caller honours its OWN signal while waiting on the shared flight. */
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    flight!.then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort));
  });
  if (signal?.aborted) throw abortError();
}

/* Never rejects. */
async function runPreflight(
  model: QwenPreflightModel,
  signal: AbortSignal | undefined,
  deps: QwenPreflightDeps,
): Promise<void> {
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const doFetch = deps.fetchFn ?? fetch;
  const base = deps.sidecarUrl ?? getResolvedSidecarUrl();
  const ceiling = new AbortController();
  const timer = setTimeout(
    () => ceiling.abort(createHardTimeoutAbortReason('Qwen pre-flight /load ceiling')),
    deps.loadCeilingMs ?? LOAD_TIMEOUT_MS,
  );
  const flightSignal = signal ? AbortSignal.any([signal, ceiling.signal]) : ceiling.signal;
  try {
    const health = await doFetch(`${base}/health`, {
      method: 'GET',
      signal: AbortSignal.any([flightSignal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
    });
    if (!health.ok) {
      warn(`[generation] Qwen ${model} pre-flight skipped: /health returned ${health.status}.`);
      return;
    }
    const h = (await health.json()) as Record<string, unknown> | null;
    if (!h || typeof h !== 'object') {
      warn(`[generation] Qwen ${model} pre-flight skipped: /health body was not an object.`);
      return;
    }
    const loaded = model === '1.7b' ? h.qwen_base17_loaded === true : h.qwen_loaded === true;
    if (loaded || h.qwen_loading === true) return;
    /* A draining / poisoned / not-installed sidecar is the readiness gate's
       business, and a /load into it would only fail. */
    if (h.recycle_pending === true || h.poisoned === true || h.qwen_package_installed === false) return;

    const withCapacity = deps.withCapacity ?? withCapacityRetry;
    const res = await withCapacity(
      (s, capacityHeaders) =>
        doFetch(`${base}/load`, {
          method: 'POST',
          signal: s,
          headers: { 'Content-Type': 'application/json', ...capacityHeaders },
          body: JSON.stringify({ engine: 'qwen', model }),
        }),
      { engine: 'qwen', signal: flightSignal },
    );
    if (!res.ok) warn(`[generation] Qwen ${model} pre-flight /load returned ${res.status}; rendering proceeds.`);
  } catch (e) {
    if (signal?.aborted) return; // the caller's own abort — the caller rethrows it
    const why = ceiling.signal.aborted ? 'timed out' : ((e as { name?: string } | null)?.name ?? 'Error');
    warn(`[generation] Qwen ${model} pre-flight load failed (${why}); rendering proceeds.`);
  } finally {
    clearTimeout(timer);
  }
}
