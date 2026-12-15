import { describe, it, expect, afterEach } from 'vitest';
import { resolveCapacity, TODAY_LOCAL_CAPACITY } from './capacity.js';
import { resolveStage1ChunkCharBudget } from './stage1-chunk.js';
import { resolveStage2ChunkCharBudget } from './stage2-chunk.js';
import { chapterChunkBudget } from './chapter-chunker.js';
import { cloudBodyCharBudget, cloudBodyCharBudgetForCap, resolveMaxInputTokensPerRequest } from './token-budget.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { AnalyzerEndpointMissingError } from './errors.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { _resetEndpointServedLimitsForTest } from './catalog/endpoint-served-limits.js';

const LATIN = 'The lamp guttered while Hart counted the coal sacks by the door. '.repeat(400);
const CYRILLIC = 'Фонарь мигал, пока Харт считал мешки с углём у двери. '.repeat(400);
const PROBE_EN = 'The watch walked the long night road and said little. '.repeat(600);
const PROBE_RU = 'Дозор шёл по ночной дороге и почти не говорил. '.repeat(600);
const CJK = '灯火摇曳，哈特在门边数着煤袋。'.repeat(900);

function endpoint(over: Record<string, unknown> = {}) {
  return analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768, ...over });
}

afterEach(() => {
  _resetUserSettingsCache();
  _resetEndpointServedLimitsForTest();
});

describe('resolveCapacity — endpoint branch (#3084 W3)', () => {
  it('context family, the endpoint context, no cap and no known output limit by default', () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint()], analyzerRateLimitsByModel: {} });
    expect(resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' })).toEqual({
      family: 'context',
      contextTokens: 32768,
      maxOutputTokens: null,
    });
  });

  it('perRequestInputCap is the min of maxInputTokensPerRequest and the saved TPM', () => {
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [endpoint({ maxInputTokensPerRequest: 8000 })],
      analyzerRateLimitsByModel: { 'openai:lab::qwen3-30b': { tpm: 6000 } },
    });
    expect(resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' }).perRequestInputCap).toBe(6000);
  });

  it('only the set cap counts (unset TPM is unlimited for endpoints)', () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint({ maxInputTokensPerRequest: 8000 })], analyzerRateLimitsByModel: {} });
    expect(resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' }).perRequestInputCap).toBe(8000);
  });

  it('accepts a bare model with an explicit endpoint', () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [], analyzerRateLimitsByModel: {} });
    expect(resolveCapacity({ engine: 'openai', model: 'qwen3-30b', endpoint: endpoint({ contextTokens: 4096 }) }).contextTokens).toBe(4096);
  });

  it('a manual max output is kept when no served limit is known', () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint({ maxOutputTokens: 2048 })], analyzerRateLimitsByModel: {} });
    expect(resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' }).maxOutputTokens).toBe(2048);
  });

  it('a missing endpoint throws AnalyzerEndpointMissingError', () => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [], analyzerRateLimitsByModel: {} });
    expect(() => resolveCapacity({ engine: 'openai', model: 'openai:gone::m' })).toThrow(AnalyzerEndpointMissingError);
  });
});

