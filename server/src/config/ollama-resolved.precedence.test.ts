/* #5127, plan 301 Task 1 — one test per tier of the analysis model precedence.
   The `it.fails` cases describe the bug: once the settings cache is warm, the
   factory `defaultAnalysisModel` shadows `OLLAMA_MODEL` and the
   `analyzer.ollama.model` Advanced Settings override. Plan 301 Task 7 flips
   them to `it`. Each `it.fails` body holds exactly one `expect`, last, so
   nothing else can satisfy it. */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { getResolvedOllamaModel } from './ollama-resolved.js';
import { getKnob } from './registry.js';
import {
  DEFAULT_USER_SETTINGS,
  USER_SETTINGS_PATH,
  _resetUserSettingsCache,
  _setUserSettingsCacheForTest,
  readUserSettings,
  writeUserSettings,
} from '../workspace/user-settings.js';

describe('getResolvedOllamaModel — precedence tiers (#5127)', () => {
  const saved = process.env.OLLAMA_MODEL;
  afterEach(() => {
    if (saved === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = saved;
    _resetUserSettingsCache();
    if (existsSync(USER_SETTINGS_PATH)) rmSync(USER_SETTINGS_PATH);
  });

  it.fails('P1: nothing chosen, OLLAMA_MODEL beats the factory default', () => {
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });
    process.env.OLLAMA_MODEL = 'some:tag';
    expect(getResolvedOllamaModel()).toBe('some:tag');
  });

  it.fails('P2: nothing chosen, the Advanced Settings override beats the factory default', () => {
    delete process.env.OLLAMA_MODEL;
    _setUserSettingsCacheForTest({
      ...DEFAULT_USER_SETTINGS,
      configOverrides: { 'analyzer.ollama.model': 'override:tag' },
    });
    expect(getResolvedOllamaModel()).toBe('override:tag');
  });

  it.fails('P3: nothing chosen, OLLAMA_MODEL beats the Advanced Settings override', () => {
    _setUserSettingsCacheForTest({
      ...DEFAULT_USER_SETTINGS,
      configOverrides: { 'analyzer.ollama.model': 'override:tag' },
    });
    process.env.OLLAMA_MODEL = 'some:tag';
    expect(getResolvedOllamaModel()).toBe('some:tag');
  });

  /* Cannot tell the two sources apart until Task 7: the factory field and the
     registry default are the same tag today. */
  it('P4: nothing chosen, no env, no override: the registry default', () => {
    delete process.env.OLLAMA_MODEL;
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });
    expect(getResolvedOllamaModel()).toBe(getKnob('analyzer.ollama.model')!.default);
  });

  it('P5: a chosen model beats both OLLAMA_MODEL and the override', () => {
    _setUserSettingsCacheForTest({
      ...DEFAULT_USER_SETTINGS,
      defaultAnalysisModel: 'gemma3:12b',
      configOverrides: { 'analyzer.ollama.model': 'override:tag' },
    });
    process.env.OLLAMA_MODEL = 'some:tag';
    expect(getResolvedOllamaModel()).toBe('gemma3:12b');
  });

  it.fails(
    'P6: a settings file with no model, read from disk, leaves OLLAMA_MODEL in charge',
    async () => {
      writeFileSync(USER_SETTINGS_PATH, JSON.stringify({ displayName: 'Scratch' }), 'utf8');
      _resetUserSettingsCache();
      await readUserSettings();
      process.env.OLLAMA_MODEL = 'some:tag';
      expect(getResolvedOllamaModel()).toBe('some:tag');
    },
  );

  /* Passes today for the wrong reason (any cached tag wins); it must still pass
     after Task 7, when only a deliberate pick of the factory tag may win. */
  it('P7: a deliberate pick of the factory model survives a re-read and beats OLLAMA_MODEL', async () => {
    await writeUserSettings({ defaultAnalysisModel: 'qwen3.5:4b' });
    _resetUserSettingsCache();
    await readUserSettings();
    process.env.OLLAMA_MODEL = 'some:tag';
    expect(getResolvedOllamaModel()).toBe('qwen3.5:4b');
  });
});
