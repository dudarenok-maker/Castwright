/* #6222 — which model writes voice descriptions. The settings, the registry and the resolver
   are all real: nothing here is mocked, and the settings file is a temporary one. */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';

const { settingsDir, previousSettingsFile } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const settingsDir = mkdtempSync(join(tmpdir(), 'persona-selection-'));
  const previousSettingsFile = process.env.USER_SETTINGS_FILE;
  process.env.USER_SETTINGS_FILE = join(settingsDir, 'user-settings.json');
  return { settingsDir, previousSettingsFile };
});

import {
  NO_PERSONA_WRITER,
  PERSONA_GEMINI_NEEDS_KEY,
  generateVoiceStylePersona,
  personaSharesGpu,
  resolveAutomaticPersonaSelection,
  resolvePersonaSelection,
} from './voice-style.js';
import { OllamaTransport } from './transports/ollama-transport.js';
import { OpenAITransport } from './transports/openai-transport.js';
import {
  _resetUserSettingsCache,
  mutateUserSettings,
  writeConfigOverride,
  writeGeminiApiKey,
  writeUserSettings,
} from '../workspace/user-settings.js';
import { applyCreate, applyKey, applyUpdate } from '../workspace/analyzer-endpoints.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';

const ENGINE = 'analyzer.personaGeneration.engine';
const LAB = { id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 };

const GEMINI = { engine: 'gemini', model: 'gemini-3.1-flash-lite' };
const OLLAMA = { engine: 'local', model: 'env-model:7b' };
const ENDPOINT = { engine: 'openai', endpointId: 'lab', model: 'qwen3:30b' };
const NONE = { engine: null, problem: NO_PERSONA_WRITER };

