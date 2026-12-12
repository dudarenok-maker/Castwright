/* GeminiRateLimiter — sliding-window enforcement of RPM, TPM, RPD with
   AbortSignal cancellation, env-var overrides, and a daily-reset
   boundary (Pacific midnight for Gemini, UTC midnight for OpenAI-
   compatible endpoint ids). Uses Vitest fake timers so a 60-s wait
   doesn't actually take 60 s. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  GeminiRateLimiter,
  DailyQuotaExhaustedError,
  RequestExceedsTpmError,
  computeTpmWait,
  nextPacificMidnight,
  resolveLimits,
} from './rate-limit.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { AnalysisAbortedError } from './ollama.js';

describe('GeminiRateLimiter', () => {
  let limiter: GeminiRateLimiter;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-16T12:00:00.000Z'));
    limiter = new GeminiRateLimiter();
    /* Pin a deterministic seed for jitter. */
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.GEMINI_RPM_GEMINI_3_1_FLASH_LITE;
    delete process.env.GEMINI_TPM_GEMINI_3_1_FLASH_LITE;
    delete process.env.GEMINI_RPD_GEMINI_3_1_FLASH_LITE;
    delete process.env.GEMINI_TPM_GEMMA_4_31B_IT;
  });

  it('acquires up to the model RPM without waiting, then blocks until the window slides', async () => {
    /* Flash Lite: 15 RPM. 15 immediate acquires should resolve in the
       same tick; the 16th must wait until the first rolls off. */
    for (let i = 0; i < 15; i += 1) {
      await limiter.acquire('gemini-3.1-flash-lite', 1_000);
    }
    /* Sanity: this returns without advancing the clock if it would not
       wait. We race it against a no-op timer to detect blocking. */
    const onWait = vi.fn();
    const pending = limiter.acquire('gemini-3.1-flash-lite', 1_000, { onWait });
    /* Advance only a sliver — the acquire must still be blocked. */
    await vi.advanceTimersByTimeAsync(10);
    let settled = false;
    pending.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    /* The acquire fired onWait with reason='rpm' and a wait near 60 s. */
    expect(onWait).toHaveBeenCalled();
    const [waitMs, reason] = onWait.mock.calls[0];
    expect(reason).toBe('rpm');
    expect(waitMs).toBeGreaterThanOrEqual(60_000);
    /* Advance the clock past the window. */
    await vi.advanceTimersByTimeAsync(waitMs + 1);
    await pending;
  });

  it('blocks on TPM when input tokens would push the 60-s sum past the cap', async () => {
    /* Flash Lite: 250K TPM. 2 acquires of 120K fit (240K); a third of
       30K does not (270K > 250K) and must wait for an entry to roll
       off. */
    await limiter.acquire('gemini-3.1-flash-lite', 120_000);
    await limiter.acquire('gemini-3.1-flash-lite', 120_000);

    const onWait = vi.fn();
    const pending = limiter.acquire('gemini-3.1-flash-lite', 30_000, { onWait });
    await vi.advanceTimersByTimeAsync(10);
    expect(onWait).toHaveBeenCalled();
    expect(onWait.mock.calls[0][1]).toBe('tpm');
    /* Drain the window. */
    await vi.advanceTimersByTimeAsync(60_500);
    await pending;
  });

  it('applies the baked-in limits for gemini-3.5-flash (250K TPM, not the 100K fallback)', async () => {
    /* Registered in BUILTIN_LIMITS as 5 RPM / 250K TPM / 20 RPD. A single
       120K-token acquire fits the baked 250K cap without waiting; under the
       unknown-model fallback (100K TPM) that same call would block — so a
       non-blocking acquire proves the entry is wired up, not falling back. */
    const onWait = vi.fn();
    await limiter.acquire('gemini-3.5-flash', 120_000, { onWait });
    expect(onWait).not.toHaveBeenCalled();
  });

  it('applies the baked-in limits for gemini-3.5-flash-lite (15 RPM / 250K TPM, not the 5 RPM / 100K fallback)', async () => {
    /* Registered in BUILTIN_LIMITS as 15 RPM / 250K TPM / 500 RPD. Six
       immediate 1K acquires prove RPM > 5 (the unknown-model fallback would
       block the 6th); a single 120K acquire proves TPM = 250K (the 100K
       fallback would block it). Together they prove the entry is wired up,
       not falling back — without it a book-length run would hit the 50 RPD
       fallback cap and stall mid-analysis. */
    const onWait = vi.fn();
    for (let i = 0; i < 6; i += 1) {
      await limiter.acquire('gemini-3.5-flash-lite', 1_000, { onWait });
    }
    await limiter.acquire('gemini-3.5-flash-lite', 120_000, { onWait });
    expect(onWait).not.toHaveBeenCalled();
  });

  it('applies the baked-in limits for gemini-3.6-flash (250K TPM, not the 100K fallback)', async () => {
    /* Registered in BUILTIN_LIMITS as 5 RPM / 250K TPM / 20 RPD (same tier as
       3.5 Flash). A single 120K-token acquire fits the baked 250K cap without
       waiting; under the unknown-model fallback (100K TPM) it would block. */
    const onWait = vi.fn();
    await limiter.acquire('gemini-3.6-flash', 120_000, { onWait });
    expect(onWait).not.toHaveBeenCalled();
  });

  it('reconciles an over-estimated entry via recordActualTokens', async () => {
    /* Reserve 50K; reconcile down to 10K — a follow-up 200K request
       must now fit (10K + 200K = 210K, under 250K). */
    await limiter.acquire('gemini-3.1-flash-lite', 50_000);
    limiter.recordActualTokens('gemini-3.1-flash-lite', 10_000);
    /* This must not block. */
    const onWait = vi.fn();
    await limiter.acquire('gemini-3.1-flash-lite', 200_000, { onWait });
    expect(onWait).not.toHaveBeenCalled();
  });

  it('throws DailyQuotaExhaustedError once RPD is reached, no retry', async () => {
    /* Use the unknown-model fallback: 5 RPM / 100K TPM / 50 RPD. Set
       RPM high enough that RPM doesn't bite. */
    process.env.GEMINI_RPM_FAKE_MODEL = '500';
    process.env.GEMINI_TPM_FAKE_MODEL = '10000000';
    process.env.GEMINI_RPD_FAKE_MODEL = '3';
    for (let i = 0; i < 3; i += 1) {
      await limiter.acquire('fake-model', 1_000);
    }
    await expect(limiter.acquire('fake-model', 1_000)).rejects.toBeInstanceOf(
      DailyQuotaExhaustedError,
    );
    /* Reset boundary is next Pacific midnight (PDT in May: 07:00Z). */
    try {
      await limiter.acquire('fake-model', 1_000);
    } catch (err) {
      if (err instanceof DailyQuotaExhaustedError) {
        expect(err.resetAt.toISOString()).toBe('2026-05-17T07:00:00.000Z');
        expect(err.model).toBe('fake-model');
      } else {
        throw err;
      }
    }
    delete process.env.GEMINI_RPM_FAKE_MODEL;
    delete process.env.GEMINI_TPM_FAKE_MODEL;
    delete process.env.GEMINI_RPD_FAKE_MODEL;
  });

  it('names the endpoint, not Gemini, for an OpenAI-compatible model hitting its own saved RPD or TPM cap (#3084 — this limiter now gates endpoint traffic too, in openai-transport.ts)', async () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'openai:lab::m': { rpd: 1 } } });
    await limiter.acquire('openai:lab::m', 1_000);
    const rpdErr = await limiter.acquire('openai:lab::m', 1_000).catch((e) => e);
    expect(rpdErr).toBeInstanceOf(DailyQuotaExhaustedError);
    expect((rpdErr as Error).message).not.toContain('Gemini');
    expect((rpdErr as Error).message).toContain('Endpoint model openai:lab::m');

    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'openai:lab::m2': { tpm: 500 } } });
    const tpmErr = await limiter.acquire('openai:lab::m2', 1_000).catch((e) => e);
    expect(tpmErr).toBeInstanceOf(RequestExceedsTpmError);
    expect((tpmErr as Error).message).not.toContain('Gemini');
    expect((tpmErr as Error).message).toContain("endpoint's saved max input tokens per request");
  });

  it('recordRejection(model, ms) blocks the next acquire for at least that long', async () => {
    /* Even with room to spare on RPM/TPM, recordRejection enforces a
       hard floor — emulates Google's `retry-delay: Ns`. */
    process.env.GEMINI_RPM_GEMINI_3_1_FLASH_LITE = '20';
    process.env.GEMINI_TPM_GEMINI_3_1_FLASH_LITE = '10000000';
    limiter.recordRejection('gemini-3.1-flash-lite', 5_000);

    const onWait = vi.fn();
    const pending = limiter.acquire('gemini-3.1-flash-lite', 1_000, { onWait });
    await vi.advanceTimersByTimeAsync(10);
    expect(onWait).toHaveBeenCalled();
    const [waitMs, reason] = onWait.mock.calls[0];
    expect(reason).toBe('retry-after');
    expect(waitMs).toBeGreaterThanOrEqual(5_000);
    await vi.advanceTimersByTimeAsync(waitMs + 1);
    await pending;
  });

  describe('nextPacificMidnight', () => {
    it.each([
      ['PST, between UTC and Pacific midnight', '2026-12-12T20:00:00.000Z', '2026-12-13T08:00:00.000Z'],
      ['PST, just after UTC midnight', '2026-12-13T01:00:00.000Z', '2026-12-13T08:00:00.000Z'],
      ['PST, exactly at the reset', '2026-12-13T08:00:00.000Z', '2026-12-14T08:00:00.000Z'],
      ['PDT, between UTC and Pacific midnight', '2026-06-12T20:00:00.000Z', '2026-06-13T07:00:00.000Z'],
      ['PDT, just after UTC midnight', '2026-06-13T01:00:00.000Z', '2026-06-13T07:00:00.000Z'],
      ['spring-forward day (23 h long)', '2026-03-08T12:00:00.000Z', '2026-03-09T07:00:00.000Z'],
      ['fall-back day (25 h long)', '2026-11-01T12:00:00.000Z', '2026-11-02T08:00:00.000Z'],
    ])('%s', (_label, now, reset) => {
      expect(nextPacificMidnight(new Date(now).getTime()).toISOString()).toBe(reset);
    });
  });

  it('keeps the UTC day for an OpenAI-compatible endpoint RPD cap (OpenRouter resets at UTC midnight, not Pacific)', async () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'openai:openrouter::x:free': { rpd: 1 } } });
    vi.setSystemTime(new Date('2026-12-12T23:00:00.000Z'));
    await limiter.acquire('openai:openrouter::x:free', 1_000);
    const err = await limiter.acquire('openai:openrouter::x:free', 1_000).catch((e) => e);
    expect(err).toBeInstanceOf(DailyQuotaExhaustedError);
    expect((err as DailyQuotaExhaustedError).resetAt.toISOString()).toBe('2026-12-13T00:00:00.000Z');
    /* 01:00Z: the UTC day flipped, the Pacific day has not. */
    vi.setSystemTime(new Date('2026-12-13T01:00:00.000Z'));
    await expect(limiter.acquire('openai:openrouter::x:free', 1_000)).resolves.toBeUndefined();
  });

  it('resets the local RPD count at Pacific midnight, not UTC midnight', async () => {
    process.env.GEMINI_RPM_FAKE_MODEL = '500';
    process.env.GEMINI_TPM_FAKE_MODEL = '10000000';
    process.env.GEMINI_RPD_FAKE_MODEL = '1';
    try {
      vi.setSystemTime(new Date('2026-12-12T20:00:00.000Z'));
      await limiter.acquire('fake-model', 1_000);
      /* 01:00Z next day: UTC day flipped, Pacific day has not. */
      vi.setSystemTime(new Date('2026-12-13T01:00:00.000Z'));
      await expect(limiter.acquire('fake-model', 1_000)).rejects.toBeInstanceOf(DailyQuotaExhaustedError);
      vi.setSystemTime(new Date('2026-12-13T08:00:00.000Z'));
      await expect(limiter.acquire('fake-model', 1_000)).resolves.toBeUndefined();
    } finally {
      delete process.env.GEMINI_RPM_FAKE_MODEL;
      delete process.env.GEMINI_TPM_FAKE_MODEL;
      delete process.env.GEMINI_RPD_FAKE_MODEL;
    }
  });

  describe('recordDailyExhaustion (#5530)', () => {
    const MODEL = 'gemini-3.1-flash-lite';
    const RESET = new Date('2026-05-17T00:00:00.000Z');

    beforeEach(() => {
      process.env.GEMINI_RPM_GEMINI_3_1_FLASH_LITE = '1000';
      process.env.GEMINI_TPM_GEMINI_3_1_FLASH_LITE = '100000000';
    });

    it('(i) a fresh acquire rejects at once with the recorded reset time and never waits', async () => {
      limiter.recordDailyExhaustion(MODEL, RESET);
      const onWait = vi.fn();
      const err = await limiter.acquire(MODEL, 1_000, { onWait }).catch((e) => e);
      expect(err).toBeInstanceOf(DailyQuotaExhaustedError);
      expect((err as DailyQuotaExhaustedError).resetAt.toISOString()).toBe('2026-05-17T00:00:00.000Z');
      expect((err as DailyQuotaExhaustedError).model).toBe(MODEL);
      expect(onWait).not.toHaveBeenCalled();
    });

    it('(ii) a caller already waiting rejects within about a minute, not at midnight', async () => {
      process.env.GEMINI_RPM_GEMINI_3_1_FLASH_LITE = '1';
      await limiter.acquire(MODEL, 1_000);
      const pending = limiter.acquire(MODEL, 1_000);
      const outcome = pending.then(
        () => 'resolved',
        (e) => e,
      );
      await vi.advanceTimersByTimeAsync(10);
      limiter.recordDailyExhaustion(MODEL, RESET);
      await vi.advanceTimersByTimeAsync(61_000);
      const err = await outcome;
      expect(err).toBeInstanceOf(DailyQuotaExhaustedError);
      expect(Date.now() - new Date('2026-05-16T12:00:00.000Z').getTime()).toBeLessThan(120_000);
    });

    it('(iii) acquire resolves again once resetAt has passed', async () => {
      limiter.recordDailyExhaustion(MODEL, RESET);
      await expect(limiter.acquire(MODEL, 1_000)).rejects.toBeInstanceOf(DailyQuotaExhaustedError);
      /* Exactly at resetAt the marker is spent (strict `>`), so the boundary
         instant already resolves. */
      vi.setSystemTime(RESET);
      await expect(limiter.acquire(MODEL, 1_000)).resolves.toBeUndefined();
    });

    it('(iv) leaves per-minute behaviour alone: recordRejection alone still waits with retry-after', async () => {
      limiter.recordRejection(MODEL, 5_000);
      const onWait = vi.fn();
      const pending = limiter.acquire(MODEL, 1_000, { onWait });
      await vi.advanceTimersByTimeAsync(10);
      expect(onWait.mock.calls[0][1]).toBe('retry-after');
      await vi.advanceTimersByTimeAsync(6_000);
      await pending;
    });

    it('(iv-b) a daily exhaustion beats a per-minute block: rejects without waiting', async () => {
      limiter.recordRejection(MODEL, 30_000);
      limiter.recordDailyExhaustion(MODEL, RESET);
      const onWait = vi.fn();
      const err = await limiter.acquire(MODEL, 1_000, { onWait }).catch((e) => e);
      expect(err).toBeInstanceOf(DailyQuotaExhaustedError);
      expect(onWait).not.toHaveBeenCalled();
    });

    it('(v) one model exhausted does not affect another', async () => {
      limiter.recordDailyExhaustion(MODEL, RESET);
      await expect(limiter.acquire(MODEL, 1_000)).rejects.toBeInstanceOf(DailyQuotaExhaustedError);
      await expect(limiter.acquire('gemma-4-31b-it', 1_000)).resolves.toBeUndefined();
    });
  });

  it('cancels in-flight acquires when the AbortSignal fires', async () => {
    /* Sink Flash Lite, then abort while waiting. */
    process.env.GEMINI_RPM_GEMINI_3_1_FLASH_LITE = '1';
    await limiter.acquire('gemini-3.1-flash-lite', 1_000);

    const ac = new AbortController();
    const pending = limiter.acquire('gemini-3.1-flash-lite', 1_000, { signal: ac.signal });
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(AnalysisAbortedError);
  });

  it('honors GEMINI_RPM_/TPM_/RPD_ env overrides', async () => {
    process.env.GEMINI_RPM_GEMINI_3_1_FLASH_LITE = '2';
    process.env.GEMINI_TPM_GEMINI_3_1_FLASH_LITE = '10000';
    process.env.GEMINI_RPD_GEMINI_3_1_FLASH_LITE = '5';
    /* Two immediate acquires of 4K (fits both RPM=2 and TPM=10K). */
    await limiter.acquire('gemini-3.1-flash-lite', 4_000);
    await limiter.acquire('gemini-3.1-flash-lite', 4_000);
    /* The third would breach both RPM and TPM — must block. */
    const onWait = vi.fn();
    const pending = limiter.acquire('gemini-3.1-flash-lite', 4_000, { onWait });
    await vi.advanceTimersByTimeAsync(10);
    expect(onWait).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_500);
    await pending;
  });

  it('falls back to conservative limits (5 RPM / 100K TPM / 50 RPD) for unknown model ids', async () => {
    /* Fire 5 acquires, then a 6th — should block on RPM. */
    for (let i = 0; i < 5; i += 1) {
      await limiter.acquire('totally-made-up-model', 1_000);
    }
    const onWait = vi.fn();
    const pending = limiter.acquire('totally-made-up-model', 1_000, { onWait });
    await vi.advanceTimersByTimeAsync(10);
    expect(onWait).toHaveBeenCalled();
    expect(onWait.mock.calls[0][1]).toBe('rpm');
    await vi.advanceTimersByTimeAsync(61_000);
    await pending;
  });

  it('paces a second Gemma request against the finite 16000 TPM', async () => {
    /* Real timers for this one: the assertion only needs onWait to have
       fired (it fires synchronously before the internal sleep()), but the
       Promise.race needs its setTimeout to actually elapse, which fake
       timers (active via the outer beforeEach) never do without an
       explicit advance. afterEach() unconditionally calls
       vi.useRealTimers(), so this doesn't leak into sibling tests. */
    vi.useRealTimers();
    const limiter = new GeminiRateLimiter();
    const waits: number[] = [];
    await limiter.acquire('gemma-4-31b-it', 12000, { onWait: (ms) => waits.push(ms) });
    // second 12k request cannot fit alongside the first in a 16k window → must wait
    const p = limiter.acquire('gemma-4-31b-it', 12000, { onWait: (ms) => waits.push(ms) });
    await Promise.race([p, new Promise((r) => setTimeout(r, 20))]);
    expect(waits.some((w) => w > 0)).toBe(true);
  });

  it('applies the corrected Gemma RPM of 30 (not the old 15)', async () => {
    /* Gemma free tier is 30 RPM / 16000 TPM / 14400 RPD (AI Studio 2026). 16
       tiny acquires (900 tok each = 14.4k, under the 16k TPM window) must all
       clear without an RPM wait — the pre-correction 15 RPM cap would have
       blocked the 16th. Locks the 15→30 correction in BUILTIN_LIMITS. */
    const onWait = vi.fn();
    for (let i = 0; i < 16; i += 1) {
      await limiter.acquire('gemma-4-31b-it', 900, { onWait });
    }
    expect(onWait).not.toHaveBeenCalled();
  });

  it('treats env TPM 0 as unlimited even though the builtin is finite', () => {
    process.env.GEMINI_TPM_GEMMA_4_31B_IT = '0';
    const limiter = new GeminiRateLimiter();
    // 40k-token request must acquire immediately (unlimited), no throw
    return expect(limiter.acquire('gemma-4-31b-it', 40000)).resolves.toBeUndefined();
  });

  it('fails fast when a single request exceeds a finite TPM (never spins)', async () => {
    const limiter = new GeminiRateLimiter();
    const start = Date.now();
    await expect(limiter.acquire('gemma-4-31b-it', 25000)).rejects.toMatchObject({
      code: 'REQUEST_EXCEEDS_TPM',
    });
    expect(Date.now() - start).toBeLessThan(1000); // did NOT wait 60s
  });
});

