import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  chosenLocalModelUnderGemini,
  getAutomaticAnalysisModel,
  getResolvedGeminiAnalysisModel,
  getResolvedOllamaModel,
} from './ollama-resolved.js';
import { getKnob } from './registry.js';
import { configValue } from './resolver.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { inferEngineFromModelId } from '../analyzer/model-id.js';

describe('getResolvedOllamaModel — endpoint ids never reach Ollama (#3084 PR 3a, re-pin A3)', () => {
  const saved = process.env.OLLAMA_MODEL;
  afterEach(() => {
    if (saved === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = saved;
    _resetUserSettingsCache();
  });

  /* This resolver also feeds Ollama health, inventory and persona probes, so it
     never returns an endpoint id. It is NOT what a run falls back to: selection
     refuses a saved endpoint default as analyzer-endpoint-missing before it
     reads this resolver (Task 3a.2, `a saved endpoint default is refused…`). */
  it('never returns a saved openai:<endpoint>::<model> default as the Ollama tag (the "step 1" tier)', () => {
    delete process.env.OLLAMA_MODEL;
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'openai:lab::qwen3:30b' });
    expect(inferEngineFromModelId(getResolvedOllamaModel())).not.toBe('openai');
  });

  it('keeps a saved Ollama tag named openai:latest (the "step 1" tier)', () => {
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'openai:latest' });
    expect(getResolvedOllamaModel()).toBe('openai:latest');
  });

  it('ignores an endpoint id in OLLAMA_MODEL (env), falling back to the registry default (#3084 P23)', () => {
    /* #3084 A3 review — main's own "step 2" (configValue('analyzer.ollama.model'),
       env OLLAMA_MODEL -> saved Advanced override -> registry default) has the
       SAME bug this task exists to fix, in a different shape: it never
       checks whether the RESOLVED value is an endpoint id at all. This test
       drives the env tier; the next drives the override tier — A3 explicitly
       calls out that the override tier needs its own test, not just env.

       _resetUserSettingsCache (cached=null) simulates "no saved settings yet"
       so getCachedDefaultAnalysisModelIfSet() returns undefined and step 1
       (defaultAnalysisModel) doesn't shadow the env tier at step 2. */
    _resetUserSettingsCache();
    delete process.env.OLLAMA_MODEL;
    const unset = getResolvedOllamaModel();
    process.env.OLLAMA_MODEL = 'openai:lab::qwen3:30b';
    expect(getResolvedOllamaModel()).toBe(unset);
    process.env.OLLAMA_MODEL = 'openai:latest';
    expect(getResolvedOllamaModel()).toBe('openai:latest');
  });

  it('ignores an endpoint id in the saved Advanced Settings override (analyzer.ollama.model), falling back to the registry default (#3084 A3)', () => {
    delete process.env.OLLAMA_MODEL;
    /* defaultAnalysisModel:'' keeps step 1 from shadowing the override tier
       at step 2 — the point of this test is that the override IS reached but
       refused when it holds an endpoint id. */
    _setUserSettingsCacheForTest({ defaultAnalysisModel: '', configOverrides: { 'analyzer.ollama.model': 'openai:lab::qwen3:30b' } });
    const withEndpointOverride = getResolvedOllamaModel();
    expect(inferEngineFromModelId(withEndpointOverride)).not.toBe('openai');
    _setUserSettingsCacheForTest({});
    expect(withEndpointOverride).toBe(getResolvedOllamaModel()); // same as the registry default, unset
    _setUserSettingsCacheForTest({ defaultAnalysisModel: '', configOverrides: { 'analyzer.ollama.model': 'llama2' } });
    expect(getResolvedOllamaModel()).toBe('llama2:latest'); // a real Ollama tag override still works
  });
});