beforeEach(() => {
  rmSync(settingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(settingsDir, { recursive: true });
  _resetUserSettingsCache();
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('PERSONA_GEN_ENGINE', '');
  vi.stubEnv('PERSONA_GEN_LOCAL_MODEL', '');
  vi.stubEnv('VOICE_STYLE_MODEL', '');
  vi.stubEnv('OLLAMA_MODEL', 'env-model:7b');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  _resetUserSettingsCache();
});
afterAll(() => {
  rmSync(settingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (previousSettingsFile === undefined) delete process.env.USER_SETTINGS_FILE;
  else process.env.USER_SETTINGS_FILE = previousSettingsFile;
});

async function analysisOn(analysisEngine: 'local' | 'gemini' | 'openai', defaultAnalysisModel: string | null = null) {
  await writeUserSettings({ analysisEngine, defaultAnalysisModel });
  /* Endpoints are saved only by their own writers, the ones the routes use. */
  await mutateUserSettings((s) => applyCreate(s, LAB));
}

describe('nothing chosen: a Gemini key decides, else the analysis model (design section 1)', () => {
  it('a Gemini key gives Gemini with the voice-style model, whatever analyses books', async () => {
    await analysisOn('local');
    await writeGeminiApiKey('saved-key');
    expect(resolvePersonaSelection()).toEqual(GEMINI);
  });

  it('no key, analysis on Ollama: that model', async () => {
    await analysisOn('local', 'chosen:4b');
    expect(resolvePersonaSelection()).toEqual({ engine: 'local', model: 'chosen:4b' });
  });

  it('no key, analysis on Ollama with "Persona local model" set: that one', async () => {
    await analysisOn('local', 'chosen:4b');
    vi.stubEnv('PERSONA_GEN_LOCAL_MODEL', 'persona:9b');
    expect(resolvePersonaSelection()).toEqual({ engine: 'local', model: 'persona:9b' });
  });

  it('no key, a local model picked under the Gemini engine: that model', async () => {
    await analysisOn('gemini', 'picked:4b');
    expect(resolvePersonaSelection()).toEqual({ engine: 'local', model: 'picked:4b' });
  });

  it('no key, a saved endpoint model: that endpoint and model', async () => {
    await analysisOn('openai', 'openai:lab::qwen3:30b');
    expect(resolvePersonaSelection()).toEqual(ENDPOINT);
  });

  it('a Gemini model saved under the local engine gives the automatic Ollama model', async () => {
    await analysisOn('local', 'gemini-3.1-pro');
    expect(resolvePersonaSelection()).toEqual(OLLAMA);
  });

  it('an endpoint whose key belongs to another host stays that endpoint', async () => {
    await analysisOn('openai', 'openai:lab::qwen3:30b');
    await mutateUserSettings((s) => applyKey(s, 'lab', 'sk-test'));
    /* Moving the endpoint leaves the key bound to the old host. */
    await mutateUserSettings((s) => applyUpdate(s, 'lab', { ...LAB, baseUrl: 'http://10.0.0.9:18080/v1' }));
    expect(resolvePersonaSelection()).toEqual(ENDPOINT);
  });

  it.each([
    ['analysis set to Gemini with no key', 'gemini', null],
    ['an endpoint engine with no model', 'openai', null],
    ['a deleted endpoint', 'openai', 'openai:gone::m'],
    ['an endpoint id saved under the local engine', 'local', 'openai:lab::m'],
  ] as const)('no writer: %s', async (_name, engine, model) => {
    await analysisOn(engine, model);
    expect(resolvePersonaSelection()).toEqual(NONE);
  });
});

describe('effect on existing installs', () => {
  it('key present, engine never chosen: Gemini', async () => {
    await analysisOn('local');
    vi.stubEnv('GEMINI_API_KEY', 'env-key');
    expect(resolvePersonaSelection()).toEqual(GEMINI);
  });

  it('no key, engine never chosen: the default analysis model', async () => {
    await analysisOn('local');
    expect(resolvePersonaSelection()).toEqual(OLLAMA);
  });

  it('no key, PERSONA_GEN_ENGINE=gemini from the environment counts as not chosen', async () => {
    await analysisOn('local');
    vi.stubEnv('PERSONA_GEN_ENGINE', 'gemini');
    expect(resolvePersonaSelection()).toEqual(OLLAMA);
  });

  it('PERSONA_GEN_ENGINE=gemini with a key is Gemini', async () => {
    await analysisOn('local');
    vi.stubEnv('PERSONA_GEN_ENGINE', 'gemini');
    vi.stubEnv('GEMINI_API_KEY', 'env-key');
    expect(resolvePersonaSelection()).toEqual(GEMINI);
  });

  it('gemini saved in Advanced settings with no key is not replaced, and says what to do', async () => {
    await analysisOn('local');
    await writeConfigOverride(ENGINE, 'gemini');
    expect(resolvePersonaSelection()).toEqual({ engine: null, problem: PERSONA_GEMINI_NEEDS_KEY });
  });

  it('any other engine chosen stays that engine, key or not', async () => {
    await analysisOn('gemini');
    await writeConfigOverride(ENGINE, 'local');
    expect(resolvePersonaSelection()).toEqual(OLLAMA);
    await writeGeminiApiKey('saved-key');
    expect(resolvePersonaSelection()).toEqual(OLLAMA);
    await writeConfigOverride(ENGINE, 'openai:lab::qwen3:30b');
    expect(resolvePersonaSelection()).toEqual(ENDPOINT);
  });

  it('no key, analysis set to Gemini: no writer, with a text that says what to do', async () => {
    await analysisOn('gemini');
    expect(resolvePersonaSelection()).toEqual({
      engine: null,
      problem:
        'No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager.',
    });
    expect(PERSONA_GEMINI_NEEDS_KEY).toBe(
      'Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings.',
    );
  });
});

describe('the value auto', () => {
  it('saved auto resolves as Automatic, not as Gemini', async () => {
    await analysisOn('local');
    await writeConfigOverride(ENGINE, 'auto');
    expect(resolvePersonaSelection()).toEqual(OLLAMA);
  });

  it('PERSONA_GEN_ENGINE=auto resolves as Automatic', async () => {
    await analysisOn('openai', 'openai:lab::qwen3:30b');
    vi.stubEnv('PERSONA_GEN_ENGINE', 'auto');
    expect(resolvePersonaSelection()).toEqual(ENDPOINT);
  });

  it('resolveAutomaticPersonaSelection ignores what is chosen', async () => {
    await analysisOn('local');
    await writeConfigOverride(ENGINE, 'openai:lab::qwen3:30b');
    expect(resolveAutomaticPersonaSelection()).toEqual(OLLAMA);
    await writeGeminiApiKey('saved-key');
    expect(resolveAutomaticPersonaSelection()).toEqual(GEMINI);
  });
});

describe('with no writer', () => {
  it('personaSharesGpu is false', async () => {
    await analysisOn('gemini');
    expect(personaSharesGpu(resolvePersonaSelection())).toBe(false);
  });

  it.each([
    ['nothing to write with', null, NO_PERSONA_WRITER],
    ['saved gemini without a key', 'gemini', PERSONA_GEMINI_NEEDS_KEY],
  ] as const)('generateVoiceStylePersona throws the problem and sends nothing: %s', async (_name, saved, problem) => {
    await analysisOn('gemini');
    if (saved) await writeConfigOverride(ENGINE, saved);
    const ollama = vi.spyOn(OllamaTransport.prototype, 'send');
    const openai = vi.spyOn(OpenAITransport.prototype, 'send');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(generateVoiceStylePersona({ id: 'miner', name: 'Old Tom' } as CastCharacter, {}, resolvePersonaSelection())).rejects.toThrow(
      new Error(problem),
    );
    expect(ollama).not.toHaveBeenCalled();
    expect(openai).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
