/* #5801 step 2 — resolveAnalyzerNumCtx: no model = the configured value, a model = clamped to its native context. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveAnalyzerNumCtx } from './ollama-settings.js';
import { warmOllamaNativeContext, _resetOllamaNativeContextForTest } from './ollama-native-context.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';

beforeEach(() => _resetOllamaNativeContextForTest());
afterEach(() => _resetOllamaNativeContextForTest());

describe('resolveAnalyzerNumCtx (#5801)', () => {
  it('returns the configured value when no model is given, even with a smaller native cached', async () => {
    const show = vi.fn(async () => new Response(JSON.stringify({ model_info: { 'gemma2.context_length': 8192 } }), { status: 200 }));
    await warmOllamaNativeContext(getResolvedOllamaUrl(), 'gemma2:2b', { fetchImpl: show as unknown as typeof fetch });
    expect(resolveAnalyzerNumCtx()).toBe(32768);
  });

  it('returns the warmed smaller native context for a model, and the configured value for an unwarmed one', async () => {
    const show = vi.fn(async () => new Response(JSON.stringify({ model_info: { 'gemma2.context_length': 8192 } }), { status: 200 }));
    await warmOllamaNativeContext(getResolvedOllamaUrl(), 'gemma2:2b', { fetchImpl: show as unknown as typeof fetch });
    expect(resolveAnalyzerNumCtx('gemma2:2b')).toBe(8192);
    expect(resolveAnalyzerNumCtx('unwarmed:1b')).toBe(32768);
  });
});
