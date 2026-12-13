/* #5801 — an Ollama model's native context window, learned from POST /api/show and cached.
   Owner decision (2026-12-13): clamp to the served window. The server sends `num_ctx` 32768 but Ollama
   serves the model's own window (gemma2:2b 8192, phi3:3.8b-mini-4k 4096) and silently cuts each prompt
   to half of it (register row B102). Later steps read this cache to size stage-1 sections and the
   `num_ctx` sent; this module only learns and remembers the number.
   Same shape as catalog/endpoint-served-limits.ts: warmed through a hook, cached with a TTL, never
   rejects, 60 s backoff on failure, one request in flight per key (every concurrent caller waits on
   it), and a caller's abort releases only that caller.
   The native window does not change under a model tag, so the cached value is served stale after the
   TTL (the TTL only decides when the next warm asks again), and a failed re-warm never erases it.
   A leaf: it must not import ollama.ts, ollama-settings.ts or capacity.ts (they import it). */
import { normalizeModelTag } from './ollama-tag.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';

export const OLLAMA_NATIVE_CONTEXT_TTL_MS = 10 * 60_000;
export const OLLAMA_NATIVE_CONTEXT_TIMEOUT_MS = 5_000;
const FAILED_SHOW_BACKOFF_MS = 60_000;

export interface WarmOllamaNativeContextOpts {
  /** The caller's abort signal (pause, client gone): releases this caller only. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Test seam; production uses OLLAMA_NATIVE_CONTEXT_TIMEOUT_MS. */
  timeoutMs?: number;
}

type InFlight = { done: Promise<void>; waiters: number; cancel: AbortController };

/** Last successfully learned value per (base URL, model); `rewarmAt` is when a warm asks again. */
const known = new Map<string, { value: number; rewarmAt: number }>();
/** Until when a failed (base URL, model) is not asked again. */
const backoff = new Map<string, number>();
const inflight = new Map<string, InFlight>();
const ABORTED = Symbol('aborted');

function keyFor(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}|${normalizeModelTag(model)}`;
}

/** The first positive integer `model_info` value whose key ends `.context_length`. The architecture
    prefix varies by model (gemma2., phi3., qwen35.), so the suffix is matched, not a fixed key. */
export function parseNativeContext(show: unknown): number | undefined {
  if (typeof show !== 'object' || show === null) return undefined;
  const info = (show as { model_info?: unknown }).model_info;
  if (typeof info !== 'object' || info === null) return undefined;
  for (const [key, value] of Object.entries(info)) {
    if (key.endsWith('.context_length') && typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  }
  return undefined;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | typeof ABORTED> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return 'the configured Ollama host';
  }
}

async function showInto(
  key: string,
  baseUrl: string,
  model: string,
  opts: WarmOllamaNativeContextOpts,
  listing: AbortSignal,
  cancel: AbortSignal,
): Promise<void> {
  const now = opts.now ?? Date.now;
  try {
    const doFetch = opts.fetchImpl ?? fetch;
    const res = await untilAborted(
      doFetch(`${baseUrl.replace(/\/+$/, '')}/api/show`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: listing,
      }),
      listing,
    );
    if (res === ABORTED) throw new Error(`no answer within ${opts.timeoutMs ?? OLLAMA_NATIVE_CONTEXT_TIMEOUT_MS} ms`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const native = parseNativeContext(await res.json());
    if (native === undefined) throw new Error('the /api/show answer has no model_info context_length');
    known.set(key, { value: native, rewarmAt: now() + OLLAMA_NATIVE_CONTEXT_TTL_MS });
    backoff.delete(key);
  } catch (err) {
    /* Every waiter left (pause, client gone): not a failed lookup. Record nothing, so the next run asks again. */
    if (cancel.aborted) return;
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[ollama] /api/show for ${model} at ${hostOf(baseUrl)} failed (${message}); falling back to the configured num_ctx`,
    );
    backoff.set(key, now() + FAILED_SHOW_BACKOFF_MS);
  }
}

/** Learn `model`'s native context from `baseUrl`'s /api/show. Never rejects. */
export async function warmOllamaNativeContext(
  baseUrl: string,
  model: string,
  opts: WarmOllamaNativeContextOpts = {},
): Promise<void> {
  const now = opts.now ?? Date.now;
  const key = keyFor(baseUrl, model);
  const hit = known.get(key);
  if (hit && now() < hit.rewarmAt) return;
  const until = backoff.get(key);
  if (until !== undefined && now() < until) return;
  if (opts.signal?.aborted) return;
  let run = inflight.get(key);
  if (!run) {
    const cancel = new AbortController();
    const listing = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? OLLAMA_NATIVE_CONTEXT_TIMEOUT_MS), cancel.signal]);
    const entry: InFlight = { done: Promise.resolve(), waiters: 0, cancel };
    entry.done = showInto(key, baseUrl, model, opts, listing, cancel.signal).finally(() => {
      if (inflight.get(key) === entry) inflight.delete(key);
    });
    inflight.set(key, entry);
    run = entry;
  }
  const joined = run;
  joined.waiters += 1;
  try {
    await untilAborted(joined.done, opts.signal);
  } finally {
    joined.waiters -= 1;
    /* An abort releases only this caller; the shared lookup is cancelled once nobody waits on it. */
    if (joined.waiters === 0 && opts.signal?.aborted) joined.cancel.abort();
  }
}

/** The last native context learned for `model` at the current Ollama URL, or undefined. Served stale
    past the TTL: a window does not change under a tag, and a run must not flip its sizing midway. */
export function getCachedOllamaNativeContext(model: string): number | undefined {
  return known.get(keyFor(getResolvedOllamaUrl(), model))?.value;
}

/** `configured`, clamped down to the model's native window when one is cached. Never raises it. */
export function servedNumCtx(model: string, configured: number): number {
  const native = getCachedOllamaNativeContext(model);
  return native !== undefined && native < configured ? native : configured;
}

/** Test-only. */
export function _resetOllamaNativeContextForTest(): void {
  for (const run of inflight.values()) run.cancel.abort();
  inflight.clear();
  known.clear();
  backoff.clear();
}
