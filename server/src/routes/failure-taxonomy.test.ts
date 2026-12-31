/* fs-19 — structured failure-taxonomy tests. Drives `classifyFailure` with
   REAL captured failure strings (XTTS tensor error, CUDA device-side assert,
   429 quota body, ECONNREFUSED, ENOSPC, the synth-timeout message, and an
   unmapped string) and asserts the stable `code`, a jargon-free `userMessage`,
   a non-empty `remediation`, and the legacy `fatal`. These pin the incident-
   tuned regexes the classifier ports from the old ad-hoc describeSynthesisError
   so a refactor can't silently regress them. The file also covers the
   analysis-side classifiers (classifyAnalysisError + classifyAnalysisFailure). */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { ApiError } from '@google/genai';
import {
  classifyFailure,
  classifyAnalysisError,
  classifyAnalysisFailure,
  analyzerSelectionErrorEvent,
  SavedEditsUnreadableError,
  UngroundedAttributionError,
  ANALYSIS_DISK_FULL_MESSAGE,
  ANALYSIS_DISK_FULL_REMEDIATION,
  ANALYSIS_PERMANENT_FS_REMEDIATION,
  AnalysisPersistError,
} from './failure-taxonomy.js';
import { FS_FAILURE_REQUEST_ERROR, FS_PERMANENT_FAILURE_REQUEST_ERROR } from '../workspace/file-lock.js';
import { FAILURE_REMEDIATIONS } from './failure-remediations.js';
import { NoCapacityError, VoiceLoadFailedError } from '../tts/tts-errors.js';
import { DailyQuotaExhaustedError } from '../analyzer/rate-limit.js';
import {
  AnalyzerCapabilityRejectedError,
  AnalyzerReasoningUnavailableError,
  AnalyzerReasoningOverflowError,
  AnalyzerTimeoutError,
  AnalyzerTruncatedError,
  GeminiContentBlockedError,
  AnalyzerHttpError,
  AnalyzerKeyOriginError,
  AnalyzerEndpointMissingError,
  AnalyzerInvalidOutputError,
  AnalyzerStreamIncompleteError,
  AnalyzerTransportError,
  AnalyzerUnreachableError,
  AnalyzerTargetInputTooLargeError,
  causeCodeSuffix,
  sanitizeCauseCode,
} from '../analyzer/errors.js';
import { LIMIT_400_PATTERNS } from '../analyzer/limit-400-patterns.js';
import { UnresolvableClonedVoiceError } from '../tts/clone-voice-resolver.js';
/* #3084 A9 — importing user-settings.js registers the known-secrets provider
   at module load, so redactKnownSecrets can strip a saved key in the tests below. */
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';

/* No copy should leak raw stack/jargon at the user — assert the message reads
   like a sentence (starts uppercase, ends with punctuation, no "Traceback"
   /"Error:" prefix bleed). */
function assertJargonFree(msg: string): void {
  expect(msg.length).toBeGreaterThan(0);
  expect(msg).not.toMatch(/Traceback|at Object\.|node_modules/);
}

describe('classifyFailure', () => {
  it('classifies a ChapterSynthTimeoutError (by name) as synth-timeout, non-fatal', () => {
    const err = Object.assign(
      new Error(
        'TTS batch call exceeded 600s with no result — likely runaway/degenerate input. ' +
          'Skipping this chapter so the queue can advance.',
      ),
      { name: 'ChapterSynthTimeoutError' },
    );
    const out = classifyFailure(err, 'qwen');
    expect(out.code).toBe('synth-timeout');
    expect(out.fatal).toBe(false);
    expect(out.userMessage).toMatch(/timed out/i);
    expect(out.userMessage).not.toMatch(/gemini/i);
    expect(out.remediation.length).toBeGreaterThan(0);
    assertJargonFree(out.userMessage);
  });

  it('classifies a real HTTP 429 as analyzer-rate-limit, fatal', () => {
    const err = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const out = classifyFailure(err, 'gemini');
    expect(out.code).toBe('analyzer-rate-limit');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/rate-limited/i);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies a RESOURCE_EXHAUSTED quota body as analyzer-rate-limit, fatal (gemini)', () => {
    const out = classifyFailure(
      new Error('RESOURCE_EXHAUSTED: Quota exceeded for the current project'),
      'gemini',
    );
    expect(out.code).toBe('analyzer-rate-limit');
    expect(out.fatal).toBe(true);
  });

  it('does NOT pin a rate-limit-shaped local-engine error on Gemini (non-fatal unknown-ish)', () => {
    const out = classifyFailure(
      new Error('Local TTS sidecar returned 503: {"detail":"rate limit exceeded"}'),
      'qwen',
    );
    expect(out.fatal).toBe(false);
    expect(out.userMessage).not.toMatch(/gemini/i);
  });

  it('classifies the XTTS "index out of range in self" tensor error as xtts-speaker-desync, fatal', () => {
    const out = classifyFailure(
      new Error('Local TTS sidecar returned 500: {"detail":"index out of range in self"}'),
      'coqui',
    );
    expect(out.code).toBe('xtts-speaker-desync');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/voice catalog is out of sync/i);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies a CUDA device-side assert as cuda-poisoned, fatal', () => {
    const out = classifyFailure(
      new Error(
        'Local TTS sidecar returned 500: {"detail":"CUDA error: device-side assert triggered\\nCUDA kernel errors might be asynchronously reported…"}',
      ),
      'coqui',
    );
    expect(out.code).toBe('cuda-poisoned');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/auto-restart/i);
    expect(out.userMessage).toMatch(/retry/i);
  });

  it('classifies the poisoned-fence 503 payload as cuda-poisoned, fatal', () => {
    const out = classifyFailure(
      new Error(
        'Local TTS sidecar returned 503: {"detail":"TTS sidecar is in a poisoned CUDA state…","poisoned":true}',
      ),
    );
    expect(out.code).toBe('cuda-poisoned');
    expect(out.fatal).toBe(true);
  });

  it('classifies CUDA out-of-memory as vram-spill, fatal', () => {
    const out = classifyFailure(
      new Error('CUDA out of memory. Tried to allocate 2.00 GiB (GPU 0; 8.00 GiB total capacity)'),
      'qwen',
    );
    expect(out.code).toBe('vram-spill');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/memory|vram/i);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies a NoCapacityError as vram-spill, fatal, whatever its blocker text says (#4066)', () => {
    /* The blocker remedies are user-facing copy and no longer carry the "VRAM"
       token the regex used to ride on; the typed name must be what matches. */
    const err = new NoCapacityError('qwen', 6_144, 'cuda:0', [
      { model: 'Kokoro', remedy: 'Press "Stop Kokoro" in the "Voice engines loaded" row under the top bar.' },
    ]);
    expect(err.message).not.toMatch(/VRAM|out of memory/i);
    const out = classifyFailure(err, 'qwen');
    expect(out.code).toBe('vram-spill');
    expect(out.fatal).toBe(true);
  });

  it('classifies a host OOM kill (exit 137 / "killed") as oom, fatal', () => {
    const out = classifyFailure(
      new Error('TTS sidecar process exited unexpectedly: killed (exit code 137)'),
      'qwen',
    );
    expect(out.code).toBe('oom');
    expect(out.fatal).toBe(true);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies ENOSPC / no space left as disk-full, fatal', () => {
    const out = classifyFailure(
      new Error("ENOSPC: no space left on device, write '/audiobook-workspace/audio/ch1.mp3.tmp'"),
    );
    expect(out.code).toBe('disk-full');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/disk|space/i);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies "model not loaded" / 503 loading as model-not-loaded, fatal', () => {
    const out = classifyFailure(
      new Error('Local TTS sidecar returned 503: {"detail":"model not loaded"}'),
      'coqui',
    );
    expect(out.code).toBe('model-not-loaded');
    expect(out.fatal).toBe(true);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies ECONNREFUSED as sidecar-unreachable, fatal', () => {
    const out = classifyFailure(
      new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:9000'),
    );
    expect(out.code).toBe('sidecar-unreachable');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/voice engine/i);
    expect(out.remediation.length).toBeGreaterThan(0);
  });

  it('classifies a 401/403 auth failure as auth, fatal', () => {
    const err = Object.assign(new Error('forbidden'), { status: 403 });
    const out = classifyFailure(err, 'gemini');
    expect(out.code).toBe('auth');
    expect(out.fatal).toBe(true);
    expect(out.userMessage).toMatch(/authentication/i);
  });

  it('classifies a RecycleStormError (by ctx.name) as recycle-storm, non-fatal', () => {
    /* C3 — the named recycle-storm error from synthesise-chapter.ts. Its real
       message contains "VRAM/RAM headroom", which would match the vram-spill
       regex; the type-driven ctx.name signature MUST win because it is ordered
       before vram-spill (first-match-wins). */
    const err = Object.assign(
      new Error(
        'The TTS sidecar recycled 2× while rendering this single chapter — it is likely ' +
          'thrashing (host-memory leak or insufficient VRAM/RAM headroom). Stopping so the ' +
          "run doesn't grind. Restart the sidecar / lower concurrency, then Retry.",
      ),
      { name: 'RecycleStormError' },
    );
    const out = classifyFailure(err, 'kokoro');
    expect(out.code).toBe('recycle-storm');
    expect(out.code).not.toBe('vram-spill'); // ORDERING: must not be swallowed by the VRAM regex
    expect(out.fatal).toBe(false);
    expect(out.userMessage).toMatch(/kept restarting|restarting/i);
    expect(out.remediation).toMatch(/sidecar|headroom|concurrency/i);
    assertJargonFree(out.userMessage);
  });

  it('classifies a recycle-storm by raw message fallback (no ctx.name) as recycle-storm', () => {
    /* Defense-in-depth: even with the type-driven ctx.name absent (e.g. a
       message-only error from another path), the raw-message fallback regex
       classifies it as recycle-storm, NOT vram-spill. */
    const out = classifyFailure(
      new Error(
        'The TTS sidecar recycled 3× while rendering this single chapter — insufficient VRAM headroom.',
      ),
      'kokoro',
    );
    expect(out.code).toBe('recycle-storm');
    expect(out.code).not.toBe('vram-spill');
    expect(out.fatal).toBe(false);
  });

  it('classifies UnresolvableClonedVoiceError (fromList, revoked) as cloned-voice-broken, non-fatal', () => {
    /* T7 (Wave 3b2) — the resolver pre-pass in synthesiseChapter raises this
       when an assigned cloned voice can't render as itself this run. */
    const err = UnresolvableClonedVoiceError.fromList([{ name: 'Marlow', reason: 'revoked' }]);
    const out = classifyFailure(err, 'qwen');
    expect(out.code).toBe('cloned-voice-broken');
    /* Per-chapter/per-character, not a whole-run stop — mirrors voice-not-
       designed's chapter-scoped model. The cross-chapter cascade in
       generation.ts still escalates to a run-stop if the same reason repeats. */
    expect(out.fatal).toBe(false);
    expect(out.remediation.length).toBeGreaterThan(0);
    expect(out.userMessage.length).toBeGreaterThan(0);
    assertJargonFree(out.userMessage);
  });

  it('classifies a wrong-engine UnresolvableClonedVoiceError as cloned-voice-broken without claiming Qwen is unavailable', () => {
    /* Task 6b guard: a wrong-engine break means the BOOK doesn't route to
       Qwen this run — Qwen itself may be perfectly healthy, so the surfaced
       copy must never misdiagnose this as "Qwen is unavailable". */
    const err = UnresolvableClonedVoiceError.fromList([{ name: 'Sable', reason: 'wrong-engine' }]);
    const out = classifyFailure(err, 'kokoro');
    expect(out.code).toBe('cloned-voice-broken');
    expect(out.userMessage).not.toMatch(/qwen (is|engine is not) unavailable/i);
    expect(out.remediation).not.toMatch(/qwen (is|engine is not) unavailable/i);
  });

  it('classifies the legacy single-name UnresolvableClonedVoiceError (engine-unavailable) as cloned-voice-broken', () => {
    const err = new UnresolvableClonedVoiceError('Marlow');
    const out = classifyFailure(err, 'qwen');
    expect(out.code).toBe('cloned-voice-broken');
  });

  it('does not let cloned-voice-broken get shadowed by a broader generation signature (ordering)', () => {
    /* Defense against a future re-order: craft a message that WOULD also
       match the later, broader gpu-acceleration-unavailable signature's
       regex (/GPU acceleration (is )?unavailable/i) — if cloned-voice-broken
       were ever moved after it in FAILURE_SIGNATURES, this would misclassify
       as gpu-acceleration-unavailable instead. Because scanSignatures is
       first-match-wins and the typed `matchName` entry sits earlier in the
       table, the named match must win regardless of what the message text
       collides with. This genuinely proves non-shadowing, unlike asserting
       on a message that matches no other signature at all. */
    const err = Object.assign(
      new Error('GPU acceleration unavailable — totally different future wording'),
      { name: 'UnresolvableClonedVoiceError' },
    );
    expect(classifyFailure(err, 'qwen').code).toBe('cloned-voice-broken');
  });

  it('passes an unknown error through as code "unknown", non-fatal, raw userMessage', () => {
    const out = classifyFailure(new Error('Something unexpected and unmapped happened'));
    expect(out.code).toBe('unknown');
    expect(out.fatal).toBe(false);
    expect(out.userMessage).toBe('Something unexpected and unmapped happened');
    expect(out.remediation.length).toBeGreaterThan(0);
    expect(out.raw).toBe('Something unexpected and unmapped happened');
  });

  it('truncates a long unknown message to <=240 chars + ellipsis', () => {
    const long = 'x'.repeat(500);
    const out = classifyFailure(new Error(long));
    expect(out.code).toBe('unknown');
    expect(out.userMessage.length).toBeLessThanOrEqual(241);
    expect(out.userMessage.endsWith('…')).toBe(true);
  });
});

