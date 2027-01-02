/* GeminiAnalyzer streaming behaviour. Mocks @google/genai's
   generateContentStream and asserts:
     - chunks accumulate into the assembled buffer
     - onChunk fires per chunk with monotonic receivedBytes
     - sinceLastChunkMs is set on every chunk
     - the schema-validated stage 1 result is returned at the end
   Pairs with the analysis route's heartbeat / silence-watchdog wiring. */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { geminiRateLimiter } from './rate-limit.js';
import { GeminiContentBlockedError } from './errors.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HANDOFF_ROOT = resolve(__dirname, '..', '..', 'handoff');

/* Build a stage-1-shaped JSON payload, sliced into chunks the same way a
   real model would stream tokens — partial JSON inside any one chunk is
   fine because we only validate the assembled buffer at the end. */
const STAGE1_RESPONSE = JSON.stringify({
  characters: [
    {
      id: 'narrator',
      name: 'Narrator',
      role: 'narrator',
      color: 'narrator',
      evidence: [{ quote: 'aaa' }, { quote: 'bbbb' }, { quote: 'ccccc' }],
    },
    {
      id: 'wren',
      name: 'Wren',
      role: 'protagonist',
      color: 'orange',
      evidence: [{ quote: 'ddd' }, { quote: 'eeee' }, { quote: 'fffff' }],
    },
    {
      id: 'marlow',
      name: 'Marlow',
      role: 'sidekick',
      color: 'magenta',
      evidence: [{ quote: 'ggg' }, { quote: 'hhhh' }, { quote: 'iiiii' }],
    },
  ],
  chapters: [{ id: 1, title: 'One' }],
});

function chunksOf(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const generateContentStream = vi.fn();
const listModels = vi.fn();

vi.mock('@google/genai', () => {
  return {
    GoogleGenAI: class {
      models = { generateContentStream, list: listModels };
    },
  };
});

beforeEach(async () => {
  generateContentStream.mockReset();
  listModels.mockReset();
  listModels.mockRejectedValue(new Error('models.list is unavailable in tests'));
  const { _resetGeminiCatalogForTest } = await import('./catalog/gemini-catalog.js');
  _resetGeminiCatalogForTest();
  /* The limiter is a module singleton; reset between tests so RPM/TPM
     bookkeeping from a prior test doesn't bleed across. */
  geminiRateLimiter._reset();
  /* writeInbox writes a real file under server/handoff/inbox/. Ensure the
     directory exists so the test doesn't trip over a missing parent. */
  await mkdir(resolve(HANDOFF_ROOT, 'inbox'), { recursive: true });
  await mkdir(resolve(HANDOFF_ROOT, 'outbox'), { recursive: true });
});

async function* asyncFromArray<T>(items: T[], delayMs = 0): AsyncGenerator<T> {
  for (const item of items) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    yield item;
  }
}

