/* #5801 review pass 1 — the fallback guard sized a local target from a cold capacity cache. When an
   openai primary falls back to a local Ollama target, the routes' warmCapacityFor(activeEngine) is a no-op
   (the active engine is still the primary), and the target's own warm runs inside run(), after the guard.
   runOnTarget must learn the target's served window BEFORE it asks the guard. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FallbackAnalyzer, targetInputGuard } from './index.js';
import { AnalyzerUnreachableError, TargetInputOverBudgetError } from './errors.js';
import { _resetOllamaNativeContextForTest } from './ollama-native-context.js';
import { resolveAnalyzerNumCtx } from './ollama-settings.js';
import type { Analyzer } from './types.js';

const MODEL = 'gemma2:2b';

beforeEach(() => {
  _resetOllamaNativeContextForTest();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ model_info: { 'gemma2.context_length': 8192 } }), { status: 200 })),
  );
});
afterEach(() => {
  _resetOllamaNativeContextForTest();
  vi.unstubAllGlobals();
});

function build() {
  const seen: Array<{ bodyChars: number; numCtx: number }> = [];
  const primary = {
    runStage1Chapter: () => Promise.reject(new AnalyzerUnreachableError('endpoint down', 'openai')),
  } as unknown as Analyzer;
  const target = {
    async runStage1Chapter(_m: string, _c: number, _p: string, call: { inputBody?: string }) {
      seen.push({ bodyChars: call.inputBody?.length ?? -1, numCtx: resolveAnalyzerNumCtx(MODEL) });
      return { characters: [] };
    },
  } as unknown as Analyzer;
  const fa = new FallbackAnalyzer(primary, target, { primary: 'ep · m', target: `Ollama (${MODEL})` }, targetInputGuard({ engine: 'local', model: MODEL }));
  return { fa, seen };
}

describe('FallbackAnalyzer.runOnTarget warms the local target before the guard (#5801)', () => {
  it('the FIRST section after a switch is refused against the served 8192 window, not passed against a cold 32768', async () => {
    const { fa, seen } = build();
    await expect(fa.runStage1Chapter('m', 1, 'prompt', { inputBody: 'a'.repeat(20000) } as never)).rejects.toBeInstanceOf(
      TargetInputOverBudgetError,
    );
    expect(seen).toHaveLength(0);
  });

  it('a section within the served budget reaches the target with num_ctx already 8192', async () => {
    const { fa, seen } = build();
    await fa.runStage1Chapter('m', 1, 'prompt', { inputBody: 'a'.repeat(1500) } as never);
    expect(seen).toEqual([{ bodyChars: 1500, numCtx: 8192 }]);
  });

  it('an aborted call does not wait on the lookup and still runs the guard (never rejects)', async () => {
    const { fa } = build();
    const ac = new AbortController();
    ac.abort();
    await expect(
      fa.runStage1Chapter('m', 1, 'prompt', { inputBody: 'a'.repeat(1500), signal: ac.signal } as never),
    ).resolves.toBeDefined();
  });
});