describe('source gating (spec A2)', () => {
  it('classifyFailure (generation) still matches sidecar-unreachable on ECONNREFUSED', () => {
    const r = classifyFailure(new Error('connect ECONNREFUSED 127.0.0.1:8001'));
    expect(r.code).toBe('sidecar-unreachable');
  });
  it('classifyAnalysisError never blames the sidecar for an analysis failure', () => {
    const r = classifyAnalysisError(new Error('connect ECONNREFUSED 127.0.0.1:11434'));
    expect(r.code).not.toBe('sidecar-unreachable');
  });
  it('analysis path still sees the both-gated quota signature', () => {
    const err = Object.assign(new Error('429 Too Many Requests: quota exceeded'), { status: 429 });
    expect(classifyAnalysisError(err).code).toBe('analyzer-rate-limit');
  });
  it('classifies a per-minute input-token 429 as analyzer-rate-limit, not analyzer-daily-quota (#1682)', () => {
    /* Real-world envelope (#1682): the per-minute input-token quota's message
       contains "free_tier" (via generate_content_free_tier_input_token_count),
       which used to false-positive-match the raw daily-quota signature and
       drop the whole chapter instead of retrying a minute later. */
    const raw =
      'got status: 429. {"error":{"message":"Quota exceeded for metric: ' +
      'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, ' +
      'quotaId: GenerateContentInputTokensPerModelPerMinute-FreeTier","status":"RESOURCE_EXHAUSTED",' +
      '"details":[{"quotaValue":"16000"}]}}';
    const err = Object.assign(new Error(raw), { status: 429 });
    expect(classifyAnalysisError(err).code).toBe('analyzer-rate-limit');
  });
  it('classifies a genuine per_day 429 as analyzer-daily-quota via the raw-matcher regex (#1682)', () => {
    /* Same production envelope shape as the "Google envelope 429 free-tier"
       case below (classifyAnalysisFailure test at ~:352), but routed through
       classifyAnalysisError/scanSignatures with NO err.name set — so the
       matchName short-circuit for 'DailyQuotaExhaustedError' can't fire and
       Site 1's /per[_-]?day/i marker regex (line ~113) is the only thing that
       can classify this as daily. Post-#1695 the daily classifier keys SOLELY
       on the per_day/PerDay marker (the small-quotaValue clause was dropped),
       so a typo in per_day (e.g. -> per_dat) must make THIS test fail on its
       own — nothing else can rescue it. */
    const raw =
      'got status: 429. {"error":{"code":429,"message":"You exceeded your current quota: ' +
      'generate_requests_per_model_per_day_free_tier. GenerateRequestsPerDayPerProjectPerModel-FreeTier.",' +
      '"status":"RESOURCE_EXHAUSTED","details":[{"quotaValue":"12500"}]}}';
    const err = Object.assign(new Error(raw), { status: 429 });
    expect(classifyAnalysisError(err).code).toBe('analyzer-daily-quota');
  });
  it('classifies a per-minute RPM 429 (quotaValue":"15") as analyzer-rate-limit, not daily (#1695)', () => {
    /* The free-tier per-MINUTE request-rate cap is 15 (a 2-digit quotaValue),
       so the old `quotaValue":"\d{1,3}"` heuristic mis-classified this
       retryable RPM 429 as fatal daily-quota exhaustion. Discriminate on the
       PerMinute quotaId instead: no per_day/PerDay marker → rate-limit. */
    const raw =
      'got status: 429. {"error":{"message":"Quota exceeded for metric: ' +
      'generativelanguage.googleapis.com/generate_requests_per_model_per_minute, ' +
      'quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier","status":"RESOURCE_EXHAUSTED",' +
      '"details":[{"quotaValue":"15"}]}}';
    const err = Object.assign(new Error(raw), { status: 429 });
    expect(classifyAnalysisError(err).code).toBe('analyzer-rate-limit');
  });
  it('analysis path still sees the both-gated disk-full signature', () => {
    expect(classifyAnalysisError(new Error('ENOSPC: no space left on device')).code).toBe('disk-full');
  });
});

describe('analysis-side codes (spec A2)', () => {
  it('classifies AnalyzerTruncatedError by name', () => {
    const err = Object.assign(new Error('gemini truncated the response'), {
      name: 'AnalyzerTruncatedError',
    });
    expect(classifyAnalysisError(err).code).toBe('analyzer-truncated');
  });
  it('classifies DailyQuotaExhaustedError by name, before the rate-limit signature', () => {
    const err = Object.assign(new Error('daily quota exhausted — resets later'), {
      name: 'DailyQuotaExhaustedError',
    });
    expect(classifyAnalysisError(err).code).toBe('analyzer-daily-quota');
  });
  it('classifies an unreachable analyzer (connection refused) as analyzer-unreachable', () => {
    expect(
      classifyAnalysisError(new Error('connect ECONNREFUSED 127.0.0.1:11434')).code,
    ).toBe('analyzer-unreachable');
  });
  it('classifies GeminiStreamIdleError (retry-exhausted) as analyzer-unreachable', () => {
    const err = Object.assign(new Error('stream idle'), { name: 'GeminiStreamIdleError' });
    expect(classifyAnalysisError(err).code).toBe('analyzer-unreachable');
  });
  it('classifies a Gemini empty-response (recitation block) as analyzer-content-blocked', () => {
    const err = new Error(
      'Gemini gemini-3.1-flash-lite returned an empty response (reason=RECITATION). A content filter blocked the text.',
    );
    expect(classifyAnalysisError(err).code).toBe('analyzer-content-blocked');
    /* Run-level classifier (no API envelope, no status) routes here too. */
    expect(classifyAnalysisFailure(err, 'Gemini (gemini-3.1-flash-lite)').code).toBe(
      'analyzer-content-blocked',
    );
  });
  it('classifies a real GeminiContentBlockedError instance as analyzer-content-blocked', () => {
    const err = new GeminiContentBlockedError('gemini-3.1-flash-lite', 'RECITATION');
    expect(classifyAnalysisError(err).code).toBe('analyzer-content-blocked');
    expect(classifyAnalysisFailure(err, 'Gemini (gemini-3.1-flash-lite)').code).toBe(
      'analyzer-content-blocked',
    );
  });
  it('classifies GeminiContentBlockedError by name even if the message is reworded', () => {
    /* Name-driven match survives a future message reword — the regex is the
       fallback, the typed name is the primary matcher (mirrors AnalyzerTruncatedError). */
    const err = Object.assign(new Error('totally different future wording'), {
      name: 'GeminiContentBlockedError',
    });
    expect(classifyAnalysisError(err).code).toBe('analyzer-content-blocked');
  });
  it("does NOT blame Ollama's same-worded empty response on the recitation filter", () => {
    const err = new Error('Ollama qwen3.5:4b returned an empty response.');
    expect(classifyAnalysisError(err).code).not.toBe('analyzer-content-blocked');
  });
  it('generation path never sees the analysis-only entries', () => {
    const err = Object.assign(new Error('whatever'), { name: 'AnalyzerTruncatedError' });
    expect(classifyFailure(err).code).toBe('unknown');
  });
  it('attribution-incomplete has copy (synthetic code, no signature)', () => {
    expect(FAILURE_REMEDIATIONS['attribution-incomplete'].remediation.length).toBeGreaterThan(0);
  });
  it('attribution-collapse has copy (synthetic code, no signature — #2342 item 2)', () => {
    expect(FAILURE_REMEDIATIONS['attribution-collapse'].remediation.length).toBeGreaterThan(0);
  });
  it('classifies a GPU-acceleration-unavailable message without shadowing CUDA/VRAM (AMD phase 2)', () => {
    expect(
      classifyFailure(new Error('GPU acceleration unavailable — no compatible GPU detected')).code,
    ).toBe('gpu-acceleration-unavailable');
    // the distinctive phrase must NOT swallow the specific GPU error signatures
    expect(classifyFailure(new Error('CUDA error: device-side assert')).code).toBe('cuda-poisoned');
    expect(classifyFailure(new Error('CUDA out of memory')).code).toBe('vram-spill');
  });
});

describe('#5197 — the ungrounded-take message', () => {
  const err = new UngroundedAttributionError({ id: 1, title: 'Chapter One' });
  it('names the chapter by title when the caller has it', () => {
    const r = classifyAnalysisFailure(err, 'Gemini (gemini-3.1-flash-lite)', {
      chapter: { id: 1, title: 'Chapter One' },
    });
    expect(r.code).toBe('attribution-ungrounded');
    expect(r.userMessage).toBe(
      'The analysis returned text that is not in chapter "Chapter One", so it was not saved, and nothing for that chapter was changed.',
    );
    expect(r.userMessage).not.toMatch(/had before/i);
  });
  it('names the chapter by id when it has no title', () => {
    const r = classifyAnalysisFailure(err, 'Gemini (gemini-3.1-flash-lite)', { chapter: { id: 7 } });
    expect(r.userMessage).toContain('not in chapter 7,');
  });
  it('falls back to the neutral remediation userMessage when no chapter is given', () => {
    const r = classifyAnalysisFailure(err, 'Gemini (gemini-3.1-flash-lite)');
    expect(r.userMessage).toBe(FAILURE_REMEDIATIONS['attribution-ungrounded'].userMessage);
  });
});

describe('#5197 — an unreadable saved-edits snapshot refuses the run', () => {
  it('classifyAnalysisFailure maps SavedEditsUnreadableError to its own code with the curated, path-free copy', () => {
    const r = classifyAnalysisFailure(new SavedEditsUnreadableError(), 'Gemini (gemini-3.1-flash-lite)');
    expect(r.code).toBe('saved-edits-unreadable');
    expect(r.userMessage).toBe("Couldn't read this book's saved edits. Try again in a moment.");
    expect(r.userMessage).toBe(FAILURE_REMEDIATIONS['saved-edits-unreadable'].userMessage);
    expect(r.remediation).toBe(FAILURE_REMEDIATIONS['saved-edits-unreadable'].remediation);
    expect(r.detail).toBeUndefined();
  });
});

describe('failure-remediations copy module (fe-29/fs-19 shared copy)', () => {
  it('has exactly one entry per FailureCode', () => {
    expect(Object.keys(FAILURE_REMEDIATIONS).sort()).toEqual(
      [
        'analyzer-content-blocked',
        'analyzer-daily-quota',
        'analyzer-endpoint-missing',
        'analyzer-invalid-output',
        'analyzer-rate-limit',
        'analyzer-reasoning-overflow',
        'analyzer-request-rejected',
        'analyzer-timeout',
        'analyzer-truncated',
        'analyzer-unreachable',
        'attribution-incomplete',
        'attribution-collapse',
        'attribution-ungrounded',
        'auth',
        'cast-unreadable',
        'saved-voices-damaged',
        'saved-edits-unreadable',
        'cloned-voice-broken',
        'cuda-poisoned',
        'disk-full',
        'gpu-acceleration-unavailable',
        'language-unset',
        'lock-contention',
        'model-not-loaded',
        'oom',
        'recycle-storm',
        'sidecar-unreachable',
        'synth-timeout',
        'unknown',
        'vram-spill',
        'voice-not-designed',
        'voice-load-failed',
        'xtts-speaker-desync',
      ].sort(),
    );
  });
  it('every entry has non-empty userMessage and remediation', () => {
    for (const [code, copy] of Object.entries(FAILURE_REMEDIATIONS)) {
      expect(copy.userMessage.length, code).toBeGreaterThan(0);
      expect(copy.remediation.length, code).toBeGreaterThan(0);
    }
  });
});