describe('GeminiAnalyzer.runStage1 — streaming chunk feedback', () => {
  it('fires onChunk per stream chunk with monotonic receivedBytes and assembles the full response', async () => {
    const slices = chunksOf(STAGE1_RESPONSE, 64);
    expect(slices.length).toBeGreaterThan(2); // ensure we exercise multi-chunk
    generateContentStream.mockResolvedValue(asyncFromArray(slices.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const onChunk = vi.fn();
    const result = await analyzer.runStage1('m_test', '# stage 1 prompt', { onChunk });

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(onChunk).toHaveBeenCalledTimes(slices.length);

    const calls = onChunk.mock.calls.map((args) => args[0]);
    /* receivedBytes must be monotonically non-decreasing and end at the
       full assembled length. */
    const lengths = calls.map((c) => c.receivedBytes);
    for (let i = 1; i < lengths.length; i += 1) {
      expect(lengths[i]).toBeGreaterThanOrEqual(lengths[i - 1]);
    }
    expect(lengths[lengths.length - 1]).toBe(STAGE1_RESPONSE.length);
    /* sinceLastChunkMs is set on every call (≥0). */
    for (const c of calls) {
      expect(c.sinceLastChunkMs).toBeGreaterThanOrEqual(0);
      expect(typeof c.elapsedMs).toBe('number');
    }
    /* receivedText on the last call equals the assembled buffer. */
    expect(calls[calls.length - 1].receivedText).toBe(STAGE1_RESPONSE);

    /* And the analyzer returned the parsed payload. */
    expect(result.characters).toHaveLength(3);
    expect(result.characters.map((c) => c.id)).toEqual(['narrator', 'wren', 'marlow']);
  });

  it('skips empty chunks (text undefined) without firing onChunk', async () => {
    const slices = chunksOf(STAGE1_RESPONSE, 128);
    /* Interleave a couple of empty chunks. */
    const withGaps = [
      { text: slices[0] },
      { text: undefined },
      ...slices.slice(1).map((text) => ({ text })),
    ];
    generateContentStream.mockResolvedValue(asyncFromArray(withGaps));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const onChunk = vi.fn();
    await analyzer.runStage1('m_skip_empty', '# prompt', { onChunk });

    /* Empty chunk does not produce an onChunk call. */
    expect(onChunk).toHaveBeenCalledTimes(slices.length);
  });

  it('throws a clear error when the stream emits zero text chunks', async () => {
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: undefined }, { text: '' }]));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    await expect(analyzer.runStage1('m_empty', '# prompt', {})).rejects.toThrow(/empty response/);
  });

  it('names the finish reason (RECITATION) when a content filter blocks the chapter', async () => {
    /* A recitation/safety block returns a candidate carrying the stop reason
       but zero text — gemini-* models trip RECITATION on copyrighted source.
       Surface the reason instead of an opaque "empty response" so the operator
       knows to switch GEMINI_MODEL (gemma-*) or switch to Local Ollama in Model Manager. */
    generateContentStream.mockResolvedValue(
      asyncFromArray([{ text: '', candidates: [{ finishReason: 'RECITATION' }] }]),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-3.1-flash-lite' });

    /* Single call — the mocked async generator is single-use, so capture the
       rejection once and assert both substrings against it. */
    const err = await analyzer.runStage1('m_recitation', '# prompt', {}).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/empty response/); // back-compat with the generic branch
    expect(err?.message).toMatch(/RECITATION/); // the actionable reason
    /* Typed sentinel — the run-level consumers (analysis + script-review) key
       off the type to fast-fail the whole run instead of grinding chapter by
       chapter, and the taxonomy matches it by name. Survives message rewording. */
    expect(err).toBeInstanceOf(GeminiContentBlockedError);
    expect((err as GeminiContentBlockedError).name).toBe('GeminiContentBlockedError');
    expect((err as GeminiContentBlockedError).model).toBe('gemini-3.1-flash-lite');
    expect((err as GeminiContentBlockedError).reason).toBe('RECITATION');
  });

  it('surfaces a prompt-level blockReason (SAFETY) on an empty response', async () => {
    generateContentStream.mockResolvedValue(
      asyncFromArray([{ text: '', promptFeedback: { blockReason: 'SAFETY' } }]),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-3.1-flash-lite' });

    await expect(analyzer.runStage1('m_blocked', '# prompt', {})).rejects.toThrow(/SAFETY/);
  });

  it('treats an EMPTY response with finishReason MAX_TOKENS as truncation (splittable), not a content block', async () => {
    /* Regression: gemma-4-31b-it (and any small-output-cap Gemini model) can hit
       its output cap on a dense chunk before emitting ANY decodable text — the
       stream ends empty with finishReason MAX_TOKENS. That is a SIZE problem, not
       a content filter: it must surface as AnalyzerTruncatedError so the stage-2
       chunker adaptively re-splits and recovers, NOT as the whole-book-fatal
       GeminiContentBlockedError (which historically killed the entire run). */
    generateContentStream.mockResolvedValue(
      asyncFromArray([{ text: '', candidates: [{ finishReason: 'MAX_TOKENS' }] }]),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const { AnalyzerTruncatedError } = await import('./errors.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });

    const err = await analyzer.runStage1('m_maxtokens_empty', '# prompt', {}).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(AnalyzerTruncatedError);
    expect(err).not.toBeInstanceOf(GeminiContentBlockedError);
    expect((err as InstanceType<typeof AnalyzerTruncatedError>).reason).toBe('MAX_TOKENS');
    expect((err as InstanceType<typeof AnalyzerTruncatedError>).engine).toBe('gemini');
  });
});

describe('GeminiAnalyzer.runStage1Chapter — Phase 0a per-chapter cast detection', () => {
  /* Per-chapter cast output is a strict subset of stage 1: { characters }
     only. Schema rejects an extra `chapters` field, which is the load-bearing
     test that we can't accidentally call the whole-book schema by mistake. */
  const PER_CHAPTER_RESPONSE = JSON.stringify({
    characters: [
      {
        id: 'narrator',
        name: 'Narrator',
        role: 'narrator',
        color: 'narrator',
        evidence: [{ quote: 'a' }, { quote: 'bb' }],
      },
      {
        id: 'wren',
        name: 'Wren',
        role: 'protagonist',
        color: 'orange',
        evidence: [{ quote: 'cc' }, { quote: 'dddd' }],
      },
    ],
  });

  it('reuses the same streaming path as runStage1 and returns parsed per-chapter output', async () => {
    const slices = chunksOf(PER_CHAPTER_RESPONSE, 32);
    generateContentStream.mockResolvedValue(asyncFromArray(slices.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const onChunk = vi.fn();
    const result = await analyzer.runStage1Chapter('m_test', 7, '# stage 1 chapter prompt', {
      onChunk,
    });

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(onChunk).toHaveBeenCalledTimes(slices.length);

    expect(result.characters).toHaveLength(2);
    expect(result.characters.map((c) => c.id)).toEqual(['narrator', 'wren']);
    /* No chapters[] field on the per-chapter shape — the parser is the
       source of truth for the chapter list. */
    expect((result as unknown as { chapters?: unknown }).chapters).toBeUndefined();
  });

  /* fs-2 — a non-English book injects a language preamble into the system
     instruction so attribution respects the script's conventions. */
  it("prepends a Russian preamble to the system instruction when call.language is 'ru'", async () => {
    generateContentStream.mockResolvedValue(
      asyncFromArray(chunksOf(PER_CHAPTER_RESPONSE, 64).map((text) => ({ text }))),
    );
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
    await analyzer.runStage1Chapter('m_test', 7, '# prompt', { language: 'ru' });
    const sys = generateContentStream.mock.calls[0][0].config.systemInstruction as string;
    expect(sys).toMatch(/manuscript text is in Russian/i);
    expect(sys).toMatch(/VERBATIM/);
  });

  it("omits the language preamble for an English book (call.language 'en' or absent)", async () => {
    for (const language of ['en', undefined]) {
      generateContentStream.mockReset();
      generateContentStream.mockResolvedValue(
        asyncFromArray(chunksOf(PER_CHAPTER_RESPONSE, 64).map((text) => ({ text }))),
      );
      const { GeminiAnalyzer } = await import('./gemini.js');
      const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
      await analyzer.runStage1Chapter('m_test', 7, '# prompt', { language });
      const sys = generateContentStream.mock.calls[0][0].config.systemInstruction as string;
      expect(sys).not.toMatch(/manuscript text is in/i);
    }
  });
});

describe('fs-2 — languagePreamble + estimateInputTokens', () => {
  it('languagePreamble: Russian for ru, empty for en/absent', async () => {
    const { languagePreamble } = await import('./gemini.js');
    expect(languagePreamble('ru')).toMatch(/Russian/);
    expect(languagePreamble('ru')).toMatch(/«…»|em-dash/);
    expect(languagePreamble('ru-RU')).toMatch(/Russian/);
    expect(languagePreamble('en')).toBe('');
    expect(languagePreamble(undefined)).toBe('');
    expect(languagePreamble('')).toBe('');
  });

  describe('languagePreamble — Russian dash-dialogue tag guard', () => {
    it('tells the model that dashed narrative tags are narrator, for ru', async () => {
      const { languagePreamble } = await import('./gemini.js');
      const p = languagePreamble('ru');
      expect(p).toMatch(/тег|narrative tag|сказал/i);
      expect(p).toMatch(/narrator/);
    });
    it('adds nothing for English', async () => {
      const { languagePreamble } = await import('./gemini.js');
      expect(languagePreamble('en')).toBe('');
      expect(languagePreamble(undefined)).toBe('');
    });
  });

  describe('languagePreamble — Russian cast-field guards (tone + localization)', () => {
    it('tells the model to always provide tone, for ru', async () => {
      const { languagePreamble } = await import('./gemini.js');
      const p = languagePreamble('ru');
      /* gemma4-e4b skips the optional numeric tone 100% of the time on
         Russian unless explicitly told not to (measured). */
      expect(p).toMatch(/tone/i);
      expect(p).toMatch(/warmth|always/i);
    });
    it('tells the model to write role/description/attributes in Russian, incl. the narrator', async () => {
      const { languagePreamble } = await import('./gemini.js');
      const p = languagePreamble('ru');
      expect(p).toMatch(/role/i);
      expect(p).toMatch(/description/i);
      expect(p).toMatch(/attributes/i);
      expect(p).toMatch(/narrator/i);
    });
    it('adds none of the cast-field guards for English', async () => {
      const { languagePreamble } = await import('./gemini.js');
      expect(languagePreamble('en')).toBe('');
    });
  });

  it('buildSystemInstruction appends the preamble only for non-English', async () => {
    const { buildSystemInstruction } = await import('./gemini.js');
    expect(buildSystemInstruction('SKILL', 'ru')).toMatch(/manuscript text is in Russian/i);
    expect(buildSystemInstruction('SKILL', 'en')).not.toMatch(/manuscript text is in/i);
    expect(buildSystemInstruction('SKILL')).not.toMatch(/manuscript text is in/i);
  });

  it('buildSystemInstruction keeps the automated-worker framing and drops the retired cowork guard', async () => {
    const { buildSystemInstruction } = await import('./gemini.js');
    const sys = buildSystemInstruction('SKILL');
    // Automated-worker framing stays — the model must not behave like a human reviewer.
    expect(sys).toMatch(/automated worker/i);
    // The manual file-drop cowork loop is retired (71b35a8); the guard clause that
    // told the model to ignore "opening Claude windows or writing files" is gone so
    // an edit can't silently reintroduce the cowork framing.
    expect(sys).not.toMatch(/opening Claude windows|writing files/i);
  });

  describe('fs-57 — Stage-3 reinforcement clause (instruct_annotation + non-English)', () => {
    it('adds the vocalization-language clause for instruct_annotation + non-English language', async () => {
      const { buildSystemInstruction } = await import('./gemini.js');
      const sys = buildSystemInstruction('SKILL', 'ru', 'instruct_annotation');
      expect(sys).toMatch(/vocalization/i);
      expect(sys).toMatch(/manuscript.*language|native orthography/i);
      expect(sys).toMatch(/instruct.*English/i);
    });

    it('adds the clause for instruct_annotation + Spanish', async () => {
      const { buildSystemInstruction } = await import('./gemini.js');
      const sys = buildSystemInstruction('SKILL', 'es', 'instruct_annotation');
      expect(sys).toMatch(/vocalization/i);
      expect(sys).toMatch(/instruct.*English/i);
    });

    it('English (en) is byte-identical to today — no Stage-3 clause', async () => {
      const { buildSystemInstruction } = await import('./gemini.js');
      const withSkill = buildSystemInstruction('SKILL', 'en', 'instruct_annotation');
      const withoutSkill = buildSystemInstruction('SKILL', 'en');
      expect(withSkill).toBe(withoutSkill);
      expect(withSkill).not.toMatch(/vocalization.*manuscript.*language|instruct.*English/i);
    });

    it('absent language is byte-identical to today — no Stage-3 clause', async () => {
      const { buildSystemInstruction } = await import('./gemini.js');
      const withSkill = buildSystemInstruction('SKILL', undefined, 'instruct_annotation');
      const withoutSkill = buildSystemInstruction('SKILL');
      expect(withSkill).toBe(withoutSkill);
    });

    it('a different skill (e.g. whole_book_stage1) with ru gets no Stage-3 clause', async () => {
      const { buildSystemInstruction } = await import('./gemini.js');
      const sys = buildSystemInstruction('SKILL', 'ru', 'whole_book_stage1');
      // The language preamble still fires (cast/attribution guidance)
      expect(sys).toMatch(/manuscript text is in Russian/i);
      // But no Stage-3 clause
      expect(sys).not.toMatch(/For THIS pass.*vocalization/i);
    });

    it('no skillName arg at all + ru produces no Stage-3 clause (backward-compat)', async () => {
      const { buildSystemInstruction } = await import('./gemini.js');
      const withSkillName = buildSystemInstruction('SKILL', 'ru', 'instruct_annotation');
      const withoutSkillName = buildSystemInstruction('SKILL', 'ru');
      // Without a skillName the clause must NOT appear
      expect(withoutSkillName).not.toMatch(/For THIS pass.*vocalization/i);
      // With the skillName it DOES appear — the two outputs differ
      expect(withSkillName).not.toBe(withoutSkillName);
    });
  });

  it('estimateInputTokens: Latin uses chars/4, Cyrillic ~chars/2.5, mixed between', async () => {
    const { estimateInputTokens } = await import('./gemini.js');
    const latin = 'a'.repeat(1000);
    const cyrillic = 'я'.repeat(1000);
    const mixed = 'a'.repeat(500) + 'я'.repeat(500);
    const wrap = (text: string) => [{ role: 'user' as const, parts: [{ text }] }];

    const latinEst = estimateInputTokens('', wrap(latin));
    const cyrEst = estimateInputTokens('', wrap(cyrillic));
    const mixedEst = estimateInputTokens('', wrap(mixed));

    /* Latin: 1000/4 + 1000 = 1250 (regression pin — unchanged from pre-fs-2). */
    expect(latinEst).toBe(1250);
    /* All-Cyrillic: 1000/2.5 + 1000 = 1400. */
    expect(cyrEst).toBe(1400);
    /* Mixed lands strictly between the two. */
    expect(mixedEst).toBeGreaterThan(latinEst);
    expect(mixedEst).toBeLessThan(cyrEst);
  });

  it('estimateInputTokens: CJK uses ~1.2 chars/token', async () => {
    const { estimateInputTokens } = await import('./gemini.js');
    const cjk = '彼は歩いた'.repeat(200); // 1000 CJK chars ≈ ~833 tokens at 1.2
    const wrap = (text: string) => [{ role: 'user' as const, parts: [{ text }] }];
    const est = estimateInputTokens('', wrap(cjk));
    // NOTE (independent-review): current code = ceil(1000/4) + 1000 flat margin (gemini.ts:898) = 1250,
    // so the bound MUST exceed 1250 to actually fail before the fix (post-fix ≈ 833 + 1000 = 1833).
    expect(est).toBeGreaterThan(1500);
  });
});

describe('GeminiAnalyzer — transport retry policy (GeminiTransport + withTransportRetry)', () => {
  /* Build an SDK-shaped ApiError so isRetryable5xx and parseRetryDelayMs
     find what they expect. */
  function apiError(status: number, body: object): Error {
    const e = new Error(`got status: ${status}. ${JSON.stringify(body)}`) as Error & {
      status: number;
    };
    e.status = status;
    return e;
  }

  it('retries on 5xx then succeeds, going through the limiter for each attempt', async () => {
    /* Two transient 503s, then success on the third attempt. */
    const ok = chunksOf(STAGE1_RESPONSE, 256);
    generateContentStream
      .mockRejectedValueOnce(
        apiError(503, {
          error: { code: 503, message: 'service unavailable', status: 'UNAVAILABLE' },
        }),
      )
      .mockRejectedValueOnce(
        apiError(503, {
          error: { code: 503, message: 'service unavailable', status: 'UNAVAILABLE' },
        }),
      )
      .mockResolvedValueOnce(asyncFromArray(ok.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const onThrottle = vi.fn();
    const result = await analyzer.runStage1('m_retry_5xx', '# prompt', { onThrottle });

    expect(generateContentStream).toHaveBeenCalledTimes(3);
    expect(result.characters).toHaveLength(3);
    /* Backoff between attempts must have been ≥1s on at least one,
       so onThrottle fired. */
    expect(onThrottle).toHaveBeenCalled();
    /* Reason is 'retry-after' for explicit retry sleeps. */
    expect(onThrottle.mock.calls.some((c) => c[1] === 'retry-after')).toBe(true);
  }, 30_000);

  it('gives up after MAX_ATTEMPTS=3 of 5xx, re-throwing the upstream error', async () => {
    const err = apiError(500, { error: { code: 500, message: 'oops', status: 'INTERNAL' } });
    generateContentStream
      .mockRejectedValueOnce(err)
      .mockRejectedValueOnce(err)
      .mockRejectedValueOnce(err);

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    await expect(analyzer.runStage1('m_5xx_exhaust', '# prompt', {})).rejects.toMatchObject({
      status: 500,
    });
    expect(generateContentStream).toHaveBeenCalledTimes(3);
  }, 30_000);

  it('retries a per-minute 429 honoring retry-delay from details[]', async () => {
    const throttle = apiError(429, {
      error: {
        code: 429,
        message: 'Resource has been exhausted (e.g. check quota).',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '2s' }],
      },
    });
    const ok = chunksOf(STAGE1_RESPONSE, 256);
    generateContentStream
      .mockRejectedValueOnce(throttle)
      .mockResolvedValueOnce(asyncFromArray(ok.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const onThrottle = vi.fn();
    const t0 = Date.now();
    const result = await analyzer.runStage1('m_429_retry', '# prompt', { onThrottle });
    const elapsed = Date.now() - t0;

    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(result.characters).toHaveLength(3);
    /* Honored the 2-s retry-delay (real timers in this file). */
    expect(elapsed).toBeGreaterThanOrEqual(1_500);
    expect(onThrottle).toHaveBeenCalled();
  }, 30_000);

  it('throws DailyQuotaExhaustedError on a daily-quota 429, no retry', async () => {
    /* Genuine per-day exhaustion: quotaId carries a `per_day` marker. This
       must stay distinct from the per-minute input-token 429 below — both
       mention "free_tier" in their message, which is why the daily-quota
       classifier can't key off that alone (see the retry test below). */
    const dailyQuota = apiError(429, {
      error: {
        code: 429,
        message:
          'Quota exceeded for metric: generativelanguage.googleapis.com/generate_requests_per_model_per_day_free_tier, ' +
          'quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [] }],
      },
    });
    generateContentStream.mockRejectedValueOnce(dailyQuota);

    const { GeminiAnalyzer } = await import('./gemini.js');
    const { DailyQuotaExhaustedError } = await import('./rate-limit.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    await expect(analyzer.runStage1('m_daily', '# prompt', {})).rejects.toBeInstanceOf(
      DailyQuotaExhaustedError,
    );
    /* Daily 429 must NOT retry — exactly one upstream call. */
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('retries a per-minute input-token 429 (not DailyQuotaExhaustedError)', async () => {
    /* Real-world envelope observed in production (#1682): the per-minute
       input-token quota's message ALSO contains "free_tier" (via the metric
       name generate_content_free_tier_input_token_count), which used to
       false-positive-match the daily-quota classifier and drop the whole
       chapter instead of retrying a minute later. */
    const perMinute = apiError(429, {
      error: {
        message:
          'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, ' +
          'quotaId: GenerateContentInputTokensPerModelPerMinute-FreeTier, retryDelay: 49s',
        status: 'RESOURCE_EXHAUSTED',
      },
    });
    const ok = chunksOf(STAGE1_RESPONSE, 256);
    generateContentStream
      .mockRejectedValueOnce(perMinute)
      .mockResolvedValueOnce(asyncFromArray(ok.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const onThrottle = vi.fn();
    const result = await analyzer.runStage1('m_perminute_retry', '# prompt', { onThrottle });

    /* Retried instead of throwing DailyQuotaExhaustedError — two upstream
       calls, and the second one's success flows through. */
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(result.characters).toHaveLength(3);
    expect(onThrottle).toHaveBeenCalled();
  }, 30_000);

  it('retries a per-minute RPM 429 (quotaValue":"15") — not DailyQuotaExhaustedError (#1695)', async () => {
    /* The free-tier per-MINUTE request cap is 15 requests/min — a 2-digit
       quotaValue that the old `quotaValue":"\d{1,3}"` heuristic mis-read as
       fatal daily exhaustion, dropping the chapter instead of retrying. The
       PerMinute quotaId carries no per_day marker, so this must retry. */
    const perMinuteRpm = apiError(429, {
      error: {
        message:
          'Quota exceeded for metric: generativelanguage.googleapis.com/generate_requests_per_model_per_minute, ' +
          'quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ quotaValue: '15' }],
      },
    });
    const ok = chunksOf(STAGE1_RESPONSE, 256);
    generateContentStream
      .mockRejectedValueOnce(perMinuteRpm)
      .mockResolvedValueOnce(asyncFromArray(ok.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const result = await analyzer.runStage1('m_rpm_retry', '# prompt', {});

    /* Retried instead of throwing DailyQuotaExhaustedError. */
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(result.characters).toHaveLength(3);
  }, 30_000);

  /* Idle-chunk watchdog + abort wiring — fix for the "Paused: Parsing and
     attribution" stall where a slow Gemini stream blocked the per-chapter
     pipeline indefinitely. The watchdog converts a wedged stream into a
     retryable error; the caller signal aborts an in-flight stream
     immediately. Idle timeout + backoffs are shrunk via env so the spec
     drives 3-attempt exhaustion in ~1 s of real time instead of ~2 min. */
  describe('stream watchdog + abort', () => {
    const ORIGINAL_IDLE = process.env.GEMINI_STREAM_IDLE_MS;
    const ORIGINAL_BACKOFFS = process.env.GEMINI_RETRY_BACKOFFS_MS;
    beforeEach(() => {
      process.env.GEMINI_STREAM_IDLE_MS = '120';
      process.env.GEMINI_RETRY_BACKOFFS_MS = '40,80';
    });
    afterAll(() => {
      if (ORIGINAL_IDLE === undefined) delete process.env.GEMINI_STREAM_IDLE_MS;
      else process.env.GEMINI_STREAM_IDLE_MS = ORIGINAL_IDLE;
      if (ORIGINAL_BACKOFFS === undefined) delete process.env.GEMINI_RETRY_BACKOFFS_MS;
      else process.env.GEMINI_RETRY_BACKOFFS_MS = ORIGINAL_BACKOFFS;
    });

    /* Async generator that yields one chunk, then waits on an
       AbortController. Real timers + a settle-able promise — `for await`
       in the analyzer aborts via Promise.race against the watchdog/abort
       signal, so we never need the hang to actually resolve. The settle
       hook in afterAll cleans the listener so vitest's worker doesn't
       hold a leaked event listener and crash on teardown. */
    const hangControllers: AbortController[] = [];
    afterAll(() => {
      for (const c of hangControllers) c.abort();
      hangControllers.length = 0;
    });
    async function* hangAfterFirstChunk(first: { text: string }): AsyncGenerator<{
      text: string;
    }> {
      yield first;
      const hang = new AbortController();
      hangControllers.push(hang);
      await new Promise<void>((resolve) => {
        if (hang.signal.aborted) resolve();
        else hang.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    it('throws GeminiStreamIdleError when the stream goes silent for the watchdog window', async () => {
      /* Force a fresh module load so BACKOFFS_MS (resolved at module
         init from env) picks up the shrunken values set in beforeEach. */
      vi.resetModules();
      const { GeminiAnalyzer, GeminiStreamIdleError } = await import('./gemini.js');

      generateContentStream
        .mockResolvedValueOnce(hangAfterFirstChunk({ text: '{' }))
        .mockResolvedValueOnce(hangAfterFirstChunk({ text: '{' }))
        .mockResolvedValueOnce(hangAfterFirstChunk({ text: '{' }));

      const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
      await expect(analyzer.runStage1('m_idle_stall', '# prompt', {})).rejects.toBeInstanceOf(
        GeminiStreamIdleError,
      );
      /* Three upstream attempts before giving up — same shape as the 5xx
         exhaustion path. */
      expect(generateContentStream).toHaveBeenCalledTimes(3);
    }, 5_000);

    /* #3084 P5 — the thinking window is automatic per model: today's idle
       window for a model that does not think, 120 s for a thinking model. */
    async function* hangBeforeFirstChunk(): AsyncGenerator<{ text: string }> {
      const hang = new AbortController();
      hangControllers.push(hang);
      await new Promise<void>((resolve) => {
        if (hang.signal.aborted) resolve();
        else hang.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      yield { text: '{' };
    }

    it('a model that does not think: a stall BEFORE the first chunk throws GeminiStreamIdleError after 3 attempts (#3084 P5)', async () => {
      vi.resetModules();
      const { GeminiAnalyzer, GeminiStreamIdleError } = await import('./gemini.js');
      generateContentStream
        .mockResolvedValueOnce(hangBeforeFirstChunk())
        .mockResolvedValueOnce(hangBeforeFirstChunk())
        .mockResolvedValueOnce(hangBeforeFirstChunk());
      const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
      await expect(analyzer.runStage1('m_idle_prestall', '# prompt', {})).rejects.toBeInstanceOf(GeminiStreamIdleError);
      expect(generateContentStream).toHaveBeenCalledTimes(3);
    }, 5_000);

    it('a thinking model: a pre-first-chunk wait longer than the idle window completes, inside its automatic 120 s thinking window (#3084 P5)', async () => {
      vi.resetModules();
      const { GeminiAnalyzer } = await import('./gemini.js');
      /* asyncFromArray (:76) sleeps delayMs before each item, the first included. */
      generateContentStream.mockResolvedValueOnce(asyncFromArray([{ text: STAGE1_RESPONSE }], 400));
      /* gemini-2.5-flash thinks by the static id rule (Task 2.5). */
      const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
      const result = await analyzer.runStage1('m_idle_prewait', '# prompt', {});
      expect(result.characters).toHaveLength(3);
      expect(generateContentStream).toHaveBeenCalledTimes(1);
    }, 5_000);

    it('a thinking model: silence past its thinking window before any answer text fails once as AnalyzerTimeoutError, through the whole analyzer (#3084 P5)', async () => {
      process.env.GEMINI_THINKING_IDLE_MS = '300';
      try {
        vi.resetModules();
        const { GeminiAnalyzer } = await import('./gemini.js');
        generateContentStream.mockResolvedValueOnce(hangBeforeFirstChunk());
        const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
        await expect(analyzer.runStage1('m_thinking_stall', '# prompt', {})).rejects.toMatchObject({
          name: 'AnalyzerTimeoutError',
          reason: 'thinking-idle',
        });
        expect(generateContentStream).toHaveBeenCalledTimes(1);
      } finally {
        delete process.env.GEMINI_THINKING_IDLE_MS;
      }
    }, 5_000);

    it('aborts in-flight stream and throws AnalysisAbortedError when caller signal fires', async () => {
      vi.resetModules();
      const { GeminiAnalyzer } = await import('./gemini.js');
      const { AnalysisAbortedError } = await import('./ollama.js');

      generateContentStream.mockResolvedValueOnce(hangAfterFirstChunk({ text: '{' }));

      const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
      const controller = new AbortController();

      const runP = analyzer
        .runStage1('m_abort_mid_stream', '# prompt', { signal: controller.signal })
        .catch((e) => e);

      /* Plan 45 (vitest pool tuning) — wait deterministically for the stream call
         instead of sleeping 20ms. Under pool contention (or even serial
         load) a sleep can race the analyzer's microtask scheduling, the
         abort fires first, generateContentStream is never called, and
         the spy-count assertion below fails. `vi.waitFor` polls until
         the spy registers exactly one call, then we abort knowing the
         "in-flight stream" precondition holds. */
      await vi.waitFor(() => expect(generateContentStream).toHaveBeenCalledTimes(1), {
        timeout: 2_000,
        interval: 5,
      });
      controller.abort();

      const err = await runP;
      expect(err).toBeInstanceOf(AnalysisAbortedError);
      /* Caller abort is NOT retried — exactly one upstream call. */
      expect(generateContentStream).toHaveBeenCalledTimes(1);
    }, 5_000);

    it('passes config.abortSignal to generateContentStream so the SDK can tear down the HTTP request', async () => {
      vi.resetModules();
      const { GeminiAnalyzer } = await import('./gemini.js');

      const slices = chunksOf(STAGE1_RESPONSE, 256);
      generateContentStream.mockResolvedValueOnce(asyncFromArray(slices.map((text) => ({ text }))));

      const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });
      const controller = new AbortController();
      await analyzer.runStage1('m_signal_wired', '# prompt', { signal: controller.signal });

      const args = generateContentStream.mock.calls[0][0];
      expect(args.config).toBeDefined();
      /* The AbortSignal.any-composed signal is itself an AbortSignal — the
         load-bearing assertion is that ANY signal is wired through, since
         pre-fix the field was unset (undefined). */
      expect(args.config.abortSignal).toBeInstanceOf(AbortSignal);
    });
  });

  it('parseRetryDelayMs handles "Ns", "N.Ns", and "Nms" forms', async () => {
    const { parseRetryDelayMs } = await import('./gemini.js');
    function build(delay: string): Error {
      return new Error(
        JSON.stringify({
          error: {
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }],
          },
        }),
      );
    }
    expect(parseRetryDelayMs(build('15s'))).toBe(15_000);
    expect(parseRetryDelayMs(build('1.5s'))).toBe(1_500);
    expect(parseRetryDelayMs(build('500ms'))).toBe(500);
    expect(parseRetryDelayMs(new Error('no body here'))).toBeNull();
  });
});

describe('GeminiAnalyzer — output truncation (#528)', () => {
  /* The earlier `stream watchdog + abort` describe calls vi.resetModules(),
     detaching this file's static geminiRateLimiter (reset in the top-level
     beforeEach) from the instance gemini.js uses. This describe sends seven
     gemma-4-31b-it requests (TPM 16 000), so without resetting the live
     limiter the #3084 wave 2b overflow cases wait on the TPM window past the
     test timeout. Same workaround as the runAttributionEscalation describe. */
  beforeEach(async () => {
    const { geminiRateLimiter: limiter } = await import('./rate-limit.js');
    limiter._reset();
  });

  it('throws AnalyzerTruncatedError when the stream ends with finishReason MAX_TOKENS, without retrying', async () => {
    /* A truncated (mid-JSON) payload whose final chunk reports MAX_TOKENS.
       The truncation gate fires before parseAndValidate, so the corrupt
       buffer never reaches the parser and the call does NOT retry. */
    generateContentStream.mockResolvedValue(
      asyncFromArray([
        { text: '{"characters":[{"id":"narrator"' },
        { text: ',"name":"Narr', candidates: [{ finishReason: 'MAX_TOKENS' }] },
      ]),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    /* Resolve the error class through the SAME dynamic-import realm as the
       analyzer (mirrors the DailyQuotaExhaustedError test) — a static top-level
       import is a different module instance under the pinned slow pool, so
       instanceof would spuriously fail. */
    const { AnalyzerTruncatedError } = await import('./errors.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });

    await expect(analyzer.runStage1('m_trunc', '# stage 1 prompt', {})).rejects.toBeInstanceOf(
      AnalyzerTruncatedError,
    );
    /* Non-retryable: replaying the same oversized prompt only truncates again. */
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });

  it('sends Auto max output tokens: 8192 while the model list is unavailable (#3084 wave 2b)', async () => {
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: STAGE1_RESPONSE }]));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
    await analyzer.runStage1('m_maxtok', '# stage 1 prompt', {});
    expect(generateContentStream.mock.calls[0][0].config.maxOutputTokens).toBe(8192);
  });

  it('sends Auto max output tokens = the listed outputTokenLimit — the catalog is warmed BEFORE the request is built', async () => {
    listModels.mockResolvedValue(
      asyncFromArray([
        { name: 'models/gemma-4-31b-it', supportedActions: ['generateContent'], inputTokenLimit: 131_072, outputTokenLimit: 32_768 },
      ]),
    );
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: STAGE1_RESPONSE }]));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
    await analyzer.runStage1('m_maxtok_auto', '# stage 1 prompt', {});
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(generateContentStream.mock.calls[0][0].config.maxOutputTokens).toBe(32_768);
  });

  it('returns normally when the stream ends with finishReason STOP', async () => {
    const slices = chunksOf(STAGE1_RESPONSE, 200);
    const withStop = slices.map((text, i) =>
      i === slices.length - 1 ? { text, candidates: [{ finishReason: 'STOP' }] } : { text },
    );
    generateContentStream.mockResolvedValue(asyncFromArray(withStop));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
    const result = await analyzer.runStage1('m_stop', '# stage 1 prompt', {});
    expect(result.characters).toHaveLength(3);
  });

  it('sets the pinned decoding temperature on the request', async () => {
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: STAGE1_RESPONSE }]));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
    await analyzer.runStage1('m_temperature', '# stage 1 prompt', {});
    expect(generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ temperature: 0.2 }) }),
    );
  });

  it('an empty MAX_TOKENS response WITH thoughtsTokenCount fails as reasoning overflow — no split, no retry (#3084)', async () => {
    generateContentStream.mockResolvedValue(
      asyncFromArray([
        { text: undefined, candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: { thoughtsTokenCount: 50 } },
      ]),
    );
    const { GeminiAnalyzer } = await import('./gemini.js');
    const { AnalyzerReasoningOverflowError } = await import('./errors.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-3.6-flash' });
    await expect(analyzer.runStage1('m_overflow', '# stage 1 prompt', {})).rejects.toBeInstanceOf(
      AnalyzerReasoningOverflowError,
    );
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });

  it('an empty MAX_TOKENS response with NO reasoning evidence still raises AnalyzerTruncatedError (Gemma size problem, gemini.ts:784-804)', async () => {
    generateContentStream.mockResolvedValue(
      asyncFromArray([{ text: undefined, candidates: [{ finishReason: 'MAX_TOKENS' }] }]),
    );
    const { GeminiAnalyzer } = await import('./gemini.js');
    const { AnalyzerTruncatedError } = await import('./errors.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
    await expect(analyzer.runStage1('m_overflow_gemma', '# stage 1 prompt', {})).rejects.toBeInstanceOf(
      AnalyzerTruncatedError,
    );
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });

  it('a Gemma empty MAX_TOKENS response WITH thoughtsTokenCount but no thought parts still splits — Gemma asked for no thoughts, so the count is not evidence (#3084 P27)', async () => {
    /* The same response the gemini-3.6-flash case above fails as an overflow. */
    generateContentStream.mockResolvedValue(
      asyncFromArray([
        { text: undefined, candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: { thoughtsTokenCount: 50 } },
      ]),
    );
    const { GeminiAnalyzer } = await import('./gemini.js');
    const { AnalyzerTruncatedError } = await import('./errors.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });
    await expect(analyzer.runStage1('m_overflow_gemma_tokens', '# stage 1 prompt', {})).rejects.toBeInstanceOf(
      AnalyzerTruncatedError,
    );
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });
});