describe('getAutomaticAnalysisModel — what an unchosen model resolves to (#5127, plan 301 Task 4)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetUserSettingsCache();
  });

  const chosen = 'chosen:tag';
  const override = { 'analyzer.ollama.model': 'override:tag' };

  it("('local') follows OLLAMA_MODEL over the override, ignoring a chosen defaultAnalysisModel", () => {
    vi.stubEnv('OLLAMA_MODEL', 'some:tag');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: chosen, configOverrides: override });
    expect(getAutomaticAnalysisModel('local')).toBe('some:tag');
  });

  it("('local') follows the Advanced Settings override when OLLAMA_MODEL is unset", () => {
    vi.stubEnv('OLLAMA_MODEL', undefined);
    _setUserSettingsCacheForTest({ defaultAnalysisModel: chosen, configOverrides: override });
    expect(getAutomaticAnalysisModel('local')).toBe('override:tag');
  });

  it("('local') falls back to the registry default with neither set", () => {
    vi.stubEnv('OLLAMA_MODEL', undefined);
    _setUserSettingsCacheForTest({ defaultAnalysisModel: chosen });
    expect(getAutomaticAnalysisModel('local')).toBe(getKnob('analyzer.ollama.model')!.default);
  });

  it("('local') gives the registry default for an endpoint id in OLLAMA_MODEL", () => {
    vi.stubEnv('OLLAMA_MODEL', 'openai:lab::qwen3:30b');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: chosen });
    expect(getAutomaticAnalysisModel('local')).toBe(getKnob('analyzer.ollama.model')!.default);
  });

  it("('gemini') returns the analyzer.gemini.model value", () => {
    vi.stubEnv('GEMINI_MODEL', 'gemma-4-31b-it');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: chosen });
    expect(getAutomaticAnalysisModel('gemini')).toBe(configValue<string>('analyzer.gemini.model'));
    expect(getAutomaticAnalysisModel('gemini')).toBe('gemma-4-31b-it');
  });

  it("('openai') returns null: there is no automatic endpoint model", () => {
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'openai:lab::m' });
    expect(getAutomaticAnalysisModel('openai')).toBeNull();
  });
});

describe('a tagless Ollama model resolves as the name Ollama reports (#5127, plan 301 Task 5)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetUserSettingsCache();
  });

  it('N1: OLLAMA_MODEL=llama2 resolves as llama2:latest, a local model', () => {
    vi.stubEnv('OLLAMA_MODEL', 'llama2');
    _resetUserSettingsCache();
    expect(getResolvedOllamaModel()).toBe('llama2:latest');
    expect(inferEngineFromModelId(getResolvedOllamaModel())).toBe('local');
  });

  it('N2: a library/llama2 Advanced Settings override resolves as llama2:latest', () => {
    vi.stubEnv('OLLAMA_MODEL', undefined);
    _setUserSettingsCacheForTest({
      defaultAnalysisModel: '',
      configOverrides: { 'analyzer.ollama.model': 'library/llama2' },
    });
    expect(getResolvedOllamaModel()).toBe('llama2:latest');
  });

  it('N3: an endpoint id in OLLAMA_MODEL still gives the registry default', () => {
    vi.stubEnv('OLLAMA_MODEL', 'openai:lab::m');
    _resetUserSettingsCache();
    expect(getResolvedOllamaModel()).toBe(getKnob('analyzer.ollama.model')!.default);
  });

  it("N4: getAutomaticAnalysisModel('local') reports llama2:latest for OLLAMA_MODEL=llama2", () => {
    vi.stubEnv('OLLAMA_MODEL', 'llama2');
    _resetUserSettingsCache();
    expect(getAutomaticAnalysisModel('local')).toBe('llama2:latest');
  });

  it('N5: a chosen defaultAnalysisModel is untouched by the rule', () => {
    vi.stubEnv('OLLAMA_MODEL', 'llama2');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'gemma3:12b' });
    expect(getResolvedOllamaModel()).toBe('gemma3:12b');
  });
});

describe('the Gemini engine reads the picked model (#5127, plan 301 Task 6)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetUserSettingsCache();
  });

  it('G1: a picked Gemini model beats GEMINI_MODEL', () => {
    vi.stubEnv('GEMINI_MODEL', 'gemma-4-31b-it');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'gemini-3.6-flash' });
    expect(getResolvedGeminiAnalysisModel()).toBe('gemini-3.6-flash');
  });

  it('G2: a saved Ollama tag is not a Gemini model, so GEMINI_MODEL wins', () => {
    vi.stubEnv('GEMINI_MODEL', 'gemma-4-31b-it');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'qwen3.5:4b' });
    expect(getResolvedGeminiAnalysisModel()).toBe('gemma-4-31b-it');
  });

  it('G3: a saved endpoint id is not a Gemini model, so GEMINI_MODEL wins', () => {
    vi.stubEnv('GEMINI_MODEL', 'gemma-4-31b-it');
    _setUserSettingsCacheForTest({ defaultAnalysisModel: 'openai:lab::qwen3-30b' });
    expect(getResolvedGeminiAnalysisModel()).toBe('gemma-4-31b-it');
  });

  it.each([
    ['gemini', 'qwen3.5:4b', 'qwen3.5:4b'],
    ['local', 'qwen3.5:4b', null],
    ['gemini', 'gemini-3.6-flash', null],
    ['gemini', 'openai:lab::qwen3-30b', null],
    ['openai', 'qwen3.5:4b', null],
  ] as const)('G7: chosenLocalModelUnderGemini() for engine %s with %s saved is %s', (analysisEngine, defaultAnalysisModel, expected) => {
    _setUserSettingsCacheForTest({ analysisEngine, defaultAnalysisModel });
    expect(chosenLocalModelUnderGemini()).toBe(expected);
  });
});
