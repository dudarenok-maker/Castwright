/* #3084 W3 — TTS capacity eviction for OpenAI-compatible analyzer endpoints. When the
   sidecar denies admission on a card, endpoints assigned to that card (or to 'any') are
   asked to unload through their saved Unload URL: one POST per model that has served the
   endpoint (P3), each re-checked against the endpoint's run/call busy state immediately
   before it is sent (P1). No VRAM figure exists for endpoints, so the caller does not gate
   this on analyzerEvictWouldHelp; it re-probes capacity after. */
import { createHash } from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { getCachedUserSettings, type UserSettings } from '../workspace/user-settings.js';
/* Known secrets through 3b's leaf gate, never from user-settings.ts (A9). */
import { knownAnalyzerSecrets } from '../analyzer/known-secrets-gate.js';
import { keyOriginMatches, resolveUnloadUrl, type AnalyzerEndpoint } from '../workspace/analyzer-endpoints.js';
import { redactKnownSecrets } from '../analyzer/redact.js';
import { forgetEndpointModel, servedModels as defaultServedModels } from '../analyzer/transports/endpoint-runtime.js';
import { isEndpointBusy as defaultIsEndpointBusy } from '../analyzer/analyzer-concurrency.js';

/** Test-only-visible-by-name; production always uses this. Matches SERVED_LIMITS_WARMUP_TIMEOUT_MS's
    shape (a named, exported per-call bound), not its value — this is a POST, not a listing.
    Was 30_000: a slow/hanging unload endpoint could be re-POSTed on every poll of one admission
    at up to 30 s each (found in review). The per-(endpoint, model) attempt slot below is what stops
    the re-POSTing; this bound only shortens each one. It applies to each request: an LM Studio model
    that asks for `instance_id` costs two (probe + retry), up to ~20 s (#4993). */
export const ENDPOINT_UNLOAD_TIMEOUT_MS = 10_000;

/** #4995 — on the outside-usage path (`limits`), a POST is not started with less than this left of the phase
    budget: it could only be cut short, and a cut-short POST proves nothing about the endpoint. */
const MIN_PHASE_POST_MS = 2_000;

/** #5026 — on the outside-usage path, an (endpoint, model) whose unload request failed is not sent again until its
    own pause ends: this long after the first failure, ... */
export const ENDPOINT_UNLOAD_PAUSE_BASE_MS = 30_000;
/** ... which doubles each time it fails again within `ENDPOINT_UNLOAD_PAUSE_RESET_MS` of the END of its previous
    pause, up to this cap ... */
export const ENDPOINT_UNLOAD_PAUSE_MAX_MS = 600_000;
/** ... and starts over at the base after this long without a failure. A 2xx or a not-held answer clears it. */
export const ENDPOINT_UNLOAD_PAUSE_RESET_MS = 600_000;

/** What one admission learned about one endpoint, read by endpointUnloadNotes (A6). */
export interface EndpointUnloadOutcome {
  /** POSTs answered 2xx — the server no longer holds that model. */
  freed: number;
  /** POSTs answered with any other status (a 404 included — an unknown model or a wrong
      route, #4980), or thrown (a timeout included). Not counted here: `notHeld`, and a failed
      model-less POST (`noModelFailed`). */
  failed: number;
  /** POSTs the server refused because it does not hold that model any more ("model is not running" /
      "is not loaded"): nothing was freed and nothing failed. */
  notHeld: number;
  /** Model-less `{}` POSTs (nothing had served) that were refused: with no model name to send, a server
      that needs one cannot have been asked, so the URL is not known to be wrong. */
  noModelFailed: number;
  /** Requests not sent on the outside-usage path because that (endpoint, model)'s earlier unload failed and its
      pause has not ended (#5026). */
  paused: number;
  /** Skipped as busy at least once in this admission. */
  busy: boolean;
}

const UNLOAD_BODY_READ_LIMIT = 8_192;