afterAll(async () => {
  /* Tidy the test inbox/outbox we touched so the workspace stays clean. */
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_idle_prestall-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_idle_prewait-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_idle_prewait-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_thinking_stall-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_test-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_trunc-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_maxtok-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_stop-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_maxtok-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_stop-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_skip_empty-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_empty-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_test-stage1-ch7.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_retry_5xx-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_5xx_exhaust-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_429_retry-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_daily-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_test-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_skip_empty-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_test-stage1-ch7.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_retry_5xx-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_429_retry-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_gemini_no_tone-stage1-ch1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_gemini_no_tone-stage1-ch1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_maxtok_auto-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_maxtok_auto-stage1.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_overflow-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_overflow_gemma-stage1.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_overflow_gemma_tokens-stage1.md'), { force: true });
});

describe('GeminiAnalyzer.runStage1Chapter — two-schema runStage tolerates a tone-less response (srv-45)', () => {
  it('a stage-1 response with NO tone validates with no retry (non-fatal)', async () => {
    /* The validation schema (stage1ChapterReplySchema → characterSchema) marks tone
       optional; a missing tone must NOT fail parseAndValidate or trigger the
       single retry. Mirrors the Ollama two-schema test, validation half only. */
    const noTone = JSON.stringify({
      characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
    });
    generateContentStream.mockResolvedValue(
      asyncFromArray(chunksOf(noTone, 24).map((text) => ({ text }))),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-3.1-flash-lite' });

    const result = await analyzer.runStage1Chapter('m_gemini_no_tone', 1, '# stage1 prompt', {});

    expect(generateContentStream).toHaveBeenCalledTimes(1); // no retry
    expect(result.characters).toHaveLength(1);
    expect(result.characters[0].tone).toBeUndefined(); // absent is fine
  });
});

describe('GeminiAnalyzer.runStage2Chapter — stage2CallSeq reaches the handoff key (#2342 item 3)', () => {
  /* runStage2Chapter is the ONLY reader of StageCall.stage2CallSeq — the whole
     point of #2324. Nothing previously exercised the seam where the sequence
     actually changes the handoff key: protocol.test.ts covers the pure
     stage2HandoffKey() helper, but reverting gemini.ts:316 back to
     `stage2HandoffKey(chapterId)` (dropping `call.stage2CallSeq`) left the
     whole suite green before this test existed. */
  const manuscriptId = 'm_gemini_stage2_callseq';

  afterAll(async () => {
    for (const key of ['stage2-ch1', 'stage2-ch1-c3']) {
      await rm(resolve(HANDOFF_ROOT, 'inbox', `${manuscriptId}-${key}.md`), { force: true });
      await rm(resolve(HANDOFF_ROOT, 'outbox', `${manuscriptId}-${key}.json`), { force: true });
    }
  });

  it('a stage-2 call carrying stage2CallSeq: 3 writes its inbox under 2-ch{n}-c3, not the bare key', async () => {
    const stage2Payload = JSON.stringify({
      sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' }],
    });
    generateContentStream.mockResolvedValue(
      asyncFromArray(chunksOf(stage2Payload, 24).map((text) => ({ text }))),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-3.1-flash-lite' });

    await analyzer.runStage2Chapter(manuscriptId, 1, '# stage2 prompt', { stage2CallSeq: 3 });

    const { readFile } = await import('node:fs/promises');
    // Written under the numbered key ("2-ch1-c3")...
    await expect(
      readFile(resolve(HANDOFF_ROOT, 'inbox', `${manuscriptId}-stage2-ch1-c3.md`), 'utf8'),
    ).resolves.toBe('# stage2 prompt');
    // ...and NOT under the bare single-call key ("2-ch1").
    await expect(
      readFile(resolve(HANDOFF_ROOT, 'inbox', `${manuscriptId}-stage2-ch1.md`), 'utf8'),
    ).rejects.toThrow();
  });
});

describe('GeminiAnalyzer.runStage3Chapter — fs-57 instruct-annotation pass', () => {
  /* Valid stage-3 envelope: annotations[] with sentenceId + optional fields.
     The schema is .strict() so extra fields must be rejected. */
  const VALID_STAGE3 = JSON.stringify({
    annotations: [
      { sentenceId: 1, instruct: 'speak slowly', vocalization: false },
      { sentenceId: 3, text: '[laughs]', vocalization: true },
      { sentenceId: 5, instruct: 'hushed' },
    ],
  });

  it('loads the instruct_annotation skill, calls the model, and returns parsed annotations', async () => {
    const slices = chunksOf(VALID_STAGE3, 32);
    generateContentStream.mockResolvedValue(asyncFromArray(slices.map((text) => ({ text }))));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const result = await analyzer.runStage3Chapter('m_s3', 2, '# instruct prompt', {});

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(result.annotations).toHaveLength(3);
    expect(result.annotations[0]).toEqual({ sentenceId: 1, instruct: 'speak slowly', vocalization: false });
    expect(result.annotations[1]).toEqual({ sentenceId: 3, text: '[laughs]', vocalization: true });
    expect(result.annotations[2]).toEqual({ sentenceId: 5, instruct: 'hushed' });
  });

  it('strips an unrecognized field (characterId) rather than rejecting — mirrors the constrained-decoding tolerance', async () => {
    /* The parseAndValidate stray-key tolerance strips unrecognized_keys rather
       than hard-failing (so a model that stamps characterId on a stage-3 response
       doesn't discard the whole chapter). Verify the field is absent in output. */
    const withExtra = JSON.stringify({
      annotations: [{ sentenceId: 1, instruct: 'ok', characterId: 'narrator' }],
    });
    generateContentStream.mockResolvedValueOnce(
      asyncFromArray(chunksOf(withExtra, 64).map((text) => ({ text }))),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const result = await analyzer.runStage3Chapter('m_s3_extra', 2, '# prompt', {});
    expect(result.annotations).toHaveLength(1);
    expect(result.annotations[0].sentenceId).toBe(1);
    expect(result.annotations[0].instruct).toBe('ok');
    /* characterId must NOT appear on the output — it is not in the Stage3 schema. */
    expect((result.annotations[0] as Record<string, unknown>)['characterId']).toBeUndefined();
  });

  it('accepts an empty annotations array (chapter with nothing to annotate)', async () => {
    const empty = JSON.stringify({ annotations: [] });
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: empty }]));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemini-2.5-flash' });

    const result = await analyzer.runStage3Chapter('m_s3_empty', 4, '# prompt', {});
    expect(result.annotations).toHaveLength(0);
  });

  it('stage3ChapterSchema rejects a sentenceId of 0 (must be positive integer)', async () => {
    /* Unit-test the schema directly — the positive() constraint is the load-bearing
       assertion; no need to drive the full Gemini retry loop for a schema unit test. */
    const { stage3ChapterSchema } = await import('../handoff/schemas.js');
    const bad = { annotations: [{ sentenceId: 0, instruct: 'ok' }] };
    expect(stage3ChapterSchema.safeParse(bad).success).toBe(false);
    const good = { annotations: [{ sentenceId: 1, instruct: 'ok' }] };
    expect(stage3ChapterSchema.safeParse(good).success).toBe(true);
  });
});