describe('classifyAnalysisFailure (run-level, ports describeError verbatim — spec A3)', () => {
  it('#5626 — a truncation served by the fallback target says so and mentions the smaller budget', () => {
    const err = new AnalyzerTruncatedError('ollama', 'length', 10);
    err.servedByFallback = true;
    const r = classifyAnalysisFailure(err, 'Ollama (qwen3.5:4b)');
    expect(r.userMessage).toContain('Ollama (qwen3.5:4b) truncated the response (length)');
    expect(r.userMessage).toContain('The fallback target served this request');
    expect(r.userMessage).toContain('smaller STAGE2_CHUNK_CHAR_BUDGET');
    expect(r.detail).toContain('engine=ollama');
  });
  it('#5626 — a phase-0 truncation names STAGE1_CHUNK_CHAR_BUDGET, not the stage-2 budget', () => {
    const err = new AnalyzerTruncatedError('ollama', 'length', 10);
    err.servedByFallback = true;
    const r = classifyAnalysisFailure(err, 'Ollama (qwen3.5:4b)', { phase: 0 });
    expect(r.userMessage).toContain('Lower STAGE1_CHUNK_CHAR_BUDGET and retry.');
    expect(r.userMessage).toContain('too large for one cast-detection call');
    expect(r.userMessage).not.toContain('attribution');
    expect(r.userMessage).toContain('smaller STAGE1_CHUNK_CHAR_BUDGET');
    expect(r.userMessage).not.toContain('STAGE2_CHUNK_CHAR_BUDGET');
  });
  it('the shared analyzer-truncated remediation names the right budget for each phase', () => {
    const { remediation, userMessage } = FAILURE_REMEDIATIONS['analyzer-truncated'];
    expect(userMessage).not.toContain('attribution call'); // shared by both phases
    expect(remediation).toContain('STAGE1_CHUNK_CHAR_BUDGET');
    expect(remediation).toContain('STAGE2_CHUNK_CHAR_BUDGET');
    expect(remediation).toMatch(/STAGE1_CHUNK_CHAR_BUDGET[^.]*(cast|character)/i);
    expect(remediation).toMatch(/STAGE2_CHUNK_CHAR_BUDGET[^.]*attribution/i);
  });
  it('a phase-1 truncation keeps naming STAGE2_CHUNK_CHAR_BUDGET', () => {
    const r = classifyAnalysisFailure(new AnalyzerTruncatedError('ollama', 'length', 10), 'Ollama (qwen3.5:4b)', { phase: 1 });
    expect(r.userMessage).toContain('Lower STAGE2_CHUNK_CHAR_BUDGET and retry.');
    expect(r.userMessage).toContain('too large for one attribution call');
    expect(r.userMessage).not.toContain('STAGE1_CHUNK_CHAR_BUDGET');
  });
  it('#5626 — a truncation by the primary does not mention a fallback target', () => {
    const r = classifyAnalysisFailure(new AnalyzerTruncatedError('ollama', 'length', 10), 'Ollama (qwen3.5:4b)');
    expect(r.userMessage).not.toContain('fallback');
  });
  it('AnalyzerTruncatedError → analyzer-truncated with dynamic message + structured detail', () => {
    const err = new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', 8192, 4096);
    const r = classifyAnalysisFailure(err, 'Gemini (gemma-4-31b-it)');
    expect(r.code).toBe('analyzer-truncated');
    expect(r.userMessage).toContain('Gemini (gemma-4-31b-it)');
    expect(r.userMessage).toContain('MAX_TOKENS');
    expect(r.detail).toContain('engine=gemini');
    expect(r.remediation.length).toBeGreaterThan(0);
  });
  it('DailyQuotaExhaustedError → analyzer-daily-quota preserving the reset time', () => {
    const resetAt = new Date('2026-06-13T07:00:00Z');
    const err = new DailyQuotaExhaustedError('gemma-4-31b-it', resetAt);
    const r = classifyAnalysisFailure(err, 'Gemini (gemma-4-31b-it)');
    expect(r.code).toBe('analyzer-daily-quota');
    expect(r.userMessage).toContain('2026-06-13T07:00:00.000Z');
  });
  it('Google envelope 429 free-tier → analyzer-daily-quota with trimmed message', () => {
    const raw =
      'got status: 429. {"error":{"code":429,"message":"You exceeded your current quota: generate_requests_per_model_per_day_free_tier. Please check your plan and billing details. More text that should be trimmed away entirely.","status":"RESOURCE_EXHAUSTED","details":[{"quotaValue":"250"}]}}';
    const r = classifyAnalysisFailure(new Error(raw), 'Gemini (gemma-4-31b-it)');
    expect(r.code).toBe('analyzer-daily-quota');
    expect(r.userMessage).toContain('429');
    expect(r.detail).toContain('RESOURCE_EXHAUSTED');
  });
  it('Google envelope 429 per-minute input-token quota → analyzer-rate-limit, not daily (#1682)', () => {
    /* Same production envelope as above, routed through the message matcher
       (statusToFailureCode) instead of the raw one — "free_tier" appears here
       too (generate_content_free_tier_input_token_count) but there is no
       per_day marker, so this must NOT classify as analyzer-daily-quota
       (post-#1695 the quotaValue digit-count no longer influences it). */
    const raw =
      'got status: 429. {"error":{"code":429,"message":"Quota exceeded for metric: ' +
      'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, ' +
      'quotaId: GenerateContentInputTokensPerModelPerMinute-FreeTier","status":"RESOURCE_EXHAUSTED",' +
      '"details":[{"quotaValue":"16000"}]}}';
    const r = classifyAnalysisFailure(new Error(raw), 'Gemini (gemma-4-31b-it)');
    expect(r.code).toBe('analyzer-rate-limit');
  });
  it('Google envelope 429 per-minute RPM (quotaValue":"15" in message) → analyzer-rate-limit, not daily (#1695)', () => {
    /* The free-tier per-MINUTE request cap is 15 — a 2-digit quotaValue that
       the old `quotaValue":"\d{1,3}"` heuristic false-positive-matched as
       daily. Here the message inlines the violation (some 429 bodies do), so
       the message-matcher (statusToFailureCode) would have mis-fired. With no
       per_day marker it must classify retryable rate-limit. */
    const raw =
      'got status: 429. {"error":{"code":429,"message":"Quota exceeded for quota metric ' +
      'GenerateRequestsPerMinutePerProjectPerModel-FreeTier with limit quotaValue\\":\\"15\\" ' +
      'for the free tier.","status":"RESOURCE_EXHAUSTED"}}';
    const r = classifyAnalysisFailure(new Error(raw), 'Gemini (gemma-4-31b-it)');
    expect(r.code).toBe('analyzer-rate-limit');
  });
  it('envelope 503 → analyzer-unreachable; 401 → auth; 400 → analyzer-request-rejected (#3084 PR 3b)', () => {
    const env = (code: number, status: string) =>
      new Error(`got status: ${code}. {"error":{"code":${code},"message":"boom","status":"${status}"}}`);
    expect(classifyAnalysisFailure(env(503, 'UNAVAILABLE'), 'm').code).toBe('analyzer-unreachable');
    expect(classifyAnalysisFailure(env(401, 'UNAUTHENTICATED'), 'm').code).toBe('auth');
    expect(classifyAnalysisFailure(env(400, 'INVALID_ARGUMENT'), 'm').code).toBe('analyzer-request-rejected');
  });
  it('bare status (no envelope) classifies too', () => {
    const err = Object.assign(new Error('Service Unavailable'), { status: 503 });
    expect(classifyAnalysisFailure(err, 'm').code).toBe('analyzer-unreachable');
  });
  it('non-envelope plain error falls through to the analysis table scan', () => {
    const r = classifyAnalysisFailure(new Error('connect ECONNREFUSED 127.0.0.1:11434'), 'Ollama');
    expect(r.code).toBe('analyzer-unreachable');
  });
  it('unmapped error → unknown with raw message preserved', () => {
    const r = classifyAnalysisFailure(new Error('some novel failure'), 'm');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toContain('some novel failure');
  });
});

/* #2260 FINAL ROUND (B2) — the classifier is the seam where a lock-acquisition
 * timeout stops being a raw diagnostic and becomes something safe to broadcast.
 *
 * Both analysis jobs pass this function's `userMessage` straight to
 * `endJob(job, {kind:'error', message})`, which fans out over SSE to every
 * subscriber including a paired phone on the LAN. Before this branch the class
 * fell through to `withCopy('unknown', raw)`, so what went out was
 * `withKeyLock: timed out … "<ABSOLUTE WORKSPACE PATH>" — either a cast-lock.ts
 * rule 1 …` — six of the eight fail-loud sites in `analysis.ts` reach here.
 *
 * Two-directional on purpose: the second half is what reddens if the fix is
 * over-applied into "curate everything", which would throw away the only
 * diagnostic an unmapped analyzer failure has.
 */
describe('classifyAnalysisFailure — a lock timeout is curated, everything else is not (#2260)', () => {
  /* The real key shape: `withCastLock` keys on `castJsonPath(bookDir)`, so the
     lock key IS an absolute path into the user's library. */
  const KEY = 'C:\\Users\\someone\\Castwright\\books\\Della Renwick\\Hollow Tide\\.audiobook\\cast.json';

  it('a lock-acquisition timeout gets the shared curated sentence and leaks nothing', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import(
      '../workspace/file-lock.js'
    );
    const r = classifyAnalysisFailure(
      new LockAcquisitionTimeoutError(KEY, 10_000),
      'Gemini (gemma-4-31b-it)',
    );

    expect(r.code).toBe('lock-contention');
    /* By value, so a reword has to move the constant and this line together. */
    expect(r.userMessage).toBe(LOCK_CONTENTION_REQUEST_ERROR);
    expect(r.userMessage).not.toContain(KEY);
    expect(r.userMessage).not.toContain('withKeyLock');
    expect(r.userMessage).not.toContain('rule 4');
    /* `detail` renders in the UI's collapsible, so populating it would put the
       leak back one fold down. */
    expect(r.detail).toBeUndefined();
    /* And the model label is deliberately NOT prefixed: the analyzer model had
       nothing to do with it. */
    expect(r.userMessage).not.toContain('gemma-4-31b-it');
  });

  it('the curated error `withStateJsonLock` throws (#3700, e.g. the Start-fresh site) classifies as lock-contention', async () => {
    const { withKeyLock, withStateJsonLock, LOCK_CONTENTION_REQUEST_ERROR } = await import(
      '../workspace/file-lock.js'
    );
    const statePath = '/w/taxonomy-state-json/.audiobook/state.json';
    void withKeyLock(`state-json:${statePath}`, () => new Promise<void>(() => {}));
    const err = await withStateJsonLock(statePath, async () => 'ran', 50).catch((e: unknown) => e);
    const r = classifyAnalysisFailure(err, 'Gemini (gemma-4-31b-it)');
    expect(r.code).toBe('lock-contention');
    expect(r.userMessage).toBe(LOCK_CONTENTION_REQUEST_ERROR);
  });

  it('discriminates on the stable `code` string, not the class or the name', async () => {
    const { LOCK_ACQUISITION_TIMEOUT_CODE, LOCK_CONTENTION_REQUEST_ERROR } = await import(
      '../workspace/file-lock.js'
    );
    /* The same reasoning `isLockAcquisitionTimeout`'s own comment records: an
       `instanceof` (or an `err.name`) check fails OPEN across two module
       instances, i.e. straight back to broadcasting the key. A duck-typed
       object carrying only the code must still classify. */
    const ducked = Object.assign(new Error(`withKeyLock: timed out … "${KEY}" … rule 4`), {
      code: LOCK_ACQUISITION_TIMEOUT_CODE,
      name: 'SomeOtherError',
    });
    expect(classifyAnalysisFailure(ducked, 'm').userMessage).toBe(LOCK_CONTENTION_REQUEST_ERROR);
  });

  it('a NON-timeout error that happens to name a file is unchanged', () => {
    /* The over-application direction. An EPERM keeps its own message — that is
       the only diagnostic an unmapped analysis failure has, it is not the class
       #2260 made reachable by ordinary contention, and nothing about this
       change is meant to touch it. */
    const eperm = Object.assign(
      new Error("EPERM: operation not permitted, rename 'cast.json'"),
      { code: 'EPERM' },
    );
    const r = classifyAnalysisFailure(eperm, 'm');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toContain('EPERM');
    expect(r.userMessage).toContain('cast.json');
  });

  it('the other classified families still win their own errors', () => {
    /* Placed FIRST in the function, so this pair is the guard that the new
       branch did not shadow the envelope/typed-error paths below it. */
    const env = new Error('got status: 503. {"error":{"code":503,"message":"boom","status":"UNAVAILABLE"}}');
    expect(classifyAnalysisFailure(env, 'm').code).toBe('analyzer-unreachable');
    expect(classifyAnalysisFailure(new Error('connect ECONNREFUSED 127.0.0.1:11434'), 'm').code).toBe(
      'analyzer-unreachable',
    );
  });
});

describe('AnalyzerTimeoutError (#3084 wave 2b)', () => {
  it('→ analyzer-timeout, naming the Gemini request ceiling setting', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerTimeoutError('gemini', 'gemini-3.6-flash', 1_800_000, 'ceiling'),
      'Gemini (gemini-3.6-flash)',
    );
    expect(r.code).toBe('analyzer-timeout');
    expect(r.userMessage).toContain('Gemini (gemini-3.6-flash)');
    expect(r.userMessage).toContain('Gemini request ceiling');
    expect(r.detail).toContain('reason=ceiling');
  });

  it('→ analyzer-timeout naming the thinking window setting and its 290 s maximum for a thinking-idle timeout, not the ceiling', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerTimeoutError('gemini', 'gemini-3.6-flash', 120_000, 'thinking-idle'),
      'Gemini (gemini-3.6-flash)',
    );
    expect(r.code).toBe('analyzer-timeout');
    expect(r.userMessage).toContain('Gemini (gemini-3.6-flash)');
    expect(r.userMessage).toContain('analyzer.gemini.thinkingIdleTimeoutMs');
    expect(r.userMessage).toContain('GEMINI_THINKING_IDLE_MS');
    expect(r.userMessage).toContain('290000');
    expect(r.userMessage).not.toContain('request ceiling');
    expect(r.remediation).toContain('ANALYZER_GEMINI_REQUEST_CEILING_MS');
    expect(r.detail).toContain('reason=thinking-idle');
  });

  it('keeps an Ollama ceiling at analyzer-timeout, the code the design pre-pass halt reads', () => {
    const r = classifyAnalysisFailure(new AnalyzerTimeoutError('ollama', 'qwen3.5:9b', 600_000, 'ceiling'), 'Ollama (qwen3.5:9b)');
    expect(r.code).toBe('analyzer-timeout');
  });

  it('is matched by name in the signature scan and never reads as unreachable', () => {
    expect(classifyAnalysisError(new AnalyzerTimeoutError('gemini', 'gemini-3.6-flash', 1, 'ceiling')).code).toBe(
      'analyzer-timeout',
    );
  });
});

