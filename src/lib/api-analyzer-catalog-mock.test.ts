import { describe, it, expect, afterEach } from 'vitest';
import { mockGetAnalyzerModels, mockPutGeminiKey, mockTestAnalyzerModel } from './api';
import type { ModelCapabilityRecord, UserSettings } from './types';

const endpoint = {
  id: 'lab-server', name: 'Lab server', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', concurrency: 1, requestCeilingMs: 1_800_000,
  structuredOutput: 'schema', reasoningStyle: 'not_controllable', reasoning: 'model-default', maxOutputTokens: 0, contextTokens: 32768,
} as NonNullable<UserSettings['analyzerEndpoints']>[number];

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  delete g.__SEED_ENDPOINT_MODELS__;
  delete g.__SEED_ANALYZER_CAPABILITIES__;
});

describe('mockGetAnalyzerModels (#3084)', () => {
  it('lists one group per saved endpoint with seeded models and the W3 test plan', async () => {
    (globalThis as Record<string, unknown>).__SEED_ENDPOINT_MODELS__ = { 'lab-server': ['qwen3-30b'] };
    const catalog = await mockGetAnalyzerModels(false, { analyzerEndpoints: [endpoint], analyzerCapabilitiesByModel: {}, apiKeyStatus: 'unset' });
    const group = catalog.groups.find((g) => g.kind === 'endpoint');
    expect(group).toMatchObject({ id: 'lab-server', label: 'Lab server', status: 'ok' });
    expect(group?.models[0]).toMatchObject({ id: 'openai:lab-server::qwen3-30b', label: 'qwen3-30b', engine: 'openai', testPlan: { configured: 2, all: 3, attempts: 3 } });
    expect(Object.keys(catalog)).toEqual(['groups']);
    expect(catalog.groups.find((g) => g.kind === 'gemini')).toMatchObject({ status: 'fallback', models: [] });
  });

  it('offers reasoning levels per engine, control style and Test record, as the server catalog does (#3084 PR 5a)', async () => {
    (globalThis as Record<string, unknown>).__SEED_ENDPOINT_MODELS__ = { 'lab-server': ['qwen3-30b'] };
    const source = { analyzerEndpoints: [{ ...endpoint, reasoningStyle: 'enable_thinking' as const }], analyzerCapabilitiesByModel: {}, apiKeyStatus: 'set' as const };
    const catalog = await mockGetAnalyzerModels(false, source);
    expect(catalog.groups.find((g) => g.kind === 'ollama')?.models[0].offeredReasoningLevels).toEqual(['model-default', 'off', 'on']);
    expect(catalog.groups.find((g) => g.kind === 'gemini')?.models[0].offeredReasoningLevels).toEqual(['model-default', 'minimal', 'low', 'medium', 'high']);
    expect(catalog.groups.find((g) => g.kind === 'endpoint')?.models[0].offeredReasoningLevels).toEqual(['model-default', 'off', 'on']);
    /* The plan counts the level step: configured = control + the level when it differs; all = control + 5 other levels + 2 mode checks. */
    expect(catalog.groups.find((g) => g.kind === 'ollama')?.models[0].testPlan).toMatchObject({ configured: 2, all: 8 });
    /* A named Ollama level is offered exactly when that model's own Test record accepted it. */
    const rec: ModelCapabilityRecord = { serverUrl: 'http://localhost:11434', testedAt: '2026-09-11T10:00:00.000Z', control: { ok: true }, structuredOutput: {}, reasoning: { low: 'accepted' } };
    const tested = await mockGetAnalyzerModels(false, { ...source, analyzerCapabilitiesByModel: { 'qwen3.5:4b': rec } });
    expect(tested.groups.find((g) => g.kind === 'ollama')?.models[0].offeredReasoningLevels).toEqual(['model-default', 'off', 'on', 'low']);
  });

  it('labels from a seeded Test record for the same server URL', async () => {
    const rec: ModelCapabilityRecord = { serverUrl: 'http://127.0.0.1:8080/v1', testedAt: '2026-09-11T10:00:00.000Z', control: { ok: true }, structuredOutput: { schema: { 'model-default': 'ignored' } }, reasoning: {} };
    (globalThis as Record<string, unknown>).__SEED_ENDPOINT_MODELS__ = { 'lab-server': ['qwen3-30b'] };
    (globalThis as Record<string, unknown>).__SEED_ANALYZER_CAPABILITIES__ = { 'openai:lab-server::qwen3-30b': rec };
    const catalog = await mockGetAnalyzerModels(false, { analyzerEndpoints: [endpoint], analyzerCapabilitiesByModel: {}, apiKeyStatus: 'unset' });
    const entry = catalog.groups.find((g) => g.kind === 'endpoint')?.models[0];
    expect(entry?.capability).toEqual(rec);
    expect(entry?.structuredOutput.label).toBe('schema (not enforced)');
    expect(entry?.structuredOutput.outcome).toBe('ignored');
  });

  it('reports an off-mode endpoint as accepted after a passing Test with no off entry (#3570)', async () => {
    const rec: ModelCapabilityRecord = { serverUrl: 'http://127.0.0.1:8080/v1', testedAt: '2026-09-11T10:00:00.000Z', control: { ok: true }, structuredOutput: { schema: { 'model-default': 'enforced' } }, reasoning: {} };
    (globalThis as Record<string, unknown>).__SEED_ENDPOINT_MODELS__ = { 'lab-server': ['qwen3-30b'] };
    (globalThis as Record<string, unknown>).__SEED_ANALYZER_CAPABILITIES__ = { 'openai:lab-server::qwen3-30b': rec };
    const catalog = await mockGetAnalyzerModels(false, { analyzerEndpoints: [{ ...endpoint, structuredOutput: 'off' }], analyzerCapabilitiesByModel: {}, apiKeyStatus: 'unset' });
    expect(catalog.groups.find((g) => g.kind === 'endpoint')?.models[0].structuredOutput.outcome).toBe('accepted');
  });

  it('carries the payload label parts: + custom params, and a payload output cap (#3084 wave 5b)', async () => {
    (globalThis as Record<string, unknown>).__SEED_ENDPOINT_MODELS__ = { lab: ['qwen3-30b'] };
    const source = {
      analyzerEndpoints: [{ ...endpoint, id: 'lab', extraParams: { min_p: 0.05 } }],
      analyzerCapabilitiesByModel: {},
      apiKeyStatus: 'unset' as const,
      analyzerExtraParamsByEngine: { ollama: { options: { num_predict: 2048 } } },
    };
    const catalog = await mockGetAnalyzerModels(false, source);
    expect(catalog.groups.find((g) => g.kind === 'ollama')?.models[0].requestControlLabelParts).toEqual(['+ custom params', 'max output set by custom params']);
    expect(catalog.groups.find((g) => g.kind === 'endpoint')?.models[0].requestControlLabelParts).toEqual(['+ custom params']);
  });

  it('#6658 - the Gemini entry shows both modes and a normal test records both', async () => {
    const source = { analyzerEndpoints: [], analyzerCapabilitiesByModel: {}, apiKeyStatus: 'set' as const };
    const entry = async () => (await mockGetAnalyzerModels(false, source)).groups.find((g) => g.kind === 'gemini')!.models[0];
    expect((await entry()).structuredOutput).toEqual({ mode: 'json', dropped: [], label: 'json (short replies: schema)', shortReply: { mode: 'schema', label: 'schema' } });
    expect((await entry()).testPlan.configured).toBe(2 + 1);
    /* The mock Test reads the saved settings, so the key has to be saved. */
    await mockPutGeminiKey('k');
    const record = await mockTestAnalyzerModel({ modelId: 'gemini-3.5-flash-lite', scope: 'configured' });
    await mockPutGeminiKey(null);
    expect(record.structuredOutput).toEqual({ json: { 'model-default': 'accepted' }, schema: { 'model-default': 'enforced' } });
  });

  it('mockTestAnalyzerModel returns a record for the configured mode, filed under the level the engine sends', async () => {
    const local = await mockTestAnalyzerModel({ modelId: 'qwen3.5:4b', scope: 'configured' });
    expect(local.control).toEqual({ ok: true });
    expect(local.structuredOutput.schema).toEqual({ off: 'enforced' });
  });
});