/* srv-59 Task 9 — the escalation primitive is deliberately NOT built on
   runStage: no schema-constrained retry loop, and an empty/malformed reply
   must resolve to `null` rather than throw. These mirror the ollama.test.ts
   coverage for the same contract, on the Gemini transport. */
describe('GeminiAnalyzer.runAttributionEscalation (srv-59 Task 9)', () => {
  const VALID_ESCALATION = JSON.stringify({
    assignments: [{ line: 12, characterId: 'wren' }],
  });

  /* An earlier describe calls vi.resetModules(), detaching this file's static
     geminiRateLimiter import from the instance gemini.js uses (same gap the
     'runner characterisation' describe below already works around) — reset
     the live one so real RPM/TPM usage from earlier tests in this file (incl.
     wave 2b's two new 'output truncation' tests, same gemma-4-31b-it model)
     never carries into these tests. */
  beforeEach(async () => {
    const { geminiRateLimiter: limiter } = await import('./rate-limit.js');
    limiter._reset();
  });

  it('round-trips a valid {assignments} reply and still goes through the per-model rate limiter', async () => {
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: VALID_ESCALATION }]));
    /* Re-resolve the limiter singleton dynamically rather than spying on the
       module-top-level import: an earlier describe block in this file
       (`stream watchdog + abort`) calls `vi.resetModules()`, which detaches
       gemini.js's internal `geminiRateLimiter` reference from the one bound
       at this file's static import time. Importing it here — right before
       constructing the analyzer — guarantees we spy on whichever instance
       gemini.js will actually call. */
    const { geminiRateLimiter: limiter } = await import('./rate-limit.js');
    const acquireSpy = vi.spyOn(limiter, 'acquire');

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });

    const result = await analyzer.runAttributionEscalation(
      'm_escalation_gemini_ok',
      1,
      0,
      'resolve these lines',
      {},
    );

    expect(result).toEqual({ assignments: [{ line: 12, characterId: 'wren' }] });
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    /* Every call — including this one — flows through the shared limiter;
       do not bypass it for this pass. */
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy.mock.calls[0][0]).toBe('gemma-4-31b-it');
  });

  it('resolves to null (not a throw) when the model returns an empty response (RECITATION/SAFETY block)', async () => {
    generateContentStream.mockResolvedValue(asyncFromArray([{ text: '' }]));

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });

    const result = await analyzer.runAttributionEscalation(
      'm_escalation_gemini_empty',
      1,
      0,
      'resolve these lines',
      {},
    );

    expect(result).toBeNull();
  });

  it('resolves to null (not a throw) on malformed JSON', async () => {
    generateContentStream.mockResolvedValue(
      asyncFromArray([{ text: '{ "assignments": [ { "line": 1' }]),
    );

    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'test-key', model: 'gemma-4-31b-it' });

    const result = await analyzer.runAttributionEscalation(
      'm_escalation_gemini_malformed',
      1,
      0,
      'resolve these lines',
      {},
    );

    expect(result).toBeNull();
  });

  afterAll(async () => {
    for (const id of [
      'm_escalation_gemini_ok',
      'm_escalation_gemini_empty',
      'm_escalation_gemini_malformed',
    ]) {
      await rm(resolve(HANDOFF_ROOT, 'inbox', `${id}-stageescalation-ch1-w0.md`), { force: true });
      await rm(resolve(HANDOFF_ROOT, 'outbox', `${id}-stageescalation-ch1-w0.json`), { force: true });
    }
  });
});