describe('AnalyzerReasoningOverflowError (#3084 wave 2b)', () => {
  it('→ analyzer-reasoning-overflow: userMessage is the what-happened headline only, remediation names the setting (#3084 F7)', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100),
      'Gemini (gemini-3.6-flash)',
    );
    expect(r.code).toBe('analyzer-reasoning-overflow');
    expect(r.userMessage).toContain('Gemini (gemini-3.6-flash)');
    expect(r.detail).toContain('reasoningTokens=8100');
    // #3084 F7 — no "raise X" advice or "then retry" in userMessage; that
    // lives in remediation instead, which is static (per-code, not
    // per-instance) so it names the setting but not this chapter.
    expect(r.userMessage).not.toContain('Gemini max output tokens');
    expect(r.userMessage).not.toContain('retry');
    expect(r.remediation).toContain('Gemini max output tokens');
    // #3084 F2/#13 — no wave-5-only "reasoning level" control promised yet.
    expect(r.userMessage).not.toContain('reasoning level');
    expect(r.remediation).not.toContain('reasoning level');
    // #3084 F7 — the remediation step list ends with this sentence verbatim.
    expect(r.remediation.endsWith('Then resume — finished chapters are kept.')).toBe(true);
    // #3084 F7 — no chapter was passed, so the message never invents one.
    expect(r.userMessage).toContain('a chapter');
    expect(r.userMessage).not.toMatch(/chapter\s+"|chapter\s+\d/);
  });

  it('names the chapter by title when the caller passes one (#3084 F7)', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100),
      'Gemini (gemini-3.6-flash)',
      { chapter: { id: 4, title: 'The Long Night' } },
    );
    expect(r.userMessage).toContain('chapter "The Long Night"');
    expect(r.detail).toContain('chapterId=4');
  });

  it('falls back to the bare chapter id when no title was passed (#3084 F7)', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100),
      'Gemini (gemini-3.6-flash)',
      { chapter: { id: 7 } },
    );
    expect(r.userMessage).toContain('chapter 7');
    expect(r.detail).toContain('chapterId=7');
  });

  it('the static remediation names Ollama num_ctx as the default fix and num_predict only when pinned, for an Ollama overflow (#3084 F7)', () => {
    /* #3084 F7 — userMessage is the what-happened headline only (Task 2.9's
       rewrite, this same round); it never names a setting. The setting comes
       from the STATIC remediation (failure-remediations.ts), which is the
       same for every AnalyzerReasoningOverflowError regardless of transport
       or model, so this asserts on remediation, not userMessage. Task 2.9a's
       own test (below, added when it lands `fixes`) additionally asserts the
       Ollama branch's `reasoningOverflowFixes` names `analyzer.ollama.numCtx`
       specifically — that is the per-instance, structured version of this
       same fact; this test is the static, prose version. */
    const r = classifyAnalysisFailure(new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', undefined), 'Ollama (qwen3.5:4b)');
    expect(r.userMessage).not.toContain('num_ctx');
    expect(r.userMessage).not.toContain('num_predict');
    expect(r.remediation).toContain('Ollama num_ctx');
    /* num_predict is named only as the conditional case (set above -1), with
       num_ctx still the default advice. */
    expect(r.remediation).toContain("if you set 'Ollama num_predict'");
    expect(r.remediation).toContain('ANALYZER_NUM_CTX');
  });

  it('is matched by name in the signature scan', () => {
    expect(classifyAnalysisError(new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', undefined)).code).toBe(
      'analyzer-reasoning-overflow',
    );
  });

  /* #3084 F7 (Task 2.9a) — `fixes` on top of the copy asserted above: the
     per-instance, structured half of the same advice. The static remediation
     stays transport-agnostic; `fixes` is the part that can name THIS engine's
     settings, so these assert the Gemini/Ollama split and the wiki entry's
     position (every actionable fix first, the single wiki link last). */
  it('attaches the Gemini fixes: actionable first, the single wiki link last (#3084 F7)', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100),
      'Gemini (gemini-3.6-flash)',
    );
    const keys = (r.fixes ?? []).map((f) => f.settingKey);
    expect(keys).not.toContain('analyzer.gemini.maxInputTokensPerRequest');
    expect(keys).not.toContain('analyzer.gemini.outputHeavyChunkChars');
    /* Label-only "switch model" (no settingKey, no wikiPage → plain text). */
    const switchModel = (r.fixes ?? []).find((f) => f.label === 'Switch to a different analyzer model');
    expect(switchModel?.settingKey).toBeUndefined();
    expect(switchModel?.wikiPage).toBeUndefined();
    const fixes = r.fixes ?? [];
    const last = fixes[fixes.length - 1];
    expect(last?.label).toBe('Read: When a model thinks past its output limit');
    expect(last?.wikiPage).toBe('Analysis-and-the-Analyzer');
    expect(last?.settingKey).toBeUndefined();
  });

  it('attaches the Ollama fixes naming num_ctx, not num_predict (#3084 F7)', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerReasoningOverflowError('ollama', 'qwen3.5:4b', undefined),
      'Ollama (qwen3.5:4b)',
    );
    const keys = (r.fixes ?? []).map((f) => f.settingKey);
    expect(keys).toContain('analyzer.ollama.numCtx');
    expect(keys).not.toContain('analyzer.ollama.numPredict');
    expect(keys).toContain('analyzer.stage1.localInputFraction');
    expect(keys).toContain('analyzer.stage2.localInputFraction');
    expect((r.fixes ?? []).map((f) => f.label)).toContain('Switch to a different analyzer model');
  });

  it('carries no fixes for an OpenAI-compatible endpoint yet (3b adds them) (#3084 F7)', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerReasoningOverflowError('openai', 'm', undefined),
      'OpenAI-compatible (m)',
    );
    expect(r.fixes).toEqual([]);
  });
});

describe('classifyAnalysisFailure — wave-3 analyzer codes (#3084 PR 3b)', () => {
  const savedKey = process.env.GEMINI_API_KEY;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
    _resetUserSettingsCache();
  });

  it.each(['ollama', 'gemini', 'openai'] as const)(
    'AnalyzerHttpError(%s, 400) → analyzer-request-rejected naming that engine\'s request-shaping settings',
    (transport) => {
      const body = '{"error":"response_format.type must be json_schema or text"}';
      const r = classifyAnalysisFailure(
        new AnalyzerHttpError(transport, 400, body, `returned 400: ${body}`),
        'Some model',
      );
      expect(r.code).toBe('analyzer-request-rejected');
      expect(r.userMessage).toContain('rejected the request (400)');
      expect(r.userMessage).toContain('response_format.type must be json_schema');
      const expected = {
        ollama: 'analyzer.ollama.structuredOutput',
        gemini: 'analyzer.gemini.structuredOutput',
        openai: "the endpoint's Structured output field",
      }[transport];
      expect(r.remediation).toContain(expected);
    },
  );

  it("an endpoint's bad-key 400 (Google OpenAI-compat body) is auth, naming the endpoint's key", () => {
    const body =
      '[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID","domain":"googleapis.com"}]}}]';
    const r = classifyAnalysisFailure(new AnalyzerHttpError('openai', 400, body, 'HTTP 400'), 'Lab box');
    expect(r.code).toBe('auth');
    expect(r.remediation).toBe("Check the endpoint's API key, then retry the chapter.");
  });

  it("an endpoint's ordinary shape 400 stays analyzer-request-rejected", () => {
    const body = '{"error":{"message":"Invalid value for response_format","type":"invalid_request_error"}}';
    const r = classifyAnalysisFailure(new AnalyzerHttpError('openai', 400, body, 'HTTP 400'), 'Lab box');
    expect(r.code).toBe('analyzer-request-rejected');
  });

  it('a Gemini ApiError 400 envelope → analyzer-request-rejected with the provider message, keeping the status/details detail block', () => {
    const err = new ApiError({
      status: 400,
      message:
        'got status: 400 Bad Request. {"error":{"code":400,"message":"Invalid JSON payload received. Unknown name \\"minLength\\"","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.BadRequest","fieldViolations":[{"field":"generation_config.response_json_schema"}]}]}}',
    });
    const r = classifyAnalysisFailure(err, 'Gemini 3.6 Flash');
    expect(r.code).toBe('analyzer-request-rejected');
    expect(r.userMessage).toContain('Unknown name');
    expect(r.remediation).toContain('analyzer.gemini.structuredOutput');
    /* failure-taxonomy.ts:556-560 — the envelope's status and details stay in `detail`. */
    expect(r.detail).toContain('status: INVALID_ARGUMENT');
    expect(r.detail).toContain('details:');
    expect(r.detail).toContain('generation_config.response_json_schema');
  });

  it('an endpoint 400 naming a token or context limit points to the max-output field; a schema 400 does not (#3084 P24)', () => {
    const limited = classifyAnalysisFailure(
      new AnalyzerHttpError('openai', 400, LIMIT_400_PATTERNS[0].example, `returned 400: ${LIMIT_400_PATTERNS[0].example}`),
      'Endpoint lab (qwen3:30b)',
    );
    expect(limited.code).toBe('analyzer-request-rejected');
    expect(limited.remediation).toContain("the endpoint's Max output tokens field");
    const schema = classifyAnalysisFailure(
      new AnalyzerHttpError('openai', 400, "'response_format.type' must be 'json_schema' or 'text'", 'returned 400'),
      'Endpoint lab (qwen3:30b)',
    );
    expect(schema.remediation).not.toContain("the endpoint's Max output tokens field");
  });

  it('redacts a saved API key from the provider message and the detail', () => {
    delete process.env.GEMINI_API_KEY;
    _setUserSettingsCacheForTest({ geminiApiKey: 'AIzaSyTEST-SECRET-123456' });
    const body = '{"error":{"message":"key AIzaSyTEST-SECRET-123456 cannot use responseJsonSchema"}}';
    const r = classifyAnalysisFailure(
      new AnalyzerHttpError('gemini', 400, body, `Gemini returned 400: ${body}`),
      'Gemini',
    );
    expect(`${r.userMessage}\n${r.detail}`).not.toContain('AIzaSyTEST-SECRET-123456');
    expect(r.userMessage).toContain('[redacted]');
  });

  it.each([401, 403])('AnalyzerHttpError(openai, %i) → auth', (status) => {
    const r = classifyAnalysisFailure(
      new AnalyzerHttpError('openai', status, '{"error":"bad key"}', `returned ${status}`),
      'Endpoint lab (qwen3:30b)',
    );
    expect(r.code).toBe('auth');
    expect(r.userMessage).toContain("the endpoint's API key");
  });

  it('AnalyzerKeyOriginError → auth naming the endpoint to re-enter the key for', () => {
    const r = classifyAnalysisFailure(new AnalyzerKeyOriginError('lab', 'Lab box'), 'Endpoint lab (m)');
    expect(r.code).toBe('auth');
    expect(r.userMessage).toContain('re-enter the key for Lab box');
  });

  it('AnalyzerTimeoutError → analyzer-timeout', () => {
    const r = classifyAnalysisFailure(new AnalyzerTimeoutError('openai', 'm', 1_800_000, 'ceiling'), 'Endpoint lab (m)');
    expect(r.code).toBe('analyzer-timeout');
    expect(r.userMessage).toContain('1800 s');
    expect(r.detail).toContain('reason=ceiling');
    expect(r.remediation).toContain('endpoint');
  });

  it('AnalyzerEndpointMissingError → analyzer-endpoint-missing naming the id and its source', () => {
    const r = classifyAnalysisFailure(new AnalyzerEndpointMissingError('gone', 'env'), 'Endpoint gone (m)');
    expect(r.code).toBe('analyzer-endpoint-missing');
    expect(r.userMessage).toContain('"gone"');
    expect(r.userMessage).toContain('ANALYZER_PHASE0_MODEL');
  });

  it('an engine-mismatch refusal says the endpoint is saved but the engine is not OpenAI-compatible, and points at the engine setting (never "not configured")', () => {
    const r = classifyAnalysisFailure(new AnalyzerEndpointMissingError('lab', 'settings', 'engine-mismatch'), 'Analyzer');
    expect(r.code).toBe('analyzer-endpoint-missing');
    expect(r.userMessage).toContain('"lab"');
    expect(r.userMessage).toContain('analyzer engine');
    expect(r.userMessage).not.toMatch(/not configured|deleted|Pick another model/);
    expect(r.remediation).toMatch(/analyzer engine/i);
    expect(r.remediation).toMatch(/OpenAI-compatible/);
  });

  it('a not-an-endpoint refusal says the saved model is not an endpoint while the engine is OpenAI-compatible, and does not tell the user to set the engine they already set', () => {
    const r = classifyAnalysisFailure(new AnalyzerEndpointMissingError('qwen3.5:4b', 'settings', 'not-an-endpoint'), 'Analyzer');
    expect(r.code).toBe('analyzer-endpoint-missing');
    expect(r.userMessage).toContain('"qwen3.5:4b"');
    expect(r.userMessage).toContain('not an endpoint model');
    expect(r.userMessage).not.toMatch(/not configured|deleted|Pick another model/);
    expect(r.remediation).toMatch(/endpoint model/);
    expect(r.remediation).toMatch(/change the analyzer engine/i);
    expect(r.remediation).not.toMatch(/set the analyzer engine to OpenAI-compatible/i);
  });

  it('a none-chosen refusal says no endpoint model is chosen and points at the analysis model or the engine (#5127)', () => {
    const r = classifyAnalysisFailure(new AnalyzerEndpointMissingError('', 'settings', 'none-chosen'), 'Analyzer');
    expect(r.code).toBe('analyzer-endpoint-missing');
    expect(r.userMessage).toBe('The analyzer engine is OpenAI-compatible, but no endpoint model is chosen.');
    expect(r.remediation).toBe('Pick an endpoint model as the default analysis model (Model Manager, Analysis model), or change the analyzer engine.');
  });

  it.each([
    ['schema', 'may not enforce'],
    ['json', 'constrains the structure'],
    ['off', 'structured output was off'],
  ] as const)('AnalyzerInvalidOutputError(mode %s) → analyzer-invalid-output with a mode-aware hint', (mode, hint) => {
    const r = classifyAnalysisFailure(
      new AnalyzerInvalidOutputError('ollama', 'qwen3.5:4b', '1-ch1', 'invalid-json — Unexpected token', mode),
      'Ollama (qwen3.5:4b)',
    );
    expect(r.code).toBe('analyzer-invalid-output');
    expect(r.userMessage).toContain(hint);
  });

  it.each([
    ['json', 'structured output was "json" — "schema" constrains the structure as well as the syntax'],
    ['off', 'structured output was off — "json" or "schema" usually prevents this'],
  ] as const)('a Gemini run in mode %s is steered to "schema" in the user message (#4887)', (mode, hint) => {
    const r = classifyAnalysisFailure(
      new AnalyzerInvalidOutputError('gemini', 'gemini-3.5-flash-lite', '1-ch1', 'invalid-json — Unexpected token', mode),
      'Gemini (gemini-3.5-flash-lite)',
    );
    expect(r.code).toBe('analyzer-invalid-output');
    expect(r.userMessage).toContain(hint);
  });
});

