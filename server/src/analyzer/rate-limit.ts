/* Per-model rate limiter for the Gemini API. Gates every outbound call —
   primary AND retry — through a triple-dimension bucket: RPM (sliding
   60-s window of request timestamps), TPM (sliding 60-s window of
   {timestamp, tokens} entries — input tokens per minute, since Google's
   TPM doesn't count output), and RPD (daily counter that resets at Pacific
   midnight for Gemini ids (Gemini's reset boundary), UTC midnight for
   OpenAI-compatible endpoint ids).

   The shape exists because retries that bypass the limiter were the
   actual cause of most observed 500/503/429 storms — a 5xx single-retry
   on a 3-s tick during contention pushed three workers past the per-
   minute cap simultaneously, producing more 429s than primaries. Now
   every retry attempts re-acquires.

   Limits pulled from aistudio.google.com/app/rate-limit (free tier,
   2026-05-16). RPM is the typical binding constraint for the Gemini
   models; RPD is the binding constraint for Gemini 2.5 Flash and 3
   Flash preview (20/day). Gemma defaults to a finite 16000 TPM (only
   Infinity when explicitly overridden to `0`/"unlimited" via env or the
   saved analyzerRateLimitsByModel map).
   TPM rarely bites on Flash Lite under normal use but is the safety net
   against outlier long chapters and burst-retry pathology. */

import { AnalysisAbortedError } from './errors.js';
import { inferEngineFromModelId } from './model-id.js';
import { getCachedUserSettings } from '../workspace/user-settings.js';

interface ModelLimits {
  rpm: number;
  /** Total input tokens per minute. `Infinity` only when a model's TPM is
      explicitly overridden to "unlimited" (e.g. Gemma via env `0`/"unlimited", or a saved
      analyzerRateLimitsByModel tpm of 0);
      otherwise always a finite cap. */
  tpm: number;
  rpd: number;
}

const FALLBACK_LIMITS: ModelLimits = { rpm: 5, tpm: 100_000, rpd: 50 };

/* Built-in limits per model id. Values pulled live from AI Studio on
   2026-05-16 — keep in lockstep with the table in
   docs/features/archive/06-analyzer-gemini.md (regression plan) when limits
   change. */
const BUILTIN_LIMITS: Record<string, ModelLimits> = {
  'gemini-3.5-flash-lite': { rpm: 15, tpm: 250_000, rpd: 500 },
  'gemini-3.1-flash-lite': { rpm: 15, tpm: 250_000, rpd: 500 },
  'gemini-3.6-flash': { rpm: 5, tpm: 250_000, rpd: 20 },
  'gemini-3.5-flash': { rpm: 5, tpm: 250_000, rpd: 20 },
  'gemini-3-flash-preview': { rpm: 5, tpm: 250_000, rpd: 20 },
  'gemini-2.5-flash': { rpm: 5, tpm: 250_000, rpd: 20 },
  'gemma-4-31b-it': { rpm: 30, tpm: 16_000, rpd: 14_400 },
  'gemma-4-26b-a4b-it': { rpm: 30, tpm: 16_000, rpd: 14_400 },
};

/* Slug-ify a model id for env-var lookup: lowercase non-alphanum → `_`,
   uppercase. `gemini-3.1-flash-lite` → `GEMINI_3_1_FLASH_LITE`. */
function envSlug(model: string): string {
  return model.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
}

function readEnvNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw.trim().toLowerCase() === 'unlimited') return Infinity;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/* TPM-only sentinel: 0 (and "unlimited") mean "no per-minute gate" (Infinity).
   Needed now that the Gemma builtin TPM is a finite 16000 — otherwise env 0
   would resolve to 16000, not unlimited. RPM/RPD keep readEnvNumber (0 → builtin). */
function readTpmEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const t = raw.trim().toLowerCase();
  if (t === 'unlimited' || t === '0') return Infinity;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function savedPositive(n: number | undefined): number | undefined {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined;
}

/* A saved tpm of 0 means "no per-minute gate", matching the retired rate.tpm.* knobs'
   help text and the env sentinel in readTpmEnv. */