describe('budgets for an endpoint capacity', () => {
  it.each([['Latin', LATIN], ['Cyrillic', CYRILLIC], ['CJK', CJK]])(
    'without a cap, %s budgets equal the Ollama formula at the same context',
    (_script, body) => {
      const ep = { family: 'context' as const, contextTokens: 32768, maxOutputTokens: null };
      const ollama = TODAY_LOCAL_CAPACITY(32768);
      expect(resolveStage1ChunkCharBudget(ep, body)).toBe(resolveStage1ChunkCharBudget(ollama, body));
      expect(resolveStage2ChunkCharBudget(ep, body)).toBe(resolveStage2ChunkCharBudget(ollama, body));
      expect(chapterChunkBudget(ep, 500, body, 4000)).toBe(chapterChunkBudget(ollama, 500, body, 4000));
    },
  );

  it('a binding cap lowers the stage-2 budget to cloudBodyCharBudget at that cap', () => {
    const uncapped = { family: 'context' as const, contextTokens: 131072, maxOutputTokens: null };
    const capped = { ...uncapped, perRequestInputCap: 1500 };
    const expectedAtCap = cloudBodyCharBudgetForCap(1500, LATIN);
    expect(expectedAtCap).toBeLessThan(resolveStage2ChunkCharBudget(uncapped, LATIN));
    expect(resolveStage2ChunkCharBudget(capped, LATIN)).toBe(expectedAtCap);
  });

  it('a binding cap lowers stage 1 using stage 1 reservations, and chapter passes using the caller reservations', () => {
    /* Built from what resolveCapacity really returns for a saved 9000 TPM, so it carries tpmLimit (a hand-built
       fixture without it hid #5881 pass 3 C: the output-heavy chunker's opt-out was undone through that field). */
    _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint()], analyzerRateLimitsByModel: { 'openai:lab::qwen3-30b': { tpm: 9000 } } });
    const capped = resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' });
    expect(capped.tpmLimit).toBe(9000);
    const uncapped = { family: 'context' as const, contextTokens: capped.contextTokens, maxOutputTokens: null };
    expect(resolveStage1ChunkCharBudget(capped, LATIN)).toBeLessThan(resolveStage1ChunkCharBudget(uncapped, LATIN));
    expect(chapterChunkBudget(capped, 1200, LATIN, 4000)).toBe(
      Math.min(chapterChunkBudget(uncapped, 1200, LATIN, 4000), cloudBodyCharBudgetForCap(9000, LATIN, 1200, 4000)),
    );
  });

  /* #5881 pass 3 C: figures measured on main (before the retry reserve reached the section sizing). */
  it.each([
    [8000, 'en', 16000],
    [10000, 'en', 24000],
    [12000, 'en', 24000],
    [8000, 'ru', 11276],
    [10000, 'ru', 16914],
    [12000, 'ru', 22553],
  ])('an endpoint at a saved %i TPM sizes an output-heavy pass (%s) as it did before the retry reserve: %i', (tpm, lang, expected) => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint()], analyzerRateLimitsByModel: { 'openai:lab::qwen3-30b': { tpm } } });
    const real = resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' });
    expect(real.tpmLimit).toBe(tpm);
    const text = lang === 'en' ? PROBE_EN : PROBE_RU;
    expect(chapterChunkBudget(real, 0, text, 4000), 'the output-heavy chunker opts out of the per-request cap; tpmLimit alone must not size its section (#5881 pass 3 C)').toBe(expected);
  });

  it.each([
    [8000, 'en', 4000],
    [8000, 'ru', 2819],
    [12000, 'en', 20000],
    [12000, 'ru', 14095],
    [16000, 'ru', 24000],
  ])('the non-story guard budget at a saved %i TPM (%s) is the plain per-request cap, as before: %i', (tpm, lang, expected) => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint()], analyzerRateLimitsByModel: { 'openai:lab::qwen3-30b': { tpm } } });
    const real = resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' });
    const text = lang === 'en' ? PROBE_EN : PROBE_RU;
    expect(resolveStage1ChunkCharBudget(real, text, [], 'stage-1', { reserveOutput: false }), "a non-story reply is one boolean: stage 1's retry reserve must not shrink it (#5881 pass 3 C)").toBe(expected);
  });

  it('every capacity that carries a tpmLimit also carries a perRequestInputCap (the chunker opt-out relies on it)', () => {
    for (const tpm of [500, 8000, 16000, 1000000]) {
      _setUserSettingsCacheForTest({ analyzerEndpoints: [endpoint()], analyzerRateLimitsByModel: { 'openai:lab::qwen3-30b': { tpm } } });
      const real = resolveCapacity({ engine: 'openai', model: 'openai:lab::qwen3-30b' });
      if (real.tpmLimit !== undefined) expect(real.perRequestInputCap, `tpm ${tpm}`).toBeDefined();
    }
  });

  it.each([['Latin', LATIN], ['Cyrillic', CYRILLIC], ['CJK', CJK]])(
    'cloudBodyCharBudget is byte-identical to cloudBodyCharBudgetForCap at the knob cap (%s)',
    (_script, body) => {
      expect(cloudBodyCharBudget(body, 300, 7000)).toBe(cloudBodyCharBudgetForCap(resolveMaxInputTokensPerRequest(), body, 300, 7000));
    },
  );
});