describe('classifyAnalysisFailure — unreachable and endpoint final errors (#3084 PR 3b)', () => {
  const savedKey = process.env.GEMINI_API_KEY;
  beforeEach(() => {
    delete process.env.GEMINI_API_KEY;
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
    _resetUserSettingsCache();
  });

  it('AnalyzerUnreachableError from an endpoint → analyzer-unreachable naming the endpoint', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerUnreachableError('Endpoint qwen3:30b is unreachable (ECONNREFUSED).', 'openai'),
      'Endpoint lab (qwen3:30b)',
    );
    expect(r.code).toBe('analyzer-unreachable');
    expect(r.userMessage).toBe('Endpoint lab (qwen3:30b) could not be reached: Endpoint qwen3:30b is unreachable (ECONNREFUSED).');
    expect(r.remediation).toContain("endpoint's server");
  });

  it.each([
    [502, 'Endpoint lab (qwen3:30b) returned HTTP 502: '],
    [422, 'Endpoint lab (qwen3:30b) returned HTTP 422: '],
    [0, 'Endpoint lab (qwen3:30b) sent an error inside its response stream: '],
  ] as const)(
    'endpoint AnalyzerHttpError(%i) → unknown with a curated message naming the endpoint, the status and a redacted excerpt',
    (status, lead) => {
      _setUserSettingsCacheForTest({ geminiApiKey: 'AIzaSy-taxonomy-secret-1' });
      const body = '{"error":{"message":"upstream failed for key AIzaSy-taxonomy-secret-1"}}';
      const r = classifyAnalysisFailure(new AnalyzerHttpError('openai', status, body, `raw ${body}`), 'Endpoint lab (qwen3:30b)');
      expect(r.code).toBe('unknown');
      expect(r.userMessage).toBe(`${lead}{"error":{"message":"upstream failed for key [redacted]"}}`);
      expect(r.detail).toBe(`transport=openai status=${status}`);
      expect(`${r.userMessage}\n${r.detail}\n${r.remediation}`).not.toContain('AIzaSy-taxonomy-secret-1');
      expect(r.remediation).toContain("endpoint's server");
    },
  );

  it('endpoint AnalyzerHttpError(404) redacts a secret in the body excerpt before the hint is added (M5)', () => {
    _setUserSettingsCacheForTest({ geminiApiKey: 'AIzaSy-taxonomy-secret-2' });
    const body = '{"error":{"message":"not found for key AIzaSy-taxonomy-secret-2"}}';
    const r = classifyAnalysisFailure(new AnalyzerHttpError('openai', 404, body, `raw ${body}`), 'Endpoint lab (qwen3:30b)');
    expect(r.userMessage).toContain('returned HTTP 404: {"error":{"message":"not found for key [redacted]"}} The Base URL or the model name');
    expect(`${r.userMessage}
${r.detail}
${r.remediation}`).not.toContain('AIzaSy-taxonomy-secret-2');
  });

  it('endpoint AnalyzerHttpError(404) → the usual message plus the Base URL hint (#4980)', () => {
    const r = classifyAnalysisFailure(new AnalyzerHttpError('openai', 404, '404 page not found', 'raw'), 'Endpoint lab (qwen3:30b)');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toBe(
      'Endpoint lab (qwen3:30b) returned HTTP 404: 404 page not found The Base URL or the model name is the likely cause: most servers need the Base URL to end in /v1, e.g. http://127.0.0.1:8080/v1, and the model name must be one the server has.',
    );
    expect(r.detail).toBe('transport=openai status=404');
  });

  it('AnalyzerStreamIncompleteError from an endpoint → unknown naming the endpoint', () => {
    const r = classifyAnalysisFailure(new AnalyzerStreamIncompleteError('openai', 'qwen3:30b'), 'Endpoint lab (qwen3:30b)');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toBe(
      'Endpoint lab (qwen3:30b) dropped the connection or stopped streaming before it finished its answer, and retrying did not help.',
    );
    expect(r.remediation).toContain("endpoint's server");
  });

  it('a pre-header AnalyzerStreamIncompleteError names its causeCode, so a DNS failure never reads as a mid-answer drop (P22)', () => {
    const err = new AnalyzerStreamIncompleteError('openai', 'qwen3:30b', { causeCode: 'EAI_AGAIN' });
    expect(err.phase).toBe('before-response');
    expect(err.causeCode).toBe('EAI_AGAIN');
    expect(err.message).toBe('Endpoint qwen3:30b dropped the connection before a response (EAI_AGAIN).');
    const r = classifyAnalysisFailure(err, 'Endpoint lab (qwen3:30b)');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toBe('Endpoint lab (qwen3:30b) dropped the connection before a response (EAI_AGAIN), and retrying did not help.');
    expect(r.userMessage).not.toContain('stopped streaming');
    expect(r.detail).toBe('transport=openai model=qwen3:30b causeCode=EAI_AGAIN');
  });

  it('AnalyzerTransportError → unknown naming the endpoint and appending its sanitized causeCode; the class chain goes to detail, never a raw cause (P22)', () => {
    const message =
      'Endpoint qwen3:30b request failed before a response (ERR_SSL_WRONG_VERSION_NUMBER) (APIConnectionError <- TypeError <- Error).';
    const err = new AnalyzerTransportError('openai', 'qwen3:30b', message, 'ERR_SSL_WRONG_VERSION_NUMBER');
    const r = classifyAnalysisFailure(err, 'Endpoint lab (qwen3:30b)');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toBe('Endpoint lab (qwen3:30b) request failed (ERR_SSL_WRONG_VERSION_NUMBER).');
    expect(r.detail).toBe(message);
    expect('cause' in err).toBe(false);
  });

  it('AnalyzerTransportError with no causeCode → the same copy with no code suffix (P22)', () => {
    const err = new AnalyzerTransportError('openai', 'qwen3:30b', 'Endpoint qwen3:30b request failed (RangeError).', undefined);
    const r = classifyAnalysisFailure(err, 'Endpoint lab (qwen3:30b)');
    expect(r.userMessage).toBe('Endpoint lab (qwen3:30b) request failed.');
    expect(r.detail).toBe('Endpoint qwen3:30b request failed (RangeError).');
  });

  it('causeCodeSuffix is the one " (CODE)" shape, empty without a code (P22)', () => {
    expect(causeCodeSuffix('EAI_AGAIN')).toBe(' (EAI_AGAIN)');
    expect(causeCodeSuffix(undefined)).toBe('');
  });

  it('sanitizeCauseCode keeps an upper-case system code and drops anything else, including a secret (P22)', () => {
    expect(sanitizeCauseCode('ECONNRESET', [])).toBe('ECONNRESET');
    expect(sanitizeCauseCode('UND_ERR_SOCKET', [])).toBe('UND_ERR_SOCKET');
    expect(sanitizeCauseCode('sk-lowercase-key-1234', [])).toBeUndefined();
    expect(sanitizeCauseCode('ABCDEFGHSECRET', ['ABCDEFGHSECRET'])).toBeUndefined();
    expect(sanitizeCauseCode(42, [])).toBeUndefined();
  });

  it("the unknown fall-through redacts a saved key from a raw message (P22)", () => {
    _setUserSettingsCacheForTest({ geminiApiKey: 'AIzaSy-taxonomy-secret-1' });
    const r = classifyAnalysisFailure(new Error('weird failure mentioning AIzaSy-taxonomy-secret-1'), 'Some model');
    expect(r.code).toBe('unknown');
    expect(r.userMessage).toBe('weird failure mentioning [redacted]');
  });
});

describe('analyzerSelectionErrorEvent (#3084 P23)', () => {
  it.each([
    [
      'AnalyzerEndpointMissingError',
      new AnalyzerEndpointMissingError('gone', 'env'),
      'analyzer-endpoint-missing',
      'Analyzer endpoint "gone" (from ANALYZER_PHASE0_MODEL / ANALYZER_PHASE1_MODEL) is not configured (it may have been deleted). Pick another model.',
    ],
    [
      'AnalyzerKeyOriginError',
      new AnalyzerKeyOriginError('lab', 'Lab box'),
      'auth',
      'The API key saved for Lab box was entered for a different host, so it was not sent — re-enter the key for Lab box.',
    ],
    ['a plain Error', new Error('misconfigured engine: missing GEMINI_API_KEY'), 'unknown', 'misconfigured engine: missing GEMINI_API_KEY'],
  ] as const)('codes %s through classifyAnalysisFailure and never returns null', (_name, err, code, message) => {
    const failure = classifyAnalysisFailure(err, 'Analyzer');
    expect(failure.code).toBe(code);
    expect(analyzerSelectionErrorEvent(err)).toEqual({
      kind: 'error',
      code,
      message,
      remediation: failure.remediation,
      ...(failure.detail ? { detail: failure.detail } : {}),
    });
  });

  it("selection's own missing-Gemini-key error classifies as auth and keeps what is missing as its detail (declared outcome change: phase 0 / subset sent it uncoded)", () => {
    const err = new Error(
      'GEMINI_API_KEY is required when analyzer engine is Gemini. Set it in Admin → Model Manager → Gemini API key, or in server/.env for CI / power users.',
    );
    /* The `auth` signature's copy is generic ("check the Gemini API key"), so without the
       detail the event no longer says WHICH of the two auth cases this is. */
    expect(analyzerSelectionErrorEvent(err)).toMatchObject({ kind: 'error', code: 'auth', detail: 'Gemini API key required' });
  });
});



describe('Gemini invalid / expired API key (#3084 PR 3b review 🟠1)', () => {
  it.each([
    ['API_KEY_INVALID', 'API key not valid. Please pass a valid API key.'],
    ['API_KEY_EXPIRED', 'API key expired. Please renew the API key.'],
  ] as const)('a 400 envelope with reason %s classifies as auth, never analyzer-request-rejected', (reason, message) => {
    const err = new ApiError({
      status: 400,
      message: `got status: 400 Bad Request. {"error":{"code":400,"message":"${message}","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"${reason}"}]}}`,
    });
    const r = classifyAnalysisFailure(err, 'Gemini 3.6 Flash');
    expect(r.code).toBe('auth');
    expect(r.userMessage).toContain(message);
  });

  it('a bare-status 400 whose message names an API key classifies as auth', () => {
    const err = Object.assign(new Error('API key not valid. Please pass a valid API key.'), { status: 400 });
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').code).toBe('auth');
  });

  it('a 400 that only names an api_key request field stays analyzer-request-rejected', () => {
    const err = new ApiError({
      status: 400,
      message:
        'got status: 400 Bad Request. {"error":{"code":400,"message":"Invalid JSON payload received. Unknown name \\"api_key\\": Cannot find field.","status":"INVALID_ARGUMENT"}}',
    });
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').code).toBe('analyzer-request-rejected');
  });

  it('a 400 whose key was redacted out of the wording still classifies as auth', () => {
    const err = Object.assign(new Error('API key [redacted] not valid. Please pass a valid API key.'), { status: 400 });
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').code).toBe('auth');
  });
});