function savedTpm(n: number | undefined): number | undefined {
  return n === 0 ? Infinity : savedPositive(n);
}

/** Limits for one analyzer model id. Gemini ids: env GEMINI_{RPM,TPM,RPD}_<slug> →
    Settings map → BUILTIN_LIMITS → FALLBACK_LIMITS. OpenAI-compatible endpoint ids
    (`openai:<endpointId>::<model>`): Settings map → unlimited; endpoints deliberately
    have no env override (spec non-goal). Read on every acquire, so a saved change is live. */
export function resolveLimits(model: string): ModelLimits {
  const entry = getCachedUserSettings().analyzerRateLimitsByModel[model];
  if (inferEngineFromModelId(model) === 'openai') {
    return {
      rpm: savedPositive(entry?.rpm) ?? Infinity,
      tpm: savedTpm(entry?.tpm) ?? Infinity,
      rpd: savedPositive(entry?.rpd) ?? Infinity,
    };
  }
  const base = BUILTIN_LIMITS[model] ?? FALLBACK_LIMITS;
  const slug = envSlug(model);
  return {
    rpm: readEnvNumber(`GEMINI_RPM_${slug}`) ?? savedPositive(entry?.rpm) ?? base.rpm,
    tpm: readTpmEnv(`GEMINI_TPM_${slug}`) ?? savedTpm(entry?.tpm) ?? base.tpm,
    rpd: readEnvNumber(`GEMINI_RPD_${slug}`) ?? savedPositive(entry?.rpd) ?? base.rpd,
  };
}

/** `acquire()` (below) now gates both Gemini AND OpenAI-compatible endpoint
    models through the same limiter (`analyzerRateLimiter` in
    `transports/openai-transport.ts`), so these two error messages can no
    longer hardcode "Gemini" — an endpoint model hits them too, and a
    message naming the wrong provider or a Gemini-only knob sends the user
    to a setting that doesn't exist for their model. */
function engineLabel(model: string): string {
  switch (inferEngineFromModelId(model)) {
    case 'gemini':
      return 'Gemini';
    case 'openai':
      return 'Endpoint model';
    default:
      return 'Model';
  }
}

function tpmCapHint(model: string): string {
  return inferEngineFromModelId(model) === 'gemini'
    ? 'Lower analyzer.gemini.maxInputTokensPerRequest or raise TPM.'
    : "Lower the endpoint's saved max input tokens per request, or raise its saved TPM limit.";
}

/** Daily-quota exhausted for the given model. The route layer catches
    this and surfaces it to the UI as `code: 'daily_quota'` with the
    `resetAt` time in the detail blob. Distinct from a per-minute 429 —
    no retry on this; the user must switch model or wait. */
export class DailyQuotaExhaustedError extends Error {
  readonly code = 'DAILY_QUOTA_EXHAUSTED';
  constructor(
    public readonly model: string,
    public readonly resetAt: Date,
  ) {
    super(`${engineLabel(model)} ${model} daily quota exhausted — resets at ${resetAt.toISOString()}.`);
    this.name = 'DailyQuotaExhaustedError';
  }
}

/** A single request whose estimated tokens exceed the model's whole finite
    TPM budget can never be satisfied — no amount of waiting frees enough
    headroom. `acquire()` throws this immediately instead of spinning its
    wait loop forever (RC5). */
export class RequestExceedsTpmError extends Error {
  readonly code = 'REQUEST_EXCEEDS_TPM';
  constructor(
    public readonly model: string,
    public readonly estimated: number,
    public readonly cap: number,
  ) {
    super(
      `${engineLabel(model)} ${model}: request estimate ${estimated} tokens exceeds the ${cap} tokens/min cap — ` +
        `no single request can fit. ${tpmCapHint(model)}`,
    );
    this.name = 'RequestExceedsTpmError';
  }
}

interface TpmEntry {
  ts: number;
  tokens: number;
  /** True until `recordActualTokens` reconciles the estimate. The most
      recent un-reconciled entry per model is the one a worker just
      acquired; reconciling updates its tokens with the true count. */
  pending: boolean;
}

