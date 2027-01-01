import { describe, it, expect, vi } from 'vitest';
import { parseRetryDelayMs, withTransportRetry, type RetryClassifier, type RetryDisposition } from './transport-retry.js';
import { AnalysisAbortedError } from '../errors.js';
import { DailyQuotaExhaustedError, type GeminiRateLimiter } from '../rate-limit.js';
import { ApiError } from '@google/genai';
import { GEMINI_RETRY_CLASSIFIER } from '../transports/gemini-transport.js';

/* Two tests sit through the shipped retry waits, up to 9.4 s; a stalled CI machine outlasts the 15 s default (#7101). */
vi.setConfig({ testTimeout: 60_000 });

const tagged = (d: RetryDisposition, retryAfter: number | null = null) =>
  Object.assign(new Error(d), { d, retryAfter });
const classifier: RetryClassifier = {
  classify: (err) => (err as { d?: RetryDisposition }).d ?? 'no-retry',
  retryAfterMs: (err) => (err as { retryAfter?: number | null }).retryAfter ?? null,
};
function fakeLimiter() {
  return { acquire: vi.fn(async (_model: string, _tokens: number) => undefined), recordActualTokens: vi.fn(), recordRejection: vi.fn(), recordDailyExhaustion: vi.fn() };
}
function opts(limiter: ReturnType<typeof fakeLimiter>, over: Record<string, unknown> = {}) {
  return {
    model: 'm',
    limiter: limiter as unknown as GeminiRateLimiter,
    estimatedInputTokens: 42,
    classifier,
    logTag: 'gemini',
    displayName: 'Gemini',
    ...over,
  };
}

describe('withTransportRetry (extracted from GeminiAnalyzer.generateWithLimiter)', () => {
  it('acquires the limiter per attempt and records actual tokens only when the reconciler returns a number', async () => {
    const limiter = fakeLimiter();
    const out = await withTransportRetry(async () => 'ok', opts(limiter, { recordActualTokens: () => 900 }));
    expect(out).toBe('ok');
    expect(limiter.acquire).toHaveBeenCalledTimes(1);
    expect(limiter.acquire.mock.calls[0][0]).toBe('m');
    expect(limiter.acquire.mock.calls[0][1]).toBe(42);
    expect(limiter.recordActualTokens).toHaveBeenCalledWith('m', 900);
    const l2 = fakeLimiter();
    await withTransportRetry(async () => 'ok', opts(l2, { recordActualTokens: () => undefined }));
    expect(l2.recordActualTokens).not.toHaveBeenCalled();
  });

  it.each(['server-error', 'idle'] as const)('%s retries up to maxAttempts, then rethrows the LAST error', async (d) => {
    const limiter = fakeLimiter();
    const errs = [tagged(d), tagged(d), tagged(d)];
    const attempt = vi.fn(async () => {
      throw errs[attempt.mock.calls.length - 1];
    });
    await expect(withTransportRetry(attempt, opts(limiter))).rejects.toBe(errs[2]);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(limiter.acquire).toHaveBeenCalledTimes(3);
  });

  it('rate-limit records the rejection with retry-after on every 429 and retries', async () => {
    const limiter = fakeLimiter();
    const attempt = vi.fn().mockRejectedValueOnce(tagged('rate-limit', 2000)).mockResolvedValueOnce('ok');
    await expect(withTransportRetry(attempt, opts(limiter, { backoffsMs: [0] }))).resolves.toBe('ok');
    expect(limiter.recordRejection).toHaveBeenCalledWith('m', 2000);
  });

  it('daily-quota marks the model exhausted and throws DailyQuotaExhaustedError without retrying', async () => {
    const limiter = fakeLimiter();
    const attempt = vi.fn().mockRejectedValue(tagged('daily-quota'));
    const err = await withTransportRetry(attempt, opts(limiter)).catch((e) => e);
    expect(err).toBeInstanceOf(DailyQuotaExhaustedError);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(limiter.recordDailyExhaustion).toHaveBeenCalledTimes(1);
    const [model, resetAt] = limiter.recordDailyExhaustion.mock.calls[0] as unknown as [string, Date];
    expect(model).toBe('m');
    expect(resetAt).toBeInstanceOf(Date);
    expect(resetAt.getTime()).toBe((err as DailyQuotaExhaustedError).resetAt.getTime());
    expect(limiter.recordRejection).not.toHaveBeenCalled();
  });

  /* Gemini's daily quota resets at midnight Pacific, not UTC: a marker set to
     UTC midnight expires hours before the quota is back, so a re-run in that
     gap re-hits Google and re-marks the model for another day. */
  it.each([
    ['PST', '2026-12-12T20:00:00.000Z', '2026-12-13T08:00:00.000Z'],
    ['PDT', '2026-06-12T20:00:00.000Z', '2026-06-13T07:00:00.000Z'],
  ])('daily-quota records the next Pacific midnight (%s), not UTC midnight', async (_label, now, reset) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now));
      const limiter = fakeLimiter();
      const err = await withTransportRetry(vi.fn().mockRejectedValue(tagged('daily-quota')), opts(limiter)).catch(
        (e) => e,
      );
      expect((err as DailyQuotaExhaustedError).resetAt.toISOString()).toBe(reset);
      const [, resetAt] = limiter.recordDailyExhaustion.mock.calls[0] as unknown as [string, Date];
      expect(resetAt.toISOString()).toBe(reset);
    } finally {
      vi.useRealTimers();
    }
  });

  /* Endpoint ids (`openai:`) keep the UTC day (see nextDailyReset), so the
     daily-quota branch must not stamp them with the Pacific boundary. */
  it('daily-quota records the next UTC midnight for an openai: endpoint id, not Pacific midnight', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-12T20:00:00.000Z'));
      const limiter = fakeLimiter();
      const err = await withTransportRetry(
        vi.fn().mockRejectedValue(tagged('daily-quota')),
        opts(limiter, { model: 'openai:openrouter::some/model:free' }),
      ).catch((e) => e);
      expect((err as DailyQuotaExhaustedError).resetAt.toISOString()).toBe('2026-12-13T00:00:00.000Z');
      const [, resetAt] = limiter.recordDailyExhaustion.mock.calls[0] as unknown as [string, Date];
      expect(resetAt.toISOString()).toBe('2026-12-13T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['abort', 'no-retry'] as const)('%s rethrows immediately', async (d) => {
    const err = tagged(d);
    const attempt = vi.fn().mockRejectedValue(err);
    await expect(withTransportRetry(attempt, opts(fakeLimiter()))).rejects.toBe(err);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('an exhausted time budget before any attempt throws the display-named budget error', async () => {
    const attempt = vi.fn();
    await expect(withTransportRetry(attempt, opts(fakeLimiter(), { maxTotalMs: 0 }))).rejects.toThrow(
      'Gemini retry budget exhausted with no recorded error.',
    );
    expect(attempt).not.toHaveBeenCalled();
  });

  it('a backoff over 1s is announced via onThrottle(…, "retry-after")', async () => {
    const onThrottle = vi.fn();
    const attempt = vi.fn().mockRejectedValueOnce(tagged('server-error')).mockResolvedValueOnce('ok');
    await withTransportRetry(attempt, opts(fakeLimiter(), { backoffsMs: [1500], onThrottle }));
    expect(onThrottle).toHaveBeenCalledWith(expect.any(Number), 'retry-after');
    expect(onThrottle.mock.calls[0][0]).toBeGreaterThan(1000);
  });

  it('aborting during a backoff rejects with AnalysisAbortedError naming the log tag', async () => {
    const ac = new AbortController();
    const attempt = vi.fn().mockRejectedValue(tagged('server-error'));
    const p = withTransportRetry(attempt, opts(fakeLimiter(), { backoffsMs: [5000], signal: ac.signal }));
    setTimeout(() => ac.abort(), 50);
    const err = await p.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AnalysisAbortedError);
    expect((err as Error).message).toBe('Aborted during gemini retry backoff.');
  });
});
/* #4718 — `@google/genai` wraps a non-2xx body not served as application/json:
   {"error":{"message":"<Google envelope text>","code":429,"status":"Too Many Requests"}}.
   Google's RetryInfo sits inside that string, not in the outer object's details. */
