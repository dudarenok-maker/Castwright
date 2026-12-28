import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolveDefaultAnalysisTarget } from './default-analysis-target.js';
import { selectAnalyzer } from './index.js';
import { AnalyzerEndpointMissingError } from './errors.js';
import {
  _resetUserSettingsCache,
  _setUserSettingsCacheForTest,
} from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';

const LAB = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 });

const NO_KEY_MESSAGE =
  'GEMINI_API_KEY is required when analyzer engine is Gemini. ' +
  'Set it in Admin → Model Manager → Gemini API key, ' +
  'or in server/.env for CI / power users.';

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return null;
}

beforeEach(() => {
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GEMINI_MODEL', 'gemini-from-env');
  vi.stubEnv('OLLAMA_MODEL', 'env-model:7b');
});
afterEach(() => {
  vi.unstubAllEnvs();
  _resetUserSettingsCache();
});

describe('resolveDefaultAnalysisTarget — targets (#6222)', () => {
  it('a local model picked under the Gemini engine runs locally, key or no key', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'gemini', defaultAnalysisModel: 'picked:4b', geminiApiKey: 'k' });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'local', model: 'picked:4b' });
    _setUserSettingsCacheForTest({ analysisEngine: 'gemini', defaultAnalysisModel: 'picked:4b', geminiApiKey: null });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'local', model: 'picked:4b' });
  });

  it('local engine takes the chosen Ollama tag', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'local', defaultAnalysisModel: 'chosen:4b' });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'local', model: 'chosen:4b' });
  });

  it('local engine with nothing chosen takes the automatic Ollama model', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'local', defaultAnalysisModel: null });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'local', model: 'env-model:7b' });
  });

  it('gemini engine with a key takes the Gemini analysis model', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'gemini', defaultAnalysisModel: null, geminiApiKey: 'k' });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'gemini', model: 'gemini-from-env' });
    _setUserSettingsCacheForTest({ analysisEngine: 'gemini', defaultAnalysisModel: 'gemini-picked', geminiApiKey: 'k' });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'gemini', model: 'gemini-picked' });
  });

  it('openai engine with a saved endpoint names the endpoint and its model', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'openai', analyzerEndpoints: [LAB], defaultAnalysisModel: 'openai:lab::qwen3:30b' });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: 'openai', modelId: 'openai:lab::qwen3:30b', endpointId: 'lab', model: 'qwen3:30b' });
  });
});

describe('resolveDefaultAnalysisTarget — refusals, and selectAnalyzer() still throws the present error', () => {
  it('gemini engine without a key', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'gemini', defaultAnalysisModel: null, geminiApiKey: null });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: null, refusal: 'no-gemini-key' });
    const err = thrown(() => selectAnalyzer({}));
    expect((err as Error).constructor).toBe(Error);
    expect((err as Error).message).toBe(NO_KEY_MESSAGE);
  });

  const cases = [
    { name: 'openai engine, none chosen', engine: 'openai', saved: null, endpoints: [], endpointId: '', reason: 'none-chosen' },
    { name: 'openai engine, an Ollama tag chosen', engine: 'openai', saved: 'qwen3.5:4b', endpoints: [], endpointId: 'qwen3.5:4b', reason: 'not-an-endpoint' },
    { name: 'openai engine, endpoint not saved', engine: 'openai', saved: 'openai:gone::m', endpoints: [LAB], endpointId: 'gone', reason: 'not-saved' },
    { name: 'local engine, a saved endpoint id', engine: 'local', saved: 'openai:lab::m', endpoints: [LAB], endpointId: 'lab', reason: 'engine-mismatch' },
    { name: 'local engine, an unsaved endpoint id', engine: 'local', saved: 'openai:gone::m', endpoints: [LAB], endpointId: 'gone', reason: 'not-saved' },
  ] as const;

  it.each(cases)('$name', ({ engine, saved, endpoints, endpointId, reason }) => {
    _setUserSettingsCacheForTest({ analysisEngine: engine, defaultAnalysisModel: saved, analyzerEndpoints: [...endpoints] });
    expect(resolveDefaultAnalysisTarget()).toEqual({ engine: null, refusal: 'endpoint', endpointId, reason });
    const err = thrown(() => selectAnalyzer({}));
    expect(err).toBeInstanceOf(AnalyzerEndpointMissingError);
    expect(err).toMatchObject({ endpointId, source: 'settings', reason });
    expect((err as Error).message).toBe(new AnalyzerEndpointMissingError(endpointId, 'settings', reason).message);
  });
});