describe('analyzerRateLimitsByModel (#3084 — replaces the rate.*.gemma* knobs)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-16T12:00:00.000Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    _resetUserSettingsCache();
    delete process.env.GEMINI_RPM_GEMMA_4_31B_IT;
    delete process.env.GEMINI_TPM_GEMMA_4_31B_IT;
    delete process.env.GEMINI_RPM_OPENAI_LAB_QWEN3_30B;
  });

  it('resolveLimits reads a saved Gemini rpm from the user-settings map', () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'gemma-4-31b-it': { rpm: 2 } } });
    expect(resolveLimits('gemma-4-31b-it')).toEqual({ rpm: 2, tpm: 16_000, rpd: 14_400 });
  });

  it('the limiter enforces the saved rpm: the third acquire in a minute waits on rpm', async () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'gemma-4-31b-it': { rpm: 2 } } });
    const limiter = new GeminiRateLimiter();
    const onWait = vi.fn();
    await limiter.acquire('gemma-4-31b-it', 900, { onWait });
    await limiter.acquire('gemma-4-31b-it', 900, { onWait });
    const pending = limiter.acquire('gemma-4-31b-it', 900, { onWait });
    await vi.advanceTimersByTimeAsync(10);
    expect(onWait).toHaveBeenCalledTimes(1);
    expect(onWait.mock.calls[0][1]).toBe('rpm');
    await vi.advanceTimersByTimeAsync((onWait.mock.calls[0][0] as number) + 1);
    await pending;
  });

  it('env still beats the saved map', () => {
    process.env.GEMINI_RPM_GEMMA_4_31B_IT = '30';
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'gemma-4-31b-it': { rpm: 2 } } });
    expect(resolveLimits('gemma-4-31b-it').rpm).toBe(30);
  });

  it('a saved tpm of 0 means unlimited', async () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'gemma-4-31b-it': { tpm: 0 } } });
    expect(resolveLimits('gemma-4-31b-it').tpm).toBe(Infinity);
    await expect(new GeminiRateLimiter().acquire('gemma-4-31b-it', 50_000)).resolves.toBeUndefined();
  });

  it('endpoint ids are unlimited until a field is saved, then honour exactly that field', () => {
    const id = 'openai:lab::qwen3-30b';
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: {} });
    expect(resolveLimits(id)).toEqual({ rpm: Infinity, tpm: Infinity, rpd: Infinity });
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { [id]: { rpm: 4 } } });
    expect(resolveLimits(id)).toEqual({ rpm: 4, tpm: Infinity, rpd: Infinity });
  });

  it('the limiter enforces a saved endpoint rpm (the map is read ahead of the unlimited early return)', async () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { 'openai:lab::qwen3-30b': { rpm: 1 } } });
    const limiter = new GeminiRateLimiter();
    const onWait = vi.fn();
    await limiter.acquire('openai:lab::qwen3-30b', 10, { onWait });
    const pending = limiter.acquire('openai:lab::qwen3-30b', 10, { onWait });
    await vi.advanceTimersByTimeAsync(10);
    expect(onWait.mock.calls[0]?.[1]).toBe('rpm');
    await vi.advanceTimersByTimeAsync((onWait.mock.calls[0][0] as number) + 1);
    await pending;
  });

  /* Infinity tolerance, the analyzerRateLimiter alias and "GEMINI_* env cannot throttle
     an endpoint" are pinned by 3b's rate-limit.endpoint.test.ts and stay green here. */
});