/** The first UNLOAD_BODY_READ_LIMIT bytes of a body as text; never throws. */
async function readBounded(res: Response): Promise<string> {
  try {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < UNLOAD_BODY_READ_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    return Buffer.concat(chunks).toString('utf8').slice(0, UNLOAD_BODY_READ_LIMIT);
  } catch {
    return '';
  }
}

/** True when the text is a JSON object with a top-level `error` (anything else, non-JSON included, is not). */
function isErrorObject(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'error' in parsed;
  } catch {
    return false;
  }
}

/** True when a non-2xx answer's JSON body says the server does not hold the model: router-mode llama-server
    answers 400 `model is not running`, LM Studio 404 `… is not loaded`. A bare route 404 and `model is not
    found` (an unknown model) are not this — they stay failures (#4980 D3). */
function isNotHeldAnswer(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { error?: unknown } | null;
    const said = parsed?.error;
    const message = typeof said === 'string' ? said : said && typeof (said as { message?: unknown }).message === 'string' ? (said as { message: string }).message : '';
    return /not running|not loaded/i.test(message);
  } catch {
    return false;
  }
}

/** True when a 400 answer's JSON error names `instance_id` as the missing parameter (LM Studio's unload route, #4993). */
function wantsInstanceId(text: string): boolean {
  try {
    const said = (JSON.parse(text) as { error?: unknown } | null)?.error;
    if (said && typeof said === 'object' && (said as { param?: unknown }).param === 'instance_id') return true;
    const message = typeof said === 'string' ? said : said && typeof (said as { message?: unknown }).message === 'string' ? (said as { message: string }).message : '';
    return /instance_id/i.test(message) && /required|missing/i.test(message);
  } catch {
    return false;
  }
}

/** One attempt slot per (endpoint, model) per admission. `model` is undefined only when nothing has served the endpoint. */
function attemptKey(endpointId: string, model: string | undefined): string {
  return `${endpointId}::${model ?? ''}`;
}

/* #5026 — module-level, keyed by attemptKey(endpoint, model), the resolved unload URL and an 8-hex sha256 fingerprint of the stored API key (never the key), so it outlasts one admission. `until` is when the
   current pause ends; `failUntil` / `failLen` are the end and length of the last failure's pause: the streak the next
   failure doubles. The entry outlives `until` by ENDPOINT_UNLOAD_PAUSE_RESET_MS. */
const unloadPauses = new Map<string, { until: number; failUntil: number; failLen: number }>();

function pruneUnloadPauses(nowMs: number): void {
  for (const [key, p] of unloadPauses) if (p.until + ENDPOINT_UNLOAD_PAUSE_RESET_MS <= nowMs) unloadPauses.delete(key);
}

function isUnloadPaused(key: string, nowMs: number): boolean {
  pruneUnloadPauses(nowMs);
  const p = unloadPauses.get(key);
  return p !== undefined && p.until > nowMs;
}

/* An unload request for `key` just failed: start its pause, or double the previous one. */
function startUnloadPause(key: string, nowMs: number): void {
  pruneUnloadPauses(nowMs);
  const prev = unloadPauses.get(key);
  const streak = prev !== undefined && nowMs - prev.failUntil <= ENDPOINT_UNLOAD_PAUSE_RESET_MS;
  const length = streak ? Math.min(prev.failLen * 2, ENDPOINT_UNLOAD_PAUSE_MAX_MS) : ENDPOINT_UNLOAD_PAUSE_BASE_MS;
  unloadPauses.set(key, { until: nowMs + length, failUntil: nowMs + length, failLen: length });
}

/** Test-only: forget every (endpoint, model) unload pause. Never called in production. */
export function __resetEndpointUnloadPausesForTest(): void {
  unloadPauses.clear();
}

function outcomeFor(outcomes: Map<string, EndpointUnloadOutcome> | undefined, endpointId: string): EndpointUnloadOutcome | undefined {
  if (!outcomes) return undefined;
  let outcome = outcomes.get(endpointId);
  if (!outcome) {
    outcome = { freed: 0, failed: 0, notHeld: 0, noModelFailed: 0, paused: 0, busy: false };
    outcomes.set(endpointId, outcome);
  }
  return outcome;
}

