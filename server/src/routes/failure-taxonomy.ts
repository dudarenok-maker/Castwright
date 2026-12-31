/* fs-19 — structured failure taxonomy. Formalises the ad-hoc classifier that
   used to live inline in `describeSynthesisError` (generation-error.ts) into an
   ORDERED, first-match-wins table that maps a raw synthesis/analysis error to:

     - a stable machine code (`FailureCode`) the frontend can switch on,
     - a jargon-free `userMessage` (what went wrong, in plain English),
     - a concrete `remediation` (what to DO about it),
     - the legacy `fatal` flag (stop the run vs. skip-and-advance).

   The incident-tuned regexes are PORTED VERBATIM from generation-error.ts —
   they encode hard-won knowledge from real failures (the XTTS "index out of
   range in self" cascade of 2026-05-13, the "degenerate"→/rate/ misclassify of
   2026-05-31 the Hollow Tide CH24, the CUDA poison-fence). Do not loosen them.

   `describeSynthesisError` now delegates here and maps back to its legacy
   `{ errorReason, fatal }` shape so existing callers keep working.

   The run-level analysis half (classifyAnalysisFailure + tryParseApiError,
   statusToFailureCode, formatErrorDetail, trimQuotaMessage) is ported
   VERBATIM from analysis.ts's describeError family — same envelope parsing,
   same precedence, now unified into this module with FailureCode vocabulary. */

import { FAILURE_REMEDIATIONS } from './failure-remediations.js';
export { FAILURE_REMEDIATIONS, type FailureRemediationCopy } from './failure-remediations.js';
import { ApiError } from '@google/genai';
import { NoCapacityError, type VoiceLoadFailedError } from '../tts/tts-errors.js';
import { DailyQuotaExhaustedError } from '../analyzer/rate-limit.js';
import { tryParseApiError } from '../analyzer/api-error-envelope.js';
import {
  AnalyzerTruncatedError,
  AnalyzerHttpError,
  endpoint404Hint,
  AnalyzerCapabilityRejectedError,
  AnalyzerKeyOriginError,
  AnalyzerReasoningOverflowError,
  AnalyzerReasoningUnavailableError,
  AnalyzerTimeoutError,
  AnalyzerEndpointMissingError,
  AnalyzerInvalidOutputError,
  AnalyzerStreamIncompleteError,
  AnalyzerTransportError,
  AnalyzerUnreachableError,
  AnalyzerTargetInputTooLargeError,
  causeCodeSuffix,
  servedByOf,
  type TransportKind,
} from '../analyzer/errors.js';
import { redactKnownSecrets } from '../analyzer/redact.js';
/* #3084 PR 3c — the id grammar's own leaf module, the same parser that names an
   endpoint model id, reads the transport a Test record was refused for. */
import { inferEngineFromModelId, type AnalysisEngine } from '../analyzer/model-id.js';
import { namesContextOrTokenLimit } from '../analyzer/limit-400-patterns.js';
/* #3084 A9 — through the leaf gate, never an import of workspace/user-settings.ts. */
import { knownAnalyzerSecrets } from '../analyzer/known-secrets-gate.js';
/* #3084 P23/A9 — the saved endpoints, through the leaf gate too: the openai fix
   names its endpoint by saved name without an import of workspace/user-settings.ts. */
