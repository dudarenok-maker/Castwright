/* #6222 — the settings response reports who writes voice descriptions (`personaWriter`), and the
   persona engine picker gets the server-made "Automatic: ..." label. Real settings, registry and
   resolver on a temporary settings file; both routers, so a save through either is read back. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const KEY = 'test-persona-writer-secret-key';
const KNOB = 'analyzer.personaGeneration.engine';
const NONE =
  'No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager.';
const GEMINI_NEEDS_KEY =
  'Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings.';
const UNREADABLE =
  'Persona generation engine is set to an endpoint model that cannot be read. Pick the model again in Advanced settings.';
const LONG_ID = 'a'.repeat(41);
const ENV_KEYS = [
  'GEMINI_API_KEY',
  'PERSONA_GEN_ENGINE',
  'PERSONA_GEN_LOCAL_MODEL',
  'OLLAMA_MODEL',
  'ANALYZER_FALLBACK_TARGET',
];

let root: string;
let settingsPath: string;
let app: Express;
let us: typeof import('../workspace/user-settings.js');
let endpoints: typeof import('../workspace/analyzer-endpoints.js');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'castwright-persona-writer-route-'));
  settingsPath = join(root, 'user-settings.json');
  vi.stubEnv('USER_SETTINGS_FILE', settingsPath);
  vi.stubEnv('WORKSPACE_DIR', root);
  const [{ userSettingsRouter }, { configRouter }, settings, ep] = await Promise.all([
    import('./user-settings.js'),
    import('./config.js'),
    import('../workspace/user-settings.js'),
    import('../workspace/analyzer-endpoints.js'),
  ]);
  us = settings;
  endpoints = ep;
  app = express();
  app.use(express.json());
  app.use('/api/user/settings', userSettingsRouter);
  app.use('/api/config', configRouter);
});

afterAll(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  if (existsSync(settingsPath)) rmSync(settingsPath, { force: true });
  us._resetUserSettingsCache();
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function getWriter() {
  const res = await request(app).get('/api/user/settings');
  expect(res.status).toBe(200);
  expect(res.text).not.toContain(KEY);
  return res.body.personaWriter;
}

async function saveKey(key: string | null) {
  const res = await request(app).put('/api/user/settings/gemini-key').send({ key });
  expect(res.status).toBe(200);
  expect(res.text).not.toContain(KEY);
  return res.body.personaWriter;
}

async function saveSettings(patch: Record<string, unknown>) {
  const res = await request(app).put('/api/user/settings').send(patch);
  expect(res.status).toBe(200);
  return res.body.personaWriter;
}

async function saveConfig(patch: Record<string, unknown>) {
  const res = await request(app).put('/api/config').send(patch);
  expect(res.status).toBe(200);
  expect(res.text).not.toContain(KEY);
  return res.body.values;
}

async function pickerLabel() {
  const res = await request(app).get('/api/config');
  expect(res.status).toBe(200);
  expect(res.text).not.toContain(KEY);
  return res.body.values[KNOB].analyzerEngine.optionLabels.auto;
}

async function saveLabEndpoint() {
  const lab = endpoints.analyzerEndpointSchema.parse({
    id: 'lab',
    name: 'Lab',
    baseUrl: 'http://127.0.0.1:8080/v1',
    gpu: 'none',
    contextTokens: 32768,
  });
  await us.mutateUserSettings(() => ({ analyzerEndpoints: [lab] }));
}

describe('personaWriter in the settings response', () => {
  it('a fresh keyless install reports the local default analysis model', async () => {
    expect(await getWriter()).toEqual({
      engine: 'local',
      label: 'Ollama, qwen3.5:4b',
      problem: null,
      choice: 'automatic',
      lockedByEnv: false,
      sendsChapterTextOnFallback: false,
    });
    expect(await pickerLabel()).toBe('Automatic: Ollama, qwen3.5:4b');
  });

  it('saving a key reports Gemini and removing it goes back', async () => {
    expect(await saveKey(KEY)).toMatchObject({ engine: 'gemini', label: 'Gemini', problem: null, choice: 'automatic' });
    expect(await getWriter()).toMatchObject({ engine: 'gemini', label: 'Gemini' });
    expect(await saveKey(null)).toMatchObject({ engine: 'local', label: 'Ollama, qwen3.5:4b' });
    expect(await getWriter()).toMatchObject({ engine: 'local', label: 'Ollama, qwen3.5:4b' });
  });

  it('follows a changed default analysis model', async () => {
    expect(await saveSettings({ defaultAnalysisModel: 'llama3.1:8b' })).toMatchObject({
      engine: 'local',
      label: 'Ollama, llama3.1:8b',
    });
  });

  it('follows a changed analysis engine, naming a saved endpoint', async () => {
    await saveLabEndpoint();
    expect(
      await saveSettings({ analysisEngine: 'openai', defaultAnalysisModel: 'openai:lab::qwen3' }),
    ).toMatchObject({ engine: 'openai:lab::qwen3', label: 'Lab, qwen3', problem: null, choice: 'automatic' });
    expect(await pickerLabel()).toBe('Automatic: Lab, qwen3');
  });

  it('follows a persona engine changed through PUT /api/config', async () => {
    await saveLabEndpoint();
    await saveConfig({ [KNOB]: 'openai:lab::qwen3' });
    expect(await getWriter()).toMatchObject({ engine: 'openai:lab::qwen3', label: 'Lab, qwen3', choice: 'chosen' });
    await saveConfig({ [KNOB]: 'local' });
    expect(await getWriter()).toMatchObject({ engine: 'local', label: 'Ollama, qwen3.5:4b', choice: 'chosen' });
  });

  it('is still sent when there is no writer, with the problem', async () => {
    await saveSettings({ analysisEngine: 'gemini' });
    expect(await getWriter()).toEqual({
      engine: null,
      label: null,
      problem: NONE,
      choice: 'automatic',
      lockedByEnv: false,
      sendsChapterTextOnFallback: false,
    });
    expect(await pickerLabel()).toBe('Automatic: no model set up');
  });

  it('says Gemini needs a key when gemini was saved without one', async () => {
    await saveConfig({ [KNOB]: 'gemini' });
    expect(await getWriter()).toMatchObject({ engine: null, label: null, problem: GEMINI_NEEDS_KEY, choice: 'chosen' });
  });

  it('reports a value locked by the environment', async () => {
    process.env.PERSONA_GEN_ENGINE = 'local';
    expect(await getWriter()).toMatchObject({ engine: 'local', choice: 'chosen', lockedByEnv: true });
  });

  it('treats gemini from the environment without a key as automatic, still locked', async () => {
    process.env.PERSONA_GEN_ENGINE = 'gemini';
    expect(await getWriter()).toMatchObject({ engine: 'local', choice: 'automatic', lockedByEnv: true });
    process.env.GEMINI_API_KEY = KEY;
    expect(await getWriter()).toMatchObject({ engine: 'gemini', choice: 'chosen', lockedByEnv: true });
  });

  it('reports no writer for a chosen endpoint that is gone, naming its id', async () => {
    await saveLabEndpoint();
    await saveConfig({ [KNOB]: 'openai:lab::qwen3' });
    await us.mutateUserSettings(() => ({ analyzerEndpoints: [] }));
    expect(await getWriter()).toMatchObject({
      engine: null,
      label: null,
      problem:
        'Voice descriptions are set to the endpoint "lab", which no longer exists. Pick a model again in Advanced settings.',
      choice: 'chosen',
    });
  });

  it('for a gone endpoint locked by the environment, says to change the server/.env line', async () => {
    process.env.PERSONA_GEN_ENGINE = 'openai:lab::qwen3';
    expect(await getWriter()).toMatchObject({
      engine: null,
      label: null,
      problem:
        'Voice descriptions are set to the endpoint "lab", which no longer exists. Change or remove the PERSONA_GEN_ENGINE line in server/.env, then restart Castwright.',
      choice: 'chosen',
      lockedByEnv: true,
    });
  });

  /* So the "cannot be read" text never reaches a locked setting. */
  it('ignores an unusable endpoint model from the environment instead of locking to it', async () => {
    process.env.PERSONA_GEN_ENGINE = 'openai:lab::';
    expect(await getWriter()).toMatchObject({ choice: 'automatic', problem: null, lockedByEnv: false });
  });

  it('sendsChapterTextOnFallback is true with a key, the Gemini fallback and a local or endpoint primary', async () => {
    expect(await saveKey(KEY)).toMatchObject({ sendsChapterTextOnFallback: true });
    await saveLabEndpoint();
    expect(
      await saveSettings({ analysisEngine: 'openai', defaultAnalysisModel: 'openai:lab::qwen3' }),
    ).toMatchObject({ sendsChapterTextOnFallback: true });
  });

  it('sendsChapterTextOnFallback is false with the fallback off, a Gemini primary, or no key', async () => {
    expect(await getWriter()).toMatchObject({ sendsChapterTextOnFallback: false });
    await saveKey(KEY);
    await saveConfig({ 'analyzer.fallback.target': 'off' });
    expect(await getWriter()).toMatchObject({ sendsChapterTextOnFallback: false });
    await saveConfig({ 'analyzer.fallback.target': 'gemini' });
    expect(await saveSettings({ analysisEngine: 'gemini' })).toMatchObject({ sendsChapterTextOnFallback: false });
  });

  it('the Automatic label names Gemini while local is chosen and a key exists', async () => {
    await saveKey(KEY);
    const values = await saveConfig({ [KNOB]: 'local' });
    expect(values[KNOB].analyzerEngine.optionLabels).toEqual({ auto: 'Automatic: Gemini' });
    expect(await pickerLabel()).toBe('Automatic: Gemini');
    expect(await getWriter()).toMatchObject({ engine: 'local', choice: 'chosen' });
  });

  it.each([
    ['no model name', 'openai:lab::'],
    ['an endpoint id over 40 characters', `openai:${LONG_ID}::m`],
  ])('a persona engine override with %s reports no writer, not a 500', async (_what, value) => {
    await saveLabEndpoint();
    /* PUT /api/config refuses these, so only a hand-edited file or a direct call holds one. */
    const res = await request(app)
      .put('/api/user/settings')
      .send({ configOverrides: { [KNOB]: value } });
    expect(res.status).toBe(200);
    const expected = { engine: null, label: null, problem: UNREADABLE, choice: 'chosen' };
    expect(res.body.personaWriter).toMatchObject(expected);
    expect(await getWriter()).toMatchObject(expected);
  });

  it.each([
    ['no model name', 'openai:lab::'],
    ['an endpoint id over 40 characters', `openai:${LONG_ID}::m`],
  ])('a default analysis model with %s reports no writer, not a 500', async (_what, value) => {
    await saveLabEndpoint();
    const expected = { engine: null, label: null, problem: NONE, choice: 'automatic' };
    expect(await saveSettings({ analysisEngine: 'openai', defaultAnalysisModel: value })).toMatchObject(expected);
    expect(await getWriter()).toMatchObject(expected);
  });

  it('never puts the key in a response', async () => {
    await saveKey(KEY);
    for (const path of ['/api/user/settings', '/api/config']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(KEY);
    }
  });
});