afterAll(async () => {
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_s3-stageinstruct-ch2.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_s3_extra-stageinstruct-ch2.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_s3_empty-stageinstruct-ch4.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'inbox', 'm_s3_badid-stageinstruct-ch4.md'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_s3-stageinstruct-ch2.json'), { force: true });
  await rm(resolve(HANDOFF_ROOT, 'outbox', 'm_s3_empty-stageinstruct-ch4.json'), { force: true });
});

describe('appendBounded — stream accumulator cap', () => {
  it('throws past the ceiling, accumulates under it', async () => {
    const { appendBounded } = await import('./gemini.js');
    expect(appendBounded('a', 'b')).toBe('ab');
    expect(() => appendBounded('x'.repeat(8 * 1024 * 1024), 'y')).toThrow(/maximum size/);
  });
});

describe('GeminiAnalyzer — runner characterisation (#3084 wave 1)', () => {
  const PER_CHAPTER = JSON.stringify({
    characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
  });
  const IDS = ['m_gem_char_schema', 'm_gem_char_json', 'm_gem_char_final', 'm_gem_char_daily', 'm_gem_char_abort'];

  /* An earlier describe calls vi.resetModules(), detaching this file's static
     geminiRateLimiter import from the instance gemini.js uses — reset the live
     one, and use model ids no other test uses so a daily-quota block cannot leak. */
  beforeEach(async () => {
    const { geminiRateLimiter: limiter } = await import('./rate-limit.js');
    limiter._reset();
  });

  afterAll(async () => {
    for (const id of IDS) {
      for (const key of ['stage1-ch1', 'stageescalation-ch1-w0']) {
        await rm(resolve(HANDOFF_ROOT, 'inbox', `${id}-${key}.md`), { force: true });
        await rm(resolve(HANDOFF_ROOT, 'outbox', `${id}-${key}.json`), { force: true });
        await rm(resolve(HANDOFF_ROOT, 'outbox', `${id}-${key}.errors.json`), { force: true });
      }
    }
  });

  function apiError429PerDay(): Error {
    const body = {
      error: {
        code: 429,
        message: 'Quota exceeded for metric: generate_requests_per_model_per_day_free_tier, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier',
        status: 'RESOURCE_EXHAUSTED',
      },
    };
    return Object.assign(new Error(`got status: 429. ${JSON.stringify(body)}`), { status: 429 });
  }

  it('schema-validation retry replays [user, model(firstText), user(buildRetryMessage)] at the same temperature and system', async () => {
    const strictlyInvalid = JSON.stringify({ characters: 'nope' });
    generateContentStream
      .mockResolvedValueOnce(asyncFromArray([{ text: strictlyInvalid }]))
      .mockResolvedValueOnce(asyncFromArray([{ text: PER_CHAPTER }]));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const { existsSync } = await import('node:fs');
    const analyzer = new GeminiAnalyzer({ apiKey: 'k', model: 'gemma-char-schema' });

    await analyzer.runStage1Chapter('m_gem_char_schema', 1, '# prompt', {});

    const first = generateContentStream.mock.calls[0][0];
    const second = generateContentStream.mock.calls[1][0];
    expect(first.contents).toEqual([{ role: 'user', parts: [{ text: '# prompt' }] }]);
    expect(second.contents).toHaveLength(3);
    expect(second.contents[0]).toEqual({ role: 'user', parts: [{ text: '# prompt' }] });
    expect(second.contents[1]).toEqual({ role: 'model', parts: [{ text: strictlyInvalid }] });
    expect(second.contents[2].role).toBe('user');
    expect(second.contents[2].parts[0].text.startsWith('Your previous response failed schema validation.')).toBe(true);
    expect(second.config.temperature).toBe(first.config.temperature);
    expect(second.config.systemInstruction).toBe(first.config.systemInstruction);
    expect(second.config.responseMimeType).toBe('application/json');
    expect(existsSync(resolve(HANDOFF_ROOT, 'outbox', 'm_gem_char_schema-stage1-ch1.errors.json'))).toBe(true);
    expect(existsSync(resolve(HANDOFF_ROOT, 'outbox', 'm_gem_char_schema-stage1-ch1.attempt1.raw.txt'))).toBe(false);
  });
  it('invalid-json retry ALSO replays the model turn at the same temperature (unlike Ollama)', async () => {
    const malformed = '{ "characters": [ { "id": "narrator"';
    generateContentStream
      .mockResolvedValueOnce(asyncFromArray([{ text: malformed }]))
      .mockResolvedValueOnce(asyncFromArray([{ text: PER_CHAPTER }]));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'k', model: 'gemma-char-json' });

    await analyzer.runStage1Chapter('m_gem_char_json', 1, '# prompt', {});

    const first = generateContentStream.mock.calls[0][0];
    const second = generateContentStream.mock.calls[1][0];
    expect(second.contents).toHaveLength(3);
    expect(second.contents[1]).toEqual({ role: 'model', parts: [{ text: malformed }] });
    expect(second.contents[2].parts[0].text.startsWith('Your previous response was not valid JSON:')).toBe(true);
    expect(second.config.temperature).toBe(first.config.temperature);
  });

  it('pins the final validation-failure message', async () => {
    const bad = JSON.stringify({ characters: 'nope' });
    generateContentStream
      .mockResolvedValueOnce(asyncFromArray([{ text: bad }]))
      .mockResolvedValueOnce(asyncFromArray([{ text: bad }]));
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'k', model: 'gemma-char-final' });
    const err = await analyzer.runStage1Chapter('m_gem_char_final', 1, '# prompt', {}).then(() => null, (e: Error) => e);
    expect(err?.message.startsWith('Gemini 1-ch1 failed validation after retry: schema-validation — ')).toBe(true);
  });

  it('escalation resolves null on DailyQuotaExhaustedError, with exactly one upstream call', async () => {
    generateContentStream.mockRejectedValueOnce(apiError429PerDay());
    const { GeminiAnalyzer } = await import('./gemini.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'k', model: 'gemma-char-daily' });
    expect(await analyzer.runAttributionEscalation('m_gem_char_daily', 1, 0, 'p', {})).toBeNull();
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });

  it('escalation rethrows AnalysisAbortedError', async () => {
    const ac = new AbortController();
    ac.abort();
    const { GeminiAnalyzer } = await import('./gemini.js');
    const { AnalysisAbortedError } = await import('./ollama.js');
    const analyzer = new GeminiAnalyzer({ apiKey: 'k', model: 'gemma-char-abort' });
    await expect(
      analyzer.runAttributionEscalation('m_gem_char_abort', 1, 0, 'p', { signal: ac.signal }),
    ).rejects.toBeInstanceOf(AnalysisAbortedError);
  });
});
