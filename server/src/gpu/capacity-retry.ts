/* Reusable no-capacity retry loop (Task 5, #1720). Extracted from
   SidecarTtsProvider.postWithCapacityRetry so both the /synthesize path and
   the sidecar-load admission path (Task 6) share ONE evict-once-then-bounded-
   poll policy.

   CONTRACT (deliberately different from the old private method): given a
   `doPost` that returns a Response, `withCapacityRetry` retries only a genuine
   `noCapacity` 503 (`{ noCapacity: true, neededMb, deviceKey }`). On an ok
   response OR any non-`noCapacity` failure (poisoned CUDA, other 5xx, 4xx), it
   RETURNS that Response unchanged — the CALLER applies its own error handling
   (e.g. the TTS wrapper runs throwForResponse; the load route reads the body).
   It throws only NoCapacityError after `maxAttempts`, or the abort reason if
   the signal fires during a poll wait. */

import { capacityProbe as defaultCapacityProbe, type CapacityProbe } from './capacity-probe.js';
import {
  evictOllama as defaultEvictOllama,
  analyzerEvictWouldHelp as defaultAnalyzerEvictWouldHelp,
  readOllamaResidency as defaultReadOllamaResidency,
} from '../analyzer/ollama-residency.js';
import { getAnalyzerConcurrencyStats } from '../analyzer/analyzer-concurrency.js';
import {
  evictEndpointsOnDevice,
  endpointUnloadNotes as defaultEndpointUnloadNotes,
  type EndpointUnloadOutcome,
  __resetEndpointUnloadPausesForTest,
} from './endpoint-eviction.js';
import { NoCapacityError } from '../tts/tts-errors.js';
import type { TtsEngine } from '../tts/model-keys.js';
import { describeVramBlockers, type VramBlocker } from './describe-vram-blockers.js';
import {
  probeSidecarHealthIfRegistered,
  type SidecarHealthSnapshot,
} from './sidecar-health-gate.js';
import {
  inFlightDesignMintCounts,
  inFlightSpliceCount,
  isGenerationKnownActive,
  isRepairOnlyKnownActive,
  type QuietPollState,
} from './active-generation-gate.js';
import { getKnob } from '../config/registry.js';
import { configValue, resolveKnob } from '../config/resolver.js';
import { isAnyAnalyzerRunBusy, isAnyBulkDesignBusy } from '../tts/design-lock.js';
import { getCachedUserSettings } from '../workspace/user-settings.js';

/* Bounded poll for the no-capacity retry loop. GPU_CAPACITY_POLL_MS is the
   wait between admission checks; GPU_CAPACITY_MAX_ATTEMPTS bounds the total
   wait (default 30 * 2s = ~60s) before giving up and surfacing NoCapacityError. */