describe('computeTpmWait', () => {
  const state = (entries: Array<{ ts: number; tokens: number }>) => ({
    rpmWindow: [],
    tpmWindow: entries.map((e) => ({ ...e, pending: false })),
    rpdCount: 0,
    rpdDayKey: '2026-05-16',
    blockUntil: 0,
    dailyExhaustedUntil: 0,
  });

  it('returns the wait until the oldest entry frees enough headroom', () => {
    /* cap 250K, needed 30K, window 240K (two 120K entries). surplus = 20K,
       freed by the first (oldest) entry, which expires 60 s after its ts. */
    const now = 1_000_000;
    const wait = computeTpmWait(
      state([
        { ts: now - 40_000, tokens: 120_000 },
        { ts: now - 20_000, tokens: 120_000 },
      ]),
      now,
      30_000,
      250_000,
    );
    // oldest entry expires at (now - 40_000) + 60_000 = now + 20_000.
    expect(wait).toBe(20_000);
  });

  it('returns 0 when the request already fits (no surplus)', () => {
    const now = 1_000_000;
    expect(computeTpmWait(state([{ ts: now, tokens: 10_000 }]), now, 30_000, 250_000)).toBe(0);
  });

  it('throws the invariant tripwire if reached with needed > cap (guard bypassed)', () => {
    /* acquire's RC5 guard makes this unreachable in production; assert the
       tripwire fires so a future caller that bypasses it fails loudly
       instead of silently soft-capping. */
    const now = 1_000_000;
    expect(() =>
      computeTpmWait(state([{ ts: now, tokens: 10_000 }]), now, 300_000, 250_000),
    ).toThrow(/invariant violated/);
  });
});