interface ModelState {
  rpmWindow: number[]; // sliding 60-s window of acquire timestamps
  tpmWindow: TpmEntry[]; // sliding 60-s window of {ts, tokens}
  rpdCount: number; // requests so far this day (Pacific for Gemini, UTC for endpoints)
  rpdDayKey: string; // 'YYYY-MM-DD' (Pacific for Gemini, UTC for endpoints) — flip resets rpdCount
  /** Hard floor on the next acquire's timestamp, set by recordRejection.
      0 means no override; otherwise acquire waits until Date.now() >=
      this value before checking RPM/TPM. Aligns our view with Google's
      `retry-delay` response when our bookkeeping drifts. */
  blockUntil: number;
  /** Epoch-ms deadline set by recordDailyExhaustion (#5530). 0 means none;
      while `Date.now()` is below it, every acquire for this model rejects
      with DailyQuotaExhaustedError instead of waiting. Separate from
      `blockUntil`, which makes callers sleep. */
  dailyExhaustedUntil: number;
}

/* Gemini's per-day quota (RPD) resets at midnight Pacific time
   (ai.google.dev/gemini-api/docs/rate-limits), not UTC. DST-aware: the
   offset is derived from Intl, never hard-coded. */
const PACIFIC_TZ = 'America/Los_Angeles';
const pacificParts = new Intl.DateTimeFormat('en-US', {
  timeZone: PACIFIC_TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Pacific wall-clock fields of an instant. */
function pacificWall(ms: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of pacificParts.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

function pacificDayKey(now = Date.now()): string {
  const w = pacificWall(now);
  return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`; // 'YYYY-MM-DD'
}

/** Whether `model`'s daily quota rolls over at Pacific midnight. Only Gemini's
    does; OpenAI-compatible endpoint caps (e.g. OpenRouter's free-model daily
    counter) keep the UTC day, as before #5530. */
function usesPacificDay(model: string): boolean {
  return inferEngineFromModelId(model) !== 'openai';
}

function dayKeyFor(model: string, now = Date.now()): string {
  return usesPacificDay(model) ? pacificDayKey(now) : new Date(now).toISOString().slice(0, 10);
}

/** The next instant strictly after `now` at which the Pacific calendar day
    flips (the Gemini daily-quota reset). */
export function nextPacificMidnight(now = Date.now()): Date {
  const w = pacificWall(now);
  const targetDay = Date.UTC(w.y, w.mo - 1, w.d + 1);
  /* Pacific is UTC-8 (PST) or UTC-7 (PDT); midnight never falls in a DST gap,
     so exactly one candidate reads 00:00 on the target day. */
  for (const offsetH of [8, 7]) {
    const cand = targetDay + offsetH * 3_600_000;
    const c = pacificWall(cand);
    if (c.h === 0 && c.mi === 0 && c.s === 0 && Date.UTC(c.y, c.mo - 1, c.d) === targetDay) {
      return new Date(cand);
    }
  }
  return new Date(targetDay + 8 * 3_600_000); // unreachable: PST fallback
}

/** The next instant strictly after `now` at which `model`'s daily quota resets:
    Pacific midnight for Gemini, UTC midnight for endpoint ids. */
export function nextDailyReset(model: string, now = Date.now()): Date {
  if (usesPacificDay(model)) return nextPacificMidnight(now);
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

type ThrottleReason = 'rpm' | 'tpm' | 'rpd' | 'retry-after';

interface AcquireOpts {
  signal?: AbortSignal;
  onWait?: (waitMs: number, reason: ThrottleReason) => void;
}

export class GeminiRateLimiter {
  private readonly state = new Map<string, ModelState>();

  private getState(model: string): ModelState {
    let s = this.state.get(model);
    if (!s) {
      s = {
        rpmWindow: [],
        tpmWindow: [],
        rpdCount: 0,
        rpdDayKey: dayKeyFor(model),
        blockUntil: 0,
        dailyExhaustedUntil: 0,
      };
      this.state.set(model, s);
    } else {
      const today = dayKeyFor(model);
      if (s.rpdDayKey !== today) {
        s.rpdCount = 0;
        s.rpdDayKey = today;
      }
    }
    return s;
  }

  /** Drop entries older than 60 s from both sliding windows. */
  private trim(s: ModelState, now: number): void {
    const cutoff = now - 60_000;
    while (s.rpmWindow.length > 0 && s.rpmWindow[0] <= cutoff) s.rpmWindow.shift();
    while (s.tpmWindow.length > 0 && s.tpmWindow[0].ts <= cutoff) s.tpmWindow.shift();
  }

  /** Sum tokens in the current 60-s TPM window. */
  private tpmSum(s: ModelState): number {
    let n = 0;
    for (const e of s.tpmWindow) n += e.tokens;
    return n;
  }

  /** Acquire one slot for `model`. Blocks (await) until RPM, TPM, RPD
      all have headroom. `estimatedTokens` is the input-token count for
      the call about to be made — added to the TPM window once the slot
      is granted. Re-acquires for each retry; never bypassed.

      Rejects with `DailyQuotaExhaustedError` if today's RPD cap is
      already hit, or if `recordDailyExhaustion` marked the model
      exhausted until a reset time that has not passed yet (#5530), or with `AnalysisAbortedError` if `opts.signal` fires
      mid-wait. */
  async acquire(model: string, estimatedTokens: number, opts: AcquireOpts = {}): Promise<void> {
    if (opts.signal?.aborted) {
      throw new AnalysisAbortedError(`Aborted before acquiring rate-limit slot for ${model}.`);
    }

    const limits = resolveLimits(model);

    // Fail fast: a single request larger than the whole per-minute budget can
    // never be satisfied — do not spin the wait loop forever (RC5).
    if (Number.isFinite(limits.tpm) && estimatedTokens > limits.tpm) {
      throw new RequestExceedsTpmError(model, estimatedTokens, limits.tpm);
    }

    while (true) {
      const s = this.getState(model);
      const now = Date.now();
      this.trim(s, now);

      /* Daily quota recorded by a failed call (#5530): fail every later
         and waiting caller with the recorded reset time rather than
         sleeping toward it. */
      if (s.dailyExhaustedUntil > now) {
        throw new DailyQuotaExhaustedError(model, new Date(s.dailyExhaustedUntil));
      }
      if (s.dailyExhaustedUntil !== 0) s.dailyExhaustedUntil = 0;

      if (s.rpdCount >= limits.rpd) {
        throw new DailyQuotaExhaustedError(model, nextDailyReset(model, now));
      }

      /* recordRejection-imposed hard floor: a 429 from Google with a
         retry-delay overrides our window math until the deadline
         passes. */
      if (s.blockUntil > now) {
        const waitMs = s.blockUntil - now + Math.floor(Math.random() * 200) + 50;
        opts.onWait?.(waitMs, 'retry-after');
        await this.sleep(waitMs, opts.signal);
        continue;
      }

      const rpmOk = s.rpmWindow.length < limits.rpm;
      const tpmOk = this.tpmSum(s) + estimatedTokens <= limits.tpm;

      if (rpmOk && tpmOk) {
        s.rpmWindow.push(now);
        s.tpmWindow.push({ ts: now, tokens: estimatedTokens, pending: true });
        s.rpdCount += 1;
        return;
      }

      /* Compute how long to wait. Pick the shorter of the RPM and TPM
         wait times — whichever clears first lets us re-try. Jitter
         (50–250 ms) keeps parallel workers from re-acquiring in
         lockstep. */
      let waitMs: number;
      let reason: ThrottleReason;
      const rpmWaitMs = rpmOk ? Infinity : 60_000 - (now - s.rpmWindow[0]);
      const tpmWaitMs = tpmOk ? Infinity : computeTpmWait(s, now, estimatedTokens, limits.tpm);
      if (rpmWaitMs <= tpmWaitMs) {
        waitMs = rpmWaitMs;
        reason = 'rpm';
      } else {
        waitMs = tpmWaitMs;
        reason = 'tpm';
      }
      waitMs = Math.max(50, Math.ceil(waitMs)) + Math.floor(Math.random() * 200) + 50;
      opts.onWait?.(waitMs, reason);

      await this.sleep(waitMs, opts.signal);
    }
  }

  /** Sleep `ms` ms, rejecting promptly if `signal` fires. */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new AnalysisAbortedError('Aborted while waiting on rate-limit window.'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Reconcile the most-recent pending TPM reservation for `model` with
      the call's actual `usageMetadata.promptTokenCount`. No-op if the
      model has no pending entry (e.g. the call failed before we could
      account for it; the estimate stays in the window and rolls off
      naturally within 60 s). */
  recordActualTokens(model: string, actualTokens: number): void {
    const s = this.state.get(model);
    if (!s) return;
    for (let i = s.tpmWindow.length - 1; i >= 0; i -= 1) {
      const e = s.tpmWindow[i];
      if (e.pending) {
        e.tokens = Math.max(0, Math.floor(actualTokens));
        e.pending = false;
        return;
      }
    }
  }

  /** Called when Google returned 429 despite our bookkeeping. Sets a
      hard floor on the next acquire — no further requests for this
      model fire until `Date.now() >= now + retryAfterMs`. Aligns our
      view with Google's `retry-delay` when our window math drifts. */
  recordRejection(model: string, retryAfterMs: number | null): void {
    if (!retryAfterMs || retryAfterMs <= 0) return;
    const s = this.getState(model);
    s.blockUntil = Math.max(s.blockUntil, Date.now() + retryAfterMs);
  }

  /** Called when Google reported the DAILY quota exhausted for `model`
      (#5530). Until `resetAt`, every acquire for this model rejects with
      DailyQuotaExhaustedError(model, resetAt) instead of sleeping, so
      queued and later callers fail promptly. Callers already asleep in a
      per-minute wait notice on their next loop pass (at most ~60 s).
      Does not touch `blockUntil`. */
  recordDailyExhaustion(model: string, resetAt: Date): void {
    const s = this.getState(model);
    s.dailyExhaustedUntil = Math.max(s.dailyExhaustedUntil, resetAt.getTime());
  }

  /** For tests only — reset all per-model state. Not exported on the
      barrel. */
  _reset(): void {
    this.state.clear();
  }
}

/* Compute how long until enough tokens roll off the TPM window to fit
   `needed`. Walks entries from oldest to newest summing freed tokens;
   returns the wait until the entry whose expiry frees enough.

   Invariant (upheld by acquire's RC5 fail-fast guard): `needed <= cap`.
   So `surplus = current + needed - cap <= current`, and the running
   `freed` sum reaches `current` — hence `surplus` — before the window is
   exhausted; the in-loop return always fires. Falling out of the loop
   means a caller reached here with `needed > cap` (an unsatisfiable
   request that bypassed the guard); throw as a tripwire rather than
   masking it as a soft-capped wait. Exported for that invariant test. */
export function computeTpmWait(s: ModelState, now: number, needed: number, cap: number): number {
  const current = s.tpmWindow.reduce((sum, e) => sum + e.tokens, 0);
  const surplus = current + needed - cap;
  if (surplus <= 0) return 0; // shouldn't happen — caller already checked
  let freed = 0;
  for (const e of s.tpmWindow) {
    freed += e.tokens;
    if (freed >= surplus) {
      const expiresAt = e.ts + 60_000;
      return Math.max(0, expiresAt - now);
    }
  }
  throw new Error(
    `computeTpmWait invariant violated: needed ${needed} exceeds cap ${cap} — ` +
      `acquire's fail-fast guard should have rejected this request before the wait loop.`,
  );
}

/** Module-level singleton. RPM/TPM/RPD are global per process — sharing
    one limiter across all GeminiAnalyzer instances is the whole point.
    Tests reach in via `_reset()`. */
export const geminiRateLimiter = new GeminiRateLimiter();

/** #3084 — the one model-keyed analyzer limiter (Gemini, endpoints, persona). */
export const analyzerRateLimiter = geminiRateLimiter;