const GPU_CAPACITY_POLL_MS = (() => {
  const raw = Number(process.env.GPU_CAPACITY_POLL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 2_000;
})();
const GPU_CAPACITY_MAX_ATTEMPTS = (() => {
  const raw = Number(process.env.GPU_CAPACITY_MAX_ATTEMPTS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 30;
})();

/* Extended attempt budget that applies ONLY once the generic maxAttempts
   bound is reached AND the sidecar reports a resident/in-flight VoiceDesign
   (#2678 Task 3). A real design run legitimately outlasts the normal ~60s
   admission window — the sidecar's own unload_design() waits up to ~150s for
   an in-flight design before evicting it (server/tts-sidecar/main.py, see
   unload_design's header) — so a render blocked behind one should keep
   waiting rather than surface NoCapacityError. This budget is consulted at
   most once per call (see the isDesignResident check in withCapacityRetry);
   it never widens the timeout for a denial that was never design-blocked. */
const GPU_CAPACITY_DESIGN_MAX_ATTEMPTS = (() => {
  const raw = Number(process.env.GPU_CAPACITY_DESIGN_MAX_ATTEMPTS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 100; // ~200s on top of the generic ~60s budget above (~258s total wait, not ~200s — see withCapacityRetry's attempt accounting)
})();

/* GPU-queue status surface (server/src/routes/gpu-queue.ts) — counts ops
   currently parked in the no-capacity poll-wait below, giving the frontend
   "Queued (N ahead)" pill something to read now that gpuSemaphore is gone.
   Incremented just before an op's first poll wait; decremented once that op
   leaves the wait, however it resolves (succeeds, evicts-then-retries-ok, or
   throws NoCapacityError). */
let _capacityWaiters = 0;

/** Current count of ops parked in the no-capacity poll-wait. Read by
    server/src/routes/gpu-queue.ts (via a re-export from ../tts/sidecar.ts) for
    the /api/gpu/queue payload. */
export function getCapacityWaiterCount(): number {
  return _capacityWaiters;
}

/* Marker distinguishing "the CALLER's own hard-timeout AbortController fired"
   (currently only /api/sidecar/load's 90s ceiling, server/src/routes/
   sidecar-health.ts) from every other reason `opts.signal` can abort for —
   most importantly a user Pause or a regen-displacement abort on the
   synthesis path (server/src/routes/generation.ts's `chapterCtrl`), which
   shares this same `withCapacityRetry` call via server/src/tts/sidecar.ts.
   Both cases produce a `DOMException(..., 'AbortError')`, so `.name` alone
   can't tell them apart — only a caller that OPTS IN by aborting with a
   reason created via `createHardTimeoutAbortReason()` gets converted to
   `NoCapacityError` below; every other abort (the default, safe case) is
   rethrown as a plain AbortError so a route's own pause-detection (e.g.
   generation.ts's `name === 'AbortError'` check) still sees it (#2678
   re-review N3 — a Pause during the extended design-wait was previously
   surfacing as a fatal `vram-spill` instead of a clean pause). */
const HARD_TIMEOUT_ABORT_MARKER = Symbol('capacityRetryHardTimeoutAbort');

/** Creates an abort reason for a caller's own hard-timeout `AbortController`
    (e.g. /api/sidecar/load's 90s ceiling) that should be converted to
    `NoCapacityError` if it fires while `withCapacityRetry` is polling on the
    extended design-wait budget. Keeps `.name === 'AbortError'` so any other
    code inspecting the error shape (e.g. sidecar-health.ts's own `isTimeout`
    check) is unaffected — only `withCapacityRetry`'s catch block below reads
    the marker. Do NOT use this for a signal that can also fire for a user
    Pause or a regen-displacement (e.g. generation.ts's `chapterCtrl`) — those
    must remain unmarked so they pass through as a plain AbortError. */
export function createHardTimeoutAbortReason(message = 'capacity-retry caller timeout'): DOMException {
  const reason = new DOMException(message, 'AbortError');
  Object.defineProperty(reason, HARD_TIMEOUT_ABORT_MARKER, { value: true });
  return reason;
}

/** Exported so tests can assert the ACTUAL marker-checking logic recognises a
    given abort reason, rather than only comparing `.name`/`.message` — a
    same-shape-but-unmarked `DOMException('msg', 'AbortError')` would pass a
    shape-only comparison while failing this one (#2678 review finding F3). */
export function isHardTimeoutAbort(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as Record<symbol, unknown>)[HARD_TIMEOUT_ABORT_MARKER] === true;
}

/* #4995 — outside-usage protocol. The sidecar reports a driver-wide free-VRAM figure and, for a
   caller that opts in (`X-Capacity-Foreign: refuse`), answers an ADVISORY refusal
   (`foreignOnly: true`) when the card the op would load onto is really full because of OTHER
   processes. withCapacityRetry alone decides these headers; callers only forward what they are
   handed. */
const FOREIGN_REFUSE_HEADER = 'X-Capacity-Foreign';
const FOREIGN_ALLOW_HEADER = 'X-Capacity-Foreign-Allow';
/* #6417 — sent on every post after this call's levers have run and freed nothing (the post that
   follows the poll wait). The sidecar refuses a Qwen op that does not fit beside the other resident
   Qwen tier until it sees this, so an analyzer or other model Node can free is freed first; only
   this retry is admitted beside that tier. */
const CAPACITY_RETRY_HEADER = 'X-Capacity-Retry';
/** After an outside-usage phase for a card, later calls send the card in `X-Capacity-Foreign-Allow` and run no
    levers for it. A SUCCESSFUL phase (a lever unloaded something and the re-post that follows it was admitted: the
    card really came free) starts a FLAT back-off of this length, does not escalate and clears the card's failure
    streak. An UNSUCCESSFUL phase (nothing could be unloaded, the re-post was refused again, or the levers threw)
    starts one of this length for the first, ... */
export const FOREIGN_BACKOFF_BASE_MS = 30_000;
/** ... which doubles each time an unsuccessful phase for the card ends within `FOREIGN_BACKOFF_RESET_MS` of the END of
    the previous unsuccessful one's back-off, up to this cap ... */
export const FOREIGN_BACKOFF_MAX_MS = 600_000;
/** ... and starts over at the base after this long without an unsuccessful phase for the card. */
export const FOREIGN_BACKOFF_RESET_MS = 600_000;
/** The whole outside-usage phase (levers + waiting) spends at most this per call. */
export const OUTSIDE_PHASE_BUDGET_MS = 25_000;
/** How long to wait for the card to show an unload before re-posting. */
export const OUTSIDE_WAIT_MS = 3_000;
const OUTSIDE_WAIT_POLL_MS = 250;
/* The refusal's `neededMb` EXCLUDES the sidecar's per-card reserve cushion (min(5% of the card,
   GPU_RESERVE_MB=500), about 410 MiB on an 8 GB card), so "driverFree + freed >= neededMb" is
   optimistic by up to that much. Added to neededMb when judging whether a lever could help; the
   bounded fall-through covers the rest, so the sidecar's exact arithmetic is not reproduced. */
const OUTSIDE_RESERVE_MARGIN_MB = 512;
/* The Allow header is capped at 128 chars by the sidecar; eight `cuda:NN` entries stay well inside. */
const FOREIGN_COOLDOWN_MAX = 8;
const DEVICE_KEY_RE = /^(cuda|rocm):\d{1,2}$/;

/* Module-level, per device key. Insertion-ordered and capped, so the oldest entry makes room. `until` is when
   the current back-off ends; the entry outlives it by FOREIGN_BACKOFF_RESET_MS. `logged`: the step-4 "nothing more
   could be unloaded" line was printed for this back-off (a successful phase never prints it). `failUntil` /
   `failLen` are the end and length of the last UNSUCCESSFUL phase's back-off: the failure streak that the next
   unsuccessful phase doubles and that one successful unload clears. `pendingVerify`: a phase unloaded something and
   its back-off is provisional (flat) until the re-post that follows it says whether the card really came free;
   the first re-post to report decides, once, however many calls share the phase. */
interface ForeignBackoff {
  until: number;
  length: number;
  logged: boolean;
  pendingVerify: boolean;
  failUntil?: number;
  failLen?: number;
}
const foreignBackoff = new Map<string, ForeignBackoff>();

function pruneBackoffs(nowMs: number): void {
  for (const [key, b] of foreignBackoff) if (b.until + FOREIGN_BACKOFF_RESET_MS <= nowMs) foreignBackoff.delete(key);
}

function activeBackoffKeys(nowMs: number): string[] {
  pruneBackoffs(nowMs);
  return [...foreignBackoff].filter(([, b]) => b.until > nowMs).map(([key]) => key);
}

function isBackingOff(deviceKey: string, nowMs: number): boolean {
  const b = foreignBackoff.get(deviceKey);
  return b !== undefined && b.until > nowMs;
}

function putBackoff(deviceKey: string, entry: ForeignBackoff): void {
  foreignBackoff.delete(deviceKey);
  while (foreignBackoff.size >= FOREIGN_COOLDOWN_MAX) {
    const oldest = foreignBackoff.keys().next().value;
    if (oldest === undefined) break;
    foreignBackoff.delete(oldest);
  }
  foreignBackoff.set(deviceKey, entry);
}

/* An UNSUCCESSFUL phase for `deviceKey` just ended: escalate the card's failure streak. */
function startFailBackoff(deviceKey: string, nowMs: number): void {
  if (!DEVICE_KEY_RE.test(deviceKey)) return;
  pruneBackoffs(nowMs);
  const prev = foreignBackoff.get(deviceKey);
  const streak = prev?.failUntil !== undefined && prev.failLen !== undefined && nowMs - prev.failUntil <= FOREIGN_BACKOFF_RESET_MS;
  const length = streak ? Math.min((prev?.failLen ?? 0) * 2, FOREIGN_BACKOFF_MAX_MS) : FOREIGN_BACKOFF_BASE_MS;
  putBackoff(deviceKey, { until: nowMs + length, length, logged: false, pendingVerify: false, failUntil: nowMs + length, failLen: length });
}

/* A phase unloaded something: flat provisional back-off, the failure streak untouched until the re-post says. */
function startProvisionalBackoff(deviceKey: string, nowMs: number): void {
  if (!DEVICE_KEY_RE.test(deviceKey)) return;
  pruneBackoffs(nowMs);
  const prev = foreignBackoff.get(deviceKey);
  putBackoff(deviceKey, {
    until: nowMs + FOREIGN_BACKOFF_BASE_MS,
    length: FOREIGN_BACKOFF_BASE_MS,
    logged: true,
    pendingVerify: true,
    failUntil: prev?.failUntil,
    failLen: prev?.failLen,
  });
}

/* The re-post after an unload has been answered. Admitted: the card really came free, so the back-off is a flat 30 s
   from now and the failure streak is cleared. Refused again: the phase was unsuccessful after all, so it escalates. Only
   the first call to report for a phase counts (followers of a shared phase each re-post). A flat 30 s per successful
   phase also bounds the case of another client reloading a model on the card right after each unload: at most one
   eviction per 30 s, which is the accepted cost. */
function settleBackoff(deviceKey: string, admitted: boolean, nowMs: number): void {
  const b = foreignBackoff.get(deviceKey);
  if (!b || !b.pendingVerify) return;
  if (admitted) {
    putBackoff(deviceKey, { until: nowMs + FOREIGN_BACKOFF_BASE_MS, length: FOREIGN_BACKOFF_BASE_MS, logged: true, pendingVerify: false });
  } else {
    startFailBackoff(deviceKey, nowMs);
  }
}

/* Per card: the outside-usage phase currently running, shared by concurrent calls (see outsidePhase). */
const LEADER_ABORTED = Symbol('outsidePhaseLeaderAborted');
const inflightOutsidePhases = new Map<string, Promise<boolean | typeof LEADER_ABORTED>>();

/** Test-only: forget every card's outside-usage back-off, any in-flight shared phase and every endpoint's unload
    pause (#5026). Never called in production. */
export function __resetForeignCooldownForTest(): void {
  foreignBackoff.clear();
  inflightOutsidePhases.clear();
  __resetEndpointUnloadPausesForTest();
}

/* Whole-job "is the analyzer LLM in use" state for the Ollama lever: a main/subset analysis OR a
   script review (isAnyAnalyzerRunBusy — what keepAliveFor pins Ollama on between calls), or a bulk
   voice-design job (cast-design persona generation runs the analyzer LLM under the design-busy mark). */
function defaultIsAnalyzerJobBusy(): boolean {
  return isAnyAnalyzerRunBusy() || isAnyBulkDesignBusy();
}

/* The "Expected analyzer GPU" setting (`analyzer.ollama.expectedDevice`, a bare index like "0")
   as a device key; '' / non-numeric = no declared expectation. */
function defaultExpectedAnalyzerDevice(): string {
  return configValue<string>('analyzer.ollama.expectedDevice');
}

export interface CapacityRetryOpts {
  engine: string;
  signal?: AbortSignal;
  /** #4995 — CHECK-ONLY mode, for a `doPost` whose request the sidecar treats as a dry run when it
      carries `X-Capacity-Foreign: probe` (the Qwen render pre-flight; the caller must first have
      seen the sidecar advertise `capacity_foreign_probe`). Same outside-usage phase as the default,
      but a 2xx ends the call, a lever that unloaded something re-posts the PROBE, and when the phase
      gives up (nothing more Castwright can unload) it still sets the cool-down and logs, then
      resolves `null` instead of re-posting — there is nothing to "load anyway". A non-advisory
      refusal (an old sidecar ignoring the header would be doing a REAL load) is returned as it
      came, with no lever and no wait. */
  probeOnly?: boolean;
  /** #4995 — told when the call starts and stops spending time in the outside-usage phase (the levers and
      the wait for the card, or a wait on another call's phase for the same card). One phase is bounded at about
      28 s: a 2 s capacity read, Ollama's reads and its unload (2 s each), the endpoint POSTs up to the 25 s phase
      deadline, and a wait of at most 3 s. A call that joins a phase whose leader then aborts runs its own after
      that wait, so the worst real span is about twice that, about 56 s. Every
      `'start'` is followed by an `'end'`, whatever the phase did. A caller with its own hard ceiling uses it
      to leave that time out of the ceiling (`/api/sidecar/load`). */
  onOutsidePhase?: (state: 'start' | 'end') => void;
  /** #4995 — injected clock (ms) for the outside-usage cool-down and lever budget; defaults to `Date.now`. */
  now?: () => number;
  /** #4995 — injected "is an analysis JOB running" check (whole-job state, NOT the per-call
      in-flight counter, which reads idle between two chunk calls of a live analysis). Defaults to
      `isAnyAnalyzerRunBusy() || isAnyBulkDesignBusy()` (analysis, script review, bulk voice design;
      a single design never calls the analyzer, so it does not count). */
  isAnalysisJobBusy?: () => boolean;
  /** #4995 — injected Ollama residency read; defaults to `readOllamaResidency`. */
  readOllamaResidency?: () => Promise<{ totalVramMb: number }>;
  /** #4995 — injected "Expected analyzer GPU" setting read (a bare device index or ''). */
  expectedAnalyzerDevice?: () => string;
  /** #4995 — injected endpoint lever for the outside-usage path: per-model POSTs only, endpoints
      pinned to this card (`any` too when `allowAny`). Defaults to `evictEndpointsOnDevice` with its
      `outsideUsage` restriction, bound to this call's own per-admission state. */
  evictEndpointsForeign?: (
    deviceKey: string,
    allowAny: boolean,
    limits: { deadline: number; signal?: AbortSignal; now: () => number },
  ) => Promise<{ attempted: number; unloaded: number }>;
  /** Injected capacity probe — defaults to the shared `capacityProbe`
      singleton (server/src/gpu/capacity-probe.ts). */
  capacityProbe?: CapacityProbe;
  /** Injected Ollama-eviction action — defaults to `evictOllama`
      (server/src/analyzer/ollama-residency.ts). */
  evictOllama?: () => Promise<void>;
  /** Injected "would evicting Ollama free enough VRAM" check — defaults to
      `analyzerEvictWouldHelp`. */
  analyzerEvictWouldHelp?: (neededMb: number, freeOnDeviceMb: number) => Promise<boolean>;
  /** Injected "is the analyzer mid-run" check — defaults to reading
      `getAnalyzerConcurrencyStats().inFlight > 0`. */
  isAnalysisInFlight?: () => boolean;
  /** #3084 — injected "unload analyzer endpoints on this card" action — defaults to
      evictEndpointsOnDevice, bound to this call's own per-admission state. It has NO latch
      (A1): it is asked on every iteration Ollama did not win, and Task 3d.2's per-(endpoint,
      model) attempt set is what bounds it. It never reads Ollama's gate:
      evictEndpointsOnDevice re-checks each endpoint's own run/call busy state immediately
      before every POST (P1). Not gated on analyzerEvictWouldHelp either, because an endpoint
      reports no VRAM figure. */
  evictEndpoints?: (deviceKey: string) => Promise<{ attempted: number; unloaded: number }>;
  /** #3084 — injected give-up notes naming sharing endpoints still holding the card, with the cause. */
  endpointUnloadNotes?: (deviceKey: string) => string[];
  /** Injected poll interval (ms) between no-capacity admission retries. */
  pollMs?: number;
  /** Injected cap on no-capacity retry attempts before giving up with
      `NoCapacityError`. */
  maxAttempts?: number;
  /** Injected "free a resident TTS model this op doesn't need" action —
      defaults to `evictIdleQwenBase` bound to this call's model key. Takes the
      denied request's `deviceKey`. Returns true when it actually unloaded
      something, and `'declined'` when it held off for a reason that can clear
      (another design resident on the card #4066, or a splice / QA repair in
      flight with no render #4075) — which leaves the one-shot latch armed so a
      later poll asks again. A render in flight answers `false`, which spends
      the latch. */
  evictIdleTts?: (deviceKey: string, quiet: QuietPollState) => Promise<boolean | 'declined'>;
  /** #4079 — the render-own-synth exception to the lever above: free an
      on-GPU Kokoro (never a Qwen tier) when a render's Quality synth is
      refused. Only wired for a chapter render's own call; one-shot per call.
      Returns true when Kokoro was unloaded (the loop then retries at once). */
  freeKokoroForRender?: (deviceKey: string) => Promise<boolean>;
  /** Injected "name what's holding the VRAM" action — defaults to a live
      probe of sidecar health mapped through `describeVramBlockers`
      (./describe-vram-blockers.ts). Folded into `NoCapacityError`'s message
      when admission finally gives up (#1839). Takes the denied request's
      `deviceKey` so a `qwenDesignResident` blocker on an unrelated card is
      never named (#2678 review finding F1 — same qualification
      `isDesignResident` already applies). */
  describeBlockers?: (deviceKey: string) => Promise<VramBlocker[]>;
  /** #4066 — injected "is Preload Kokoro at startup on" read for the default
      `describeBlockers`; defaults to the `tts.preload.kokoro` registry knob.
      Decides whether the setting is named as Kokoro's remedy. */
  isKokoroPreloadOn?: () => boolean;
  /** #4066 — injected "is a render known to be in flight" read for the
      default `describeBlockers`; defaults to the leaf gate's
      `isGenerationKnownActive`. */
  isGenerationKnownActive?: () => boolean;
  /** #4075 — injected "only a splice/QA repair is in flight, no render" read
      for the default `describeBlockers`; defaults to the leaf gate's
      `isRepairOnlyKnownActive`. */
  isRepairOnlyKnownActive?: () => boolean;
  /** #5162 — injected splice/QA repair count for the default `describeBlockers`;
      defaults to the leaf gate's `inFlightSpliceCount`. */
  inFlightRepairCount?: () => number;
  /** #4533 — injected in-flight design / mint counts for the default
      `describeBlockers`; defaults to the leaf gate's `inFlightDesignMintCounts`. */
  inFlightDesignMint?: () => { design: number; mint: number };
  /** #4533 — the caller's own design / mint purpose. Its own in-flight count is
      already in `inFlightDesignMint` (design-voice-core increments before it
      calls here), so the give-up error subtracts it rather than telling the op to
      wait for itself. */
  purpose?: 'design' | 'mint';
  /** #6417 — the tier of a Qwen synth, `/load` or clone, so the give-up
      message can name the other resident tier. Unset for a design or mint. */
  qwenTier?: '0.6b' | '1.7b';
  /** #4066 — true when the blocked op is a chapter render's own synth call
      (`SidecarTtsProvider`). The render is then the one asking for capacity,
      so the give-up message never names it as what holds the model
      (#6417: except the other Qwen tier, see `qwenTier`). */
  isRenderSynth?: boolean;
  /** Injected "is a VoiceDesign currently resident/in-flight on the SAME
      device this admission was denied on" check — defaults to
      `defaultIsDesignResident`, which reads
      `probeSidecarHealthIfRegistered()`'s `qwenDesignResident` field
      qualified against `qwenDeviceKey`. Takes the denied request's
      `deviceKey` (from the `noCapacity` body) so residency on an unrelated
      card never extends the wait (#2678 review finding — a resident design
      on `cuda:0` cannot free capacity denied on `cuda:1`). Consulted at most
      once per call, only when the generic `maxAttempts` bound has just been
      reached: `true` extends the wait using `GPU_CAPACITY_DESIGN_MAX_ATTEMPTS`
      instead of giving up immediately (#2678 Task 3). Fail-closed like
      `describeBlockers` — an unregistered gate, a probe failure, or a
      device mismatch all report `false`, never inventing a design
      blocker. */
  isDesignResident?: (deviceKey: string) => Promise<boolean>;
  /** Injected cap on the EXTENDED no-capacity retry attempts used once
      `isDesignResident` reports true at the generic bound — defaults to
      `GPU_CAPACITY_DESIGN_MAX_ATTEMPTS`. */
  designMaxAttempts?: number;
}

/* Default `describeBlockers` — reads the sidecar health snapshot through the
   stateless leaf gate (./sidecar-health-gate.ts) rather than importing
   routes/sidecar-health.ts directly, which would close an import cycle (see
   that gate's file header for the full path). Best-effort: an unregistered
   gate or a probe failure both report no blockers rather than turning a
   probe failure into a worse error than the one already being thrown. */
interface BlockerMessageContext {
  isKokoroPreloadOn: () => boolean;
  isGenerationKnownActive: () => boolean;
  isRepairOnlyKnownActive: () => boolean;
  inFlightRepairCount: () => number;
  isRenderSynth: boolean;
  /** #5000 — the refused op's engine, so a Coqui op is never told to stop Coqui. */
  engine?: string;
  /** #4533 — in-flight voice design / variant mint counts. */
  inFlightDesignMint: () => { design: number; mint: number };
  /** #4533 — the caller's own purpose, subtracted from the counts above. */
  purpose?: 'design' | 'mint';
  /** #6417 — the refused Qwen op's tier. */
  qwenTier?: '0.6b' | '1.7b';
}

/* #4066 — the effective "Preload Kokoro at startup" setting, so a resident
   Kokoro is only blamed on that setting when it is actually on. Fails to
   `false` (name the Stop control, never the setting) if the read throws. */
function defaultIsKokoroPreloadOn(): boolean {
  try {
    const knob = getKnob('tts.preload.kokoro');
    return knob ? resolveKnob(knob).effective === true : false;
  } catch {
    return false;
  }
}

async function defaultDescribeBlockers(
  deviceKey: string,
  fetchHealth: () => Promise<SidecarHealthSnapshot | null> = probeSidecarHealthIfRegistered,
  ctx: BlockerMessageContext = {
    isKokoroPreloadOn: defaultIsKokoroPreloadOn,
    isGenerationKnownActive,
    isRepairOnlyKnownActive,
    inFlightRepairCount: inFlightSpliceCount,
    isRenderSynth: false,
    inFlightDesignMint: inFlightDesignMintCounts,
  },
): Promise<VramBlocker[]> {
  try {
    const health = await fetchHealth();
    if (!health) return [];
    const live = ctx.inFlightDesignMint();
    /* #4533 — count-minus-self, and device-qualified like `qwenDesignResident`
       below: a base resident on another card is not what blocks this one. */
    const sameDevice = health.qwenDeviceKey === deviceKey;
    return describeVramBlockers({
      designInFlight: sameDevice && live.design - (ctx.purpose === 'design' ? 1 : 0) > 0,
      mintInFlight: sameDevice && live.mint - (ctx.purpose === 'mint' ? 1 : 0) > 0,
      coquiLoaded: health.modelLoaded,
      coquiDevice: health.devices?.coqui,
      kokoroLoaded: health.kokoroLoaded,
      kokoroDevice: health.devices?.kokoro,
      kokoroPreload: health.kokoroLoaded ? ctx.isKokoroPreloadOn() : false,
      generationActive: ctx.isGenerationKnownActive(),
      repairOnly: ctx.isRepairOnlyKnownActive(),
      repairCount: ctx.inFlightRepairCount(),
      blockedOpIsRender: ctx.isRenderSynth,
      blockedEngine: ctx.engine,
      blockedQwenTier: sameDevice ? ctx.qwenTier : undefined,
      qwenLoaded: health.qwenLoaded,
      qwenBase17Loaded: health.qwenBase17Loaded,
      // Qualified by deviceKey (#2678 review finding F1), same as
      // `defaultIsDesignResident` below: `qwenDesignResident` alone is
      // global, so a design resident on an unrelated card (cuda:0) must not
      // be named as a blocker for a denial on this device (cuda:1) — it can
      // never free capacity there.
      qwenDesignResident: health.qwenDesignResident === true && health.qwenDeviceKey === deviceKey,
    });
  } catch {
    return [];
  }
}

/* Default `isDesignResident` — reads the same stateless leaf gate as
   `defaultDescribeBlockers` (see its header for the import-cycle rationale
   for going through `sidecar-health-gate.ts` rather than
   `routes/sidecar-health.ts` directly). Qualified by `deviceKey` (#2678
   review finding): `qwenDesignResident` alone is global — it says a
   VoiceDesign is resident SOMEWHERE, not on the card this admission was
   denied on. A resident design on an unrelated card (a 2-GPU box, VoiceDesign
   on cuda:0, this request denied on cuda:1) can never free the blocked
   device, so extending the wait for it just burns another ~200s on top of the
   ~60s already spent (~258s total) before failing with the same error anyway.
   Fail-closed: an unregistered gate, a probe failure, a missing field, or a
   device mismatch all report `false` — this never invents a design blocker
   that would extend a wait past the normal ~60s budget. */
async function defaultIsDesignResident(
  deviceKey: string,
  fetchHealth: () => Promise<SidecarHealthSnapshot | null> = probeSidecarHealthIfRegistered,
): Promise<boolean> {
  try {
    const health = await fetchHealth();
    return health?.qwenDesignResident === true && health?.qwenDeviceKey === deviceKey;
  } catch {
    return false;
  }
}

/* Capacity-aware admission (vram-aware placement, Task 8b). Calls `doPost` and,
   on a non-ok response, peeks at the body BEFORE returning it (via
   `response.clone()`) to distinguish "no GPU capacity for this op" (503
   `{ noCapacity: true, neededMb, deviceKey }`) from every other response —
   which is returned untouched for the caller to classify.

   On a genuine no-capacity 503: re-probe live capacity for the reported device,
   and — ONLY the first time, and ONLY when the analyzer isn't mid-run — ask
   whether evicting the resident Ollama analyzer would free enough VRAM; if so,
   evict it and retry immediately. Otherwise (already evicted once, analyzer
   busy, or eviction wouldn't help), wait `pollMs` and retry, up to
   `maxAttempts` total attempts, then give up with `NoCapacityError`. */
export function withCapacityRetry(
  doPost: (signal?: AbortSignal, headers?: Record<string, string>) => Promise<Response>,
  opts: CapacityRetryOpts & { probeOnly: true },
): Promise<Response | null>;
export function withCapacityRetry(
  doPost: (signal?: AbortSignal, headers?: Record<string, string>) => Promise<Response>,
  opts: CapacityRetryOpts,
): Promise<Response>;
export async function withCapacityRetry(
  doPost: (signal?: AbortSignal, headers?: Record<string, string>) => Promise<Response>,
  opts: CapacityRetryOpts,
): Promise<Response | null> {
  const probeOnly = opts.probeOnly === true;
  const capacityProbe = opts.capacityProbe ?? defaultCapacityProbe;
  const evictOllama = opts.evictOllama ?? defaultEvictOllama;
  const analyzerEvictWouldHelp = opts.analyzerEvictWouldHelp ?? defaultAnalyzerEvictWouldHelp;
  const isAnalysisInFlight =
    opts.isAnalysisInFlight ?? (() => getAnalyzerConcurrencyStats().inFlight > 0);
  /* #3084 — per-admission state for the endpoint lever, one of each per withCapacityRetry call
     (never per poll; every synthesize call is its own admission, sidecar.ts:422-441):
     - loggedBusy: an endpoint busy at every poll is logged once (Task 3d.2);
     - attemptedEndpoints: keyed by (endpoint, model) — the lever's SOLE bound (A1): each
       (endpoint, model) gets at most one unload ATTEMPT per admission (one POST, or two when the
       server asks for `instance_id`, #4993; a probe skipped as busy hands its slot back), so a
       hanging endpoint costs one or two 10 s timeouts per model, not one per poll;
     - endpointOutcomes: what each endpoint did, so the give-up message can say why (A6). */
  const loggedBusy = new Set<string>();
  const attemptedEndpoints = new Set<string>();
  const endpointOutcomes = new Map<string, EndpointUnloadOutcome>();
  const evictEndpoints =
    opts.evictEndpoints ??
    ((deviceKey: string) => evictEndpointsOnDevice(deviceKey, { loggedBusy, attemptedEndpoints, endpointOutcomes }));
  const unloadNotes =
    opts.endpointUnloadNotes ??
    ((deviceKey: string) => defaultEndpointUnloadNotes(deviceKey, undefined, undefined, endpointOutcomes));
  const pollMs = opts.pollMs ?? GPU_CAPACITY_POLL_MS;
  const maxAttempts = opts.maxAttempts ?? GPU_CAPACITY_MAX_ATTEMPTS;
  const evictIdleTts = opts.evictIdleTts ?? (async () => false);
  const messageCtx: BlockerMessageContext = {
    isKokoroPreloadOn: opts.isKokoroPreloadOn ?? defaultIsKokoroPreloadOn,
    isGenerationKnownActive: opts.isGenerationKnownActive ?? isGenerationKnownActive,
    isRepairOnlyKnownActive: opts.isRepairOnlyKnownActive ?? isRepairOnlyKnownActive,
    inFlightRepairCount: opts.inFlightRepairCount ?? inFlightSpliceCount,
    isRenderSynth: opts.isRenderSynth === true,
    engine: opts.engine,
    inFlightDesignMint: opts.inFlightDesignMint ?? inFlightDesignMintCounts,
    purpose: opts.purpose,
    qwenTier: opts.qwenTier,
  };
  const describeBlockers =
    opts.describeBlockers ?? ((deviceKey: string) => defaultDescribeBlockers(deviceKey, undefined, messageCtx));
  const designMaxAttempts = opts.designMaxAttempts ?? GPU_CAPACITY_DESIGN_MAX_ATTEMPTS;

  /* #4075 — this admission's own quiet-poll state for the TTS lever (never
     shared across concurrent admissions). */
  const quiet: QuietPollState = { minGapMs: pollMs, sawRepair: false, idleSince: null, epoch: null };
  let evicted = false;
  let evictedTts = false;
  let freedKokoroForRender = false;
  let waiting = false;
  /* Set once the generic maxAttempts bound is reached AND isDesignResident()
     reported true at that moment — from then on this call is polling on the
     extended design budget, and isDesignResident is never consulted again
     (a design that clears mid-wait is caught by doPost returning ok, same as
     any other retry). designAttempt counts attempts taken under that
     extended budget, separate from the outer `attempt` which keeps counting
     for readability but no longer gates anything once this is true. */
  let usingDesignBudget = false;
  let designAttempt = 0;
  /* Last noCapacity body seen, kept so a caller-signal abort that fires
     mid-design-budget (see the catch block below) can still report the real
     deviceKey/neededMb instead of inventing one. */
  let lastNoCap: NoCapacityRefusal | null = null;

  /* #4995 — outside-usage state, per call. `foreignOptIn` goes false for the rest of the call once
     the phase gives up on a card (step 4). `reverifyK` is the card whose phase just unloaded something:
     the one re-post that follows leaves it out of the Allow list, so the sidecar re-checks the card. */
  const now = opts.now ?? Date.now;
  const isAnalysisJobBusy = opts.isAnalysisJobBusy ?? defaultIsAnalyzerJobBusy;
  const readResidency = opts.readOllamaResidency ?? defaultReadOllamaResidency;
  const expectedAnalyzerDevice = opts.expectedAnalyzerDevice ?? defaultExpectedAnalyzerDevice;
  const evictEndpointsForeign =
    opts.evictEndpointsForeign ??
    ((deviceKey: string, allowAny: boolean, limits: { deadline: number; signal?: AbortSignal; now: () => number }) =>
      evictEndpointsOnDevice(deviceKey, { loggedBusy, attemptedEndpoints, endpointOutcomes, outsideUsage: { allowAny }, limits }));
  let foreignOptIn = true;
  let reverifyK: string | null = null;
  let markRetry = false; // #6417 — see CAPACITY_RETRY_HEADER
  /* This call's own re-check after an unload was refused: it is about to load on top of a full card, whatever
     another call's re-check said, so it logs for itself (step 4). */
  let recheckRefused = false;
  let lastAllowAny = false;
  let phaseDeadline: number | null = null;
  let outsideOllamaDone = false;
  const throwIfAborted = () => {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException('capacity poll aborted', 'AbortError');
  };
  /* Rejects with the caller's abort reason as soon as it fires, whatever `p` is still doing — so a
     user Pause is never held up behind a lever that cannot take a signal. */
  const raceAbort = <T>(p: Promise<T>): Promise<T> => {
    const signal = opts.signal;
    if (!signal) return p;
    if (signal.aborted) {
      p.catch(() => {});
      return Promise.reject(signal.reason ?? new DOMException('capacity poll aborted', 'AbortError'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException('capacity poll aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
        (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
      );
    });
  };
  const driverFreeOf = (devices: Awaited<ReturnType<CapacityProbe['read']>>, deviceKey: string) =>
    devices.find((d) => d.kind !== 'cpu' && `${d.kind}:${d.index}` === deviceKey)?.driverFreeMb;

  /* Step 1-3 of the outside-usage phase: unload what Castwright owns on card K, then wait for the
     card to show it. Resolves true when something was unloaded and a re-post is worth sending; false
     (-> step 4) when nothing was, or the phase's time budget is spent. Never touches the TTS
     levers, never counts against maxAttempts. */
  const outsideUsageLevers = async (noCap: { neededMb: number; deviceKey: string }): Promise<boolean> => {
    const K = noCap.deviceKey;
    throwIfAborted();
    phaseDeadline ??= now() + OUTSIDE_PHASE_BUDGET_MS;
    const overBudget = () => now() >= (phaseDeadline as number);
    const devices = await raceAbort(capacityProbe.read({ fresh: true }));
    const before = driverFreeOf(devices, K);
    const singleCuda = devices.filter((d) => d.kind === 'cuda').length === 1;
    lastAllowAny = singleCuda;
    let unloaded = false;

    /* Ollama: only when no analysis job is running (whole-job state), it holds VRAM, it is on this
       card (a one-card box, or the setting that declares where the analyzer lives says so), and
       evicting helps on the DRIVER figure. */
    if (!outsideOllamaDone && !overBudget() && typeof before === 'number' && !isAnalysisJobBusy() && !isAnalysisInFlight()) {
      const residency = await raceAbort(readResidency());
      const declared = expectedAnalyzerDevice();
      const onThisCard = singleCuda || (/^\d+$/.test(declared) && `cuda:${Number(declared)}` === K);
      if (
        residency.totalVramMb > 0 &&
        onThisCard &&
        (await raceAbort(analyzerEvictWouldHelp(noCap.neededMb + OUTSIDE_RESERVE_MARGIN_MB, before)))
      ) {
        outsideOllamaDone = true;
        await raceAbort(evictOllama());
        unloaded = true;
      }
    }

    if (!overBudget()) {
      const result = await raceAbort(
        evictEndpointsForeign(K, singleCuda, { deadline: phaseDeadline, signal: opts.signal, now }),
      );
      if (result.unloaded > 0) unloaded = true;
    }

    if (!unloaded || overBudget()) return false;
    if (typeof before === 'number') {
      const waitEnd = Math.min(now() + OUTSIDE_WAIT_MS, phaseDeadline);
      while (now() < waitEnd) {
        await abortableDelay(Math.min(OUTSIDE_WAIT_POLL_MS, waitEnd - now()), opts.signal);
        const after = driverFreeOf(await raceAbort(capacityProbe.read({ fresh: true })), K);
        if (typeof after === 'number' && after > before) break;
      }
    }
    return true;
  };

  /* Single-flight per card: concurrent calls refused advisorily for the same K share ONE phase's
     outcome (one set of lever attempts, one log) instead of each running the levers. The shared
     promise never rejects: a follower whose runner FAILED falls to step 4 (loads as it does today),
     while one whose runner was ABORTED treats that as "not decided" and runs the phase itself. The
     runner itself still sees its own abort. A lever failure that is not an abort
     (settings / served-models / notes throwing) also falls to step 4 rather than failing a load
     that succeeds today. */
  const outsidePhase = async (noCap: { neededMb: number; deviceKey: string }): Promise<boolean> => {
    const K = noCap.deviceKey;
    const existing = inflightOutsidePhases.get(K);
    if (existing) {
      const outcome = await raceAbort(existing);
      /* The LEADER's own abort decided nothing about the card: no lever finished. A follower that was
         not itself aborted runs the phase (becoming the new leader, or joining one that already is)
         instead of falling to step 4 with a back-off and a "nothing more could be unloaded" log. */
      return outcome === LEADER_ABORTED ? outsidePhase(noCap) : outcome;
    }
    /* A phase already ran for this card and its back-off is still running (a call that started before it
       ended, or the re-post this call sent after its own unload): no levers, straight to step 4. */
    if (isBackingOff(K, now())) return false;
    const run = outsideUsageLevers(noCap).then(
      (v) => {
        if (v) startProvisionalBackoff(K, now());
        else startFailBackoff(K, now());
        return v;
      },
      (err: unknown) => {
        if (opts.signal?.aborted) throw err;
        console.warn(`[gpu] ${opts.engine} on ${K}: unloading what Castwright owns failed (${err instanceof Error ? err.name : 'error'}); loading anyway, as before.`);
        startFailBackoff(K, now());
        return false;
      },
    );
    const shared: Promise<boolean | typeof LEADER_ABORTED> = run.then((v) => v, () => LEADER_ABORTED);
    inflightOutsidePhases.set(K, shared);
    void shared.then(() => {
      if (inflightOutsidePhases.get(K) === shared) inflightOutsidePhases.delete(K);
    });
    return run;
  };

  try {
    for (let attempt = 0; ; attempt++) {
      const optedIn = foreignOptIn;
      const skipK = reverifyK;
      reverifyK = null;
      const verifying = skipK; // the re-post that follows an unload: its answer decides whether that phase succeeded
      const allow = optedIn ? activeBackoffKeys(now()).filter((k) => k !== skipK) : [];
      const headers =
        optedIn || markRetry
          ? {
              ...(optedIn
                ? { [FOREIGN_REFUSE_HEADER]: probeOnly ? 'probe' : 'refuse', ...(allow.length > 0 ? { [FOREIGN_ALLOW_HEADER]: allow.join(',') } : {}) }
                : {}),
              ...(markRetry ? { [CAPACITY_RETRY_HEADER]: '1' } : {}),
            }
          : undefined;
      const response = await doPost(opts.signal, headers);
      if (response.ok) {
        if (verifying) settleBackoff(verifying, true, now());
        return response;
      }

      const noCap = await parseNoCapacity(response.clone());
      if (!noCap) {
        // ok OR a non-noCapacity failure (poisoned / other 5xx / 4xx) — the
        // CALLER applies its own error handling. Return it untouched.
        return response;
      }
      lastNoCap = noCap;
      if (verifying) {
        recheckRefused = true;
        settleBackoff(verifying, false, now());
      }

      /* Probe mode never reaches the ordinary loop below: nothing here may evict, wait or retry for a
         refusal that is not the advisory one (an old sidecar would have done a real load). */
      if (probeOnly && !(noCap.foreignOnly === true && optedIn)) return response;

      /* #4995 — an ADVISORY refusal: the op would be admitted, but the card is full because of other
         processes. Not an own-short refusal, so none of the loop below applies: unload what we own,
         else load anyway. `attempt--` so none of this counts against maxAttempts. */
      if (noCap.foreignOnly === true && optedIn) {
        opts.onOutsidePhase?.('start');
        let freed: boolean;
        try {
          freed = await outsidePhase(noCap);
        } finally {
          opts.onOutsidePhase?.('end');
        }
        if (freed) {
          reverifyK = noCap.deviceKey;
          attempt--;
          continue; // re-post, still opted in
        }
        foreignOptIn = false;
        /* One log per card per back-off, however many concurrent calls reach step 4 together; plus one for a call
           whose own re-check was refused although another call's settled the phase as successful. */
        const backoff = foreignBackoff.get(noCap.deviceKey);
        if (!backoff?.logged || recheckRefused) {
          if (backoff) backoff.logged = true;
          /* Notes name only endpoints this path considered (pinned to K; `any` only when it was allowed),
             so an endpoint it deliberately left alone is never described as failed. A throw drops them. */
          let notes: string[] = [];
          try {
            notes = opts.endpointUnloadNotes
              ? opts.endpointUnloadNotes(noCap.deviceKey)
              : (() => {
                  const s = getCachedUserSettings();
                  const considered = s.analyzerEndpoints.filter(
                    (e) => e.gpu === noCap.deviceKey || (lastAllowAny && e.gpu === 'any'),
                  );
                  return defaultEndpointUnloadNotes(noCap.deviceKey, { ...s, analyzerEndpoints: considered }, undefined, endpointOutcomes, true);
                })();
          } catch {
            notes = [];
          }
          console.warn(
            `[gpu] ${opts.engine} on ${noCap.deviceKey}: about ${Math.round(noCap.foreignMb ?? 0)} MB of this card is held outside Castwright and nothing more could be unloaded${notes.length > 0 ? ` (${notes.join(' ')})` : ''}; loading anyway, as before — it may run slowly${backoff ? `; not trying again on this card for ${Math.round(backoff.length / 1000)} s` : ''}.`,
          );
        }
        if (probeOnly) return null; // nothing to load anyway: the caller proceeds as today
        attempt--;
        continue; // re-post at once, header dropped
      }

      const devices = await capacityProbe.read({ fresh: true });
      const freeMb =
        devices.find((d) => d.kind !== 'cpu' && `${d.kind}:${d.index}` === noCap.deviceKey)
          ?.freeMb ?? 0;

      if (!evicted && !isAnalysisInFlight() && (await analyzerEvictWouldHelp(noCap.neededMb, freeMb))) {
        await evictOllama();
        evicted = true;
        continue; // immediate retry after freeing the analyzer
      }

      /* #3084 P1/N1/A1 — the endpoint lever. Reached only on an iteration where Ollama was NOT
         evicted, because Ollama's block above `continue`s when it fires: so Ollama's gate is
         always read fresh, immediately before evictOllama(), against the freeMb of that same
         iteration. evictEndpointsOnDevice re-checks each endpoint's own run/call busy state
         before every POST, so an Ollama call in flight blocks only Ollama, and an endpoint's
         own run or call blocks only its own unload. No latch: on a later poll it sends only the
         (endpoint, model) POSTs this admission has not tried, e.g. an endpoint that just went idle. */
      const { unloaded } = await evictEndpoints(noCap.deviceKey);
      if (unloaded > 0) {
        /* Retry admission at once: the unload blocked until the model was gone, and the next
           iteration re-probes the card, so Ollama's gate, analyzerEvictWouldHelp and the
           idle-TTS lever all read post-unload free memory rather than the stale figure. */
        continue;
      }

      /* Second lever: free a resident Qwen base this op doesn't need. Guarded to
         "no render in flight" inside evictIdleQwenBase, so it is inert during
         generation by construction. During a render it answers `false` and the
         latch is spent (it is never re-asked: a multi-chapter render has a gap
         between chapter jobs where a re-ask would unload its base). During a
         splice / QA repair with no render it answers 'declined' (#4075), which
         leaves the latch armed for a later poll; having seen a repair it then
         waits for a quiet streak (`quiet`, a Fix-audio batch's chapter gap).
         Once it has actually run it is
         spent: at most once per call, like the analyzer. */
      if (!evictedTts) {
        const freedTts = await evictIdleTts(noCap.deviceKey, quiet);
        if (freedTts !== 'declined') {
          evictedTts = true;
          if (freedTts) continue; // immediate retry after freeing VRAM
        }
      }

      /* #4079 — a render's own Quality synth may free Kokoro (only). One-shot per call. */
      if (!freedKokoroForRender && opts.freeKokoroForRender) {
        freedKokoroForRender = true;
        if (await opts.freeKokoroForRender(noCap.deviceKey)) continue;
      }

      if (usingDesignBudget) {
        designAttempt++;
        if (designAttempt >= designMaxAttempts) {
          throw noCapacityError(
            opts.engine as TtsEngine,
            noCap,
            await describeBlockers(noCap.deviceKey),
            unloadNotes(noCap.deviceKey),
          );
        }
      } else if (attempt + 1 >= maxAttempts) {
        /* #2678 review finding: isDesignResident and describeBlockers, when
           both left at their defaults, each independently call
           probeSidecarHealthIfRegistered() — two full live /health
           round-trips (each with its own ~2s timeout and disk-touching
           side effects, e.g. setLastKnownCoquiInstallState) to answer one
           give-up decision that only needs one snapshot. Share a single
           probe between them here when both are using their default
           implementation; an injected override of either still gets its
           own call, unaffected, so the injection contract for tests that
           override one or the other independently is unchanged. */
        let sharedHealth: Promise<SidecarHealthSnapshot | null> | undefined;
        const fetchHealthOnce = () => (sharedHealth ??= probeSidecarHealthIfRegistered());
        const designResident = await (
          opts.isDesignResident
            ? opts.isDesignResident(noCap.deviceKey)
            : defaultIsDesignResident(noCap.deviceKey, fetchHealthOnce)
        ).catch(() => false);
        if (designResident) {
          usingDesignBudget = true;
        } else {
          throw noCapacityError(
            opts.engine as TtsEngine,
            noCap,
            opts.describeBlockers
              ? await opts.describeBlockers(noCap.deviceKey)
              : await defaultDescribeBlockers(noCap.deviceKey, fetchHealthOnce, messageCtx),
            unloadNotes(noCap.deviceKey),
          );
        }
      }
      if (!waiting) {
        waiting = true;
        _capacityWaiters++;
      }
      markRetry = true; // every lever ran and freed nothing: the next post is the retry
      await abortableDelay(pollMs, opts.signal); // bounded wait; rejects if the caller aborts
    }
  } catch (err) {
    /* A caller's own hard timeout (e.g. /api/sidecar/load's 90s
       AbortController) can fire before the EXTENDED design-wait budget
       completes — that budget runs ~200s past the generic ~60s bound (~258s
       total), well past a 90s ceiling the caller committed to for an unrelated reason
       (guarding against a stuck process). Left alone, that produces a raw
       AbortError, which callers don't recognise as NoCapacityError, so they
       report "model load is unusually slow or the process is stuck" for
       what is actually a known, well-classified capacity-contention case.
       Once this call has committed to the design budget, treat the caller's
       own signal firing as the equivalent of exhausting that budget: report
       the same NoCapacityError the caller would have seen at
       designMaxAttempts, using the last noCapacity body observed.

       Gated on `isHardTimeoutAbort` (#2678 re-review N3): `opts.signal` is
       ALSO the run's own cancellation signal on the synthesis path (server/
       src/tts/sidecar.ts → generation.ts's `chapterCtrl`), which aborts for a
       user Pause or a regen displacement — a case that must surface as a
       plain AbortError, not this NoCapacityError, so generation.ts's own
       pause-detector still recognises it. Only a signal aborted via
       `createHardTimeoutAbortReason()` (currently just /api/sidecar/load's
       90s ceiling) gets converted; every other abort falls through to the
       plain `throw err` below. */
    if (usingDesignBudget && opts.signal?.aborted && isHardTimeoutAbort(opts.signal.reason) && lastNoCap) {
      throw noCapacityError(
        opts.engine as TtsEngine,
        lastNoCap,
        await describeBlockers(lastNoCap.deviceKey),
        unloadNotes(lastNoCap.deviceKey),
      );
    }
    throw err;
  } finally {
    if (waiting) _capacityWaiters--;
  }
}

interface NoCapacityRefusal {
  neededMb: number;
  deviceKey: string;
  foreignOnly?: true;
  foreignMb?: number;
  /* #4997 — the engine's device pin is what blocks: `deviceKey` is the pinned card. */
  pinBlocked?: true;
  roomDeviceKey?: string;
}

/* The give-up error for a refusal. When the pin blocks and another card has room, the
   message says so, and the generic "attach a second GPU" ending is dropped. */
function noCapacityError(
  engine: TtsEngine,
  refusal: NoCapacityRefusal,
  blockers: VramBlocker[],
  notes: string[],
): NoCapacityError {
  const { neededMb, deviceKey, pinBlocked, roomDeviceKey } = refusal;
  if (!pinBlocked) return new NoCapacityError(engine, neededMb, deviceKey, blockers, notes);
  const pinNote = `This engine is set to use ${deviceKey} only; ${roomDeviceKey ?? 'another card'} has room. Change or clear its device setting to use it.`;
  return new NoCapacityError(engine, neededMb, deviceKey, blockers, [pinNote, ...notes], {
    genericAdvice: false,
    pinBlocked: true,
  });
}

/* Parse the sidecar's no-capacity admission-refusal body:
   `{ "noCapacity": true, "neededMb": N, "deviceKey": "cuda:0" }` on a 503.
   Never throws — a non-503 status, an unreadable body, or a body that
   doesn't match this shape all return null so the caller falls back to its
   normal error handling. */
export async function parseNoCapacity(response: Response): Promise<NoCapacityRefusal | null> {
  if (response.status !== 503) return null;
  const text = await safeReadText(response);
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const body = parsed as {
    noCapacity?: unknown;
    neededMb?: unknown;
    deviceKey?: unknown;
    foreignOnly?: unknown;
    foreignMb?: unknown;
    pinBlocked?: unknown;
    roomDeviceKey?: unknown;
  };
  if (
    body?.noCapacity === true &&
    typeof body.neededMb === 'number' &&
    typeof body.deviceKey === 'string'
  ) {
    const refusal: NoCapacityRefusal = {
      neededMb: body.neededMb,
      deviceKey: body.deviceKey,
      ...(body.pinBlocked === true ? { pinBlocked: true as const } : {}),
      ...(typeof body.roomDeviceKey === 'string' && body.roomDeviceKey !== '' ? { roomDeviceKey: body.roomDeviceKey } : {}),
    };
    /* #4995 — the advisory fields exist only on a new sidecar and only when the caller opted in;
       anything else (absent, false, malformed) is an ordinary refusal. */
    if (body.foreignOnly === true) {
      return {
        ...refusal,
        foreignOnly: true,
        ...(typeof body.foreignMb === 'number' && Number.isFinite(body.foreignMb) ? { foreignMb: body.foreignMb } : {}),
      };
    }
    return refusal;
  }
  return null;
}

/* Resolves after `ms`, or rejects with the signal's abort reason (AbortError)
   if `signal` fires first — so a cancelled op stops polling for capacity
   instead of waiting out the full interval. Mirrors retry.ts's `sleep`. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('capacity poll aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('capacity poll aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