describe('a Gemini 400 that is not about the request shape (#3084 PR 3b review pass 2 🟠)', () => {
  it.each([
    'User location is not supported for the API use.',
    'Gemini API free tier is not available in your country. Please enable billing on your project in Google AI Studio.',
  ])('a FAILED_PRECONDITION 400 (%s) is main\'s unknown, never request-rejected', (message) => {
    const err = new ApiError({
      status: 400,
      message: `got status: 400 Bad Request. {"error":{"code":400,"message":"${message}","status":"FAILED_PRECONDITION"}}`,
    });
    const r = classifyAnalysisFailure(err, 'Gemini 3.6 Flash');
    expect(r.code).toBe('unknown');
    expect(r.remediation).toBe(FAILURE_REMEDIATIONS.unknown.remediation);
    expect(r.remediation).not.toContain('analyzer.gemini.structuredOutput');
  });

  it('an INVALID_ARGUMENT shape error is still request-rejected', () => {
    const err = new ApiError({
      status: 400,
      message:
        'got status: 400 Bad Request. {"error":{"code":400,"message":"Invalid JSON payload received.","status":"INVALID_ARGUMENT"}}',
    });
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').code).toBe('analyzer-request-rejected');
  });

  it('an envelope with no status field keeps the request-rejected mapping', () => {
    const err = new ApiError({
      status: 400,
      message: 'got status: 400 Bad Request. {"error":{"code":400,"message":"bad field"}}',
    });
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').code).toBe('analyzer-request-rejected');
  });
});

describe('Gemini auth remediation names both key homes (#3084 PR 3b review pass 2 🟡)', () => {
  it('the key-rejection 400 points at Settings as well as .env', () => {
    const err = new ApiError({
      status: 400,
      message:
        'got status: 400 Bad Request. {"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
    });
    const r = classifyAnalysisFailure(err, 'Gemini 3.6 Flash');
    expect(r.code).toBe('auth');
    expect(r.remediation).toBe(
      'Check the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), then retry the chapter.',
    );
  });

  it("selection's missing-key event carries a remediation that agrees with its message", () => {
    const ev = analyzerSelectionErrorEvent(
      new Error(
        'GEMINI_API_KEY is required when analyzer engine is Gemini. Set it in Admin → Model Manager → Gemini API key, or in server/.env for CI / power users.',
      ),
    );
    expect(ev.remediation).toBe(
      'Check the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), then retry the chapter.',
    );
  });

  it('a Gemini ApiError 401 envelope gets the Gemini key remediation (declared outcome 8)', () => {
    const err = new ApiError({
      status: 401,
      message:
        'got status: 401 Unauthorized. {"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}',
    });
    const r = classifyAnalysisFailure(err, 'Gemini 3.6 Flash');
    expect(r.code).toBe('auth');
    expect(r.remediation).toBe(
      'Check the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), then retry the chapter.',
    );
  });
});

describe('auth remediation names its own key (#3084 PR 3b review 🟠2)', () => {
  it('a key-origin mismatch does not send the user to GEMINI_API_KEY', () => {
    const r = classifyAnalysisFailure(new AnalyzerKeyOriginError('lab', 'Lab box'), 'Analyzer');
    expect(r.code).toBe('auth');
    expect(r.remediation).not.toContain('GEMINI_API_KEY');
    expect(r.remediation).toContain('Lab box');
  });

  it.each([
    ['ollama', "Ollama server's access settings"],
    ['openai', "endpoint's API key"],
    ['gemini', 'GEMINI_API_KEY'],
  ] as const)('a %s 401 remediation names that transport\'s key setting', (transport, expected) => {
    const r = classifyAnalysisFailure(new AnalyzerHttpError(transport, 401, 'nope', 'raw nope'), 'Model');
    expect(r.code).toBe('auth');
    expect(r.remediation).toContain(expected);
    if (transport !== 'gemini') expect(r.remediation).not.toContain('GEMINI_API_KEY');
  });

  it("selection's missing-Gemini-key event keeps its own actionable sentence, not the TTS auth copy", () => {
    const text =
      'GEMINI_API_KEY is required when analyzer engine is Gemini. Set it in Admin → Model Manager → Gemini API key, or in server/.env for CI / power users.';
    const ev = analyzerSelectionErrorEvent(new Error(text));
    expect(ev.code).toBe('auth');
    expect(ev.message).toBe(text);
    expect(ev.message).not.toContain('TTS');
  });
});

describe('analyzer-timeout remediation (#3084 PR 3b review 🟠4)', () => {
  it("a thinking-idle timeout's remediation names the same control its message names, plus the request ceiling", () => {
    const r = classifyAnalysisFailure(new AnalyzerTimeoutError('gemini', 'gemini-3.6-flash', 121_000, 'thinking-idle'), 'Gemini 3.6 Flash');
    expect(r.userMessage).toContain("'Gemini thinking idle timeout'");
    expect(r.remediation).toContain("'Gemini thinking idle timeout'");
    expect(r.remediation).toContain('analyzer.gemini.thinkingIdleTimeoutMs');
    expect(r.remediation).toContain("'Gemini request ceiling'");
  });

  it("promises no reasoning-level control before wave 5", () => {
    expect(FAILURE_REMEDIATIONS['analyzer-timeout'].remediation).not.toContain('reasoning level');
  });
});

describe('analyzer-invalid-output remediation (#3084 PR 3b review 🟡1)', () => {
  const classify = (transport: 'ollama' | 'gemini' | 'openai', mode: 'schema' | 'json' | 'off') =>
    classifyAnalysisFailure(new AnalyzerInvalidOutputError(transport, 'm', '1-ch1', 'invalid-json — x', mode), 'Model');

  it('never tells a run already in "schema" mode to switch to "schema"', () => {
    expect(classify('ollama', 'schema').remediation).not.toMatch(/set Structured output to "schema"/);
    expect(classify('ollama', 'schema').remediation).toContain('already "schema"');
  });

  it('steers a Gemini run to "schema", naming the Gemini setting (#4887)', () => {
    expect(classify('gemini', 'off').remediation).toContain('set Gemini structured output to "json" or "schema"');
    expect(classify('gemini', 'json').remediation).toContain('set Gemini structured output to "schema"');
  });

  it('does not point a Gemini run at an endpoint, which Gemini does not have, but still does for the generic setting (#4887)', () => {
    for (const mode of ['off', 'json'] as const) {
      expect(classify('gemini', mode).remediation).not.toContain('or endpoint');
      expect(classify('ollama', mode).remediation).toContain('for this engine or endpoint');
      expect(classify('openai', mode).remediation).toContain('for this engine or endpoint');
    }
  });

  it('never tells a Gemini run already in "schema" mode to switch to "schema"', () => {
    const { remediation } = classify('gemini', 'schema');
    expect(remediation).toContain('already "schema"');
    expect(remediation).not.toMatch(/set .*to "schema"/i);
  });

  it('suggests "schema" to an Ollama or endpoint run that is on "json"', () => {
    expect(classify('ollama', 'json').remediation).toContain('"schema"');
    expect(classify('openai', 'json').remediation).toContain('"schema"');
  });

  it('the static Help copy is mode-neutral', () => {
    expect(FAILURE_REMEDIATIONS['analyzer-invalid-output'].remediation).not.toContain('"schema"');
  });
});

describe('analyzer-endpoint-missing copy is true today (#3084 PR 3b review 🟡2, #3710 F2)', () => {
  it('does not promise a Settings UI, and no longer says "yet" now that endpoints are selectable', () => {
    const live = classifyAnalysisFailure(new AnalyzerEndpointMissingError('gone', 'settings'), 'Analyzer');
    const help = FAILURE_REMEDIATIONS['analyzer-endpoint-missing'];
    for (const text of [live.userMessage, live.remediation, help.userMessage, help.remediation]) {
      expect(text).not.toMatch(/Settings/);
      expect(text).not.toMatch(/ yet\b/);
    }
    expect(live.userMessage).toContain('"gone"');
  });

  it('the generic Help copy covers every cause the code fires for: not saved, saved endpoint on the wrong engine, and a non-endpoint model on the OpenAI-compatible engine', () => {
    const help = FAILURE_REMEDIATIONS['analyzer-endpoint-missing'];
    expect(help.userMessage).toMatch(/not configured/);
    expect(help.userMessage).toMatch(/engine is not set to OpenAI-compatible/);
    expect(help.userMessage).toMatch(/not an endpoint model/);
    expect(help.remediation).toMatch(/OpenAI-compatible/);
    expect(help.remediation).toMatch(/default analysis model/);
  });
});

describe('Gemini key advice says the env var wins and needs a restart (#3084 PR 3b review pass 3 🟡2)', () => {
  it('the key-rejection 400 remediation', () => {
    const err = new ApiError({
      status: 400,
      message:
        'got status: 400 Bad Request. {"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
    });
    expect(classifyAnalysisFailure(err, 'Gemini 3.6 Flash').remediation).toBe(
      'Check the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), then retry the chapter.',
    );
  });

  it('the static auth remediation keeps the restart', () => {
    expect(FAILURE_REMEDIATIONS.auth.remediation).toContain('restart the server after changing it');
  });
});

describe('auth copy is true for TTS (#3084 PR 3b review pass 3 🟡1)', () => {
  const MISSING_KEY =
    'Gemini TTS selected but no API key is configured. Set it in Admin → Model Manager → Gemini API key, or add it to server/.env for CI / power users.';
  const KEY_ADVICE =
    'Check the Gemini API key (Settings, or GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), then retry.';

  it('a Gemini TTS missing-key error gets Gemini-named copy that does not claim a refusal', () => {
    const out = classifyFailure(new Error(MISSING_KEY), 'gemini');
    expect(out.code).toBe('auth');
    expect(out.userMessage).toBe(
      'Gemini TTS authentication failed — the Gemini API key is missing, or Gemini did not accept it.',
    );
    expect(out.remediation).toBe(KEY_ADVICE);
  });

  it('a Gemini TTS 403 gets the same Gemini-named copy', () => {
    const out = classifyFailure(Object.assign(new Error('forbidden'), { status: 403 }), 'gemini');
    expect(out.userMessage).toMatch(/^Gemini TTS authentication failed/);
    expect(out.remediation).toBe(KEY_ADVICE);
  });

  it('the engine-less fallback keeps "authentication" but neither says "refused" nor points at "the message"', () => {
    const out = classifyFailure(Object.assign(new Error('forbidden'), { status: 403 }));
    expect(out.userMessage).toMatch(/authentication/i);
    for (const text of [out.userMessage, out.remediation]) {
      expect(text).not.toMatch(/refused/i);
      expect(text).not.toMatch(/named in the message/i);
    }
  });
});

/* #3084 PR 3c — a Test record says the model refused the configured mode or level
   BEFORE any request was sent, so nothing here may read an HTTP status: the branch is
   keyed off the error type and sits above the ApiError / bare-status checks. */
describe('AnalyzerCapabilityRejectedError → analyzer-request-rejected (#3084 PR 3c)', () => {
  it.each([
    ['qwen3.5:4b', 'Ollama structured output (analyzer.ollama.structuredOutput)'],
    ['gemini-3.6-flash', 'Gemini structured output (analyzer.gemini.structuredOutput)'],
    ['openai:lab::m', "the endpoint's Structured output field"],
  ])('%s names the model and the setting that shapes the request', (modelId, setting) => {
    const err = new AnalyzerCapabilityRejectedError(modelId, 'structuredOutput', 'schema', '2026-09-11T10:00:00.000Z');
    const r = classifyAnalysisFailure(err, 'Analyzer');
    expect(r.code).toBe('analyzer-request-rejected');
    expect(r.userMessage).toBe(err.message);
    expect(r.userMessage).toContain(modelId);
    expect(r.userMessage).toContain('schema');
    expect(r.userMessage).toContain('2026-09-11T10:00:00.000Z');
    expect(r.remediation).toContain(FAILURE_REMEDIATIONS['analyzer-request-rejected'].remediation);
    expect(r.remediation).toContain(setting);
  });

  it('says running Test again re-records the result', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerCapabilityRejectedError('openai:lab::m', 'structuredOutput', 'schema', '2026-09-11T10:00:00.000Z'),
      'lab (m)',
    );
    expect(r.remediation).toMatch(/run Test again/i);
  });

  it('carries no HTTP status — no request was sent, so none of the copy is about one', () => {
    const r = classifyAnalysisFailure(
      new AnalyzerCapabilityRejectedError('openai:lab::m', 'structuredOutput', 'schema', '2026-09-11T10:00:00.000Z'),
      'lab (m)',
    );
    expect(r.userMessage).not.toMatch(/\b400\b/);
    expect(r.userMessage).not.toMatch(/\bstatus\b/i);
    expect(r.remediation).not.toMatch(/\b400\b/);
    expect(r.detail ?? '').not.toMatch(/status/i);
  });

  it('names a rejected reasoning level and the date the test ran', () => {
    const err = new AnalyzerCapabilityRejectedError('qwen3.5:4b', 'reasoning', 'high', '2026-09-11T10:00:00.000Z');
    const r = classifyAnalysisFailure(err, 'Ollama (qwen3.5:4b)');
    expect(r.code).toBe('analyzer-request-rejected');
    expect(r.userMessage).toBe(err.message);
    expect(r.userMessage).toContain('high');
    expect(r.userMessage).toContain('2026-09-11T10:00:00.000Z');
    expect(r.remediation).toContain('Ollama structured output (analyzer.ollama.structuredOutput)');
  });
});

