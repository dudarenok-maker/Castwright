/* #6222 — the mock settings response reports who writes voice descriptions, as the server does. */

import { describe, it, expect, afterAll, vi } from 'vitest';

vi.stubEnv('VITE_USE_MOCKS', 'true');
const { api: mockApi, _resetMockConfig } = await import('./api');

const KNOB = 'analyzer.personaGeneration.engine';

const pickerLabel = async () =>
  (await mockApi.getConfig()).values[KNOB].analyzerEngine?.optionLabels.auto;

describe('mock personaWriter', () => {
  afterAll(async () => {
    await mockApi.putGeminiKey(null);
    _resetMockConfig();
  });

  it('keyless gives the local writer, saving a key gives Gemini, removing it goes back', async () => {
    const local = { engine: 'local', label: 'Ollama, qwen3.5:4b', problem: null, choice: 'automatic' };
    expect((await mockApi.getUserSettings()).personaWriter).toMatchObject(local);
    expect(await pickerLabel()).toBe('Automatic: Ollama, qwen3.5:4b');

    const saved = await mockApi.putGeminiKey('test-key');
    expect(saved.personaWriter).toMatchObject({ engine: 'gemini', label: 'Gemini' });
    expect(await pickerLabel()).toBe('Automatic: Gemini');

    expect((await mockApi.putGeminiKey(null)).personaWriter).toMatchObject(local);
  });
});