export function endpointsSharingDevice(endpoints: AnalyzerEndpoint[], deviceKey: string): AnalyzerEndpoint[] {
  return endpoints.filter((e) => e.gpu === 'any' || e.gpu === deviceKey);
}

export async function evictEndpointsOnDevice(
  deviceKey: string,
  deps: {
    fetch?: typeof undiciFetch;
    settings?: () => UserSettings;
    servedModels?: (endpointId: string) => readonly string[];
    isEndpointBusy?: (endpointId: string) => boolean;
    /** Endpoints already logged as busy in THIS admission (one set per withCapacityRetry
        call, Task 3d.3): a 30-poll wait behind a busy endpoint logs one line, not thirty. */
    loggedBusy?: Set<string>;
    /** Attempt slots already spent in THIS admission, keyed by attemptKey(endpoint, model)
        (one set per withCapacityRetry call, Task 3d.3). The sole bound on the lever: at most
        one ATTEMPT per (endpoint, model) per admission. An attempt is one POST, or two when the
        server asks for `instance_id` (probe + retry, #4993). A probe whose retry is skipped because
        the endpoint turned busy hands its slot back (the entry is deleted), so it may be sent again
        on a later poll. There is no latch (A1). On the outside-usage path (`outsideUsage`) a failed
        model is then also paused across admissions (#5026, ENDPOINT_UNLOAD_PAUSE_BASE_MS). */
    attemptedEndpoints?: Set<string>;
    /** Per-endpoint outcomes for the give-up notes (one map per withCapacityRetry call, A6). */
    endpointOutcomes?: Map<string, EndpointUnloadOutcome>;
    /** "The server no longer holds this model" — defaults to endpoint-runtime's
        forgetEndpointModel (w3ab). `model` undefined clears the endpoint's whole set. */
    forgetServedModel?: (endpointId: string, model: string | undefined) => void;
    /** #4995 — the outside-usage path (the card is full because of OTHER processes). Narrower than
        today's: only endpoints whose `gpu` is exactly this card (`any` too when `allowAny`, i.e. a
        single-CUDA-device box), and only per-model POSTs for models on record — the model-less `{}`
        POST (llama-swap's unload-everything) is never sent. A model whose POST failed is skipped
        until its pause ends (#5026). Absent = today's behaviour, unchanged. */
    outsideUsage?: { allowAny: boolean };
    /** #4995 — the outside-usage phase's own bounds. `deadline` (ms on `now`) is checked before each
        POST (past it, the lever stops and reports what it did) and caps each POST's timeout to the
        time left; `signal` is the caller's abort signal: checked before each POST, raced with each
        one, and rethrown (never counted as a failed unload). */
    limits?: { deadline: number; signal?: AbortSignal; now?: () => number };
  } = {},
): Promise<{ attempted: number; unloaded: number }> {
  const doFetch = deps.fetch ?? undiciFetch;
  const settings = (deps.settings ?? getCachedUserSettings)();
  const served = deps.servedModels ?? defaultServedModels;
  const isBusy = deps.isEndpointBusy ?? defaultIsEndpointBusy;
  const forgetServed = deps.forgetServedModel ?? forgetEndpointModel;
  const { loggedBusy, attemptedEndpoints, endpointOutcomes } = deps;
  /* P22: an unload server may echo the Authorization header. Redact against every analyzer
     credential this process holds AND every key in the settings this call read (an injected
     settings object is never in the cache). */
  const secrets = [...knownAnalyzerSecrets(), ...Object.values(settings.analyzerEndpointKeys).map((k) => k.key)];
  const safe = (text: string): string => redactKnownSecrets(text, secrets);
  let attempted = 0;
  /* N1: only a 2xx freed memory, so only a 2xx makes the capacity loop retry admission at once. */
  let unloaded = 0;
  const outside = deps.outsideUsage;
  const candidates = outside
    ? settings.analyzerEndpoints.filter((e) => e.gpu === deviceKey || (outside.allowAny && e.gpu === 'any'))
    : endpointsSharingDevice(settings.analyzerEndpoints, deviceKey);
  const limits = deps.limits;
  const nowMs = limits?.now ?? Date.now;
  const throwIfAborted = (): void => {
    if (limits?.signal?.aborted) throw limits.signal.reason ?? new DOMException('capacity poll aborted', 'AbortError');
  };
  /* Time left for one POST: the usual bound, capped to the phase's remaining budget. */
  const postTimeoutMs = (): number => (limits ? Math.min(ENDPOINT_UNLOAD_TIMEOUT_MS, limits.deadline - nowMs()) : ENDPOINT_UNLOAD_TIMEOUT_MS);
  /* True when the budget left, not the usual per-POST bound, set the timeout of the POST now in flight. */
  let postClipped = false;
  const isTimeoutOrAbort = (err: unknown): boolean => {
    const name = (err as { name?: string } | null)?.name;
    return name === 'TimeoutError' || name === 'AbortError';
  };
  let outOfTime = false;
  for (const endpoint of candidates) {
    if (outOfTime) break;
    if (!endpoint.unloadUrl) continue;
    /* P3: one POST per served model. A URL without `{model}` is POSTed once per served model too
       (#4980: a server such as router-mode llama-server takes the model from the JSON body), and
       once with no model when nothing has served — the shape llama-swap's unload-everything route
       answers 200 to. servedModels returns a copy (w3ab), so forgetServed below cannot change what
       this loop walks. */
    const servedNow = served(endpoint.id);
    /* Once a per-model POST has run for this endpoint in this admission, the model-less one is not sent on a
       later poll: the served set is empty because that POST freed the model, and `{}` would be a spurious failure.
       (A busy handback deletes the slot, so it also clears this record.) */
    const sentPerModel = [...(attemptedEndpoints ?? [])].some((k) => k.startsWith(`${endpoint.id}::`) && k.length > endpoint.id.length + 2);
    const models: ReadonlyArray<string | undefined> =
      endpoint.unloadUrl.includes('{model}') || servedNow.length > 0 ? servedNow : sentPerModel || outside ? [] : [undefined];
    const stored = settings.analyzerEndpointKeys[endpoint.id];
    for (const model of models) {
      /* A1: the slot is per (endpoint, model), and both the read and the write are INSIDE this
         loop. A per-endpoint skip abandoned models 2..N of a {model} URL; a whole-admission
         latch abandoned every other endpoint on the card. */
      const key = attemptKey(endpoint.id, model);
      if (attemptedEndpoints?.has(key)) continue;
      const url = resolveUnloadUrl(endpoint, model);
      /* #5026: still paused after a failed unload: nothing is sent and no slot is spent. The pause is keyed on the
         resolved URL and a fingerprint of the API key too (never the key itself), so a fixed Unload URL or a corrected
         key is a different request and goes out at once. */
      const pauseKey = `${key}::${url ?? ''}::${stored ? createHash('sha256').update(stored.key).digest('hex').slice(0, 8) : ''}`;
      if (outside && isUnloadPaused(pauseKey, nowMs())) {
        const outcome = outcomeFor(endpointOutcomes, endpoint.id);
        if (outcome) outcome.paused += 1;
        continue;
      }
      if (!url) continue;
      if (stored && !keyOriginMatches(stored, url)) continue;
      throwIfAborted();
      if (limits && postTimeoutMs() < MIN_PHASE_POST_MS) {
        outOfTime = true;
        break;
      }
      const outcome = outcomeFor(endpointOutcomes, endpoint.id);
      /* P1: re-checked immediately before EACH POST — a run or call may have started while
         the previous POST was blocked on the server stopping a model. */
      if (isBusy(endpoint.id)) {
        if (outcome) outcome.busy = true;
        if (!loggedBusy?.has(endpoint.id)) {
          console.info(`[gpu] analyzer endpoint "${endpoint.name}" is busy; not unloading it`);
          loggedBusy?.add(endpoint.id);
        }
        break; // no slot spent: this endpoint's remaining models stay eligible on a later poll
      }
      attempted++;
      /* Marked BEFORE the fetch: a POST that hangs past the timeout must still spend its slot. */
      attemptedEndpoints?.add(key);
      try {
        /* #4980: every server gets the model as a JSON body; llama-swap ignores it, router-mode
           llama-server requires it. */
        const post = (body: Record<string, string>): ReturnType<typeof undiciFetch> => {
          const ms = Math.max(1, postTimeoutMs());
          postClipped = limits !== undefined && ms < ENDPOINT_UNLOAD_TIMEOUT_MS;
          const timeout = AbortSignal.timeout(ms);
          return doFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(stored ? { Authorization: `Bearer ${stored.key}` } : {}) },
            body: JSON.stringify(body),
            signal: limits?.signal ? AbortSignal.any([timeout, limits.signal]) : timeout,
          });
        };
        let res = await post(model === undefined ? {} : { model });
        let readBody: string | undefined;
        if (model !== undefined && res.status === 400) {
          readBody = await readBounded(res);
          if (wantsInstanceId(readBody)) {
            /* #4993: LM Studio's unload route takes `{"instance_id"}` and refuses `{"model"}` with a 400 that
               says so. Same attempt slot, one retry; the first 400 is a probe, not an outcome. Re-checked for
               busy like every POST (P1): if a run started meanwhile, hand the slot back so a later poll of
               this admission can probe and retry again, and skip the endpoint's remaining models as usual. */
            if (isBusy(endpoint.id)) {
              attempted--;
              attemptedEndpoints?.delete(key);
              if (outcome) outcome.busy = true;
              if (!loggedBusy?.has(endpoint.id)) {
                console.info(`[gpu] analyzer endpoint "${endpoint.name}" is busy; not unloading it`);
                loggedBusy?.add(endpoint.id);
              }
              break;
            }
            /* The first POST answered but ate the phase's budget (or left less than the floor): a retry would be
               cut short and recorded as a failed unload although the server answered. Send nothing, record
               nothing, and hand the slot back like the busy case above. */
            if (limits && postTimeoutMs() < MIN_PHASE_POST_MS) {
              attempted--;
              attemptedEndpoints?.delete(key);
              outOfTime = true;
              break;
            }
            console.info(`[gpu] analyzer endpoint "${endpoint.name}" wants instance_id to unload ${model}; retrying in that form`);
            res = await post({ instance_id: model });
            readBody = undefined;
          }
        }
        const okBody = res.ok ? await readBounded(res) : '';
        if (res.ok && !isErrorObject(okBody)) {
          /* #4980: a 404 is a failure, not "already gone" — llama-swap answers 200 for a model that is
             not running; 404 means an unknown model or a wrong route. Only a 2xx removes the model
             from the served set; a failed one stays in it and is re-POSTed once per later admission,
             exactly like a 500 — except on the outside-usage path, where a failed model is then
             paused (#5026) and re-POSTed only by an admission after the pause ends. */
          if (outside) unloadPauses.delete(pauseKey);
          forgetServed(endpoint.id, model);
          if (outcome) outcome.freed += 1;
          unloaded++;
          console.info(`[gpu] analyzer endpoint "${endpoint.name}" no longer holds ${model ?? 'any model'} (HTTP ${res.status})`);
        } else {
          const body = res.ok ? okBody : (readBody ?? (await readBounded(res)));
          if (!res.ok && model !== undefined && isNotHeldAnswer(body)) {
            /* The server holds nothing under that name any more (it evicted the model itself, or was
               restarted). No memory was freed — `unloaded` stays put, so admission is not retried on its
               account — and nothing failed: forget it so it is not re-POSTed on every later admission. */
            if (outside) unloadPauses.delete(pauseKey);
            forgetServed(endpoint.id, model);
            if (outcome) outcome.notHeld += 1;
            console.info(`[gpu] analyzer endpoint "${endpoint.name}" does not hold ${model} (HTTP ${res.status}); nothing to unload`);
          } else {
            if (outside) startUnloadPause(pauseKey, nowMs());
            if (outcome) {
              if (model === undefined) outcome.noModelFailed += 1;
              else outcome.failed += 1;
            }
            /* Redact BEFORE truncating, so a key the cut would halve cannot survive. */
            console.warn(`[gpu] unload request for analyzer endpoint "${endpoint.name}" returned ${res.status}: ${safe(body).slice(0, 300)}`);
          }
        }
      } catch (err) {
        /* A caller abort is not a failed unload: surface it exactly as an abort during doPost surfaces. */
        throwIfAborted();
        /* The POST was cut short by the phase's budget, not by its own 10 s bound: it says nothing about the
           endpoint, so record nothing and hand the slot back (an endpoint-side failure is still a failure). */
        if (limits && postClipped && (isTimeoutOrAbort(err) || nowMs() >= limits.deadline)) {
          attempted--;
          attemptedEndpoints?.delete(key);
          outOfTime = true;
          break;
        }
        /* Only the unload fetch runs here: no stage call, so no stop-the-run error (P20) can reach it. */
        /* A throw means the server did not answer at all, so "check the URL and that it is answering" is right even with no model named. */
        if (outside) startUnloadPause(pauseKey, nowMs());
        if (outcome) outcome.failed += 1;
        console.warn(safe(`[gpu] unload request for analyzer endpoint "${endpoint.name}" failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }
  return { attempted, unloaded };
}

/** Give-up notes for NoCapacityError (A6): every sharing endpoint still holding the card, with its
    cause, first match wins. The `{model}`-with-nothing-served case (N2 — the shape a restart
    produces) is checked LAST, because a successful unload also empties the served set. */
export function endpointUnloadNotes(
  deviceKey: string,
  settings: UserSettings = getCachedUserSettings(),
  served: (endpointId: string) => readonly string[] = defaultServedModels,
  outcomes?: ReadonlyMap<string, EndpointUnloadOutcome>,
  /** #4995 — the notes are for the outside-usage path (nothing waited, nothing retries, no model-less POST was
      sent): wording that advises waiting for a busy endpoint, or a URL without `{model}`, is left out. */
  outside = false,
): string[] {
  return endpointsSharingDevice(settings.analyzerEndpoints, deviceKey).flatMap((e) => {
    const outcome = outcomes?.get(e.id);
    const busyNote = (name: string): string =>
      outside
        ? `Analyzer endpoint "${name}" shares this card but was busy, so Castwright did not unload it.`
        : `Analyzer endpoint "${name}" shares this card but was busy for the whole wait — an analysis, script review or Test was using it — so Castwright did not unload it. Let that finish, or move the endpoint to another card.`;
    if (!e.unloadUrl) {
      return [
        `Analyzer endpoint "${e.name}" shares this card but has no Unload URL, so Castwright could not free it — set "Unload URL" for it in Model Manager → Analyzer endpoints.`,
      ];
    }
    if (outcome && outcome.busy && outcome.freed === 0 && outcome.failed === 0 && outcome.notHeld === 0 && outcome.noModelFailed === 0) {
      /* Busy for one model and paused for another: say both, or the failing Unload URL goes unmentioned. */
      return [
        outcome.paused > 0
          ? `${busyNote(e.name)} Its unload requests for another model failed recently, so Castwright did not send those again this time — check its Unload URL and that the server is answering.`
          : busyNote(e.name),
      ];
    }
    if (outcome && outcome.paused > 0 && outcome.freed === 0 && outcome.failed === 0 && outcome.notHeld === 0) {
      return [
        `Analyzer endpoint "${e.name}" shares this card, but its unload requests failed recently, so Castwright did not send them again this time — check its Unload URL and that the server is answering.`,
      ];
    }
    if (outcome && outcome.failed > 0 && outcome.freed === 0 && outcome.notHeld === 0) {
      return [
        `Analyzer endpoint "${e.name}" shares this card, but every unload request Castwright sent it failed — check its Unload URL and that the server is answering.`,
      ];
    }
    /* The outcome counters only say what happened at some point during the wait; what is true NOW is the record. */
    const stillOnRecord = served(e.id).length > 0;
    if (outcome && outcome.freed > 0) {
      const remainder = [
        ...(outcome.failed > 0 ? [`${outcome.failed} unload request(s) failed — check its Unload URL and that the server is answering`] : []),
        ...(outcome.paused > 0 ? [`${outcome.paused} unload request(s) not sent because earlier ones failed`] : []),
        ...(stillOnRecord && outcome.busy ? ['it was also busy, so Castwright did not try every model'] : []),
      ];
      return [
        remainder.length > 0
          ? `Analyzer endpoint "${e.name}" shares this card; Castwright unloaded ${outcome.freed} model(s) on it and the card was still short of memory, but ${remainder.join('; ')}.`
          : `Analyzer endpoint "${e.name}" shares this card; Castwright unloaded ${outcome.freed} model(s) on it and the card was still short of memory — free VRAM elsewhere or move the endpoint to another card.`,
      ];
    }
    if (outcome && outcome.notHeld > 0) {
      /* "Something else holds the card" is only the conclusion when not-held is the whole story: a failed unload
         or a model skipped as busy may still be on the card. */
      const others = [
        ...(outcome.failed > 0 ? [`${outcome.failed} other unload request(s) failed — check its Unload URL and that the server is answering`] : []),
        ...(outcome.paused > 0 ? [`${outcome.paused} unload request(s) not sent because earlier ones failed`] : []),
        ...(stillOnRecord && outcome.busy ? ['it was also busy, so Castwright did not try every model'] : []),
        ...(outcome.noModelFailed > 0 ? ['a request with no model name was refused'] : []),
      ];
      const held = `its server answered that it no longer holds ${outcome.notHeld} model(s) Castwright had on record`;
      return [
        others.length > 0
          ? `Analyzer endpoint "${e.name}" shares this card, but ${held}; ${others.join('; ')}.`
          : `Analyzer endpoint "${e.name}" shares this card, but ${held}, so there was nothing left to unload — something else is holding the card: free VRAM elsewhere or move the endpoint to another card.`,
      ];
    }
    /* A model-less POST that was refused: a server that needs a model name (router-mode llama-server) could
       not be asked, which is not the same as a wrong URL. An empty served set also follows a successful unload
       or a not-held answer, so this claims only that Castwright has no model on record. */
    if (outcome && outcome.noModelFailed > 0 && outcome.failed === 0) {
      if (stillOnRecord) {
        /* A run recorded a model after the refused {}: it is in use, so do not say none is on record and do not
           advise unloading it on the server. */
        return [
          busyNote(e.name),
        ];
      }
      return [
        `Analyzer endpoint "${e.name}" shares this card, but Castwright has no model on record for it (none has run since Castwright started, or the ones that did were already unloaded or reported gone), so there was no model name to send, and a server that needs one (llama-server in router mode) could not be asked — if the server still holds a model, unload it on the server.`,
      ];
    }
    if (e.unloadUrl.includes('{model}') && !stillOnRecord) {
      return [
        `Analyzer endpoint "${e.name}" shares this card, but Castwright has no model on record for it (none has run since Castwright started, or the ones that did were already unloaded or reported gone), so its Unload URL had no model name to use — if the server still holds a model, unload it on the server${outside ? '' : ', or use an Unload URL without "{model}" if that server unloads everything at once'}.`,
      ];
    }
    return [];
  });
}