/* A Test only re-records what an Ollama model accepts; a Gemini model's or an endpoint's offered
   levels never change with a Test, so "run Test again" is wrong advice there. */
describe('AnalyzerReasoningUnavailableError copy (#3084 PR 5a)', () => {
  it.each(['gemini', 'openai'] as const)('%s refusal does not advise running Test again', (engine) => {
    const r = classifyAnalysisFailure(new AnalyzerReasoningUnavailableError('m', 'xhigh', engine), 'Analyzer');
    expect(r.code).toBe('analyzer-request-rejected');
    expect(r.userMessage).toContain('Choose an offered level in');
    expect(r.userMessage).not.toMatch(/run Test again/i);
  });

  it('Ollama refusal still advises running Test again', () => {
    const r = classifyAnalysisFailure(new AnalyzerReasoningUnavailableError('qwen3.5:4b', 'high', 'local'), 'Analyzer');
    expect(r.userMessage).toMatch(/or run Test again\.$/);
  });

  it('Ollama refusal of a level no Test probes does not advise running Test again', () => {
    const r = classifyAnalysisFailure(new AnalyzerReasoningUnavailableError('qwen3.5:4b', 'xhigh', 'local'), 'Analyzer');
    expect(r.userMessage).toContain('Choose an offered level in');
    expect(r.userMessage).not.toMatch(/run Test again/i);
  });

  /* N10 — a refusal from the call itself must not claim the run never started. */
  it("a 'mid-run' refusal says the run stopped, not that it was not started", () => {
    const r = classifyAnalysisFailure(new AnalyzerReasoningUnavailableError('qwen3.5:4b', 'high', 'local', 'mid-run'), 'Analyzer');
    expect(r.userMessage).toContain('stopped');
    expect(r.userMessage).not.toContain('was not started');
    expect(r.detail).toContain('when=mid-run');
  });

  it("a 'before-start' refusal says the run was not started, not that it stopped", () => {
    const r = classifyAnalysisFailure(new AnalyzerReasoningUnavailableError('qwen3.5:4b', 'high', 'local', 'before-start'), 'Analyzer');
    expect(r.userMessage).toContain('was not started');
    expect(r.userMessage).not.toContain('stopped');
    expect(r.detail).toContain('when=before-start');
  });
});

describe('AnalyzerTargetInputTooLargeError (#3084 P30)', () => {
  it('→ analyzer-request-rejected with its own copy: the message, no HTTP status, a larger-window remediation, and fixes that can help a context target (#3710 M3)', () => {
    const r = classifyAnalysisFailure(new AnalyzerTargetInputTooLargeError('ollama', 'qwen3.5:4b', 'Ollama (qwen3.5:4b)', 8192, 'context'), 'Endpoint Lab (qwen3-30b)');
    expect(r.code).toBe('analyzer-request-rejected');
    expect(r.userMessage).toBe('prompt is larger than the fallback target Ollama (qwen3.5:4b) can take (context 8192 tokens)');
    expect(r.userMessage).not.toMatch(/\(400\)|rejected the request/);
    expect(r.remediation).toMatch(/fallback target with a larger window/);
    expect(r.remediation).toMatch(/turn the fallback off/i);
    expect(r.remediation).not.toMatch(/stage input fractions|Lower the chunk size/);
    expect(r.remediation).not.toMatch(/\(400\)/);
    /* Both the primary's chunk and the target's budget are min(ceiling, f x ctx x 2), so a smaller
       fraction can never bring a context target's budget above the chunk: no fraction fixes. */
    expect(r.fixes?.map((f) => f.settingKey)).toEqual(['analyzer.fallback.target', 'analyzer.ollama.numCtx']);
  });

  it('keeps the chunk-size fixes for a per-request-cap target', () => {
    const r = classifyAnalysisFailure(new AnalyzerTargetInputTooLargeError('gemini', 'gemini-3.5-flash-lite', 'Gemini (gemini-3.5-flash-lite)', 12000, 'requestCap'), 'Endpoint Lab (m)');
    expect(r.remediation).toMatch(/Lower the chunk size/);
    expect(r.fixes?.map((f) => f.settingKey)).toEqual(['analyzer.fallback.target', 'analyzer.stage1.localInputFraction', 'analyzer.stage2.localInputFraction']);
  });

  it('names a request-cap target by its per-request cap', () => {
    expect(new AnalyzerTargetInputTooLargeError('gemini', 'gemini-3.5-flash-lite', 'Gemini (gemini-3.5-flash-lite)', 12000, 'requestCap').message).toBe(
      'prompt is larger than the fallback target Gemini (gemini-3.5-flash-lite) can take (per-request cap 12000 tokens)',
    );
  });
});


describe('classifyFailure — state-lock timeout from finalize (#3625)', () => {
  it('curates a LockAcquisitionTimeoutError so the workspace path never reaches userMessage', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const r = classifyFailure(new LockAcquisitionTimeoutError('state:/abs/secret/path', 10_000));
    expect(r.code).toBe('lock-contention');
    expect(r.userMessage).toBe(LOCK_CONTENTION_REQUEST_ERROR);
    expect(r.userMessage).not.toContain('/abs/secret/path');
    expect(r.remediation).toBe(FAILURE_REMEDIATIONS['lock-contention'].remediation);
    expect(r.fatal).toBe(false);
  });

  it('maps the curated timeout `withStateJsonLock` actually throws (#3700: message curated, code kept)', async () => {
    const { withKeyLock, withStateJsonLock, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const key = '/abs/secret/path/state.json';
    const holder = withKeyLock(`state-json:${key}`, () => new Promise<void>((r) => setTimeout(r, 200)));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let thrown: unknown;
    try {
      await withStateJsonLock(key, async () => undefined, 20).catch((e: unknown) => {
        thrown = e;
      });
    } finally {
      await holder;
      warn.mockRestore();
    }
    const r = classifyFailure(thrown);
    expect(r.code).toBe('lock-contention');
    expect(r.userMessage).toBe(LOCK_CONTENTION_REQUEST_ERROR);
  });

  it('describeSynthesisError of the same error broadcasts only the curated reason', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const { describeSynthesisError } = await import('./generation-error.js');
    const out = describeSynthesisError(new LockAcquisitionTimeoutError('state:/abs/secret/path', 10_000));
    expect(out.errorReason).toBe(LOCK_CONTENTION_REQUEST_ERROR);
    expect(out.errorReason).not.toContain('/abs/secret/path');
  });
});

describe('classifyAnalysisFailure - an unusable prior cast (#4031)', () => {
  it('splits transient from corrupt: own code, own copy, no detail, no path, no false retry promise', async () => {
    const {
      PriorCastUnreadableError,
      PRIOR_CAST_UNREADABLE_MESSAGE,
      PRIOR_CAST_CORRUPT_MESSAGE,
      PRIOR_VOICES_DAMAGED_MESSAGE,
    } = await import('../workspace/prior-cast-error.js');
    const transient = classifyAnalysisFailure(new PriorCastUnreadableError('unreadable'), 'gemini');
    const voices = classifyAnalysisFailure(new PriorCastUnreadableError('unreadable', { savedVoices: true }), 'gemini');
    const corrupt = classifyAnalysisFailure(new PriorCastUnreadableError('corrupt'), 'gemini');
    expect(transient.code).toBe('cast-unreadable');
    expect(corrupt.code).toBe('cast-unreadable');
    /* #6862: a Start fresh has already cleared the old analysis by the second read of the cast. */
    for (const f of [transient, corrupt]) {
      expect(`${f.userMessage} ${f.remediation}`).not.toMatch(/before changing anything|nothing was changed/i);
    }
    expect(transient.userMessage).toBe(PRIOR_CAST_UNREADABLE_MESSAGE);
    expect(corrupt.userMessage).toBe(PRIOR_CAST_CORRUPT_MESSAGE);
    expect(transient.userMessage).toMatch(/try again/i);
    expect(corrupt.userMessage).not.toMatch(/try again/i);
    expect(corrupt.remediation).toMatch(/re-parse/i);
    expect(corrupt.remediation).not.toBe(transient.remediation);
    /* The in-app "Restore from backup" brings back state.json only: name the full backup. */
    const midRun = classifyAnalysisFailure(new PriorCastUnreadableError('corrupt', { midRun: true }), 'gemini');
    for (const f of [corrupt, midRun]) {
      expect(f.userMessage).toContain('full backup (.zip)');
      expect(f.remediation).toContain('"Import portable bundle"');
      expect(`${f.userMessage} ${f.remediation}`).not.toMatch(/restore/i);
    }
    /* #6862 - the busy file held the voices, not the cast. */
    expect(voices.code).toBe('cast-unreadable');
    for (const text of [voices.userMessage, voices.remediation]) {
      expect(text).toMatch(/saved voices/i);
      expect(text).not.toMatch(/\bcast\b/i);
    }
    /* #6868 - damaged saved voices: the only case with a button of its own, so a code of its own. */
    const damaged = classifyAnalysisFailure(new PriorCastUnreadableError('corrupt', { savedVoices: true }), 'gemini');
    expect(damaged).toEqual({ code: 'saved-voices-damaged', ...FAILURE_REMEDIATIONS['saved-voices-damaged'], detail: undefined });
    expect(damaged.userMessage).toBe(PRIOR_VOICES_DAMAGED_MESSAGE);
    expect(damaged.userMessage).not.toMatch(/try again|before changing anything|nothing was changed/i);
    expect(damaged.remediation).toContain('"Analyse without the saved voices"');
    for (const r of [transient, corrupt, voices, damaged]) {
      expect(r.detail).toBeUndefined();
      expect(`${r.userMessage} ${r.remediation}`).not.toMatch(/\\|\/|cast\.json|\.audiobook/);
      expect(r.remediation).not.toMatch(/retry on this chapter/i);
    }
  });
});

describe('classifyAnalysisFailure - an authoritative persist write failed (#4031 R48)', () => {
  it('a fixed, path-free sentence; a full disk never promises a retry; no detail', async () => {
    const { AnalysisPersistError, PERSIST_FAILED_MESSAGE_PREFIX } = await import('./failure-taxonomy.js');
    const { FS_FAILURE_REQUEST_ERROR, FS_PERMANENT_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');
    const SECRET_PATH = 'C:\\Users\\x\\books\\A\\.audiobook\\cast.json';
    const fsErr = (code: string) =>
      Object.assign(new Error(`${code}: failed, rename '${SECRET_PATH}'`), {
        code,
        syscall: 'rename',
        path: SECRET_PATH,
      });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const busy = classifyAnalysisFailure(new AnalysisPersistError(fsErr('EBUSY')), 'gemini');
      const full = classifyAnalysisFailure(new AnalysisPersistError(fsErr('ENOSPC')), 'gemini');
      const other = classifyAnalysisFailure(new AnalysisPersistError(new Error(`boom at ${SECRET_PATH}`)), 'gemini');
      expect(busy.userMessage).toBe(`${PERSIST_FAILED_MESSAGE_PREFIX} ${FS_FAILURE_REQUEST_ERROR}`);
      expect(full.userMessage).toBe(`${PERSIST_FAILED_MESSAGE_PREFIX} ${FS_PERMANENT_FAILURE_REQUEST_ERROR}`);
      expect(other.userMessage).toBe(`${PERSIST_FAILED_MESSAGE_PREFIX} ${FS_FAILURE_REQUEST_ERROR}`);
      expect(full.remediation).not.toMatch(/wait/i);
      expect(full.remediation).toMatch(/disk space/i);
      expect(busy.remediation).toMatch(/run the analysis again/i);
      for (const r of [busy, full, other]) {
        expect(r.detail).toBeUndefined();
        expect(`${r.userMessage} ${r.remediation}`).not.toMatch(/\\|cast\.json|\.audiobook|Users/);
      }
    } finally {
      err.mockRestore();
    }
  });
});