import { listAnalyzerEndpoints } from '../analyzer/analyzer-endpoints-gate.js';
import {
  geminiReasoningRow,
  levelsForReasoningStyle,
  OLLAMA_NAMED_LEVELS,
  reasoningControlDescription,
  type ReasoningLevel,
} from '../analyzer/reasoning.js';
import { getCachedGeminiModelInfo } from '../analyzer/catalog/gemini-catalog.js';
import { configValue } from '../config/resolver.js';
import {
  FS_FAILURE_REQUEST_ERROR,
  FS_PERMANENT_FAILURE_REQUEST_ERROR,
  isFsError,
  isLockAcquisitionTimeout,
  isPermanentFsError,
  LOCK_CONTENTION_REQUEST_ERROR,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import {
  PriorCastUnreadableError,
  PRIOR_CAST_CORRUPT_MID_RUN_REMEDIATION,
  PRIOR_CAST_CORRUPT_REMEDIATION,
  PRIOR_CAST_UNREADABLE_REMEDIATION,
  PRIOR_VOICES_UNREADABLE_REMEDIATION,
} from '../workspace/prior-cast-error.js';

/* #4031 R48 — an AUTHORITATIVE analysis persist write (the planned cast.json persist,
   its manuscript-edits write, the terminal state.json record) failed for a reason other
   than a lock timeout. The jobs park the raw error wrapped in this, finish their
   remaining writes, then rethrow it so the run ends in `error` rather than streaming a
   result over an unwritten book. The message is fixed and path-free (an fs error's own
   message names the absolute path it failed on, and this reaches SSE subscribers on the
   LAN); the raw error goes to the server log at the park site. */
export const PERSIST_FAILED_MESSAGE_PREFIX = 'The analysis finished, but its results could not be saved.';

export class AnalysisPersistError extends Error {
  readonly permanent: boolean;
  constructor(cause: unknown) {
    const sentence = requestFailureMessageFs(cause, FS_FAILURE_REQUEST_ERROR);
    super(`${PERSIST_FAILED_MESSAGE_PREFIX} ${sentence}`, { cause });
    this.name = 'AnalysisPersistError';
    this.permanent = sentence === FS_PERMANENT_FAILURE_REQUEST_ERROR;
  }
}

/* #5438 -- a full disk (ENOSPC) during an analysis run. The failure code stays `disk-full`
   (shared with generation), but FAILURE_REMEDIATIONS['disk-full'] speaks of chapter audio and
   retrying the chapter, which does not fit an analysis. Fixed, path-free copy that reads right
   both for a run that could not start and for a chapter whose analysis could not be saved.
   Applied to node fs errors only; a provider body that merely mentions ENOSPC keeps the catalogue copy. */
export const ANALYSIS_DISK_FULL_MESSAGE =
  'The workspace volume is out of disk space, so the analysis could not write its files.';
export const ANALYSIS_DISK_FULL_REMEDIATION =
  'Free up disk space on the workspace volume (delete old exports, or move the workspace to a larger drive), then run the analysis again.';
/* #5438 -- the remediation for a permanent fs refusal (EACCES / EROFS) during an analysis:
   shared by `AnalysisPersistError`'s permanent branch and the raw-fs tail of
   `classifyAnalysisFailure`, so one sentence has one copy. Retrying cannot clear it. */
export const ANALYSIS_PERMANENT_FS_REMEDIATION =
  'Free up disk space or fix the workspace folder permissions, then run the analysis again.';

/* #5145 — a chapter's best stage-2 take held text that is not the chapter's own
   (`Stage2CoverageVerdict.ungrounded`), so it was not saved. Thrown by
   `attributeChapterStage2` BEFORE anything of the take is written, so both
   analysis jobs reach it through their existing chapter-failure catch and the
   chapter keeps whatever it had saved. The message is fixed and carries no
   model text. `chapter` is the chapter it was thrown for: the jobs' terminal
   classification has no other way to name it (the reasoning-overflow precedent
   keeps its chapter on the job; this error carries its own). */
export class UngroundedAttributionError extends Error {
  readonly chapter: { id: number; title?: string };
  constructor(chapter: { id: number; title?: string }) {
    super("The analysis returned text that is not in this chapter, so it was not saved.");
    this.name = 'UngroundedAttributionError';
    this.chapter = chapter;
  }
}

/* #5197 — an analysis run refused to start because the book's saved edits
   (manuscript-edits.json, or the state.json that says whether they apply) could
   not be read right now (a transient EBUSY / AV scan / sync client). The run
   would otherwise replay stale cached takes over the user's edits. Thrown before
   any chapter runs and before manuscript-edits.json is touched. The message is
   fixed and path-free (it reaches LAN clients over SSE); the cause is logged at
   the throw site. A file that is simply absent is not this: that run goes ahead. */
export class SavedEditsUnreadableError extends Error {
  constructor() {
    super("Couldn't read this book's saved edits. Try again in a moment.");
    this.name = 'SavedEditsUnreadableError';
  }
}

export type FailureCode =
  | 'vram-spill'
  | 'recycle-storm'
  | 'sidecar-unreachable'
  | 'analyzer-rate-limit'
  | 'analyzer-daily-quota'
  | 'analyzer-truncated'
  | 'analyzer-reasoning-overflow'
  | 'analyzer-timeout'
  | 'analyzer-unreachable'
  | 'analyzer-content-blocked'
  | 'analyzer-request-rejected'
  | 'analyzer-invalid-output'
  | 'analyzer-endpoint-missing'
  | 'attribution-incomplete'
  | 'attribution-collapse'
  | 'attribution-ungrounded'
  | 'oom'
  | 'disk-full'
  | 'model-not-loaded'
  | 'synth-timeout'
  | 'xtts-speaker-desync'
  | 'cuda-poisoned'
  | 'gpu-acceleration-unavailable'
  | 'voice-not-designed'
  | 'voice-load-failed'
  | 'cloned-voice-broken'
  | 'lock-contention'
  | 'cast-unreadable'
  | 'saved-voices-damaged'
  | 'saved-edits-unreadable'
  | 'language-unset'
  | 'auth'
  | 'unknown';

/* Compile-time pin: every FailureCode has copy. (The reverse — no extra keys —
   is asserted by the key-parity test in failure-taxonomy.test.ts.) */
const _copyComplete: Record<FailureCode, { userMessage: string; remediation: string }> =
  FAILURE_REMEDIATIONS;
void _copyComplete;

export interface FailureContext {
  status?: number;
  name?: string;
  engine?: string;
}

export type FailureSource = 'generation' | 'analysis' | 'both';

export interface FailureSignature {
  code: FailureCode;
  fatal: boolean;
  /** Which classification path may match this signature. Generation keeps its
      exact historical order/sequence (plan 154); analysis-only entries are
      invisible to classifyFailure and vice versa. */
  source: FailureSource;
  /** Optional typed-error matcher, tested against err.name BEFORE the regex —
      survives message rewording. */
  matchName?: string;
  match: (raw: string, ctx: FailureContext) => boolean;
}

export interface ClassifiedFailure {
  code: FailureCode;
  userMessage: string;
  remediation: string;
  fatal: boolean;
  /** The raw error string we classified — handy for logs / the unknown path. */
  raw?: string;
}

/* ORDERED signature table — first match wins. Ordering mirrors the original
   describeSynthesisError cascade so behaviour is byte-identical for the cases
   it already handled, with the new disk/oom/vram/model classes interleaved
   where they don't shadow an existing, more-specific pattern.

   The per-call timeout (ChapterSynthTimeoutError) MUST come first: its message
   contains "dege·nerate", whose "rate" substring used to match the quota regex
   and stop the whole run (2026-05-31). Pinning it first keeps that locked. */
export const FAILURE_SIGNATURES: FailureSignature[] = [
  /* ---- analysis-only entries (source-gated; invisible to classifyFailure).
     Name-driven first: typed analyzer errors survive message rewording.
     analyzer-daily-quota MUST precede the 'both' analyzer-rate-limit entry —
     a daily-quota 429 would otherwise classify as a plain rate-limit. ---- */
  {
    code: 'analyzer-truncated',
    fatal: false,
    source: 'analysis',
    matchName: 'AnalyzerTruncatedError',
    match: () => false,
  },
  {
    code: 'analyzer-reasoning-overflow',
    fatal: true,
    source: 'analysis',
    matchName: 'AnalyzerReasoningOverflowError',
    match: () => false,
  },
  {
    code: 'analyzer-timeout',
    fatal: true,
    source: 'analysis',
    matchName: 'AnalyzerTimeoutError',
    match: () => false,
  },
  {
    code: 'analyzer-daily-quota',
    fatal: true,
    source: 'analysis',
    matchName: 'DailyQuotaExhaustedError',
    /* Same per_day marker as statusToFailureCode, but applied to the RAW string —
       the two paths see different inputs; do not unify. Keys on the daily
       quotaId marker (`per_day` / `PerDay` — the latter matched by `[_-]?`
       allowing zero separators under /i). The old `quotaValue":"\d{1,3}"`
       companion clause was DROPPED (#1695): the free-tier per-MINUTE request
       cap is 15 (a 2-digit quotaValue), so a retryable RPM 429 collided with
       the digit heuristic and mis-classified as fatal daily exhaustion. */
    match: (raw, ctx) => ctx.status === 429 && /per[_-]?day/i.test(raw),
  },
  {
    code: 'analyzer-rate-limit',
    fatal: false,
    source: 'analysis',
    matchName: 'RequestExceedsTpmError',
    match: () => false,
  },
  {
    code: 'analyzer-unreachable',
    fatal: true,
    source: 'analysis',
    matchName: 'GeminiStreamIdleError',
    match: (raw, ctx) =>
      ctx.status === 503 ||
      ctx.status === 500 ||
      /ECONNREFUSED|fetch failed|EAI_AGAIN|socket hang up/i.test(raw),
  },
  /* Content-filter block (analysis only). A gemini-* model returns a candidate
     carrying RECITATION/SAFETY but no text — the engine surfaces this as
     "Gemini <model> returned an empty response" (gemini.ts). Scoped to the
     Gemini message so Ollama's same-worded empty-response (a local-model
     problem, not a content filter) falls through to `unknown`. Deterministic on
     the same text, so splitting/retrying the same model never clears it — the
     remediation points at a gemma-* model or the local analyzer. */
  {
    code: 'analyzer-content-blocked',
    fatal: true,
    source: 'analysis',
    /* Typed-error match first (survives message rewording), regex as fallback
       for any bare Error carrying the same wording. */
    matchName: 'GeminiContentBlockedError',
    match: (raw) => /Gemini\b.*\breturned an empty response\b/i.test(raw),
  },
  /* #6423 — first of the generation entries, by name only: the message carries the
     voice id, which must not be read by any regex below. */
  {
    code: 'voice-load-failed',
    fatal: false,
    source: 'generation',
    matchName: 'VoiceLoadFailedError',
    match: () => false,
  },
  {
    code: 'synth-timeout',
    fatal: false,
    source: 'generation',
    match: (_raw, ctx) => ctx.name === 'ChapterSynthTimeoutError',
  },
  {
    code: 'sidecar-unreachable',
    fatal: true,
    source: 'generation',
    matchName: 'SidecarDownError',
    match: (raw) => /sidecar not reachable|ECONNREFUSED|fetch failed/i.test(raw),
  },
  /* C3 (Wave 3) — the named recycle-storm signal from synthesise-chapter.ts
     (`RecycleStormError`): the sidecar recycled/respawned more times than the
     in-loop budget allows while rendering ONE chapter. MUST be placed BEFORE
     the vram-spill entry: RecycleStormError's message contains "VRAM/RAM
     headroom", which matches vram-spill's /VRAM/i regex, and the table is
     first-match-wins. Matched TYPE-DRIVEN (ctx.name) first so a future message
     reword can't silently mis-classify it; the raw-message regex is a fallback
     only. `fatal: false` because the chapter itself isn't poison. The RUN is
     stopped a different way per dispatch path: on the queue path (one POST per
     chapter) generation.ts PAUSES the queue on a storm; the cross-chapter
     cascade (recordNonFatal in generation.ts) only escalates to a run-stop on
     the back-compat `*` job, which loops many chapters in one POST. */
  {
    code: 'recycle-storm',
    fatal: false,
    source: 'generation',
    match: (raw, ctx) =>
      ctx.name === 'RecycleStormError' || /recycled \d+× while rendering/.test(raw),
  },
  /* T7 (Wave 3b2) — the cloned-voice resolver pre-pass in synthesiseChapter
     (clone-voice-resolver.ts) raises UnresolvableClonedVoiceError when one or
     more assigned cloned voices can't render as themselves this run (revoked
     consent, missing master, Qwen unavailable, wrong-engine routing, a failed
     re-derive, or a misconfigured library entry) — a real person's voice must
     never be silently substituted with another. Matched on `err.name`
     (duck-typed, not `instanceof`: the error crosses the tts/ → routes/ module
     boundary, and a prior regression — #1801 — came from an `instanceof`
     check across exactly this kind of boundary), with a raw-message regex
     fallback on the error's own distinctive wording (mirrors the
     analyzer-content-blocked pattern above) so a bare Error carrying the same
     text still classifies correctly. MUST come before the broader
     analyzer-rate-limit/auth/gpu-acceleration-unavailable signatures below:
     none of them currently match this error's wording, but the named match
     keeps it pinned regardless of future message edits.

     fatal: false — this is a per-chapter, per-character failure (mirrors
     voice-not-designed's chapter-scoped model): a chapter that doesn't use
     the broken voice should still render. There is NO cross-chapter backstop
     on the common queue path: the dispatcher fires one POST per chapter, so
     the cascade counter in generation.ts (recordNonFatal, a fresh job-local
     state per POST) never sees a second chapter's failure and can't
     escalate this to a run-stop (mirrors the corrected recycle-storm
     framing at generation.ts, not the stale isStall comment above it). Each
     affected chapter therefore fails independently with its own accurate,
     per-voice message — accepted deliberately, because a broken cloned
     voice is character-scoped: other chapters (that don't cast it) and
     other books sharing the queue should keep rendering. A blanket
     queue-pause like recycle-storm's would be an overcorrection here — that
     case is a systemic sidecar failure, this one is scoped to whichever
     voices are broken. */
  {
    code: 'cloned-voice-broken',
    fatal: false,
    source: 'generation',
    matchName: 'UnresolvableClonedVoiceError',
    match: (raw) => /cloned voice.*must never be substituted/i.test(raw),
  },
  /* CUDA out-of-memory — the GPU allocator itself refused. Distinct from the
     host-RAM OOM kill below. Comes BEFORE the cuda-poisoned check because an
     OOM message ("CUDA out of memory") would otherwise be swallowed by the
     broad /CUDA error/ pattern there. */
  {
    code: 'vram-spill',
    fatal: true,
    source: 'generation',
    /* NoCapacityError (tts/tts-errors.ts) is the admission-gate refusal: typed
       match first, because its message wording is user-facing copy that no
       longer reliably contains the "VRAM" token (#4066). */
    matchName: 'NoCapacityError',
    match: (raw) => /CUDA out of memory|VRAM/i.test(raw),
  },
  /* Host-process OOM kill — the OS killed the sidecar (exit 137 / SIGKILL).
     Matched on the kill signal, NOT on the word "memory" (which would collide
     with the VRAM case above). */
  {
    code: 'oom',
    fatal: true,
    source: 'generation',
    match: (raw) => /\bkilled\b|exit code 137|SIGKILL|out of memory: killed/i.test(raw),
  },
  {
    code: 'disk-full',
    fatal: true,
    source: 'both',
    match: (raw) => /ENOSPC|no space left/i.test(raw),
  },
  /* Upstream rate-limit / quota. STRICT match — a real HTTP 429 or an
     unambiguous quota phrase. The bare token "rate" is NOT enough (it matches
     inside "degenerate"/"generated"). Ported verbatim from generation-error.ts.

     Engine-aware fatality: a genuine 429 is always upstream → Gemini-fatal.
     A rate-limit-SHAPED message on a LOCAL engine (no 429) is NOT Gemini —
     the classifier surfaces it as a non-fatal pass-through (the `unknown`
     fall-through handles it, since this signature only matches the Gemini
     case). */
  {
    code: 'analyzer-rate-limit',
    fatal: true,
    source: 'both',
    match: (raw, ctx) => {
      const isHttp429 = ctx.status === 429;
      const looksRateLimited =
        isHttp429 ||
        /\b429\b|\btoo many requests\b|\bquota\b|rate[-\s]?limit|resource (?:has been )?exhausted/i.test(
          raw,
        );
      if (!looksRateLimited) return false;
      /* Only attribute to Gemini when it's a real 429 OR the engine isn't a
         local one. A rate-limit-shaped local-engine message falls through to
         `unknown` (non-fatal raw passthrough) instead of mislabelling Gemini. */
      const localEngine = ctx.engine != null && ctx.engine !== 'gemini';
      return isHttp429 || !localEngine;
    },
  },
  {
    code: 'auth',
    fatal: true,
    source: 'both',
    match: (raw, ctx) =>
      ctx.status === 401 || ctx.status === 403 || /invalid[_ ]?key|API key/i.test(raw),
  },
  {
    code: 'xtts-speaker-desync',
    fatal: true,
    source: 'generation',
    match: (raw) =>
      /index out of range in self|IndexError|out of range \(expected to be in range/i.test(raw),
  },
  {
    code: 'cuda-poisoned',
    fatal: true,
    source: 'generation',
    match: (raw) =>
      /device-side assert|CUDA error|CUDA kernel errors|"poisoned":\s*true/i.test(raw),
  },
  /* AMD phase 2 — GPU acceleration unavailable (no compatible GPU / driver too
     old / unsupported gfx / DirectML op unsupported): the engine runs on CPU.
     Non-fatal — CPU synthesis still works, just slower. A distinctive phrase so
     it can't shadow the specific CUDA/VRAM signatures above. */
  {
    code: 'gpu-acceleration-unavailable',
    fatal: false,
    source: 'both',
    match: (raw) =>
      /GPU acceleration (is )?unavailable|no compatible (GPU|accelerator) (found|detected)/i.test(
        raw,
      ),
  },
  /* Placed LAST among the specific signatures: "model not loaded" / a 503 while
     loading. After the sidecar-unreachable check (a down sidecar is the more
     urgent diagnosis) but it catches the "process up, model not resident" case. */
  {
    code: 'model-not-loaded',
    fatal: true,
    source: 'generation',
    match: (raw) => /model not loaded|503.*loading|loading.*model/i.test(raw),
  },
];

function rawOf(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

/** Trim an unmapped raw message for user display — caps at 240 chars + ellipsis,
    mirroring the legacy describeSynthesisError truncation. */
function trimRaw(raw: string): string {
  return raw.length > 240 ? `${raw.slice(0, 240)}…` : raw;
}

const GEMINI_TTS_AUTH_COPY = {
  userMessage: 'Gemini TTS authentication failed — the Gemini API key is missing, or Gemini did not accept it.',
  remediation:
    'Check the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), then retry.',
};

/* #4997 — the static vram-spill copy ("too many models were resident at once") is wrong advice
   when the engine's device pin is what blocks. The error's own message names both cards. */
function pinBlockedCopy(err: NoCapacityError) {
  return {
    userMessage: err.message,
    remediation: "Change or clear the engine's device setting, or free memory on that card, then retry.",
  };
}

/* #6423 — built from the error so it names what to re-design or re-clone. */
function voiceLoadFailedCopy(err: VoiceLoadFailedError) {
  const names = err.characterNames.join(', ');
  return {
    userMessage: names
      ? `The voice for ${names} (${err.voiceName}) could not be loaded.`
      : `The voice ${err.voiceName} could not be loaded.`,
    remediation: `Re-design it (designed voice) or re-clone it (cloned voice) in the cast view: ${names || err.voiceName}. Then retry the chapter.`,
  };
}

function scanSignatures(
  err: unknown,
  sources: ReadonlySet<FailureSource>,
  engine?: string,
): ClassifiedFailure | null {
  const raw = rawOf(err);
  const ctx: FailureContext = {
    status: (err as { status?: number })?.status,
    name: (err as { name?: string })?.name,
    engine,
  };
  for (const sig of FAILURE_SIGNATURES) {
    if (!sources.has(sig.source)) continue;
    if ((sig.matchName != null && sig.matchName === ctx.name) || sig.match(raw, ctx)) {
      /* The static `auth` copy is neutral because it can come from any source. A Gemini TTS failure
         (a 401/403, or selectTtsProvider's missing-key error, where nothing was sent) gets copy that
         names the one key it can be about. */
      const copy =
        sig.code === 'auth' && engine === 'gemini'
          ? GEMINI_TTS_AUTH_COPY
          : sig.code === 'vram-spill' && err instanceof NoCapacityError && err.pinBlocked
            ? pinBlockedCopy(err)
            : sig.code === 'voice-load-failed' && ctx.name === 'VoiceLoadFailedError'
              ? voiceLoadFailedCopy(err as VoiceLoadFailedError)
              : FAILURE_REMEDIATIONS[sig.code];
      return {
        code: sig.code,
        userMessage: copy.userMessage,
        remediation: copy.remediation,
        fatal: sig.fatal,
        raw,
      };
    }
  }
  return null;
}

const GENERATION_SOURCES: ReadonlySet<FailureSource> = new Set(['generation', 'both']);
const ANALYSIS_SOURCES: ReadonlySet<FailureSource> = new Set(['analysis', 'both']);

/** A node fs error on a path. Net errors (TCP / named pipe) carry `address`, never
    `path`, so the `path` check alone excludes them. A spawn error carries the binary's
    `path` but is not an fs error on a book file: it still goes through the signature scan. */
export function isFsPathError(err: unknown): boolean {
  const e = err as { syscall?: unknown; path?: unknown };
  return isFsError(err) && typeof e.path === 'string' && !/^spawn/.test(String(e.syscall));
}

/** Classify a synthesis/analysis error into the structured taxonomy. A node fs
    error is classified by its `code` (ENOSPC is `disk-full`, anything else the
    curated fs sentence) before the signature scan, because its message embeds
    the path. Otherwise the first matching signature wins; an unmapped error
    returns `code: 'unknown'` with the (trimmed) raw message as `userMessage` and
    a generic remediation, `fatal: false` (an fs-shaped error with no `path` skips
    the pre-check and, if unmapped, gets the curated fs sentence from the fallback). */
export function classifyFailure(err: unknown, engine?: string): ClassifiedFailure {
  /* #3625 — `commitTake`'s state.json stamp takes the per-book state-json lock
     (#3700), so a chapter failure can be a lock timeout. `withStateJsonLock`
     already curates the message but keeps the timeout `code`; map it to
     `lock-contention` here before the signature scan (mirrors the analysis
     classifier's branch) so it is not reported as an unknown failure. */
  if (isLockAcquisitionTimeout(err)) {
    return {
      ...withCopy('lock-contention', LOCK_CONTENTION_REQUEST_ERROR),
      fatal: false,
      raw: rawOf(err),
    };
  }
  if (isFsPathError(err)) {
    /* #4233 -- the fs error's message embeds the absolute path, and a book folder
       keeps the display title, so "The Man Who Killed ..." or "VRAM Diaries" would
       match the fatal oom / vram-spill signatures. The `code` is the whole story. */
    if ((err as { code: string }).code === 'ENOSPC') {
      const copy = FAILURE_REMEDIATIONS['disk-full'];
      return {
        code: 'disk-full',
        userMessage: copy.userMessage,
        remediation: copy.remediation,
        fatal: true,
        raw: rawOf(err),
      };
    }
  } else {
    const hit = scanSignatures(err, GENERATION_SOURCES, engine);
    if (hit) return hit;
  }
  const raw = rawOf(err);
  return {
    code: 'unknown',
    /* #4233 -- an unmapped node fs error (EBUSY / EPERM on the finalize rename)
       embeds the absolute book path, and this reason is broadcast over SSE and
       persisted as generationError. Curated; `raw` keeps the detail for the log. */
    userMessage: requestFailureMessageFs(err, trimRaw(raw)),
    remediation: FAILURE_REMEDIATIONS.unknown.remediation,
    fatal: false,
    raw,
  };
}

/** Bare signature-table scan for the analysis path. Production callers use
    classifyAnalysisFailure (added by a later task) — which layers the ported
    describeError envelope parsing on top and falls back to this scan; exported
    for that fallback and for direct unit tests. */
export function classifyAnalysisError(err: unknown): ClassifiedFailure {
  /* #4236 -- same pre-scan as classifyFailure: a node fs error's message embeds the
     absolute book path, whose folder keeps the title's words ("The Quota" would match
     the rate-limit / quota / auth signatures), so classify it by `code` instead. */
  if (!isFsPathError(err)) {
    const hit = scanSignatures(err, ANALYSIS_SOURCES);
    if (hit) return hit;
  } else if ((err as { code: string }).code === 'ENOSPC') {
    const copy = FAILURE_REMEDIATIONS['disk-full'];
    return {
      code: 'disk-full',
      userMessage: copy.userMessage,
      remediation: copy.remediation,
      fatal: true,
      raw: rawOf(err),
    };
  }
  const raw = rawOf(err);
  return {
    code: 'unknown',
    userMessage: requestFailureMessageFs(err, trimRaw(raw)),
    remediation: FAILURE_REMEDIATIONS.unknown.remediation,
    fatal: false,
    raw,
  };
}

/* ── Run-level analysis classifier — ported from analysis.ts describeError ── */

export interface AnalysisFailure {
  code: FailureCode;
  userMessage: string;
  remediation: string;
  detail?: string;
  /* #3084 F7 — structured "how to fix" entries, present only where the
     classifier can name something actionable (today: analyzer-reasoning-
     overflow). Optional, so every existing producer/consumer is unaffected. */
  fixes?: AnalysisFailureFix[];
}

/* Build the detail blob shown in the UI's collapsible. Prefer the
   structured details[] from the upstream envelope; fall back to the raw
   error body so debugging never has to round-trip to the server log. */
function formatErrorDetail(
  parsed: { status?: string; details?: unknown[] },
  raw: string,
): string | undefined {
  const lines: string[] = [];
  if (parsed.status) lines.push(`status: ${parsed.status}`);
  if (parsed.details && parsed.details.length > 0) {
    lines.push('details:');
    lines.push(JSON.stringify(parsed.details, null, 2));
  }
  if (lines.length === 0) {
    /* No structured details — fall back to the raw SDK message, trimmed.
       Useful when the error wasn't a Google API envelope (e.g. network). */
    const trimmed = raw.length > 1500 ? `${raw.slice(0, 1500)}…` : raw;
    return trimmed.trim() || undefined;
  }
  return lines.join('\n');
}

/* Google's 429 body is wall-of-text — strip everything after the first
   sentence so the UI alert stays tractable. The full text still lives in
   the server console (and the `detail` blob) for debugging. */
function trimQuotaMessage(message: string): string {
  const firstStop = message.search(/[.\n]/);
  if (firstStop > 0 && firstStop < 240) return message.slice(0, firstStop + 1).trim();
  return message.slice(0, 240) + (message.length > 240 ? '…' : '');
}

export { tryParseApiError };

/* Only Gemini's key-rejection signals — the envelope reasons and the "API key [<redacted key>] not
   valid / expired" wording. A bare mention of an `api_key` request field is a request-shape error. */
const GEMINI_KEY_REJECTED = /\bAPI_KEY_(?:INVALID|EXPIRED)\b|\bAPI key(?: \S{1,80})? (?:not valid|expired)\b/i;

/* classifyStatus, ported from analysis.ts — now emits FailureCode per the
   spec-A2 mapping (rate_limit→analyzer-rate-limit, daily_quota→analyzer-daily-quota,
   unavailable/internal→analyzer-unreachable, invalid_key→auth; a 400 → analyzer-request-rejected
   only when it is about the request's shape, see below). */
function statusToFailureCode(
  status: number | undefined,
  message?: string,
  keyText: string | undefined = message,
  envelopeStatus?: string,
): FailureCode {
  if (!status) return 'unknown';
  if (status === 429) {
    /* Same per_day marker as the analyzer-daily-quota signature, but applied to the parsed envelope MESSAGE
       only (raw would false-positive on per-minute quotaValue details). Do not unify. The
       `quotaValue":"\d{1,3}"` clause was DROPPED (#1695) — a per-minute RPM 429 carries the
       2-digit free-tier cap (quotaValue":"15") and would mis-classify as daily. */
    if (message && /per[_-]?day/i.test(message)) return 'analyzer-daily-quota';
    return 'analyzer-rate-limit';
  }
  if (status === 503 || status === 500) return 'analyzer-unreachable';
  if (status === 401 || status === 403) return 'auth';
  /* #3084 PR 3b review — Gemini answers a bad or expired key with a 400 whose envelope
     reason is API_KEY_INVALID / API_KEY_EXPIRED. That is a credentials problem (main
     returned `unknown` for it), not a request-shape one. */
  if (status === 400) {
    if (keyText && GEMINI_KEY_REJECTED.test(keyText)) return 'auth';
    /* A 400 is request-rejected only when it is about the request's shape: Gemini marks those
       INVALID_ARGUMENT. Any other envelope status (FAILED_PRECONDITION for an unsupported
       region or a free tier that is not available, …) names no setting this code's copy points
       at, so it keeps main's `unknown`. A bare 400 (no envelope status) keeps the mapping. */
    return !envelopeStatus || envelopeStatus === 'INVALID_ARGUMENT' ? 'analyzer-request-rejected' : 'unknown';
  }
  return 'unknown';
}

/* The remediation for an `engine-mismatch` analyzer-endpoint-missing: the endpoint is saved, so the fix is the engine, not a new endpoint. */
const ENDPOINT_ENGINE_MISMATCH_REMEDIATION =
  'Set the analyzer engine to OpenAI-compatible (Model Manager, Analyzer engine) so the saved default analysis model is used, ' +
  'or pick this endpoint model for the run directly.';

/* The remediation for a `not-an-endpoint` analyzer-endpoint-missing: the engine is already OpenAI-compatible, so the fix is the model (or going back to the engine the model belongs to). */
const ENDPOINT_NOT_AN_ENDPOINT_REMEDIATION =
  'Pick an endpoint model as the default analysis model (Model Manager, Analysis model), ' +
  'or change the analyzer engine to the one this model belongs to.';

/* The remediation for a `none-chosen` analyzer-endpoint-missing (#5127): the engine is OpenAI-compatible and nothing is chosen. */
const ENDPOINT_NONE_CHOSEN_REMEDIATION =
  'Pick an endpoint model as the default analysis model (Model Manager, Analysis model), or change the analyzer engine.';

function withCopy(code: FailureCode, userMessage: string, detail?: string, remediation?: string): AnalysisFailure {
  return { code, userMessage, remediation: remediation ?? FAILURE_REMEDIATIONS[code].remediation, detail };
}

/* #3084 wave 5 — the remediation lead naming the setting that controls reasoning for the model
   that overflowed. An endpoint is resolved from the id OpenAIAnalyzer stamped on the error, through
   the leaf gate (A9). "Lower reasoning in …" only where a control exists: a Gemini id with no table
   row (2.5, unknown), a not_controllable or deleted endpoint, and any model already at its lowest
   level get the description alone. The above-the-floor rule is `reasoningOverflowFixes`'s (5.5-D2):
   the lead says "Lower" only when that function offers a reasoning fix, so the two cannot disagree. */
function reasoningRemediationLead(err: AnalyzerReasoningOverflowError): string {
  const endpoint = err.transport === 'openai' && err.endpointId
    ? listAnalyzerEndpoints().find((e) => e.id === err.endpointId)
    : undefined;
  const control = reasoningControlDescription(err.transport, { model: err.model, endpoint });
  const lowerable = reasoningOverflowFixes({
    transport: err.transport,
    model: err.model,
    endpointId: err.endpointId,
    reasoningLevel: err.reasoningLevel,
  }).some((f) => f.reasoningSetting !== undefined || f.endpointField?.field === 'reasoning');
  return lowerable ? `Lower reasoning in ${control}.` : `Reasoning: ${control}.`;
}

/* #3084 wave 5b (N13) — where a payload lives, for copy and fixes. */
export function customParamsWhere(transport: TransportKind, endpointName: string | undefined): string {
  return transport === 'openai'
    ? endpointName
      ? `the "${endpointName}" endpoint's custom parameters`
      : "this endpoint's custom parameters"
    : `the ${transport === 'ollama' ? 'Ollama' : 'Gemini'} custom parameters (Advanced settings → Analyzer request controls)`;
}

/** #3084 wave 5b (N13, 5b-D3) — the advice for a payload key that set or removed the output cap. One phrase
    for the remediation lead below and Task 5.11b's structured fixes, so the two cannot drift. */
export function payloadCapAdvice(transport: TransportKind, key: string, removed: boolean | undefined, endpointName: string | undefined): string {
  const where = customParamsWhere(transport, endpointName);
  return removed ? `Set a value for the custom parameter "${key}" in ${where}` : `Raise the custom parameter "${key}" in ${where}`;
}

/* Each engine's own output-cap control, the one a payload cap overrides (registry labels `Ollama num_predict`
   and `Gemini max output tokens`; the endpoint form's Max output tokens field). */
const PAYLOAD_OVERRIDDEN_CAP_CONTROL: Record<TransportKind, string> = {
  ollama: "the 'Ollama num_predict' setting",
  gemini: "the 'Gemini max output tokens' setting",
  openai: "this endpoint's Max output tokens field",
};

/* #3084 wave 5b (N13, 5b-D1/D2) — the remediation sentence for a payload key that set the overflowing
   request's output cap. Read from the error (stamped at throw time), never from live settings: this module
   never imports workspace/user-settings.ts (A9); an endpoint is named through the leaf gate by err.endpointId.
   undefined when no payload key controlled the cap. */
function payloadCapRemediationLead(err: AnalyzerReasoningOverflowError): string | undefined {
  if (!err.payloadCapKey) return undefined;
  const endpoint = err.transport === 'openai' && err.endpointId
    ? listAnalyzerEndpoints().find((e) => e.id === err.endpointId)
    : undefined;
  return `${payloadCapAdvice(err.transport, err.payloadCapKey, err.payloadCapRemoved, endpoint?.name)}: it sets this request's output cap, so ${PAYLOAD_OVERRIDDEN_CAP_CONTROL[err.transport]} has no effect while it is there.`;
}

/* ── #3084 F7 — structured "how to fix" entries (wave 2b) ───────────────────

   A per-instance, machine-readable companion to the static per-code
   `remediation` prose: the prose says WHAT to do in a sentence, a fix is one
   row the UI can turn into a real affordance (a deep link into the settings
   row that changes the outcome, a wiki link, or a plain-text instruction).

   Exactly one of `settingKey` / `wikiPage` / neither is set on a given entry:
   a `wikiPage` names a whole PAGE (`wiki-links.ts`'s "no anchors" rule), so it
   cannot point at the section a specific fix is about — the wiki link is
   therefore its OWN entry, never a field tacked onto a setting-changing one.
   `endpointField` (an endpoint's own field) and `reasoningSetting` (a per-model
   reasoning entry in `analyzerReasoningByEngine`) are the two non-registry
   pointers; `reasoningOverflowFixes` sets both. */
export interface AnalysisFailureFix {
  label: string;
  settingKey?: string;
  endpointField?: { endpointId: string; field: string }; // 3b+
  /** A page NAME, e.g. 'Analysis-and-the-Analyzer' — never an #anchor. */
  wikiPage?: string;
  reasoningSetting?: { engine: 'gemini' | 'ollama'; model: string }; // 5a
}

/** #3084 F7 — the fixes for a reasoning overflow, per transport. The ctx is the
    SAME shape `AnalyzerReasoningOverflowError.transport`/`.model` already carry,
    so the classify branch below passes them without a cast. `endpointId` names
    the endpoint that overflowed; `reasoningLevel` is the level that request ran
    at, read from the error and never re-derived from live settings.

    Two local arrays, concatenated on return: `fixes` (actionable) and `reads`
    (`Read: …` wiki-link entries). That split — rather than ordering each
    branch's own pushes — is what keeps every wiki entry after every actionable
    one as 3b/5a/5b append their own entries, with no re-sort anywhere. */
export function reasoningOverflowFixes(ctx: {
  /** 'openai' with no endpointId returns []: there is no endpoint to name. */
  transport: TransportKind;
  model: string;
  /** The endpoint whose request overflowed (set by OpenAIAnalyzer; 3b). */
  endpointId?: string;
  /** The level the overflowing request actually ran at (set at throw time; never re-derived from settings). */
  reasoningLevel?: ReasoningLevel;
  /** #3084 wave 5b (N13, 5b-D1) — the payload key that set the overflowing request's output cap, and whether it
      removed it. Stamped at throw time; these are AnalyzerReasoningOverflowError's own field names, so the
      classify branch and nonStoryOverflowWarningMessage pass the error straight through. */
  payloadCapKey?: string;
  payloadCapRemoved?: boolean;
}): AnalysisFailureFix[] {
  const fixes: AnalysisFailureFix[] = []; // actionable — settingKey or label-only
  const reads: AnalysisFailureFix[] = []; // wiki-link entries only ("Read: …")

  if (ctx.transport === 'gemini') {
    /* Output-only: Gemini's input and output limits are separate, so lowering
       the request body (maxInputTokensPerRequest / outputHeavyChunkChars) never
       buys output room — the user copy says "splitting never helps", and these
       fixes must not contradict it.

       Conditional: only a NON-ZERO configured output cap that sits BELOW the
       model's known limit can be raised — at Auto (0) there is nothing to
       raise, and with an unknown limit (no cached catalog entry) there is no
       evidence the cap is the binding constraint. Either way the entry is
       omitted entirely rather than offered as a guess. */
    const configuredOutputCap = configValue<number>('analyzer.gemini.maxOutputTokens');
    const knownOutputLimit = getCachedGeminiModelInfo(ctx.model)?.outputTokenLimit;
    if (ctx.payloadCapKey) {
      /* #3084 wave 5b (5b-D2) — a payload key sets this request's output cap (P19), so the Gemini max output
         tokens setting changes nothing: name the payload key instead. */
      fixes.push({ label: payloadCapAdvice('gemini', ctx.payloadCapKey, ctx.payloadCapRemoved, undefined) });
    } else if (configuredOutputCap !== 0 && knownOutputLimit !== undefined && configuredOutputCap < knownOutputLimit) {
      fixes.push({
        label: 'Raise Gemini max output tokens (or set it back to Auto)',
        settingKey: 'analyzer.gemini.maxOutputTokens',
      });
    }
    /* #3084 wave 5a (F7) — a lower reasoning rung, only when the level the request ACTUALLY ran at
       (ctx.reasoningLevel, else the row's documented default) has one. Never a wikiPage here: the
       list-level Read: entry below is the only page link. */
    const row = geminiReasoningRow(ctx.model);
    if (row) {
      if (row.control === 'gemmaOnOff') {
        if (ctx.reasoningLevel === 'on') {
          fixes.push({
            label: `Turn reasoning off for ${ctx.model}`,
            reasoningSetting: { engine: 'gemini', model: ctx.model },
          });
        }
        /* 'off' or unset (model-default): outside the thinking rule at default (P27); no fix. */
      } else {
        const explicit = ctx.reasoningLevel && ctx.reasoningLevel !== 'model-default' ? ctx.reasoningLevel : undefined;
        const effective = explicit ?? row.defaultLevel;
        if (effective) {
          const idx = row.levels.indexOf(effective);
          if (idx > 1) {
            fixes.push({
              label: `Set a lower reasoning level (try "${row.levels[idx - 1]}") for ${ctx.model}`,
              reasoningSetting: { engine: 'gemini', model: ctx.model },
            });
          }
        } else if (!explicit) {
          /* No defaultLevel known for this row (none exist today); fall back to the lowest real rung. */
          fixes.push({
            label: `Set a lower reasoning level (try "${row.levels[1]}") for ${ctx.model}`,
            reasoningSetting: { engine: 'gemini', model: ctx.model },
          });
        }
      }
    }
    /* F13 — label-only: no settingKey (and no wikiPage), so the renderer shows
       plain text rather than a link to a setting that cannot fix this. */
    fixes.push({ label: 'Switch to a different analyzer model' });
    if (ctx.payloadCapKey) {
      /* #3084 wave 5b (5b-D13, 5b-D16) — the payload is the setting to read about: Advanced Settings' Custom payload section. Its own list-level entry, no deep link. */
      reads.push({ label: 'Read: Custom payload', wikiPage: 'Advanced-Settings' });
    }
    reads.push({
      label: 'Read: When a model thinks past its output limit',
      wikiPage: 'Analysis-and-the-Analyzer',
    });
  } else if (ctx.transport === 'ollama') {
    /* num_ctx is the binding limit only while num_predict is unlimited (-1, the
       default). A positive num_predict bounds the reply first — raising num_ctx
       would change nothing — so name it first and drop the "binding" claim. */
    /* 5b-D2 — a payload num_predict overrides analyzer.ollama.numPredict (P19), so its own value decides whether
       the reply is bounded first: a number pins it, a removed cap (null / -1) does not. */
    const numPredictPinned = ctx.payloadCapKey ? !ctx.payloadCapRemoved : configValue<number>('analyzer.ollama.numPredict') > 0;
    /* #3084 wave 5a (F7) — offered at on, a named level, or model-default (no `think` field is sent
       there, so the model can still think); never at an explicit off or when no level was set. */
    if (
      ctx.reasoningLevel === 'on' ||
      ctx.reasoningLevel === 'model-default' ||
      ctx.reasoningLevel === 'low' ||
      ctx.reasoningLevel === 'medium' ||
      ctx.reasoningLevel === 'high'
    ) {
      fixes.push({
        label: `Turn reasoning off for ${ctx.model}`,
        reasoningSetting: { engine: 'ollama', model: ctx.model },
      });
    }
    if (ctx.payloadCapKey) {
      /* 5b-D2 — the payload key, not the num_predict setting it overrides. */
      fixes.push({ label: payloadCapAdvice('ollama', ctx.payloadCapKey, ctx.payloadCapRemoved, undefined) });
    } else if (numPredictPinned) {
      fixes.push({
        label: 'Raise Ollama num_predict (or set it back to -1, unlimited)',
        settingKey: 'analyzer.ollama.numPredict',
      });
    }
    fixes.push(
      {
        label: numPredictPinned ? 'Raise Ollama num_ctx' : 'Raise Ollama num_ctx (the binding limit)',
        settingKey: 'analyzer.ollama.numCtx',
      },
      { label: 'Lower the stage-1 local input fraction', settingKey: 'analyzer.stage1.localInputFraction' },
      { label: 'Lower the stage-2 local input fraction', settingKey: 'analyzer.stage2.localInputFraction' },
      { label: 'Switch to a different analyzer model' },
    );
    if (ctx.payloadCapKey) {
      /* #3084 wave 5b (5b-D13, 5b-D16) — the payload is the setting to read about: Advanced Settings' Custom payload section. Its own list-level entry, no deep link. */
      reads.push({ label: 'Read: Custom payload', wikiPage: 'Advanced-Settings' });
    }
    reads.push({
      label: 'Read: When a model thinks past its output limit',
      wikiPage: 'Analysis-and-the-Analyzer',
    });
  } else if (ctx.transport === 'openai' && ctx.endpointId) {
    /* #3084 F7 (Task 3b.1b) — the endpoint's own output and context caps, plus the
       stage input fractions. Named by saved name, falling back to the id when the
       endpoint was deleted after the failure. A reasoning row only for a controllable
       endpoint above its style's floor (5a, 5.5-D2); when a payload set the output cap, its key
       replaces the max-output row (5b-D2). */
    const endpoint = listAnalyzerEndpoints().find((e) => e.id === ctx.endpointId);
    const name = endpoint?.name ?? ctx.endpointId;
    fixes.push(
      ctx.payloadCapKey
        ? /* 5b-D2 — a payload key sets this request's output cap (P19), overriding this endpoint's Max output tokens. */
          { label: payloadCapAdvice('openai', ctx.payloadCapKey, ctx.payloadCapRemoved, endpoint?.name), endpointField: { endpointId: ctx.endpointId, field: 'extraParams' } }
        : { label: `Lower ${name}'s max output tokens`, endpointField: { endpointId: ctx.endpointId, field: 'maxOutputTokens' } },
      { label: `Lower ${name}'s context size`, endpointField: { endpointId: ctx.endpointId, field: 'contextTokens' } },
      { label: 'Shrink Stage 1 chunks', settingKey: 'analyzer.stage1.localInputFraction' },
      { label: 'Shrink Stage 2 chunks', settingKey: 'analyzer.stage2.localInputFraction' },
    );
    /* #3084 wave 5a (5.5-D2) — a lower reasoning rung exists only on a controllable style, above that
       style's floor (its lowest real level: `off` for enable_thinking, `none` for reasoning_effort).
       A deleted endpoint (the lookup fails) gets no reasoning fix: its field is gone. */
    if (
      endpoint &&
      endpoint.reasoningStyle !== 'not_controllable' &&
      ctx.reasoningLevel !== levelsForReasoningStyle(endpoint.reasoningStyle)[1]
    ) {
      fixes.push({ label: `Lower ${name}'s reasoning level`, endpointField: { endpointId: ctx.endpointId, field: 'reasoning' } });
    }
    if (ctx.payloadCapKey) {
      /* #3084 wave 5b — the page's "Custom payload" section (Task 5.13b). Its own list-level entry; the payload fix carries no wikiPage. */
      reads.push({ label: 'Read: Custom payload', wikiPage: 'OpenAI-Compatible-Analyzer-Endpoints' });
    }
    /* #3084 P33 — the endpoints wiki page ships with this PR; this entry links it, and its label names the section. */
    reads.push({
      label: 'Read: When a model thinks past its output limit',
      wikiPage: 'OpenAI-Compatible-Analyzer-Endpoints',
    });
  }

  /* The thinking window (analyzer.gemini.thinkingIdleTimeoutMs) never appears
     in either branch: it bounds silence, not output room, so it cannot fix an
     overflow (F7). */
  return [...fixes, ...reads];
}

/** #3084 P30 — the settings that let a fallback target take the request. For a context-window
    target the stage input fractions are no help: the primary's chunk and the target's budget are
    both min(ceiling, fraction x context x 2), so a smaller fraction never lifts the target's budget
    above the chunk. Only a bigger window (or no fallback) can; a per-request cap can also be met by
    smaller chunks. */
export function targetInputTooLargeFixes(family: 'context' | 'requestCap', transport: TransportKind): AnalysisFailureFix[] {
  const fixes: AnalysisFailureFix[] = [
    { label: 'Choose a fallback target with a larger window, or turn the fallback off', settingKey: 'analyzer.fallback.target' },
  ];
  if (family === 'requestCap') {
    fixes.push(
      { label: 'Lower the stage-1 local input fraction', settingKey: 'analyzer.stage1.localInputFraction' },
      { label: 'Lower the stage-2 local input fraction', settingKey: 'analyzer.stage2.localInputFraction' },
    );
  } else if (transport === 'ollama') {
    fixes.push({ label: "Raise the Ollama target's context (num_ctx)", settingKey: 'analyzer.ollama.numCtx' });
  }
  return fixes;
}

/** #3084 pass-3 — the actionable half of `reasoningOverflowFixes` as one
    sentence of advice, for copy that cannot render structured fixes (the
    non-story warning is a plain string). Built FROM the fixes list — never a
    second hand-written copy — so it cannot name an entry the list omits (the
    Gemini output cap at Auto, num_predict at its default). "Read:" wiki-link
    entries are dropped; returns '' when there is nothing actionable. */
export function reasoningOverflowAdvice(ctx: Parameters<typeof reasoningOverflowFixes>[0]): string {
  return reasoningOverflowFixes(ctx)
    .filter((f) => !f.wikiPage)
    .map((f) => f.label)
    .join('; ');
}

/* #3084 PR 3b — the settings that shape a request, per transport, named in an
   analyzer-request-rejected remediation: structured output, context and output
   size, reasoning (5a) and custom parameters (5b). */
const REQUEST_SHAPING_SETTINGS: Record<TransportKind, string[]> = {
  ollama: [
    'Ollama structured output (analyzer.ollama.structuredOutput)',
    'Ollama num_ctx (analyzer.ollama.numCtx)',
    'Ollama num_predict (analyzer.ollama.numPredict)',
    'the Ollama reasoning setting (Advanced settings → Analyzer request controls)',
    'the Ollama custom parameters (Advanced settings → Analyzer request controls)',
  ],
  gemini: [
    'Gemini structured output (analyzer.gemini.structuredOutput)',
    'Gemini max output tokens (analyzer.gemini.maxOutputTokens)',
    'the Gemini reasoning setting (Advanced settings → Analyzer request controls)',
    'the Gemini custom parameters (Advanced settings → Analyzer request controls)',
  ],
  openai: [
    "the endpoint's Structured output field",
    "the endpoint's Context size field",
    "the endpoint's Reasoning setting",
    "the endpoint's Custom parameters field",
  ],
};

const KEY_SETTING: Record<TransportKind, string> = {
  ollama: "the Ollama server's access settings",
  gemini:
    'the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it)',
  openai: "the endpoint's API key",
};

/* #3084 PR 3c — the id grammar's engine names a test record's transport. */
const ENGINE_TO_TRANSPORT: Record<AnalysisEngine, TransportKind> = {
  local: 'ollama',
  gemini: 'gemini',
  openai: 'openai',
};

/** #3084 PR 3c — the request-shaping settings to name for a refusal recorded against a
    model id: the same per-transport list `requestRejected` uses, chosen by the id's own
    grammar (`qwen3.5:4b` → Ollama, `openai:<id>::<model>` → that endpoint, anything else
    → Gemini). */
function requestShapingSettings(modelId: string): string[] {
  return REQUEST_SHAPING_SETTINGS[ENGINE_TO_TRANSPORT[inferEngineFromModelId(modelId)]];
}

/* #3084 P24 — an endpoint 400 whose message names a context, token or length
   limit is about the request's size. Auto output leaves a margin, but the
   input size is an estimate. */
const ENDPOINT_TOKEN_LIMIT_HINT =
  " The message names a token or context limit: lower the endpoint's Max output tokens field " +
  '(0 = Auto), or set its Context size field to the context the server actually serves.';

/* #3084 PR 3b — copy for an endpoint's final errors that no FailureCode fits
   exactly. `analyzer-unreachable` tells the user to start Ollama, `analyzer-request-rejected`
   is 400-only by contract, and `model-not-loaded` is TTS copy, so these classify
   as `unknown` with a curated message instead of the raw one. */
const ENDPOINT_FAILURE_REMEDIATION =
  "Check the endpoint's server log and that the model name exists on that server, then retry the " +
  'chapter. If it keeps failing, pick a different model or endpoint for this run.';
const ENDPOINT_UNREACHABLE_REMEDIATION =
  "Check that the endpoint's server is running and that its base URL in Settings is right, then " +
  'retry. Analyzer fallback in Advanced settings decides whether another model takes over; by default ' +
  'that is Gemini, and only when a Gemini key is saved.';

/* Gemini-specific remediation overrides. A key problem (an ApiError, or the 400 whose wording names the key)
   points at both places the key can live; the static `auth` text is neutral across every source. Anything else
   keeps the static copy. */
function geminiRemediation(err: unknown, code: FailureCode): string | undefined {
  /* A Gemini 500/503 is Google's outage, not a local daemon: the static copy (start Ollama, switch to
     Gemini) is wrong on both halves. Only an ApiError is Gemini's; Ollama and endpoints keep it. */
  if (code === 'analyzer-unreachable' && err instanceof ApiError) {
    return 'Gemini is temporarily unavailable. Retry the chapter, or resume the run later.';
  }
  if (code !== 'auth') return undefined;
  const status = (err as { status?: number })?.status;
  if (!(err instanceof ApiError) && status !== 400) return undefined;
  return `Check ${KEY_SETTING.gemini}, then retry the chapter.`;
}

function requestRejected(
  modelLabel: string,
  transport: TransportKind | undefined,
  providerMessage: string,
  envelopeDetail?: string,
): AnalysisFailure {
  const secrets = knownAnalyzerSecrets();
  const redacted = redactKnownSecrets(providerMessage, secrets).slice(0, 500);
  const settings = transport
    ? REQUEST_SHAPING_SETTINGS[transport]
    : Object.values(REQUEST_SHAPING_SETTINGS).flat();
  const limitHint = transport === 'openai' && namesContextOrTokenLimit(providerMessage) ? ENDPOINT_TOKEN_LIMIT_HINT : '';
  return {
    code: 'analyzer-request-rejected',
    userMessage: `${modelLabel} rejected the request (400): ${redacted}`,
    remediation: `${FAILURE_REMEDIATIONS['analyzer-request-rejected'].remediation} Settings that shape this request: ${settings.join('; ')}.${limitHint}`,
    /* A Google envelope keeps main's status/details block (failure-taxonomy.ts:556-560). */
    detail: (envelopeDetail !== undefined ? redactKnownSecrets(envelopeDetail, secrets) : redacted) || undefined,
  };
}

/* The hint follows the run's own mode and reads the same for every transport (see
   invalidOutputRemediation). */
function invalidOutputHint(mode: AnalyzerInvalidOutputError['structuredOutputMode']): string {
  if (mode === 'schema') return 'structured output was "schema"; this model or server may not enforce it';
  if (mode === 'json') return 'structured output was "json" — "schema" constrains the structure as well as the syntax';
  return 'structured output was off — "json" or "schema" usually prevents this';
}

/* The advice follows the run's own mode. Gemini is steered to "schema" like every other
   transport (#4887), since E112 showed on-box on 2026-11-28 that it accepts the setting (#4728);
   only the setting's name differs. */
function invalidOutputRemediation(
  transport: TransportKind,
  mode: AnalyzerInvalidOutputError['structuredOutputMode'],
): string {
  const lead = 'Retry the chapter. If it keeps failing, ';
  if (mode === 'schema') {
    return `${lead}Structured output is already "schema" for this run, so pick a stronger model or one this server enforces it for.`;
  }
  /* Gemini's setting is one global knob that already names its engine; the generic label lives per engine or endpoint. */
  const setting = transport === 'gemini' ? 'Gemini structured output' : 'Structured output';
  const scope = transport === 'gemini' ? '' : ' for this engine or endpoint';
  return mode === 'off'
    ? `${lead}set ${setting} to "json" or "schema"${scope}, or pick a stronger model.`
    : `${lead}set ${setting} to "schema"${scope}, or pick a stronger model.`;
}

/** Run-level analysis classifier — the unified replacement for analysis.ts's
    describeError(). Typed-error checks and the Google-envelope/status parsing
    are PORTED VERBATIM (same precedence, same message construction: model
    label, status suffix, quota trimming, detail blob); only the code
    vocabulary changes to FailureCode and a remediation is attached. Plain
    unmatched errors additionally fall through to the analysis signature scan
    (so ECONNREFUSED etc. classify here too). */
export function classifyAnalysisFailure(
  err: unknown,
  modelLabel: string,
  ctx?: { chapter?: { id: number; title?: string }; phase?: 0 | 1 },
): AnalysisFailure {
  /* #2260 FINAL ROUND (B2) — FIRST, ahead of every other branch, because a
     lock-acquisition timeout is the one class here whose own message must never
     reach a client: it embeds the lock key, which for every key space this can
     carry is an absolute path inside the user's workspace
     (`…\books\<Author>\<Series>\<Title>\.audiobook\cast.json`). Both analysis
     jobs hand this function's `userMessage` straight to `endJob(job, {kind:
     'error', message})`, which fans out over SSE to every subscriber including
     a paired phone on the LAN — so without this branch the six identity/
     authoritative fail-loud sites in `analysis.ts` broadcast the workspace
     layout, plus `withKeyLock:` and both cast-lock rule numbers, on ordinary
     contention. Below, `withCopy('unknown', raw)` is exactly what did that.

     Curated copy is the shared `LOCK_CONTENTION_REQUEST_ERROR` rather than a
     seventh phrasing of the same fact — the same constant the two merge routes
     return and a sibling of the five per-item routes'
     `LOCK_CONTENTION_ITEM_REASON`, so a reword moves one string. It is passed
     explicitly instead of being taken from `FAILURE_REMEDIATIONS`, which may
     not import anything (it crosses into the frontend bundle) and therefore
     cannot share the constant; its `lock-contention` entry carries the offline
     Help-view prose and the remediation this call pulls.

     NO `detail` deliberately: that blob renders in the UI's collapsible, so
     putting the raw message there would reinstate the leak one fold down. The
     raw error still reaches the server log at both call sites (`[analysis]
     failed` logs `message`, `[analysis-subset] failed` logs `stack`).

     Scoped to the ANALYSIS classifier, not added to `FAILURE_SIGNATURES` as a
     `source: 'both'` row: the constant cannot live in the signature table's
     copy map (above), so a table row would be an untested claim of coverage.
     (Generation reaches the same class: `commitTake`'s state.json stamp takes the
     per-book state-json lock (#3700), so `classifyFailure` has its own branch
     above the signature scan, #3625.) */
  if (isLockAcquisitionTimeout(err)) {
    return withCopy('lock-contention', LOCK_CONTENTION_REQUEST_ERROR);
  }
  /* #4031 - run start refused because the existing cast.json (or, #6862, the file the voices
     wait in after a Re-parse) is unreadable (transient) or corrupt (a retry can never fix it). The error's message is a fixed, path-free
     sentence, so it is safe as `userMessage`; NO `detail` (the raw cause stays in the
     server log). Remediation is run-level, picked by reason. */
  if (err instanceof PriorCastUnreadableError) {
    /* #6868 - a code of its own: the analysis screen offers its button for this one only. */
    if (err.savedVoices && err.reason === 'corrupt') return withCopy('saved-voices-damaged', err.message);
    return withCopy(
      'cast-unreadable',
      err.message,
      undefined,
      err.midRun
        ? PRIOR_CAST_CORRUPT_MID_RUN_REMEDIATION
        : err.reason === 'corrupt'
          ? PRIOR_CAST_CORRUPT_REMEDIATION
          : err.savedVoices
            ? PRIOR_VOICES_UNREADABLE_REMEDIATION
            : PRIOR_CAST_UNREADABLE_REMEDIATION,
    );
  }
  /* #4031 R48 — fixed, path-free message; NO `detail` (the raw cause is in the log). */
  if (err instanceof AnalysisPersistError) {
    return withCopy(
      'unknown',
      err.message,
      undefined,
      err.permanent
        ? ANALYSIS_PERMANENT_FS_REMEDIATION
        : 'Wait a few seconds, then run the analysis again.',
    );
  }
  /* #5197 — run start refused: the book's saved edits could not be read. Fixed, path-free
     message; NO `detail` (the cause is in the server log). */
  if (err instanceof SavedEditsUnreadableError) {
    return withCopy('saved-edits-unreadable', err.message);
  }
  /* #5145 / #5197 — names the chapter when the caller has it (the terminal halt, the failed row);
     without one, the remediation's userMessage is the neutral sentence. Either holds on a first
     analysis, where the chapter had nothing before. The copy's remediation is per-code. NO `detail`. */
  if (err instanceof UngroundedAttributionError) {
    const chapter = ctx?.chapter;
    if (!chapter) return withCopy('attribution-ungrounded', FAILURE_REMEDIATIONS['attribution-ungrounded'].userMessage);
    const chapterLabel = chapter.title ? `chapter "${chapter.title}"` : `chapter ${chapter.id}`;
    return withCopy(
      'attribution-ungrounded',
      `The analysis returned text that is not in ${chapterLabel}, so it was not saved, and nothing for that chapter was changed.`,
    );
  }
  if (err instanceof AnalyzerTruncatedError) {
    /* The cast pass (phase 0) chunks by STAGE1_CHUNK_CHAR_BUDGET; attribution (phase 1, and any caller that
       names no phase) by STAGE2_CHUNK_CHAR_BUDGET. */
    const budget = ctx?.phase === 0 ? 'STAGE1_CHUNK_CHAR_BUDGET' : 'STAGE2_CHUNK_CHAR_BUDGET';
    return withCopy(
      'analyzer-truncated',
      `${modelLabel} truncated the response (${err.reason}) — a chapter section is too large for one ${ctx?.phase === 0 ? 'cast-detection' : 'attribution'} call. Lower ${budget} and retry.${
        err.servedByFallback ? ` The fallback target served this request; a smaller target model may need a smaller ${budget}.` : ''
      }`,
      `engine=${err.engine} reason=${err.reason} bytes=${err.receivedBytes}${
        err.outputTokens ? ` tokens=${err.outputTokens}` : ''
      }`,
    );
  }
  /* #3084 P30 — a request never sent because the fallback target could not take it. Its own copy,
     under the existing request-rejected code, with no HTTP status: nothing reached a server. */
  if (err instanceof AnalyzerTargetInputTooLargeError) {
    return {
      code: 'analyzer-request-rejected',
      userMessage: err.message,
      remediation:
        err.family === 'context'
          ? "Choose a fallback target with a larger window (Advanced Settings → Analyzer fallback), raise the target's served context size, or turn the fallback off, then resume — finished chapters are kept. Lowering the chunk size cannot help here."
          : 'Lower the chunk size (Advanced Settings → Analyzer chunking: the stage input fractions) or choose a fallback target with a larger window (Advanced Settings → Analyzer fallback), then resume — finished chapters are kept.',
      detail: `transport=${err.transport} model=${err.model} limit=${err.limitTokens} family=${err.family}`,
      fixes: targetInputTooLargeFixes(err.family, err.transport),
    };
  }
  if (err instanceof AnalyzerReasoningOverflowError) {
    const chapter = ctx?.chapter;
    const chapterLabel = chapter ? (chapter.title ? `chapter "${chapter.title}"` : `chapter ${chapter.id}`) : 'a chapter';
    const escalated = servedByOf(err) === 'escalation';
    const subject = escalated ? `${modelLabel} escalated to Gemini (${err.model}), which` : modelLabel;
    /* #3084 F7 — userMessage is the what-happened headline only: naming the
       chapter, model and engine (for a cloud escalation, the phase model with the escalation named, #5703). It carries no "raise X" advice and no
       "then retry" — that imperative lives in remediation instead (below),
       which is per-code, not per-instance, so it cannot itself name the
       chapter; naming happens here. */
    return {
      ...withCopy(
        'analyzer-reasoning-overflow',
        `${subject} spent its whole output budget reasoning on ${chapterLabel} and returned no answer, so the analysis stopped.`,
        `transport=${err.transport} model=${err.model}${chapter ? ` chapterId=${chapter.id}` : ''}${err.reasoningTokens ? ` reasoningTokens=${err.reasoningTokens}` : ''}`,
        /* #3084 wave 5a (5.5-D1) — per-instance remediation: name the reasoning control that governs
           THIS model, then (5b-D2) the payload key that set its output cap, then the static per-code
           steps. userMessage stays the F7 headline. With no payload key this is 5a's text, byte for byte. */
        [reasoningRemediationLead(err), payloadCapRemediationLead(err), FAILURE_REMEDIATIONS['analyzer-reasoning-overflow'].remediation]
          .filter((part): part is string => part !== undefined)
          .join(' '),
      ),
      /* #3084 F7 — the structured fixes for this exact instance. `err` already
         carries both ctx fields with the ctx's own types, so this is called
         with no cast. */
      fixes: reasoningOverflowFixes({ transport: err.transport, model: err.model, endpointId: err.endpointId, reasoningLevel: err.reasoningLevel, payloadCapKey: err.payloadCapKey, payloadCapRemoved: err.payloadCapRemoved }),
    };
  }
  if (err instanceof AnalyzerTimeoutError) {
    const detail = `transport=${err.transport} model=${err.model} reason=${err.reason} elapsedMs=${err.elapsedMs}`;
    if (err.reason === 'thinking-idle') {
      /* #3084 P5 — silence before any answer text, past the thinking window. */
      return withCopy(
        'analyzer-timeout',
        `${modelLabel} sent no answer text and stayed silent longer than its thinking window, so the request was stopped after ${Math.round(err.elapsedMs / 1000)} s. Raise 'Gemini thinking idle timeout' (analyzer.gemini.thinkingIdleTimeoutMs, GEMINI_THINKING_IDLE_MS; at most 290000 ms), or pick a faster model, then retry.`,
        detail,
      );
    }
    const setting =
      err.transport === 'gemini'
        ? "'Gemini request ceiling' (ANALYZER_GEMINI_REQUEST_CEILING_MS)"
        : "this endpoint's request ceiling";
    return withCopy(
      'analyzer-timeout',
      `${modelLabel} did not finish within ${Math.round(err.elapsedMs / 1000)} s (the request ceiling). Raise ${setting}, or pick a faster model, then retry.`,
      detail,
    );
  }
  if (err instanceof DailyQuotaExhaustedError) {
    return withCopy(
      'analyzer-daily-quota',
      `${modelLabel} daily quota exhausted — resets at ${err.resetAt.toISOString()}.`,
      `resetAt: ${err.resetAt.toISOString()}`,
    );
  }
  if (err instanceof AnalyzerKeyOriginError) {
    return withCopy(
      'auth',
      `The API key saved for ${err.endpointName} was entered for a different host, so it was not sent — re-enter the key for ${err.endpointName}.`,
      undefined,
      `Re-enter the API key for ${err.endpointName} — a saved key is only ever sent to the host it was entered for — then retry.`,
    );
  }
  if (err instanceof AnalyzerUnreachableError && err.transport === 'openai') {
    /* #3084 PR 3b, P28 — ENDPOINT errors only. Ollama's LocalUnreachableError
       (transport 'ollama') does not enter this branch: it falls through to main's
       path below (the signature scan over its message), so its code, copy and
       detail stay exactly main's (unreachable-failure-taxonomy.test.ts, captured
       on main). */
    return {
      code: 'analyzer-unreachable',
      userMessage: `${modelLabel} could not be reached: ${redactKnownSecrets(err.message, knownAnalyzerSecrets())}`,
      remediation: ENDPOINT_UNREACHABLE_REMEDIATION,
    };
  }
  if (err instanceof AnalyzerHttpError) {
    /* Google's OpenAI-compatible endpoint answers a bad key with a 400 (API_KEY_INVALID), the same
       credentials problem statusToFailureCode maps for a direct Gemini call. Endpoints only: an
       Ollama 400 body has no key concept, so it keeps main's request-rejected handling. */
    const endpointKeyRejected =
      err.httpStatus === 400 && err.transport === 'openai' && GEMINI_KEY_REJECTED.test(err.bodyExcerpt);
    if (err.httpStatus === 401 || err.httpStatus === 403 || endpointKeyRejected) {
      return withCopy(
        'auth',
        `${modelLabel} refused the credentials (${err.httpStatus}) — check ${KEY_SETTING[err.transport]}.`,
        redactKnownSecrets(err.bodyExcerpt, knownAnalyzerSecrets()) || undefined,
        `Check ${KEY_SETTING[err.transport]}, then retry the chapter.`,
      );
    }
    if (err.httpStatus === 400) return requestRejected(modelLabel, err.transport, err.bodyExcerpt);
    if (err.transport === 'openai') {
      /* #3084 PR 3b — an endpoint that answered with any other status (5xx, 404,
         422, or 0 for an error event inside the stream) is never "unreachable"
         (P21). No FailureCode fits it exactly (see ENDPOINT_FAILURE_REMEDIATION),
         so: `unknown`, a curated message and the redacted excerpt. An Ollama
         AnalyzerHttpError falls through to main's handling below, unchanged. */
      const excerpt = redactKnownSecrets(err.bodyExcerpt, knownAnalyzerSecrets()).slice(0, 500);
      const what = err.httpStatus === 0 ? 'sent an error inside its response stream' : `returned HTTP ${err.httpStatus}`;
      return {
        code: 'unknown',
        userMessage: `${modelLabel} ${what}: ${excerpt}${endpoint404Hint(err)}`,
        remediation: ENDPOINT_FAILURE_REMEDIATION,
        detail: `transport=openai status=${err.httpStatus}`,
      };
    }
  }
  if (err instanceof AnalyzerStreamIncompleteError) {
    /* #3084 P22 — the pre-header case (a reset or DNS failure before any response)
       appends its sanitized cause code, so a persistent DNS failure never reads as
       a mid-answer drop. */
    return {
      code: 'unknown',
      userMessage:
        err.phase === 'before-response'
          ? `${modelLabel} dropped the connection before a response${causeCodeSuffix(err.causeCode)}, and retrying did not help.`
          : `${modelLabel} dropped the connection or stopped streaming before it finished its answer, and retrying did not help.`,
      remediation: ENDPOINT_FAILURE_REMEDIATION,
      detail: `transport=${err.transport} model=${err.model}${err.causeCode ? ` causeCode=${err.causeCode}` : ''}`,
    };
  }
  if (err instanceof AnalyzerTransportError && err.transport === 'openai') {
    /* #3084 P22 — a rebuilt transport error (rule 7). Its message holds only class
       names and the sanitized code. The curated copy names the endpoint and appends
       the code (ERR_SSL_WRONG_VERSION_NUMBER: https:// against a plain-HTTP server;
       UNABLE_TO_VERIFY_LEAF_SIGNATURE: an untrusted certificate;
       ERR_TLS_CERT_ALTNAME_INVALID: a hostname mismatch); the class chain goes to
       detail. Without this branch the fall-through signature scan could read a
       code-bearing message as Ollama copy. */
    return {
      code: 'unknown',
      userMessage: `${modelLabel} request failed${causeCodeSuffix(err.causeCode)}.`,
      remediation: ENDPOINT_FAILURE_REMEDIATION,
      detail: redactKnownSecrets(err.message, knownAnalyzerSecrets()),
    };
  }
  /* #3084 PR 3c — the Test action recorded that this model refuses the configured
     structured-output mode (or the reasoning level), so the run stops
     before its first request. Nothing was sent, so there is no HTTP status anywhere in
     this copy, and the branch must sit above the ApiError / bare-status checks: without
     it a status-less error falls through to `unknown`. The shape follows the 400 branch
     (requestRejected) — same code, same remediation lead-in, same per-transport settings
     list, keyed here by the model id's grammar — and adds what a refusal needs: the
     setting that was refused and that a new Test re-records the answer. */
  if (err instanceof AnalyzerCapabilityRejectedError) {
    return {
      code: 'analyzer-request-rejected',
      userMessage: err.message,
      remediation:
        `${FAILURE_REMEDIATIONS['analyzer-request-rejected'].remediation} ` +
        `Settings that shape this request: ${requestShapingSettings(err.modelId).join('; ')}. ` +
        `Change the setting, then run Test again — a new test re-records what ${err.modelId} accepts.`,
      detail: redactKnownSecrets(err.message, knownAnalyzerSecrets()),
    };
  }
  if (err instanceof AnalyzerReasoningUnavailableError) {
    const where =
      err.engine === 'openai' ? "the endpoint's Reasoning setting" : 'Advanced settings → Analyzer request controls';
    /* N10 — the same refusal can arrive from the pre-run check or, for a value no save could produce,
       from the call itself. The copy must not claim a run never started when it did. */
    const outcome = err.when === 'mid-run' ? 'stopped' : 'was not started';
    /* Only an Ollama model's named levels are re-recorded by a Test (a level outside them is never
       probed); a Gemini model's and an endpoint style's offered levels never change with one. */
    const retry =
      err.engine === 'local' && (OLLAMA_NAMED_LEVELS as readonly string[]).includes(err.level) ? ', or run Test again' : '';
    return withCopy(
      'analyzer-request-rejected',
      `${modelLabel} ${outcome}: its saved reasoning level "${err.level}" is not offered for this model. Choose an offered level in ${where}${retry}.`,
      `setting=reasoning value=${err.level} engine=${err.engine} when=${err.when}`,
    );
  }
  if (err instanceof AnalyzerEndpointMissingError) {
    if (err.reason === 'engine-mismatch') {
      return withCopy('analyzer-endpoint-missing', err.message, undefined, ENDPOINT_ENGINE_MISMATCH_REMEDIATION);
    }
    if (err.reason === 'not-an-endpoint') {
      return withCopy('analyzer-endpoint-missing', err.message, undefined, ENDPOINT_NOT_AN_ENDPOINT_REMEDIATION);
    }
    if (err.reason === 'none-chosen') {
      return withCopy('analyzer-endpoint-missing', err.message, undefined, ENDPOINT_NONE_CHOSEN_REMEDIATION);
    }
    return withCopy(
      'analyzer-endpoint-missing',
      `${err.message} Pick another model.`,
    );
  }
  if (err instanceof AnalyzerInvalidOutputError) {
    return withCopy(
      'analyzer-invalid-output',
      `${modelLabel} returned output that failed validation twice (${invalidOutputHint(err.structuredOutputMode)}).`,
      redactKnownSecrets(err.detail, knownAnalyzerSecrets()),
      invalidOutputRemediation(err.transport, err.structuredOutputMode),
    );
  }
  /* #3084 P22 — every branch below that shows raw provider text (the envelope,
     the bare status, the unknown fall-through) shows it with known secrets
     removed. With no secret present the text is unchanged. */
  const raw = redactKnownSecrets((err as Error)?.message ?? String(err), knownAnalyzerSecrets());
  const status = (err as { status?: number })?.status;

  const parsed = tryParseApiError(raw);
  if (parsed) {
    const code = statusToFailureCode(parsed.code ?? status, parsed.message, raw, parsed.status);
    if (code === 'analyzer-request-rejected') {
      return requestRejected(
        modelLabel,
        err instanceof ApiError ? 'gemini' : undefined,
        parsed.message,
        formatErrorDetail(parsed, raw),
      );
    }
    /* Only trim quota messages — 4xx/5xx bodies are usually short and
       informative (an INVALID_ARGUMENT body names the failed field), so
       trimming them throws away the only useful diagnostic. */
    const trimmed =
      code === 'analyzer-rate-limit' || code === 'analyzer-daily-quota'
        ? trimQuotaMessage(parsed.message)
        : parsed.message;
    const statusSuffix = parsed.status ? ` (${parsed.status})` : '';
    return withCopy(
      code,
      `${modelLabel} returned ${parsed.code ?? status ?? '???'}${statusSuffix}: ${trimmed}`,
      formatErrorDetail(parsed, raw),
      geminiRemediation(err, code),
    );
  }
  if (status) {
    const code = statusToFailureCode(status, raw);
    if (code === 'analyzer-request-rejected') {
      return requestRejected(modelLabel, err instanceof ApiError ? 'gemini' : undefined, raw);
    }
    return withCopy(code, `${modelLabel} returned ${status}: ${raw}`, undefined, geminiRemediation(err, code));
  }
  /* Not an API envelope — give the signature table a chance (catches the
     connection-refused / fetch-failed family) before the unknown fallback. */
  const scanned = classifyAnalysisError(err);
  /* #5438 -- the disk-full code is shared with generation, but its catalogue copy is written
     for chapter audio ("retry the chapter"). Analysis gets its own fixed, path-free copy; NO
     `detail` (the raw error, which names the absolute path, stays in the server log). Only a
     node fs error (`code` + `syscall`/`path`) is the workspace volume; a message-only match
     (e.g. an Ollama body saying "no space left on device") is the analyzer's disk, so it
     keeps the signature's own copy below. */
  if (scanned.code === 'disk-full' && isFsError(err)) {
    return withCopy('disk-full', ANALYSIS_DISK_FULL_MESSAGE, undefined, ANALYSIS_DISK_FULL_REMEDIATION);
  }
  if (scanned.code !== 'unknown') {
    return { code: scanned.code, userMessage: scanned.userMessage, remediation: scanned.remediation };
  }
  /* #5438 -- a permanent fs refusal (EACCES / EROFS; ENOSPC is `disk-full` above) keeps its
     permanent-fault sentence but gets a remediation that fits: `unknown`'s "Click Retry on
     this chapter" cannot clear a read-only or locked-down workspace, and at run start there
     is no chapter. EBUSY / EPERM are transient and keep `unknown`'s copy below. */
  if (isPermanentFsError(err)) {
    return withCopy(
      'unknown',
      requestFailureMessageFs(err, raw || 'Analysis failed.'),
      undefined,
      ANALYSIS_PERMANENT_FS_REMEDIATION,
    );
  }
  /* #4236 -- an unmapped node fs error (EBUSY / EPERM) embeds the absolute path. */
  return withCopy('unknown', requestFailureMessageFs(err, raw || 'Analysis failed.'));
}

/** #3084 P23 — the SSE error event for ANY error selection throws, coded through
    classifyAnalysisFailure: AnalyzerEndpointMissingError → analyzer-endpoint-missing,
    AnalyzerKeyOriginError → auth, anything else → its classified code. Never null, so
    no selection call site ends a stream uncoded or rethrows after the SSE headers.
    Per class of error, not per site: a class a later PR adds is coded here without
    touching the six call sites. */
export function analyzerSelectionErrorEvent(
  err: unknown,
): { kind: 'error'; code: FailureCode; message: string; remediation: string; detail?: string } {
  const failure = classifyAnalysisFailure(err, 'Analyzer');
  /* Selection's own missing-key Error (analyzer/index.ts) matches the `auth` signature, whose
     copy does not name what is missing; keep that as the detail the UI's collapsible shows.
     Every other detail comes from the classification itself. */
  const raw = err instanceof Error ? err.message : String(err);
  const missingKey = failure.code === 'auth' && GEMINI_KEY_REQUIRED.test(raw);
  const detail = failure.detail ?? (missingKey ? 'Gemini API key required' : undefined);
  return {
    kind: 'error',
    code: failure.code,
    /* The signature's generic `auth` copy ("Authentication failed — an API key or access setting is missing, wrong or expired")
       does not say which key is missing or where the setting lives. Main's own sentence says both,
       and the remediation below names the same two homes. */
    message: missingKey ? raw : failure.userMessage,
    remediation: missingKey ? `Check ${KEY_SETTING.gemini}, then retry the chapter.` : failure.remediation,
    ...(detail ? { detail } : {}),
  };
}

const GEMINI_KEY_REQUIRED = /GEMINI_API_KEY is required/;