describe('wrapped Gemini 429 (RetryInfo inside the message string)', () => {
  const inner = {
    error: {
      code: 429,
      message: 'Quota exceeded for metric generate_content_requests_per_minute.',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generate_content_requests' }] },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' },
      ],
    },
  };
  const unwrapped = () => new ApiError({ status: 429, message: JSON.stringify(inner) });
  const wrapped = () =>
    new ApiError({
      status: 429,
      message: JSON.stringify({ error: { message: JSON.stringify(inner), code: 429, status: 'Too Many Requests' } }),
    });

  it('parseRetryDelayMs reads RetryInfo from an unwrapped and a wrapped envelope alike', () => {
    expect(parseRetryDelayMs(unwrapped())).toBe(37000);
    expect(parseRetryDelayMs(wrapped())).toBe(37000);
  });

  it('parseRetryDelayMs returns null for a non-array details instead of throwing', () => {
    const msg = JSON.stringify({ error: { message: 'x', details: { a: 1 } } });
    expect(parseRetryDelayMs(new ApiError({ status: 429, message: msg }))).toBeNull();
  });

  it('parseRetryDelayMs skips a null details entry and still reads the RetryInfo after it', () => {
    const msg = JSON.stringify({
      error: { message: 'x', details: [null, 'junk', { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' }] },
    });
    expect(parseRetryDelayMs(new ApiError({ status: 429, message: msg }))).toBe(5000);
  });

  it('withTransportRetry blocks the limiter for the delay Google asked for and classifies rate-limit', async () => {
    const limiter = fakeLimiter();
    const err = wrapped();
    expect(GEMINI_RETRY_CLASSIFIER.classify(err)).toBe('rate-limit');
    const attempt = vi.fn().mockRejectedValueOnce(err).mockResolvedValueOnce('ok');
    const onThrottle = vi.fn();
    vi.useFakeTimers();
    try {
      const p = withTransportRetry(attempt, opts(limiter, { classifier: GEMINI_RETRY_CLASSIFIER, onThrottle }));
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(p).resolves.toBe('ok');
    } finally {
      vi.useRealTimers();
    }
    expect(limiter.recordRejection).toHaveBeenCalledWith('m', 37000);
    expect(onThrottle.mock.calls[0][0]).toBeGreaterThanOrEqual(27_000);
  });
});