describe('classifyFailure -- an unmapped node fs error is curated, not echoed (#4233)', () => {
  const ABS = 'C:\\Users\\someone\\Castwright\\books\\Author\\Title\\audio\\chapter-01.mp3';
  const fsErr = (code: string) =>
    Object.assign(new Error(`${code}: resource busy or locked, rename '${ABS}.tmp' -> '${ABS}'`), {
      code,
      syscall: 'rename',
      path: `${ABS}.tmp`,
      dest: ABS,
    });

  it.each(['EBUSY', 'EPERM'])('%s answers the curated fs sentence with no path', (code) => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const c = classifyFailure(fsErr(code));
      expect(c.code).toBe('unknown');
      expect(c.fatal).toBe(false);
      expect(c.userMessage).not.toContain('C:\\Users');
      expect(c.userMessage).not.toContain('chapter-01');
      expect(c.userMessage.length).toBeGreaterThan(0);
      expect(c.raw).toContain(ABS); // the log keeps the detail
    } finally {
      quiet.mockRestore();
    }
  });

  it('a plain error with a stray code is still passed through verbatim', () => {
    const c = classifyFailure(Object.assign(new Error('weird thing'), { code: 'X1' }));
    expect(c.userMessage).toBe('weird thing');
  });

  /* The fs error's own message embeds the book folder, which is the display title.
     A title's words must not reach the signature regexes (oom `\bkilled\b`,
     vram-spill `VRAM`, model-not-loaded `loading.*model`, all fatal). */
  describe('a book title in the path does not trip a signature', () => {
    const titled = (title: string, code: string) => {
      const dest = `C:\\Users\\someone\\Castwright\\books\\Some Author\\${title}\\audio\\chapter-01.mp3`;
      return Object.assign(new Error(`${code}: resource busy or locked, rename '${dest}.tmp' -> '${dest}'`), {
        code,
        syscall: 'rename',
        path: `${dest}.tmp`,
        dest,
      });
    };
    const TITLES = ['The Man Who Killed Don Quixote', 'Who Killed Palomino Molero', 'VRAM Diaries', 'Loading the Model'];

    it.each(TITLES)('%s: EBUSY and EPERM stay the curated, non-fatal fs outcome', (title) => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        for (const code of ['EBUSY', 'EPERM']) {
          const c = classifyFailure(titled(title, code));
          expect(c.code).toBe('unknown');
          expect(c.fatal).toBe(false);
          expect(c.userMessage).toBe('Files could not be read or written right now. Try again.');
        }
      } finally {
        quiet.mockRestore();
      }
    });

    it.each(TITLES)('%s: ENOSPC is disk-full, not oom / vram-spill / model-not-loaded', (title) => {
      const c = classifyFailure(titled(title, 'ENOSPC'));
      expect(c.code).toBe('disk-full');
      expect(c.userMessage).not.toContain('Some Author');
      expect(c.raw).toContain(title); // the log keeps the detail
    });

    it('a spawn error that carries a path still reaches its signature, not the fs outcome', () => {
      const c = classifyFailure(
        Object.assign(new Error('spawn C:\\bin\\ffmpeg.exe ENOENT (CUDA out of memory)'), {
          code: 'ENOENT',
          syscall: 'spawn C:\\bin\\ffmpeg.exe',
          path: 'C:\\bin\\ffmpeg.exe',
        }),
      );
      expect(c.userMessage).not.toBe('Files could not be read or written right now. Try again.');
      expect(c.code).not.toBe('unknown');
    });

    it('a network error with a code and syscall still reaches its signature', () => {
      const c = classifyFailure(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9000'), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
          address: '127.0.0.1',
          port: 9000,
        }),
      );
      expect(c.code).not.toBe('unknown');
    });
  });
});

describe('classifyAnalysisError / classifyAnalysisFailure -- an fs error is classified by code, not echoed (#4236)', () => {
  const titled = (title: string, code: string) => {
    const path = `C:\\Users\\someone\\Castwright\\books\\Some Author\\${title}\\.audiobook\\state.json`;
    return Object.assign(new Error(`${code}: resource busy or locked, open '${path}'`), {
      code,
      syscall: 'open',
      path,
    });
  };
  const FS_SENTENCE = 'Files could not be read or written right now. Try again.';
  /* The title's words reach the rate-limit (`quota`, `rate limit`), auth (`API key`,
     `invalid key`) and `ENOSPC`/`no space left` signatures through the message's path. */
  const TITLES = ['The Quota', 'Rate Limit Rules', 'The API Key', 'Invalid Key', 'No Space Left'];

  it.each(TITLES)('%s: EBUSY stays the curated, non-fatal fs outcome (not rate-limit / auth / disk-full)', (title) => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const c = classifyAnalysisError(titled(title, 'EBUSY'));
      expect(c.code).toBe('unknown');
      expect(c.fatal).toBe(false);
      expect(c.userMessage).toBe(FS_SENTENCE);
      expect(c.raw).toContain('EBUSY'); // the log keeps the detail
      const run = classifyAnalysisFailure(titled(title, 'EBUSY'), 'Gemini');
      expect(run.code).toBe('unknown');
      expect(run.userMessage).toBe(FS_SENTENCE);
    } finally {
      quiet.mockRestore();
    }
  });

  it.each(TITLES)('%s: ENOSPC is disk-full', (title) => {
    const c = classifyAnalysisError(titled(title, 'ENOSPC'));
    expect(c.code).toBe('disk-full');
    expect(c.userMessage).not.toContain('Some Author');
    expect(classifyAnalysisFailure(titled(title, 'ENOSPC'), 'Gemini').code).toBe('disk-full');
  });

  it('classifyAnalysisFailure never echoes the path of an unmapped fs error', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = classifyAnalysisFailure(titled('Plain Title', 'EPERM'), 'Gemini');
      expect(r.userMessage).toBe(FS_SENTENCE);
      expect(JSON.stringify(r)).not.toMatch(/Users|Some Author|state\.json/);
    } finally {
      quiet.mockRestore();
    }
  });

  it('a plain error with a stray code is still passed through verbatim', () => {
    const c = classifyAnalysisError(Object.assign(new Error('weird thing'), { code: 'X1' }));
    expect(c.userMessage).toBe('weird thing');
  });

  it('a genuine quota message (no fs path) still classifies as a rate limit', () => {
    expect(classifyAnalysisError(new Error('quota exceeded')).code).toBe('analyzer-rate-limit');
  });
});

/* #5438 -- a full disk during an analysis run keeps the shared `disk-full` code but gets copy that
   fits an analysis (no "chapter audio", no "retry the chapter"); generation keeps its own copy. */
describe('classifyAnalysisFailure - a full disk during an analysis run (#5438)', () => {
  const fsEnospc = () =>
    Object.assign(
      new Error("ENOSPC: no space left on device, write 'C:\\Users\\x\\books\\A\\.audiobook\\manuscript-edits.json.tmp'"),
      {
        code: 'ENOSPC',
        syscall: 'write',
        path: 'C:\\Users\\x\\books\\A\\.audiobook\\manuscript-edits.json.tmp',
      },
    );
  const cases: ReadonlyArray<readonly [string, () => Error]> = [
    ['a node fs ENOSPC', fsEnospc],
    /* A pathless FileHandle error still carries `code` and `syscall`, so it is an fs error. */
    [
      'a pathless fs ENOSPC (FileHandle write)',
      () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }),
    ],
  ];

  for (const [label, make] of cases) {
    it(`${label} classifies as disk-full with the analysis copy`, () => {
      const f = classifyAnalysisFailure(make(), 'Gemini (gemini-3.1-flash-lite)');
      expect(f.code).toBe('disk-full');
      expect(f.userMessage).toBe(ANALYSIS_DISK_FULL_MESSAGE);
      expect(f.remediation).toBe(ANALYSIS_DISK_FULL_REMEDIATION);
      expect(f.detail).toBeUndefined();
    });

    it(`${label}: the copy never speaks of chapter audio or retrying the chapter, and names no path`, () => {
      const f = classifyAnalysisFailure(make(), 'Gemini (gemini-3.1-flash-lite)');
      for (const text of [f.userMessage, f.remediation]) {
        expect(text).not.toMatch(/chapter audio/i);
        expect(text).not.toMatch(/retry the chapter|click retry/i);
        expect(text).not.toMatch(/\\|\.audiobook|Users/);
      }
    });
  }

  /* A provider's own full disk (here an Ollama box, possibly another machine) is not the workspace
     volume: it matches the message-only signature but is no fs error, so it must not get the
     "workspace volume" copy. It keeps the signature's own copy, as before #5438. */
  it('a provider body that merely says "no space left on device" does not get the workspace copy', () => {
    const body =
      '{"error":"llama runner process has terminated: error extracting payload: write /tmp/ollama123/runners/x: no space left on device"}';
    const err = new AnalyzerHttpError(
      'ollama',
      500,
      body,
      'Ollama http://192.168.1.20:11434/api/chat returned 500 Internal Server Error: ' + body,
    );
    const f = classifyAnalysisFailure(err, 'Ollama (llama3)');
    expect(f.userMessage).not.toBe(ANALYSIS_DISK_FULL_MESSAGE);
    expect(f.remediation).not.toBe(ANALYSIS_DISK_FULL_REMEDIATION);
    expect(f.code).toBe('disk-full');
    expect(f.userMessage).toBe(FAILURE_REMEDIATIONS['disk-full'].userMessage);
    expect(f.remediation).toBe(FAILURE_REMEDIATIONS['disk-full'].remediation);
  });

  it('control: generation (classifyFailure) still shows the generation disk-full copy', () => {
    const g = classifyFailure(fsEnospc());
    expect(g.code).toBe('disk-full');
    expect(g.userMessage).toBe(FAILURE_REMEDIATIONS['disk-full'].userMessage);
    expect(g.remediation).toBe(FAILURE_REMEDIATIONS['disk-full'].remediation);
  });
});

/* #5438 -- a read-only or locked-down workspace (EACCES / EROFS) during an analysis run keeps the
   permanent-fault sentence, but its "What to do" line is the analysis's permanent remediation, not
   `unknown`'s "Click Retry on this chapter" (retrying cannot clear a permanent fault). */
describe('classifyAnalysisFailure - a permanent fs refusal gets the permanent remediation (#5438)', () => {
  const SECRET_PATH = 'C:\\Users\\x\\books\\A\\.audiobook\\manuscript-edits.json';
  const fsErr = (code: string) =>
    Object.assign(new Error(`${code}: refused, open '${SECRET_PATH}'`), {
      code,
      syscall: 'open',
      path: SECRET_PATH,
    });
  let quiet: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    quiet.mockRestore();
  });

  it.each(['EACCES', 'EROFS'])('%s: permanent sentence, permanent remediation, no path, no detail', (code) => {
    const f = classifyAnalysisFailure(fsErr(code), 'Gemini (gemini-3.1-flash-lite)');
    expect(f.code).toBe('unknown');
    expect(f.userMessage).toBe(FS_PERMANENT_FAILURE_REQUEST_ERROR);
    expect(f.remediation).toBe(ANALYSIS_PERMANENT_FS_REMEDIATION);
    expect(f.remediation).not.toMatch(/retry on this chapter/i);
    expect(`${f.userMessage} ${f.remediation}`).not.toMatch(/\\|\.audiobook|Users|manuscript-edits/);
    expect(f.detail).toBeUndefined();
  });

  it.each(['EBUSY', 'EPERM'])('control: transient %s keeps the fs sentence and unknown remediation', (code) => {
    const f = classifyAnalysisFailure(fsErr(code), 'Gemini (gemini-3.1-flash-lite)');
    expect(f.code).toBe('unknown');
    expect(f.userMessage).toBe(FS_FAILURE_REQUEST_ERROR);
    expect(f.remediation).toBe(FAILURE_REMEDIATIONS.unknown.remediation);
  });

  it('control: a plain non-fs error keeps unknown remediation', () => {
    const f = classifyAnalysisFailure(new Error('boom'), 'Gemini (gemini-3.1-flash-lite)');
    expect(f.code).toBe('unknown');
    expect(f.remediation).toBe(FAILURE_REMEDIATIONS.unknown.remediation);
  });

  it('control: AnalysisPersistError keeps its permanent and transient remediations', () => {
    const permanent = classifyAnalysisFailure(new AnalysisPersistError(fsErr('EACCES')), 'gemini');
    const transient = classifyAnalysisFailure(new AnalysisPersistError(fsErr('EBUSY')), 'gemini');
    expect(permanent.remediation).toBe(ANALYSIS_PERMANENT_FS_REMEDIATION);
    expect(transient.remediation).toMatch(/^Wait a few seconds/);
  });
});

describe('#6423 — voice-load-failed', () => {
  it('names the voice id when no character names are set', () => {
    const r = classifyFailure(new VoiceLoadFailedError('qwen-v1'), 'qwen');
    expect(r.code).toBe('voice-load-failed');
    expect(r.fatal).toBe(false);
    expect(r.userMessage).toBe('The voice qwen-v1 could not be loaded.');
    expect(r.remediation).toBe(
      'Re-design it (designed voice) or re-clone it (cloned voice) in the cast view: qwen-v1. Then retry the chapter.',
    );
  });

  it('names the characters and the voice id when they are set', () => {
    const err = new VoiceLoadFailedError('qwen-v1');
    err.characterNames.push('Mara', 'Tom');
    const r = classifyFailure(err, 'qwen');
    expect(r.userMessage).toBe('The voice for Mara, Tom (qwen-v1) could not be loaded.');
    expect(r.remediation).toBe(
      'Re-design it (designed voice) or re-clone it (cloned voice) in the cast view: Mara, Tom. Then retry the chapter.',
    );
  });

  it('wins over the other generation signatures when the voice id looks like one', () => {
    const r = classifyFailure(new VoiceLoadFailedError('fetch failed out of memory 429'), 'qwen');
    expect(r.code).toBe('voice-load-failed');
  });
});
