/* #5801 review pass 1 x #5625 — a clamped local PRIMARY is a window known to be small, so the output
   reserve #5625 gave a small fallback TARGET applies to it too: stage 2 and the output-heavy passes (emotion,
   instruct, script review) size exactly as the same window as a fallback target would. An unclamped window
   (a model whose native context is >= the configured one) is untouched. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { warmOllamaNativeContext, _resetOllamaNativeContextForTest } from './ollama-native-context.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';
import { resolveCapacity } from './capacity.js';
import { resolveStage2ChunkCharBudget } from './stage2-chunk.js';
import { _resetStage1WindowWarningForTest } from './stage1-chunk.js';
import { chapterChunkBudget, OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS } from './chapter-chunker.js';
import { outputAwareBodyCharCap } from './token-budget.js';
import { targetInputGuard } from './index.js';
import { AnalyzerTargetInputTooLargeError, TargetInputOverBudgetError } from './errors.js';

const MODEL = 'gemma2:2b';

const warm = async (model: string, n: number) => {
  const show = vi.fn(async () => new Response(JSON.stringify({ model_info: { 'x.context_length': n } }), { status: 200 }));
  await warmOllamaNativeContext(getResolvedOllamaUrl(), model, { fetchImpl: show as unknown as typeof fetch });
};

beforeEach(() => {
  _resetOllamaNativeContextForTest();
  _resetStage1WindowWarningForTest();
});
afterEach(() => {
  _resetOllamaNativeContextForTest();
  vi.restoreAllMocks();
});

/* The largest body the fallback guard lets through for `pass` on this model as a TARGET. */
function guardCeiling(pass: 'stage2' | 'emotion' | 'script-review'): number {
  const guard = targetInputGuard({ engine: 'local', model: MODEL });
  const passes = (n: number) => {
    try {
      guard(pass, 'p', 'a'.repeat(n));
      return true;
    } catch (e) {
      if (e instanceof TargetInputOverBudgetError || e instanceof AnalyzerTargetInputTooLargeError) return false;
      throw e;
    }
  };
  let lo = 1;
  let hi = 40000;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (passes(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

describe('a clamped primary gets #5625\'s output reserve (#5801)', () => {
  it('stage 2 at a served 8192 sizes as the 8192 fallback target does', async () => {
    await warm(MODEL, 8192);
    const capacity = resolveCapacity({ engine: 'local', model: MODEL });
    const primary = resolveStage2ChunkCharBudget(capacity);
    expect(primary).toBe(outputAwareBodyCharCap(8192));
    expect(primary).toBe(2096);
    expect(primary).toBe(guardCeiling('stage2'));
  });

  it.each([['emotion'], ['script-review']] as const)('the %s pass at a served 8192 sizes as the 8192 fallback target does', async (pass) => {
    await warm(MODEL, 8192);
    const capacity = resolveCapacity({ engine: 'local', model: MODEL });
    const primary = chapterChunkBudget(capacity, 0, '', OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS, false);
    expect(primary).toBe(2096);
    expect(primary).toBe(chapterChunkBudget(capacity, 0, '', OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS, true));
    expect(primary).toBe(guardCeiling(pass));
  });

  it('a clamped window at or above the #5625 ceiling keeps the unreserved budget', async () => {
    await warm(MODEL, 32768); // equal to the configured window: not clamped
    const capacity = resolveCapacity({ engine: 'local', model: MODEL });
    expect(capacity.clampedFromNative).toBeFalsy();
    expect(resolveStage2ChunkCharBudget(capacity)).toBe(9000);
  });

  it('an unwarmed (unclamped) primary keeps the unreserved stage-2 budget', () => {
    expect(resolveStage2ChunkCharBudget(resolveCapacity({ engine: 'local', model: MODEL }))).toBe(9000);
  });
});
