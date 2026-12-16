/* Tight schema tests for the user-settings document — pins plan 40's
   coverPickerDefaultTab field across schema parse, write+read round-trip,
   and legacy-file back-compat. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';

/* Pass-through spy on the one disk read readUserSettings() performs, so a test
   can assert whether a read hit the cache or re-parsed the file (#3175 P1 /
   Q2 test (a)). Behaviour is untouched — every call delegates to the real
   implementation; only the call count is observable. */
const diskRead = vi.hoisted(() => ({ spy: vi.fn() }));
vi.mock('./state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-io.js')>();
  diskRead.spy.mockImplementation(actual.readJsonWithRecovery);
  return { ...actual, readJsonWithRecovery: diskRead.spy };
});

import {
  DEFAULT_USER_SETTINGS,
  userSettingsSchema,
  getResolvedAutoStartSidecar,
  getResolvedGenerationWorkers,
  getResolvedAnalysisEngine,
  getResolvedAllowCloudFallback,
  getResolvedSidecarUrl,
  resolveUserSettingsPath,
  migrateLegacyUserSettings,
  _resetUserSettingsCache,
  _setUserSettingsCacheForTest,
  modelCapabilityRecordSchema,
  readUserSettings,
  writeAnalyzerCapabilityRecord,
  primeUserSettingsCacheReadOnly,
  getCachedUserSettings,
  USER_SETTINGS_PATH,
  writeUserSettings,
  normalizeAnalysisModelChoice,
  OLDER_BUILD_ANALYSIS_MODEL_FILL,
  writeGeminiApiKey,
  writeSetupCompletedAt,
  writeTourCompletedAt,
  writeUpgradeMeta,
  mutateUserSettings,
  invalidEndpointsArchivePath,
  droppedEndpointEntriesAcknowledgedPath,
} from './user-settings.js';
import { getResolvedOllamaUrl, getResolvedOllamaModel } from '../config/ollama-resolved.js';
import { setMissingWaitMsForTests } from './state-io.js';

let workspaceRoot: string;

/* A fixture file in the shape production writes (#2639): stamped
   `schemaVersion: 2`, and with no `sidecarUrl` key when nobody chose one. The
   analysis model likewise (#5127): no key when nobody chose one, and the
   disk-only marker beside a chosen one. A fixture meant to be a legacy file
   spells the factory URL and omits the stamp instead, and says so. */
function settingsFile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const file: Record<string, unknown> = { ...DEFAULT_USER_SETTINGS, schemaVersion: 2, ...overrides };
  if (file.sidecarUrl === null) delete file.sidecarUrl;
  if (file.defaultAnalysisModel === null) delete file.defaultAnalysisModel;
  if (typeof file.defaultAnalysisModel === 'string') file.defaultAnalysisModelChosen = true;
  return file;
}

beforeEach(() => {
  /* Planted foreign markers read as live writers; these tests assert what
     happens after the reader's wait, not the wait itself. */
  setMissingWaitMsForTests(50);
  workspaceRoot = mkdtempSync(join(tmpdir(), 'user-settings-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
});

afterEach(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.LOCAL_TTS_PORT;
  delete process.env.LOCAL_TTS_URL;
});

describe('userSettingsSchema — defaultThemePreference (plan 41)', () => {
  it("defaults to 'system' on a fresh user-settings document", () => {
    expect(DEFAULT_USER_SETTINGS.defaultThemePreference).toBe('system');
  });

  it("accepts 'light', 'dark', and 'system'", () => {
    for (const value of ['light', 'dark', 'system'] as const) {
      expect(
        userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, defaultThemePreference: value })
          .defaultThemePreference,
      ).toBe(value);
    }
  });

  it("rejects unknown values such as 'sepia'", () => {
    expect(() =>
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, defaultThemePreference: 'sepia' }),
    ).toThrow();
  });

  it('treats the field as optional — legacy settings files without it parse cleanly', () => {
    const { defaultThemePreference: _defaultThemePreference, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse(legacy);
    expect(parsed.defaultThemePreference).toBeUndefined();
  });

  it('round-trips through writeUserSettings + readUserSettings', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    const before = await mod.readUserSettings();
    try {
      const updated = await mod.writeUserSettings({ defaultThemePreference: 'dark' });
      expect(updated.defaultThemePreference).toBe('dark');
      mod._resetUserSettingsCache();
      const reread = await mod.readUserSettings();
      expect(reread.defaultThemePreference).toBe('dark');
    } finally {
      await mod.writeUserSettings({
        defaultThemePreference: before.defaultThemePreference ?? 'system',
      });
      mod._resetUserSettingsCache();
    }
  });
});

describe('analysisEngine default + resolution (Part 0 — local-by-default)', () => {
  beforeEach(() => {
    _resetUserSettingsCache();
    delete process.env.ANALYZER;
  });

  afterEach(() => {
    _resetUserSettingsCache();
    delete process.env.ANALYZER;
  });

  it('DEFAULT_USER_SETTINGS defaults the engine to local (was gemini)', () => {
    expect(DEFAULT_USER_SETTINGS.analysisEngine).toBe('local');
  });

  it('DEFAULT_USER_SETTINGS chooses no analysis model (#5127)', () => {
    expect(DEFAULT_USER_SETTINGS.defaultAnalysisModel).toBeNull();
  });

  it('a legacy file MISSING analysisEngine backfills to local via DEFAULT', () => {
    const { analysisEngine: _drop, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, ...legacy });
    expect(parsed.analysisEngine).toBe('local');
  });

  it('a corrupt analysisEngine value → all-DEFAULT (local), never gemini', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({  analysisEngine: 'cloud' })),
    );
    try {
      const settings = await mod.readUserSettings();
      expect(settings.analysisEngine).toBe('local');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  it('getResolvedAnalysisEngine returns local on a cold cache', () => {
    expect(getResolvedAnalysisEngine()).toBe('local');
  });

  it('getResolvedAnalysisEngine returns the cached saved engine (gemini)', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'gemini' });
    expect(getResolvedAnalysisEngine()).toBe('gemini');
  });

  it('ANALYZER env no longer selects the engine — a saved local wins over ANALYZER=gemini', () => {
    _setUserSettingsCacheForTest({ analysisEngine: 'local' });
    process.env.ANALYZER = 'gemini';
    expect(getResolvedAnalysisEngine()).toBe('local');
  });

  it('ANALYZER=gemini in env is inert on a cold cache too (env retired) → local', () => {
    process.env.ANALYZER = 'gemini';
    expect(getResolvedAnalysisEngine()).toBe('local');
  });
});

describe('allowCloudFallback (Part 1 — opt-out cloud fallback gate)', () => {
  beforeEach(() => {
    _resetUserSettingsCache();
    delete process.env.ANALYZER_ALLOW_CLOUD_FALLBACK;
  });

  afterEach(() => {
    _resetUserSettingsCache();
    delete process.env.ANALYZER_ALLOW_CLOUD_FALLBACK;
  });

  it('defaults to true on a fresh user-settings document (non-breaking opt-out)', () => {
    expect(DEFAULT_USER_SETTINGS.allowCloudFallback).toBe(true);
  });

  it('a legacy file missing the field parses to true via the zod default', () => {
    const { allowCloudFallback: _drop, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse(legacy);
    expect(parsed.allowCloudFallback).toBe(true);
  });

  it('accepts an explicit false (strict-local opt-out)', () => {
    const parsed = userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, allowCloudFallback: false });
    expect(parsed.allowCloudFallback).toBe(false);
  });

  it('getResolvedAllowCloudFallback returns true on a cold cache', () => {
    expect(getResolvedAllowCloudFallback()).toBe(true);
  });

  it('a saved false wins over the default', () => {
    _setUserSettingsCacheForTest({ allowCloudFallback: false });
    expect(getResolvedAllowCloudFallback()).toBe(false);
  });

  it('ANALYZER_ALLOW_CLOUD_FALLBACK=0 is a PRE-CACHE under-ride that forces off', () => {
    process.env.ANALYZER_ALLOW_CLOUD_FALLBACK = '0';
    expect(getResolvedAllowCloudFallback()).toBe(false);
  });

  it('a saved value (true) wins over the env under-ride once the cache is warm', () => {
    _setUserSettingsCacheForTest({ allowCloudFallback: true });
    process.env.ANALYZER_ALLOW_CLOUD_FALLBACK = '0';
    expect(getResolvedAllowCloudFallback()).toBe(true);
  });

  it('the env under-ride can never force the gate ON (values other than "0" are inert)', () => {
    process.env.ANALYZER_ALLOW_CLOUD_FALLBACK = '1';
    expect(getResolvedAllowCloudFallback()).toBe(true); // already true by default; not "forced"
    _setUserSettingsCacheForTest({ allowCloudFallback: false });
    expect(getResolvedAllowCloudFallback()).toBe(false); // saved off stays off
  });
});

describe('userSettingsSchema — autoStartSidecar (plan 43)', () => {
  it('defaults to true on a fresh user-settings document', () => {
    expect(DEFAULT_USER_SETTINGS.autoStartSidecar).toBe(true);
  });

  it('accepts true and false', () => {
    expect(
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, autoStartSidecar: true })
        .autoStartSidecar,
    ).toBe(true);
    expect(
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, autoStartSidecar: false })
        .autoStartSidecar,
    ).toBe(false);
  });

  it("rejects non-boolean values such as 'yes'", () => {
    expect(() =>
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, autoStartSidecar: 'yes' }),
    ).toThrow();
  });

  it('treats the field as optional — legacy settings files without it parse cleanly', () => {
    const { autoStartSidecar: _autoStartSidecar, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse(legacy);
    expect(parsed.autoStartSidecar).toBeUndefined();
  });

  describe('getResolvedAutoStartSidecar', () => {
    beforeEach(() => {
      _resetUserSettingsCache();
      delete process.env.DISABLE_AUTOSTART_SIDECAR;
    });

    afterEach(() => {
      delete process.env.DISABLE_AUTOSTART_SIDECAR;
    });

    it('returns the default (true) when nothing is cached and no env override', () => {
      expect(getResolvedAutoStartSidecar()).toBe(true);
    });

    it('returns false when DISABLE_AUTOSTART_SIDECAR=1 regardless of preference', () => {
      process.env.DISABLE_AUTOSTART_SIDECAR = '1';
      expect(getResolvedAutoStartSidecar()).toBe(false);
    });

    it('ignores DISABLE_AUTOSTART_SIDECAR values other than "1"', () => {
      process.env.DISABLE_AUTOSTART_SIDECAR = 'true';
      expect(getResolvedAutoStartSidecar()).toBe(true);
      process.env.DISABLE_AUTOSTART_SIDECAR = '0';
      expect(getResolvedAutoStartSidecar()).toBe(true);
    });
  });
});

describe('userSettingsSchema — generationWorkers (plan 111)', () => {
  it('defaults to 1 on a fresh user-settings document', () => {
    expect(DEFAULT_USER_SETTINGS.generationWorkers).toBe(1);
  });

  it('accepts integers in [1, 4]', () => {
    for (const value of [1, 2, 3, 4]) {
      expect(
        userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, generationWorkers: value })
          .generationWorkers,
      ).toBe(value);
    }
  });

  it('rejects out-of-range and non-integer values (0, 5, 2.5)', () => {
    for (const value of [0, 5, 2.5]) {
      expect(() =>
        userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, generationWorkers: value }),
      ).toThrow();
    }
  });

  it('treats the field as optional — legacy settings files without it parse cleanly', () => {
    const { generationWorkers: _generationWorkers, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse(legacy);
    expect(parsed.generationWorkers).toBeUndefined();
  });

  describe('getResolvedGenerationWorkers', () => {
    beforeEach(() => {
      _resetUserSettingsCache();
      delete process.env.GEN_WORKERS;
      delete process.env.GEN_CHAPTER_CONCURRENCY;
    });

    afterEach(() => {
      delete process.env.GEN_WORKERS;
      delete process.env.GEN_CHAPTER_CONCURRENCY;
      _resetUserSettingsCache();
    });

    it('returns the default (1) when nothing is cached and no env override', () => {
      expect(getResolvedGenerationWorkers()).toBe(1);
    });

    it('honors GEN_WORKERS env', () => {
      process.env.GEN_WORKERS = '3';
      expect(getResolvedGenerationWorkers()).toBe(3);
    });

    it('ignores the retired GEN_CHAPTER_CONCURRENCY env (plan 111 wave 4)', () => {
      process.env.GEN_CHAPTER_CONCURRENCY = '4';
      /* No longer read — falls through to the default. */
      expect(getResolvedGenerationWorkers()).toBe(1);
    });

    it('falls through to the cached user setting when no env is set', async () => {
      const mod = await import('./user-settings.js');
      mod._resetUserSettingsCache();
      const before = await mod.readUserSettings();
      try {
        await mod.writeUserSettings({ generationWorkers: 4 });
        expect(mod.getResolvedGenerationWorkers()).toBe(4);
      } finally {
        await mod.writeUserSettings({ generationWorkers: before.generationWorkers ?? 1 });
        mod._resetUserSettingsCache();
      }
    });

    it('ignores a non-numeric env and falls back to the default', () => {
      process.env.GEN_WORKERS = 'lots';
      expect(getResolvedGenerationWorkers()).toBe(1);
    });

    it('defaults to 1 worker when no env, override, or setting is present', () => {
      delete process.env.GEN_WORKERS;
      expect(getResolvedGenerationWorkers()).toBe(1);
    });
  });
});

/* #3141 step 1 — getResolvedOllamaUrl / getResolvedOllamaModel resolve
   through the config resolver (env -> saved Advanced Settings override ->
   registry default) instead of reading the Account `ollamaUrl` field /
   process.env directly. */
describe('getResolvedOllamaUrl / getResolvedOllamaModel (#3141 step 1)', () => {
  beforeEach(() => {
    _resetUserSettingsCache();
    delete process.env.OLLAMA_URL;
    delete process.env.OLLAMA_MODEL;
  });

  afterEach(() => {
    delete process.env.OLLAMA_URL;
    delete process.env.OLLAMA_MODEL;
    _resetUserSettingsCache();
  });

  it('getResolvedOllamaUrl returns the registry default with no env / no override', () => {
    expect(getResolvedOllamaUrl()).toBe('http://localhost:11434');
  });

  it('getResolvedOllamaUrl returns a saved analyzer.ollama.url override', () => {
    _setUserSettingsCacheForTest({
      configOverrides: { 'analyzer.ollama.url': 'http://192.168.1.20:11434' },
    });
    expect(getResolvedOllamaUrl()).toBe('http://192.168.1.20:11434');
  });

  it('OLLAMA_URL env beats a saved analyzer.ollama.url override', () => {
    process.env.OLLAMA_URL = 'http://10.0.0.5:11434';
    _setUserSettingsCacheForTest({
      configOverrides: { 'analyzer.ollama.url': 'http://192.168.1.20:11434' },
    });
    expect(getResolvedOllamaUrl()).toBe('http://10.0.0.5:11434');
  });

  it('getResolvedOllamaModel returns a saved analyzer.ollama.model override when no Account default-with-colon is set', () => {
    /* A Gemini id (no ':') doesn't count as an Ollama-tag Account default,
       so resolution falls through to the saved override. */
    _setUserSettingsCacheForTest({
      defaultAnalysisModel: 'gemini-2.5-flash',
      configOverrides: { 'analyzer.ollama.model': 'qwen3.5:9b' },
    });
    expect(getResolvedOllamaModel()).toBe('qwen3.5:9b');
  });

  it("an Account defaultAnalysisModel with ':' shape still beats a saved analyzer.ollama.model override", () => {
    _setUserSettingsCacheForTest({
      defaultAnalysisModel: 'qwen3.5:4b',
      configOverrides: { 'analyzer.ollama.model': 'qwen3.5:9b' },
    });
    expect(getResolvedOllamaModel()).toBe('qwen3.5:4b');
  });
});

describe('userSettingsSchema — dualModelEnabled', () => {
  it('defaults to false on a fresh user-settings document', () => {
    expect(DEFAULT_USER_SETTINGS.dualModelEnabled).toBe(false);
  });

  it('accepts true and false', () => {
    expect(
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, dualModelEnabled: true })
        .dualModelEnabled,
    ).toBe(true);
    expect(
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, dualModelEnabled: false })
        .dualModelEnabled,
    ).toBe(false);
  });

  it("rejects non-boolean values such as 'yes'", () => {
    expect(() =>
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, dualModelEnabled: 'yes' }),
    ).toThrow();
  });

  it('treats the field as optional — legacy settings files without it parse cleanly', () => {
    const { dualModelEnabled: _dualModelEnabled, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse(legacy);
    expect(parsed.dualModelEnabled).toBeUndefined();
  });

  it('round-trips through writeUserSettings + readUserSettings', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    const before = await mod.readUserSettings();
    try {
      const updated = await mod.writeUserSettings({ dualModelEnabled: true });
      expect(updated.dualModelEnabled).toBe(true);
      mod._resetUserSettingsCache();
      const reread = await mod.readUserSettings();
      expect(reread.dualModelEnabled).toBe(true);
    } finally {
      await mod.writeUserSettings({
        dualModelEnabled: before.dualModelEnabled ?? false,
      });
      mod._resetUserSettingsCache();
    }
  });
});

describe('userSettingsSchema — retired eagerLoadKokoro/eagerLoadQwen (preload-toggle dedup)', () => {
  it('no longer appears on DEFAULT_USER_SETTINGS or a fresh parse', () => {
    expect(DEFAULT_USER_SETTINGS).not.toHaveProperty('eagerLoadKokoro');
    expect(DEFAULT_USER_SETTINGS).not.toHaveProperty('eagerLoadQwen');
    const parsed = userSettingsSchema.parse({
      ...DEFAULT_USER_SETTINGS,
      eagerLoadKokoro: false,
      eagerLoadQwen: false,
    });
    expect(parsed).not.toHaveProperty('eagerLoadKokoro');
    expect(parsed).not.toHaveProperty('eagerLoadQwen');
  });

  it('migrates a legacy Qwen-default settings file into tts.preload.* configOverrides on read, and strips the legacy fields from disk', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        defaultTtsModelKey: 'qwen3-tts-0.6b',
        eagerLoadKokoro: true,
        eagerLoadQwen: false,
      })),
    );
    try {
      const settings = await mod.readUserSettings();
      // Old semantics: Qwen is the resolved default → Kokoro/1.7B-Base were
      // always forced lazy regardless of eagerLoadKokoro; eagerLoadQwen:false
      // governed the 0.6B tier directly.
      expect(settings.configOverrides['tts.preload.kokoro']).toBe(false);
      expect(settings.configOverrides['tts.preload.qwen']).toBe(false);
      expect(settings.configOverrides['tts.preload.qwenBase17']).toBe(false);
      expect(settings).not.toHaveProperty('eagerLoadKokoro');
      expect(settings).not.toHaveProperty('eagerLoadQwen');

      const onDisk = JSON.parse(readFileSync(mod.USER_SETTINGS_PATH, 'utf8'));
      expect(onDisk).not.toHaveProperty('eagerLoadKokoro');
      expect(onDisk).not.toHaveProperty('eagerLoadQwen');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  it('does not clobber a configOverride the user already set explicitly', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        defaultTtsModelKey: 'kokoro-v1',
        eagerLoadKokoro: false, // legacy value says "off"
        configOverrides: { 'tts.preload.kokoro': true }, // real Advanced Settings choice says "on"
      })),
    );
    try {
      const settings = await mod.readUserSettings();
      expect(settings.configOverrides['tts.preload.kokoro']).toBe(true);
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });
});

describe('userSettingsSchema — retired analyzer model-override fields (#3141 step 2)', () => {
  it('no longer appears on DEFAULT_USER_SETTINGS or a fresh parse', () => {
    expect(DEFAULT_USER_SETTINGS).not.toHaveProperty('ollamaUrl');
    expect(DEFAULT_USER_SETTINGS).not.toHaveProperty('analyzerPhase0Model');
    expect(DEFAULT_USER_SETTINGS).not.toHaveProperty('analyzerPhase1Model');
    expect(DEFAULT_USER_SETTINGS).not.toHaveProperty('analyzerPhase1MinLagChapters');
    const parsed = userSettingsSchema.parse({
      ...DEFAULT_USER_SETTINGS,
      ollamaUrl: 'http://localhost:11434',
      analyzerPhase0Model: 'foo',
      analyzerPhase1Model: 'bar',
      analyzerPhase1MinLagChapters: 5,
    });
    expect(parsed).not.toHaveProperty('ollamaUrl');
    expect(parsed).not.toHaveProperty('analyzerPhase0Model');
    expect(parsed).not.toHaveProperty('analyzerPhase1Model');
    expect(parsed).not.toHaveProperty('analyzerPhase1MinLagChapters');
  });

  it('migrates a legacy settings file with all four fields into configOverrides on read, and strips the legacy fields from disk', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        ollamaUrl: 'http://192.168.1.20:11434',
        analyzerPhase0Model: 'gemma-4-31b-it',
        analyzerPhase1Model: 'gemini-3.1-flash-lite',
        analyzerPhase1MinLagChapters: 6,
      })),
    );
    try {
      const settings = await mod.readUserSettings();
      expect(settings.configOverrides['analyzer.ollama.url']).toBe('http://192.168.1.20:11434');
      expect(settings.configOverrides['analyzer.phase0.model']).toBe('gemma-4-31b-it');
      expect(settings.configOverrides['analyzer.phase1.model']).toBe('gemini-3.1-flash-lite');
      expect(settings.configOverrides['analyzer.phase1.minLagChapters']).toBe(6);
      expect(settings).not.toHaveProperty('ollamaUrl');
      expect(settings).not.toHaveProperty('analyzerPhase0Model');
      expect(settings).not.toHaveProperty('analyzerPhase1Model');
      expect(settings).not.toHaveProperty('analyzerPhase1MinLagChapters');

      const onDisk = JSON.parse(readFileSync(mod.USER_SETTINGS_PATH, 'utf8'));
      expect(onDisk).not.toHaveProperty('ollamaUrl');
      expect(onDisk).not.toHaveProperty('analyzerPhase0Model');
      expect(onDisk).not.toHaveProperty('analyzerPhase1Model');
      expect(onDisk).not.toHaveProperty('analyzerPhase1MinLagChapters');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  it('does not clobber an override that already exists for one of the four target keys', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        ollamaUrl: 'http://192.168.1.20:11434', // legacy value says one thing
        configOverrides: { 'analyzer.ollama.url': 'http://10.0.0.9:11434' }, // real Advanced Settings choice says another
      })),
    );
    try {
      const settings = await mod.readUserSettings();
      expect(settings.configOverrides['analyzer.ollama.url']).toBe('http://10.0.0.9:11434');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  it('an ollamaUrl equal to the registry default creates no override', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        ollamaUrl: 'http://localhost:11434',
      })),
    );
    try {
      const settings = await mod.readUserSettings();
      expect(settings.configOverrides).not.toHaveProperty('analyzer.ollama.url');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  it('a settings file without any of the four fields is left unchanged (no spurious overrides, no crash)', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    try {
      const settings = await mod.readUserSettings();
      expect(settings.configOverrides).not.toHaveProperty('analyzer.ollama.url');
      expect(settings.configOverrides).not.toHaveProperty('analyzer.phase0.model');
      expect(settings.configOverrides).not.toHaveProperty('analyzer.phase1.model');
      expect(settings.configOverrides).not.toHaveProperty('analyzer.phase1.minLagChapters');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });
});

describe('userSettingsSchema — coverPickerDefaultTab (plan 40)', () => {
  it("defaults to 'search' on a fresh user-settings document", () => {
    expect(DEFAULT_USER_SETTINGS.coverPickerDefaultTab).toBe('search');
  });

  it("accepts 'search' and 'upload'", () => {
    expect(
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, coverPickerDefaultTab: 'search' })
        .coverPickerDefaultTab,
    ).toBe('search');
    expect(
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, coverPickerDefaultTab: 'upload' })
        .coverPickerDefaultTab,
    ).toBe('upload');
  });

  it("rejects unknown values such as 'frame' (Frame tab is never a valid default)", () => {
    expect(() =>
      userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS, coverPickerDefaultTab: 'frame' }),
    ).toThrow();
  });

  it('treats the field as optional — legacy settings files without it parse cleanly', () => {
    const { coverPickerDefaultTab: _coverPickerDefaultTab, ...legacy } = DEFAULT_USER_SETTINGS;
    const parsed = userSettingsSchema.parse(legacy);
    expect(parsed.coverPickerDefaultTab).toBeUndefined();
  });

  it('round-trips through writeUserSettings + readUserSettings', async () => {
    // Defer-load so WORKSPACE_DIR is honoured by paths.ts at module init.
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    // The user-settings file lives under the server dir, not the workspace
    // — so the test asserts the schema directly via the public read/write
    // helpers but is OK with the on-disk write going to the real
    // server/user-settings.json. We restore the file at the end.
    const before = await mod.readUserSettings();
    try {
      const updated = await mod.writeUserSettings({ coverPickerDefaultTab: 'upload' });
      expect(updated.coverPickerDefaultTab).toBe('upload');
      mod._resetUserSettingsCache();
      const reread = await mod.readUserSettings();
      expect(reread.coverPickerDefaultTab).toBe('upload');
    } finally {
      // Restore so we don't pollute the dev's user-settings.json.
      await mod.writeUserSettings({
        coverPickerDefaultTab: before.coverPickerDefaultTab ?? 'search',
      });
      mod._resetUserSettingsCache();
    }
  });
});

describe('user-settings location (plan 122 — shared across checkouts)', () => {
  describe('resolveUserSettingsPath', () => {
    const sharedDefault = join(homedir(), '.castwright', 'user-settings.json');

    it('honours USER_SETTINGS_FILE when set', () => {
      expect(
        resolveUserSettingsPath({ USER_SETTINGS_FILE: '/custom/us.json' } as NodeJS.ProcessEnv),
      ).toBe('/custom/us.json');
    });

    it('falls back to ~/.castwright/user-settings.json (NOT the checkout)', () => {
      expect(resolveUserSettingsPath({} as NodeJS.ProcessEnv)).toBe(sharedDefault);
    });

    it('ignores a blank / whitespace override', () => {
      expect(resolveUserSettingsPath({ USER_SETTINGS_FILE: '   ' } as NodeJS.ProcessEnv)).toBe(
        sharedDefault,
      );
    });
  });

  describe('migrateLegacyUserSettings', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'us-migrate-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('copies the legacy file to the shared path when the shared file is absent', async () => {
      const from = join(dir, 'legacy.json');
      const to = join(dir, 'shared', 'user-settings.json'); // dir created on demand
      writeFileSync(
        from,
        JSON.stringify({ defaultTtsModelKey: 'qwen3-tts-0.6b', eagerLoadKokoro: false }),
      );
      expect(await migrateLegacyUserSettings({ from, to, overridden: false })).toBe(true);
      expect(existsSync(to)).toBe(true);
      expect(JSON.parse(readFileSync(to, 'utf8')).defaultTtsModelKey).toBe('qwen3-tts-0.6b');
    });

    it('is a no-op (no overwrite) when the shared file already exists', async () => {
      const from = join(dir, 'legacy.json');
      const to = join(dir, 'shared.json');
      writeFileSync(from, JSON.stringify({ eagerLoadKokoro: false }));
      writeFileSync(to, JSON.stringify({ eagerLoadKokoro: true }));
      expect(await migrateLegacyUserSettings({ from, to, overridden: false })).toBe(false);
      expect(JSON.parse(readFileSync(to, 'utf8')).eagerLoadKokoro).toBe(true); // untouched
    });

    it('is a no-op when there is no legacy file to migrate', async () => {
      const to = join(dir, 'shared.json');
      expect(
        await migrateLegacyUserSettings({ from: join(dir, 'nope.json'), to, overridden: false }),
      ).toBe(false);
      expect(existsSync(to)).toBe(false);
    });

    it('is skipped when the path is overridden, so a test run never migrates real settings', async () => {
      const from = join(dir, 'legacy.json');
      const to = join(dir, 'shared.json');
      writeFileSync(from, JSON.stringify({ eagerLoadKokoro: false }));
      expect(await migrateLegacyUserSettings({ from, to, overridden: true })).toBe(false);
      expect(existsSync(to)).toBe(false);
    });
  });
});

describe('getResolvedTtsModelKey — Qwen-when-installed default', () => {
  beforeEach(async () => {
    const mod = await import('./user-settings.js');
    /* The whole server suite shares one throwaway USER_SETTINGS_FILE that
       persists across tests; delete it so each case starts from factory
       defaults (explicit=false) — the explicit sentinel can't be un-set via
       the public API, so a leaked file would cross-contaminate. */
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
    await mod.readUserSettings();
  });

  it('defaults to kokoro-v1 when Qwen install-state is unknown/not-installed', async () => {
    const mod = await import('./user-settings.js');
    mod.setLastKnownQwenInstallState('not-installed');
    expect(mod.getResolvedTtsModelKey()).toBe('kokoro-v1');
    mod.setLastKnownQwenInstallState('weights-missing');
    expect(mod.getResolvedTtsModelKey()).toBe('kokoro-v1');
  });

  it('prefers qwen3-tts-0.6b when Qwen is installed (ready or loaded) and no explicit choice', async () => {
    const mod = await import('./user-settings.js');
    mod.setLastKnownQwenInstallState('ready');
    expect(mod.getResolvedTtsModelKey()).toBe('qwen3-tts-0.6b');
    mod.setLastKnownQwenInstallState('loaded');
    expect(mod.getResolvedTtsModelKey()).toBe('qwen3-tts-0.6b');
  });

  it('honours an explicit user choice over the Qwen preference', async () => {
    const mod = await import('./user-settings.js');
    mod.setLastKnownQwenInstallState('ready');
    /* The frontend pins Kokoro by sending the explicit flag (re-selecting the
       value that equals the stored key isn't a "change", so the flag is the
       mechanism that lets a Qwen-box user keep Kokoro). */
    await mod.writeUserSettings({
      defaultTtsModelKey: 'kokoro-v1',
      defaultTtsModelKeyExplicit: true,
    });
    expect(mod.getResolvedTtsModelKey()).toBe('kokoro-v1');
  });

  it('latches defaultTtsModelKeyExplicit only on a genuine change (no-op round-trip stays implicit)', async () => {
    const mod = await import('./user-settings.js');
    // Re-writing the SAME stored value must NOT mark explicit (the GET→PUT
    // round-trip of the stored key would otherwise falsely lock the user).
    const sameValue = await mod.writeUserSettings({ defaultTtsModelKey: 'kokoro-v1' });
    expect(sameValue.defaultTtsModelKeyExplicit).toBeFalsy();
    // A real change to a different model DOES latch it.
    const changed = await mod.writeUserSettings({ defaultTtsModelKey: 'coqui-xtts-v2' });
    expect(changed.defaultTtsModelKeyExplicit).toBe(true);
    mod.setLastKnownQwenInstallState('ready');
    expect(mod.getResolvedTtsModelKey()).toBe('coqui-xtts-v2');
  });
});

describe('per-engine install-state store (fs-38 Wave 3c Task 19)', () => {
  beforeEach(async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
  });

  it('a coqui-uninstalled state is observable through the same shape as the qwen one', async () => {
    const mod = await import('./user-settings.js');
    /* Starts 'not-installed' for both engines, same as qwen's documented
       cold-boot default — never optimistically claim either engine usable
       before the first probe/poll. */
    expect(mod.getLastKnownCoquiInstallState()).toBe('not-installed');
    mod.setLastKnownCoquiInstallState('weights-missing');
    expect(mod.getLastKnownCoquiInstallState()).toBe('weights-missing');
    mod.setLastKnownCoquiInstallState('ready');
    expect(mod.getLastKnownCoquiInstallState()).toBe('ready');
    mod.setLastKnownCoquiInstallState('loaded');
    expect(mod.getLastKnownCoquiInstallState()).toBe('loaded');
  });

  it('the generic per-engine lookup and the qwen/coqui-named wrappers read/write the SAME store (no duplicated bespoke function)', async () => {
    const mod = await import('./user-settings.js');
    mod.setLastKnownEngineInstallState('coqui', 'ready');
    expect(mod.getLastKnownCoquiInstallState()).toBe('ready');
    mod.setLastKnownCoquiInstallState('weights-missing');
    expect(mod.getLastKnownEngineInstallState('coqui')).toBe('weights-missing');

    mod.setLastKnownEngineInstallState('qwen', 'loaded');
    expect(mod.getLastKnownQwenInstallState()).toBe('loaded');
    mod.setLastKnownQwenInstallState('not-installed');
    expect(mod.getLastKnownEngineInstallState('qwen')).toBe('not-installed');
  });

  it('qwen and coqui install-state are independent — setting one never touches the other', async () => {
    const mod = await import('./user-settings.js');
    mod.setLastKnownQwenInstallState('loaded');
    mod.setLastKnownCoquiInstallState('not-installed');
    expect(mod.getLastKnownQwenInstallState()).toBe('loaded');
    expect(mod.getLastKnownCoquiInstallState()).toBe('not-installed');

    mod.setLastKnownCoquiInstallState('ready');
    expect(mod.getLastKnownQwenInstallState()).toBe('loaded');
    expect(mod.getLastKnownCoquiInstallState()).toBe('ready');
  });

  it('the qwen call sites behave identically to before — getResolvedTtsModelKey still only reads the qwen slot of the shared store, unaffected by coqui', async () => {
    const mod = await import('./user-settings.js');
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
    await mod.readUserSettings();
    /* Coqui 'loaded' must NOT flip the default to Qwen — only the qwen slot
       drives getResolvedTtsModelKey (this is the regression guard: the
       generalization must not let the two engines' state cross-contaminate
       the pre-existing Qwen-only resolution rule). */
    mod.setLastKnownCoquiInstallState('loaded');
    expect(mod.getResolvedTtsModelKey()).toBe('kokoro-v1');
    mod.setLastKnownQwenInstallState('ready');
    expect(mod.getResolvedTtsModelKey()).toBe('qwen3-tts-0.6b');
  });

  it('_resetUserSettingsCache resets BOTH engines to not-installed', async () => {
    const mod = await import('./user-settings.js');
    mod.setLastKnownQwenInstallState('loaded');
    mod.setLastKnownCoquiInstallState('ready');
    mod._resetUserSettingsCache();
    expect(mod.getLastKnownQwenInstallState()).toBe('not-installed');
    expect(mod.getLastKnownCoquiInstallState()).toBe('not-installed');
  });
});

describe('setupCompletedAt (fs-21 wave 0)', () => {
  beforeEach(async () => {
    const mod = await import('./user-settings.js');
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
    await mod.readUserSettings();
  });

  afterEach(async () => {
    const mod = await import('./user-settings.js');
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
  });

  it('reads null when unset', async () => {
    const { getResolvedSetupCompletedAt } = await import('./user-settings.js');
    expect(getResolvedSetupCompletedAt()).toBeNull();
  });

  it('round-trips a stamped ISO string', async () => {
    const { writeSetupCompletedAt, getResolvedSetupCompletedAt } = await import('./user-settings.js');
    await writeSetupCompletedAt('2026-06-12T00:00:00.000Z');
    expect(getResolvedSetupCompletedAt()).toBe('2026-06-12T00:00:00.000Z');
  });
});

describe('tourCompletedAt (guided tour)', () => {
  beforeEach(async () => {
    const mod = await import('./user-settings.js');
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
    await mod.readUserSettings();
  });

  afterEach(async () => {
    const mod = await import('./user-settings.js');
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
  });

  it('getResolvedTourCompletedAt is null before any write', async () => {
    const { getResolvedTourCompletedAt } = await import('./user-settings.js');
    expect(getResolvedTourCompletedAt()).toBeNull();
  });

  it('writeTourCompletedAt persists and the getter reflects it', async () => {
    const { writeTourCompletedAt, getResolvedTourCompletedAt } = await import('./user-settings.js');
    await writeTourCompletedAt('2026-06-12T00:00:00.000Z');
    expect(getResolvedTourCompletedAt()).toBe('2026-06-12T00:00:00.000Z');
  });
});

describe('userSettingsSchema — fs-1 upgrade bookkeeping', () => {
  beforeEach(async () => {
    const mod = await import('./user-settings.js');
    rmSync(mod.USER_SETTINGS_PATH, { force: true });
    mod._resetUserSettingsCache();
    await mod.readUserSettings();
  });

  it('parses the additive fields and treats them as optional (legacy files load)', () => {
    const parsed = userSettingsSchema.parse({
      ...DEFAULT_USER_SETTINGS,
      lastSeenAppVersion: '1.5.1',
      showWhatsNew: true,
      schemaVersion: 1,
    });
    expect(parsed.lastSeenAppVersion).toBe('1.5.1');
    expect(parsed.showWhatsNew).toBe(true);
    // Absent on a fresh document (no migration needed for old files).
    expect(userSettingsSchema.parse(DEFAULT_USER_SETTINGS).lastSeenAppVersion).toBeUndefined();
  });

  it('writeUpgradeMeta persists the version + banner flag and reads them back', async () => {
    const mod = await import('./user-settings.js');
    await mod.writeUpgradeMeta({ lastSeenAppVersion: '1.6.0', showWhatsNew: true });
    mod._resetUserSettingsCache();
    const reread = await mod.readUserSettings();
    expect(reread.lastSeenAppVersion).toBe('1.6.0');
    expect(reread.showWhatsNew).toBe(true);
  });

  it('writeUpgradeMeta on no file leaves the schemaVersion 2 stamp on disk (#2639)', async () => {
    const mod = await import('./user-settings.js');
    await mod.writeUpgradeMeta({ showWhatsNew: true });
    expect(JSON.parse(readFileSync(mod.USER_SETTINGS_PATH, 'utf8')).schemaVersion).toBe(2);
  });

  it('the general PUT path STRIPS the upgrade fields (only writeUpgradeMeta may set them)', async () => {
    const mod = await import('./user-settings.js');
    await mod.writeUpgradeMeta({ lastSeenAppVersion: '1.6.0', showWhatsNew: true });
    // A client PUT trying to forge these must be ignored.
    const after = await mod.writeUserSettings({
      displayName: 'Tamperer',
      lastSeenAppVersion: '9.9.9',
      showWhatsNew: false,
    } as unknown);
    expect(after.displayName).toBe('Tamperer'); // legit field applied
    expect(after.lastSeenAppVersion).toBe('1.6.0'); // forged field stripped
    expect(after.showWhatsNew).toBe(true);
  });
});

describe('analyzerKeepAliveByModel', () => {
  it('defaults to an empty object when absent', () => {
    const parsed = userSettingsSchema.parse({ ...DEFAULT_USER_SETTINGS });
    expect(parsed.analyzerKeepAliveByModel).toEqual({});
  });
  it('accepts a sparse integer map', () => {
    const parsed = userSettingsSchema.parse({
      ...DEFAULT_USER_SETTINGS,
      analyzerKeepAliveByModel: { 'qwen36-castwright:latest': 300, 'foo:bar': 0 },
    });
    expect(parsed.analyzerKeepAliveByModel['qwen36-castwright:latest']).toBe(300);
  });
  it('rejects a non-integer keep-alive', () => {
    expect(() =>
      userSettingsSchema.parse({
        ...DEFAULT_USER_SETTINGS,
        analyzerKeepAliveByModel: { 'foo:bar': 1.5 },
      }),
    ).toThrow();
  });
  it('is present in DEFAULT_USER_SETTINGS', () => {
    expect(DEFAULT_USER_SETTINGS.analyzerKeepAliveByModel).toEqual({});
  });

  it('survives a targeted save of an UNRELATED field (partial-patch default-clobber regression)', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    try {
      // 1. Save a per-model keep-alive override.
      await mod.writeUserSettings({
        analyzerKeepAliveByModel: { 'qwen36-cw-iq4-32k:latest': 90 },
      });
      // 2. Save an UNRELATED field with NO keep-alive key — mirrors the
      //    analysing-screen phase-model dropdown saving just one targeted
      //    field. Before the fix, patchSchema (userSettingsSchema.partial())
      //    applied analyzerKeepAliveByModel's `.default({})` and the
      //    wholesale merge wiped the saved 90 back to {}.
      const after = await mod.writeUserSettings({ displayName: 'Targeted Save' });
      expect(after.analyzerKeepAliveByModel).toEqual({ 'qwen36-cw-iq4-32k:latest': 90 });
      expect(after.displayName).toBe('Targeted Save');
      // 3. And it survives a reload from disk (not just the in-memory cache).
      mod._resetUserSettingsCache();
      const reread = await mod.readUserSettings();
      expect(reread.analyzerKeepAliveByModel).toEqual({ 'qwen36-cw-iq4-32k:latest': 90 });
    } finally {
      await mod.writeUserSettings({ analyzerKeepAliveByModel: {}, displayName: 'Castwright' });
      mod._resetUserSettingsCache();
    }
  });
});

describe('getResolvedSidecarUrl — port resolution (#2632)', () => {
  beforeEach(() => {
    _resetUserSettingsCache();
    delete process.env.LOCAL_TTS_URL;
    delete process.env.LOCAL_TTS_PORT;
  });

  afterEach(() => {
    _resetUserSettingsCache();
    delete process.env.LOCAL_TTS_URL;
    delete process.env.LOCAL_TTS_PORT;
  });

  it('returns the default 127.0.0.1:9000 when nothing is set', () => {
    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9000');
  });

  it('resolves sidecar port from LOCAL_TTS_PORT when no explicit URL is configured (#2632)', () => {
    // Simulates a worktree with LOCAL_TTS_PORT=9110 but no explicit sidecarUrl user setting
    process.env.LOCAL_TTS_PORT = '9110';
    // Cache has default sidecarUrl because user never customized it
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
  });

  it('prioritizes LOCAL_TTS_URL env var over LOCAL_TTS_PORT', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = 'http://localhost:9999';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    expect(getResolvedSidecarUrl()).toBe('http://localhost:9999');
  });

  it('prioritizes explicit user sidecarUrl over LOCAL_TTS_PORT', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS, sidecarUrl: 'http://localhost:9888' });

    expect(getResolvedSidecarUrl()).toBe('http://localhost:9888');
  });

  it('still enforces srv-21 SSRF guard but derives from LOCAL_TTS_PORT on reject', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    // Invalid: non-loopback URL in LOCAL_TTS_URL is rejected by srv-21
    process.env.LOCAL_TTS_URL = 'http://evil.example.com:9110';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    // Rejects the evil URL, then derives from LOCAL_TTS_PORT (#2632)
    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
  });

  it('prioritizes customised sidecarUrl over LOCAL_TTS_URL', () => {
    process.env.LOCAL_TTS_URL = 'http://localhost:9999';
    // User explicitly set a different URL via the UI
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS, sidecarUrl: 'http://192.168.1.20:9000' });

    // User's explicit URL wins over the env var (documented API contract)
    expect(getResolvedSidecarUrl()).toBe('http://192.168.1.20:9000');
  });

  // N1: DEFAULT-valued LOCAL_TTS_URL should not shadow port derivation
  it('N1: treats DEFAULT-valued LOCAL_TTS_URL as non-choice, lets port derivation win', () => {
    // Pre-existing server/.env has DEFAULT value, which should not shadow port derivation
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = 'http://localhost:9000'; // Factory default value
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    // The DEFAULT-valued env var does not beat the port derivation
    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
  });

  it('N1: non-default LOCAL_TTS_URL still beats port derivation', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    // Non-default value — an explicit choice in .env
    process.env.LOCAL_TTS_URL = 'http://192.168.1.20:9000';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    // Non-default URL is a real choice and wins
    expect(getResolvedSidecarUrl()).toBe('http://192.168.1.20:9000');
  });

  // N21: a trailing slash or a case change on the factory-default LOCAL_TTS_URL
  // must still be treated as a non-choice — otherwise it beats port derivation
  // and the server spawns its own sidecar on LOCAL_TTS_PORT while talking to
  // whatever else holds :9000 (the exact split #2632/N1 exists to prevent).
  it('N21: trailing-slash factory-default LOCAL_TTS_URL is still a non-choice', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = 'http://localhost:9000/';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
  });

  it('N21: case-varied factory-default LOCAL_TTS_URL is still a non-choice', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = 'http://LOCALHOST:9000';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
  });

  // #2887/#2888: getResolvedSidecarUrl() itself now reports the factory
  // default as "http://127.0.0.1:9000" (SidecarHealthResult.url), not
  // "http://localhost:9000" — a user who copies that reported value back
  // into Settings must still be recognised as confirming the default, not
  // as making an explicit customisation that would beat port derivation.
  it('N21: 127.0.0.1-spelled factory-default LOCAL_TTS_URL is still a non-choice', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = 'http://127.0.0.1:9000';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS });

    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
  });

  // #2639: a stored string is a choice, whatever it spells. Factory-filled
  // values are kept out of the cache by the read-time migration, not here.
  it('honours a stored http://127.0.0.1:9000 over LOCAL_TTS_PORT', () => {
    process.env.LOCAL_TTS_PORT = '9110';
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS, sidecarUrl: 'http://127.0.0.1:9000' });

    expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9000');
  });

  // These two go through the real read path: write a settings file to disk,
  // call readUserSettings(), then resolve.
  it('B3 regression (live path): sidecarUrl written by an UNRELATED writer at factory default loses to LOCAL_TTS_PORT', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    // This is the real shape of ~/.castwright/user-settings.json on a box
    // that has completed onboarding: setupCompletedAt/tourCompletedAt were
    // written by writeSetupCompletedAt/writeTourCompletedAt, which persist
    // the FULL merged object — including sidecarUrl at its factory default,
    // even though no one ever chose that value. #2632 B3.
    // A legacy file on purpose: the factory URL spelled out, and no stamp.
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        setupCompletedAt: '2026-01-01T00:00:00.000Z',
        tourCompletedAt: '2026-01-01T00:00:00.000Z',
        sidecarUrl: 'http://localhost:9000',
      }),
    );
    try {
      process.env.LOCAL_TTS_PORT = '9110';
      await mod.readUserSettings(); // real path: the read-time migration runs
      expect(mod.getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  it('live path: a genuinely user-chosen non-default sidecarUrl still wins over LOCAL_TTS_PORT', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    const customUrl = 'http://192.168.1.20:9000';
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        setupCompletedAt: '2026-01-01T00:00:00.000Z',
        tourCompletedAt: '2026-01-01T00:00:00.000Z',
        sidecarUrl: customUrl,
      })),
    );
    try {
      process.env.LOCAL_TTS_PORT = '9110';
      await mod.readUserSettings();
      expect(mod.getResolvedSidecarUrl()).toBe(customUrl);
    } finally {
      writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
      mod._resetUserSettingsCache();
    }
  });

  // N19: the two srv-21 rejection sites (user-settings sidecarUrl, LOCAL_TTS_URL)
  // used to share one dedupe variable, so an identical rejected value on both
  // sources latched the first site's warning and silently suppressed the second's.
  it('N19: an identical rejected non-private value on BOTH sidecarUrl and LOCAL_TTS_URL warns for both sources, not just the first', () => {
    const evilUrl = 'http://evil.example.com:9000';
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = evilUrl;
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS, sidecarUrl: evilUrl });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.some((m) => m.includes('from user settings'))).toBe(true);
      expect(messages.some((m) => m.includes('from LOCAL_TTS_URL'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // N26: _resetUserSettingsCache() must clear BOTH srv-21 warn-dedup latches,
  // or a rejected value that was already warned about in an earlier test (or
  // an earlier call in the same test) silently gets zero warnings after a
  // reset — a suppressed-warning bug that would read as a passing dedupe test.
  it('N26: _resetUserSettingsCache() clears both warn-dedup latches so a repeated rejected value warns again', () => {
    const evilUrl = 'http://evil.example.com:9000';
    process.env.LOCAL_TTS_PORT = '9110';
    process.env.LOCAL_TTS_URL = evilUrl;
    _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS, sidecarUrl: evilUrl });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // First resolution latches both dedupe variables and warns for both sources.
      expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
      expect(warnSpy).toHaveBeenCalledTimes(2);
      warnSpy.mockClear();

      // Without a reset, the identical rejected value would warn zero more
      // times here (that's the dedupe working as intended, not this bug).
      // A reset should behave as if nothing was ever latched.
      _resetUserSettingsCache();
      _setUserSettingsCacheForTest({ ...DEFAULT_USER_SETTINGS, sidecarUrl: evilUrl });

      expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.some((m) => m.includes('from user settings'))).toBe(true);
      expect(messages.some((m) => m.includes('from LOCAL_TTS_URL'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  describe('nullable sidecarUrl on disk (#2639)', () => {
    const clean = (): void => {
      for (const f of readdirSync(dirname(USER_SETTINGS_PATH))) {
        if (f.startsWith(basename(USER_SETTINGS_PATH))) rmSync(join(dirname(USER_SETTINGS_PATH), f), { force: true });
      }
      _resetUserSettingsCache();
    };
    beforeEach(clean);
    afterEach(clean);

    const rawText = (): string => readFileSync(USER_SETTINGS_PATH, 'utf8');
    const rawFile = (): Record<string, unknown> => JSON.parse(rawText()) as Record<string, unknown>;
    /* Compact JSON: every write by this module pretty-prints, so unchanged
       bytes after a read prove the read did not rewrite the file. */
    const put = (file: Record<string, unknown>): string => {
      const text = JSON.stringify(file);
      writeFileSync(USER_SETTINGS_PATH, text);
      _resetUserSettingsCache();
      return text;
    };
    const expectReadDoesNotRewrite = async (): Promise<void> => {
      const text = put(rawFile());
      await readUserSettings();
      expect(rawText()).toBe(text);
    };

    const endpoint = {
      id: 'lab',
      name: 'lab',
      baseUrl: 'http://127.0.0.1:8080/v1',
      gpu: 'any',
      concurrency: 1,
      requestCeilingMs: 1_800_000,
      structuredOutput: 'schema' as const,
      reasoningStyle: 'not_controllable' as const,
      reasoning: 'model-default',
      maxOutputTokens: 0,
      contextTokens: 32768,
    };
    const writers: Array<[string, () => Promise<unknown>]> = [
      ['writeSetupCompletedAt', () => writeSetupCompletedAt('2026-01-01T00:00:00.000Z')],
      ['writeTourCompletedAt', () => writeTourCompletedAt('2026-01-01T00:00:00.000Z')],
      ['writeGeminiApiKey', () => writeGeminiApiKey('test-key')],
      ['writeUpgradeMeta', () => writeUpgradeMeta({ showWhatsNew: true })],
      ['mutateUserSettings', () => mutateUserSettings(() => ({ analyzerEndpoints: [endpoint] }))],
      ['writeUserSettings', () => writeUserSettings({ displayName: 'Someone' })],
    ];

    it.each(writers)('A1: %s on no file does not record a sidecar URL choice', async (_name, write) => {
      await write();
      expect(Object.hasOwn(rawFile(), 'sidecarUrl')).toBe(false);
      expect(rawFile().schemaVersion).toBe(2);

      _resetUserSettingsCache();
      process.env.LOCAL_TTS_PORT = '9110';
      await readUserSettings();
      expect(getCachedUserSettings().sidecarUrl).toBeNull();
      expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
    });

    const migrationRows: Array<{
      name: string;
      file: Record<string, unknown>;
      value: string | null;
      /** The file after the read; omitted when the read must not rewrite it. */
      rewritten?: Record<string, unknown>;
    }> = [
      { name: 'stamped, null', file: { schemaVersion: 2, sidecarUrl: null }, value: null, rewritten: { schemaVersion: 2 } },
      { name: 'unstamped, null', file: { sidecarUrl: null }, value: null, rewritten: { schemaVersion: 2 } },
      { name: 'unstamped, a number', file: { sidecarUrl: 9000 }, value: null, rewritten: { schemaVersion: 2 } },
      ...[
        'http://localhost:9000',
        'http://localhost:9000/',
        'http://127.0.0.1:9000',
        'http://LOCALHOST:9000',
      ].map((url) => ({
        name: `unstamped, factory spelling ${url}`,
        file: { sidecarUrl: url },
        value: null,
        rewritten: { schemaVersion: 2 },
      })),
      {
        name: 'schemaVersion 1, factory URL',
        file: { schemaVersion: 1, sidecarUrl: 'http://localhost:9000' },
        value: null,
        rewritten: { schemaVersion: 2 },
      },
      { name: 'unstamped, a private URL', file: { sidecarUrl: 'http://192.168.1.20:9000' }, value: 'http://192.168.1.20:9000' },
      { name: 'unstamped, a non-private URL', file: { sidecarUrl: 'http://evil.example.com' }, value: 'http://evil.example.com' },
      { name: 'unstamped, absent', file: {}, value: null },
      {
        name: 'stamped, exactly the factory string',
        file: { schemaVersion: 2, sidecarUrl: 'http://localhost:9000' },
        value: null,
        rewritten: { schemaVersion: 2 },
      },
      ...['http://localhost:9000/', 'http://127.0.0.1:9000', 'http://192.168.1.20:9000'].map((url) => ({
        name: `stamped, ${url}`,
        file: { schemaVersion: 2, sidecarUrl: url },
        value: url,
      })),
      { name: 'stamped, absent', file: { schemaVersion: 2 }, value: null },
    ];

    it.each(migrationRows)('A2: migration — $name', async ({ file, value, rewritten }) => {
      const text = put({ displayName: 'Kept', ...file });

      const settings = await readUserSettings();
      expect(settings.sidecarUrl).toBe(value);
      expect(settings.displayName).toBe('Kept');
      if (rewritten) expect(rawFile()).toEqual({ displayName: 'Kept', ...rewritten });
      else expect(rawText()).toBe(text);

      await expectReadDoesNotRewrite();
    });

    it("A3: an older build's rewrite of the file is healed back to not chosen", async () => {
      put({ sidecarUrl: 'http://localhost:9000', schemaVersion: 2, setupCompletedAt: '2026-01-01T00:00:00.000Z' });
      process.env.LOCAL_TTS_PORT = '9110';

      await readUserSettings();

      expect(getCachedUserSettings().sidecarUrl).toBeNull();
      expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
      expect(Object.hasOwn(rawFile(), 'sidecarUrl')).toBe(false);
      expect(rawFile().schemaVersion).toBe(2);
      await expectReadDoesNotRewrite();
    });

    it('A4: clearing a choice removes the key; null never reaches disk', async () => {
      put(settingsFile({ sidecarUrl: 'http://192.168.1.20:9000' }));

      const saved = await writeUserSettings({ sidecarUrl: null });

      expect(saved.sidecarUrl).toBeNull();
      expect(Object.hasOwn(rawFile(), 'sidecarUrl')).toBe(false);
    });

    it('A5: a deliberate choice of the factory address survives a re-read', async () => {
      const saved = await writeUserSettings({ sidecarUrl: 'http://localhost:9000' });
      expect(saved.sidecarUrl).toBe('http://localhost:9000/');
      expect(rawFile().sidecarUrl).toBe('http://localhost:9000/');

      _resetUserSettingsCache();
      process.env.LOCAL_TTS_PORT = '9110';
      const first = rawText();
      await readUserSettings();
      expect(getResolvedSidecarUrl()).toBe('http://localhost:9000');
      expect(rawText()).toBe(first);

      /* The first save over a re-read file may reorder keys (parse order), so
         the content is compared with the first file and the bytes between two
         further saves. */
      await writeUserSettings({ sidecarUrl: 'http://localhost:9000' });
      const second = rawText();
      expect(JSON.parse(second)).toEqual(JSON.parse(first));
      await writeUserSettings({ sidecarUrl: 'http://localhost:9000' });
      expect(rawText()).toBe(second);
    });

    it.each(['http://localhost:9000/', 'http://127.0.0.1:9000', 'http://LOCALHOST:9000'])(
      'A5b: %s is stored as typed and honoured',
      async (url) => {
        await writeUserSettings({ sidecarUrl: url });
        _resetUserSettingsCache();
        process.env.LOCAL_TTS_PORT = '9110';

        const settings = await readUserSettings();

        expect(settings.sidecarUrl).toBe(url);
        expect(rawFile().sidecarUrl).toBe(url);
        expect(getResolvedSidecarUrl()).toBe(url.replace(/\/+$/, ''));
      },
    );

    it('A6: a choice survives an unrelated write, and clearing it returns to the derived URL', async () => {
      process.env.LOCAL_TTS_PORT = '9110';
      await writeUserSettings({ sidecarUrl: 'http://localhost:9000' });
      await writeSetupCompletedAt('2026-01-01T00:00:00.000Z');
      _resetUserSettingsCache();
      await readUserSettings();
      expect(getResolvedSidecarUrl()).toBe('http://localhost:9000');

      await writeUserSettings({ sidecarUrl: null });
      _resetUserSettingsCache();
      await readUserSettings();
      expect(getResolvedSidecarUrl()).toBe('http://127.0.0.1:9110');
    });

    it.each(writers)('A7: %s stamps exactly 2 over a higher schemaVersion', async (_name, write) => {
      put(settingsFile({ schemaVersion: 3 }));

      await write();

      expect(rawFile().schemaVersion).toBe(2);
    });
  });
});

describe('readUserSettings — corruption recovery (#3175 layer 1)', () => {
  /* Sweep every artifact this suite can leave behind — main file, every
     `.bak.N`, and any timestamped `.corrupt-*` diagnostic copy — so one
     test's leftovers never leak into the next. */
  function cleanArtifacts(mod: typeof import('./user-settings.js')): void {
    const dir = dirname(mod.USER_SETTINGS_PATH);
    const base = basename(mod.USER_SETTINGS_PATH);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name === base || name.startsWith(`${base}.bak.`) || name.startsWith(`${base}.corrupt-`)) {
        rmSync(join(dir, name), { force: true });
      }
    }
  }

  beforeEach(async () => {
    const mod = await import('./user-settings.js');
    cleanArtifacts(mod);
    mod._resetUserSettingsCache();
  });

  afterEach(async () => {
    const mod = await import('./user-settings.js');
    cleanArtifacts(mod);
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    mod._resetUserSettingsCache();
  });

  it('malformed main file + a valid .bak.1 recovers from the backup, corruption flag stays false', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(
      `${mod.USER_SETTINGS_PATH}.bak.1`,
      JSON.stringify(settingsFile({  displayName: 'Recovered From Backup' })),
    );
    writeFileSync(mod.USER_SETTINGS_PATH, '{ this is not valid json');

    const settings = await mod.readUserSettings();

    expect(settings.displayName).toBe('Recovered From Backup');
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
  });

  it('malformed main file + no valid backup falls back to defaults, flags corrupt, and warns once', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, '{ this is not valid json');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const settings = await mod.readUserSettings();

      expect(settings).toEqual(DEFAULT_USER_SETTINGS);
      expect(mod.isUserSettingsFileCorrupt()).toBe(true);
      const messages = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.some((m) => m.includes('unreadable') && m.includes('using in-memory defaults'))).toBe(
        true,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('a subsequent successful writeUserSettings clears the flag and leaves a .corrupt-* copy of the bad bytes', async () => {
    const mod = await import('./user-settings.js');
    const badBytes = '{ this is not valid json';
    writeFileSync(mod.USER_SETTINGS_PATH, badBytes);
    await mod.readUserSettings();
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);

    await mod.writeUserSettings({ displayName: 'Post-Recovery Save' });

    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
    const dir = dirname(mod.USER_SETTINGS_PATH);
    const base = basename(mod.USER_SETTINGS_PATH);
    const corruptCopies = readdirSync(dir).filter((name) => name.startsWith(`${base}.corrupt-`));
    expect(corruptCopies.length).toBe(1);
    expect(readFileSync(join(dir, corruptCopies[0]), 'utf8')).toBe(badBytes);
    // The new write itself is valid and readable.
    const onDisk = JSON.parse(readFileSync(mod.USER_SETTINGS_PATH, 'utf8'));
    expect(onDisk.displayName).toBe('Post-Recovery Save');
  });

  it('a successful re-read after recovery detects out-of-band repair via mtime change', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();

    // Step 1: Write a corrupt file
    writeFileSync(mod.USER_SETTINGS_PATH, '{ this is not valid json');

    // Step 2: Read it — should flag as corrupt and cache the mtime
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mod.readUserSettings();
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);
    warnSpy.mockRestore();

    // Step 3: Fix the file by hand (simulating user repair or system restore).
    // The key point: we DON'T call _resetUserSettingsCache(), we rely on the
    // mtime check to detect that the file changed.
    // Add a small delay to ensure mtime actually changes
    await new Promise((r) => setTimeout(r, 10));
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));

    // Step 4: Read again — mtime check should detect the change and re-read
    await mod.readUserSettings();

    // Step 5: Flag should now be false because the file parses successfully
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
  });

  it('every settings writer passes rotate — two successive writeUserSettings calls leave a .bak.1', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    mod._resetUserSettingsCache();

    await mod.writeUserSettings({ displayName: 'First Save' });
    await mod.writeUserSettings({ displayName: 'Second Save' });

    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(true);
    const backup = JSON.parse(readFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, 'utf8'));
    expect(backup.displayName).toBe('First Save');
  });

  it('writeUpgradeMeta also rotates (dedicated writer, not just the general writeUserSettings path)', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    mod._resetUserSettingsCache();

    await mod.writeUpgradeMeta({ lastSeenAppVersion: '1.0.0' });
    await mod.writeUpgradeMeta({ lastSeenAppVersion: '1.0.1' });

    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(true);
    const backup = JSON.parse(readFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, 'utf8'));
    expect(backup.lastSeenAppVersion).toBe('1.0.0');
  });

  it('MUTATION CHECK PRECEDENT: a total-failure read never throws — callers get defaults, not a rejection', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, '{ this is not valid json');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(mod.readUserSettings()).resolves.toEqual(DEFAULT_USER_SETTINGS);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('MUTATION CHECK: corruption flag clears when writeUpgradeMeta succeeds after file corruption (#3175)', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();

    // Step 1: Corrupt the file (write gibberish so even backups won't parse).
    writeFileSync(mod.USER_SETTINGS_PATH, '{ this is invalid json and wont parse }');

    // Step 2: Read it — should flag as corrupt and return defaults.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reread = await mod.readUserSettings();
    expect(reread).toEqual(DEFAULT_USER_SETTINGS);
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);
    warnSpy.mockRestore();

    // Step 3: Call writeUpgradeMeta (simulating What's New banner dismiss).
    // This should clear the corruption flag.
    await mod.writeUpgradeMeta({ showWhatsNew: false });

    // Step 4: Verify corruption flag is now false.
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);

    // Step 5: Verify a .corrupt-<timestamp> file was created.
    const files = readdirSync(dirname(mod.USER_SETTINGS_PATH));
    const corruptFiles = files.filter((f) => f.includes('.corrupt-'));
    expect(corruptFiles.length).toBe(1);

    // Step 6: Verify the .corrupt-* file contains the gibberish (the corrupt bytes).
    const corruptPath = join(dirname(mod.USER_SETTINGS_PATH), corruptFiles[0]);
    const corruptContent = readFileSync(corruptPath, 'utf-8');
    expect(corruptContent).toBe('{ this is invalid json and wont parse }');
  });

  it('REGRESSION: out-of-band file repair is detected via mtime check, not silently clobbered by cache', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();

    // Step 1: Corrupt the file at boot.
    writeFileSync(mod.USER_SETTINGS_PATH, '{ broken json');

    // Step 2: Read it — caches defaults and sets the corruption flag.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let result = await mod.readUserSettings();
    expect(result).toEqual(DEFAULT_USER_SETTINGS);
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);
    warnSpy.mockRestore();

    // Step 3: Simulate user hand-repair by writing a valid JSON file directly to disk
    // (bypassing all the app's write functions, simulating an out-of-band edit).
    const repaired = settingsFile({  displayName: 'Hand-Repaired User' });
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(repaired));

    // Step 4: Call readUserSettings() again — should detect the file's mtime changed
    // and re-read instead of returning stale cached defaults.
    result = await mod.readUserSettings();

    // Step 5: Assert the flag is now clear AND the repaired content is what's returned.
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
    expect(result.displayName).toBe('Hand-Repaired User');
  });

  it('Q3: a SYNCHRONOUS resolver never sees a bare default while an out-of-band re-read is in flight', async () => {
    /* The sync resolvers (getResolvedAllowCloudFallback & co.) read `cached`
       directly and never go through readUserSettings(), so inFlightRead can't
       protect them — only "never null the cache" can. Saved value is
       allowCloudFallback:false before AND after the out-of-band edit; the env
       default the resolver falls through to on a null cache is `true`, so any
       `true` sample is the null window showing (#3175 Q3 / pass-5 PROBE-C). */
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    delete process.env.ANALYZER_ALLOW_CLOUD_FALLBACK;

    await mod.writeUserSettings({ allowCloudFallback: false, analysisEngine: 'gemini' });
    expect(mod.getResolvedAllowCloudFallback()).toBe(false);

    // Out-of-band edit: compact JSON (writeJsonAtomic pretty-prints), so the
    // byte size differs and the change is detected regardless of mtime ticks.
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({
        
        allowCloudFallback: false,
        analysisEngine: 'gemini',
        displayName: 'Repaired Out Of Band',
      })),
    );

    // Start the re-read but do NOT await it — sample the sync resolvers
    // synchronously (guaranteed inside the window) and across several turns.
    const pending = mod.readUserSettings();
    const fallbackSamples = [mod.getResolvedAllowCloudFallback()];
    const engineSamples = [mod.getResolvedAnalysisEngine()];
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setImmediate(r));
      fallbackSamples.push(mod.getResolvedAllowCloudFallback());
      engineSamples.push(mod.getResolvedAnalysisEngine());
    }
    const result = await pending;

    expect(result.displayName).toBe('Repaired Out Of Band');
    expect(fallbackSamples).toEqual([false, false, false, false, false]);
    expect(engineSamples).toEqual(['gemini', 'gemini', 'gemini', 'gemini', 'gemini']);
  });

  it('Q4: fresh boot with NO settings file, then a file created out of band before any app write, is picked up on the next read', async () => {
    /* Pass 4's PROBE3 / pass 5's PROBE-G: bootWarmUserSettings() runs before a
       fresh install has a file; a sibling worktree's server (or a restore)
       then creates one. With no baseline stamp the old guard was disarmed for
       the process lifetime and the defaults stuck forever. */
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    expect(existsSync(mod.USER_SETTINGS_PATH)).toBe(false);

    const boot = await mod.readUserSettings();
    expect(boot).toEqual(DEFAULT_USER_SETTINGS);
    // The read path creates nothing — the file is still absent.
    expect(existsSync(mod.USER_SETTINGS_PATH)).toBe(false);
    // A repeat read on the still-absent file is a cache hit, not a re-read that flags anything.
    expect(await mod.readUserSettings()).toEqual(DEFAULT_USER_SETTINGS);
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);

    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({  displayName: 'Created By Sibling', analysisEngine: 'gemini' })),
    );

    const next = await mod.readUserSettings();
    expect(next.displayName).toBe('Created By Sibling');
    expect(mod.getResolvedAnalysisEngine()).toBe('gemini');
  });

  it.each([
    ['writeUserSettings', (mod: typeof import('./user-settings.js')) => mod.writeUserSettings({ displayName: 'x' })],
    ['writeGeminiApiKey', (mod: typeof import('./user-settings.js')) => mod.writeGeminiApiKey('key')],
    ['writeUpgradeMeta', (mod: typeof import('./user-settings.js')) => mod.writeUpgradeMeta({ showWhatsNew: false })],
    ['writeSetupCompletedAt', (mod: typeof import('./user-settings.js')) => mod.writeSetupCompletedAt('2026-01-01T00:00:00.000Z')],
    ['writeTourCompletedAt', (mod: typeof import('./user-settings.js')) => mod.writeTourCompletedAt('2026-01-01T00:00:00.000Z')],
  ])('P9: %s clears the corruption flag and snapshots the bad bytes (five-writer sweep, #3175)', async (_name, write) => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    const badBytes = '{ this is not valid json';
    writeFileSync(mod.USER_SETTINGS_PATH, badBytes);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mod.readUserSettings();
    } finally {
      warnSpy.mockRestore();
    }
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);

    await write(mod);

    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
    const dir = dirname(mod.USER_SETTINGS_PATH);
    const base = basename(mod.USER_SETTINGS_PATH);
    const corruptCopies = readdirSync(dir).filter((name) => name.startsWith(`${base}.corrupt-`));
    expect(corruptCopies.length).toBe(1);
    expect(readFileSync(join(dir, corruptCopies[0]), 'utf8')).toBe(badBytes);
  });

  it('P1 (CRITICAL): out-of-band repair detection still works — (b) external repair triggers re-read', async () => {
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();

    // Start with default settings
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    let result = await mod.readUserSettings();
    expect(result.displayName).toBe(DEFAULT_USER_SETTINGS.displayName);

    // Corrupt the file and write new settings with a different value
    await mod.writeUserSettings({ displayName: 'App Updated' });
    result = await mod.readUserSettings();
    expect(result.displayName).toBe('App Updated');

    // Simulate out-of-band repair: write directly to disk bypassing app writes
    // This leaves the cached file stamp stale (only the app's writers re-stamp it)
    await new Promise((r) => setTimeout(r, 10)); // Ensure mtime changes
    const repaired = settingsFile({  displayName: 'Hand Repaired' });
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(repaired));

    // Read again — should detect mtime change and re-read, getting the hand-repaired value
    result = await mod.readUserSettings();
    expect(result.displayName).toBe('Hand Repaired');
  });

  it('writeGeminiApiKey rotates backups (dedicated writer; the flag half is the P9 sweep above) (#3175)', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    mod._resetUserSettingsCache();

    // Write twice to verify backups rotate
    await mod.writeGeminiApiKey('key1');
    await mod.writeGeminiApiKey('key2');

    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(true);
    const backup = JSON.parse(readFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, 'utf8'));
    expect(backup.geminiApiKey).toBe('key1');
  });

  it('writeSetupCompletedAt rotates backups (dedicated writer; the flag half is the P9 sweep above) (#3175)', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    mod._resetUserSettingsCache();

    const ts1 = new Date('2026-01-01').toISOString();
    const ts2 = new Date('2026-01-02').toISOString();

    // Write twice to verify backups rotate
    await mod.writeSetupCompletedAt(ts1);
    await mod.writeSetupCompletedAt(ts2);

    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(true);
    const backup = JSON.parse(readFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, 'utf8'));
    expect(backup.setupCompletedAt).toBe(ts1);
  });

  it('writeTourCompletedAt rotates backups (dedicated writer; the flag half is the P9 sweep above) (#3175)', async () => {
    const mod = await import('./user-settings.js');
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    mod._resetUserSettingsCache();

    const ts1 = new Date('2026-02-01').toISOString();
    const ts2 = new Date('2026-02-02').toISOString();

    // Write twice to verify backups rotate
    await mod.writeTourCompletedAt(ts1);
    await mod.writeTourCompletedAt(ts2);

    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(true);
    const backup = JSON.parse(readFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, 'utf8'));
    expect(backup.tourCompletedAt).toBe(ts1);
  });

  it('MUTATION CHECK P1 (a): an app write re-stamps the cache, so the next read serves the cache instead of re-parsing disk', async () => {
    /* Pins ONLY the stamp-on-write half of P1. The value a read returns is
       identical whether it came from the cache or from re-parsing the file
       the writer just wrote — which is why the previous version of this test
       could not fail. The observable difference is whether the read touches
       disk at all, so this asserts on the disk-read spy:
         - stamp re-recorded by the writer → stamps match → zero disk reads.
         - stamp-on-write deleted → the stamp is the PRE-write one → the
           writer's own mtime/size change looks out-of-band → a disk read
           → this test reddens.
         - check-on-read deleted → cache always served → still green. That
           is test (b)'s bug, not this one's. */
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(settingsFile()));
    const seeded = await mod.readUserSettings();
    expect(seeded.displayName).toBe(DEFAULT_USER_SETTINGS.displayName);

    // Longer displayName than the default so the write changes the byte size
    // as well as the mtime — a stale stamp is then a mismatch on BOTH axes.
    await mod.writeUserSettings({ displayName: 'Written By App, Not Out Of Band' });

    diskRead.spy.mockClear();
    const next = await mod.readUserSettings();
    const again = await mod.readUserSettings();

    expect(next.displayName).toBe('Written By App, Not Out Of Band');
    expect(again.displayName).toBe('Written By App, Not Out Of Band');
    expect(diskRead.spy).not.toHaveBeenCalled();
  });

  it('MUTATION CHECK P1 (b): out-of-band write — genuine external edit is detected and picked up on next read', async () => {
    // Real test: perform a genuine out-of-band write (bypass all app writers, write
    // directly to disk), then verify the NEXT readUserSettings() call detects and picks
    // up the new content (not silently stuck on stale cache).
    const mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();

    // App write — seed the cache
    const settings1 = await mod.writeUserSettings({ analysisEngine: 'gemini' });
    expect(settings1.analysisEngine).toBe('gemini');

    // Out-of-band write: bypass all app writers and write directly to disk
    const modified = settingsFile({  analysisEngine: 'local' });
    writeFileSync(mod.USER_SETTINGS_PATH, JSON.stringify(modified, null, 2));

    // Small delay to ensure mtime changes (millisecond precision varies by filesystem)
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Next read MUST detect the file changed and pick up the new value
    const read2 = await mod.readUserSettings();
    expect(read2.analysisEngine).toBe('local');
  });
});

describe('readUserSettings — a transient read error is never corruption (#3625 review)', () => {
  const ebusy = async () => {
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  };
  let mod: typeof import('./user-settings.js');
  const seedHealthy = () => {
    for (const n of [1, 2, 3]) rmSync(`${mod.USER_SETTINGS_PATH}.bak.${n}`, { force: true });
    rmSync(`${mod.USER_SETTINGS_PATH}.writing-999-1`, { force: true });
    const healthy = JSON.stringify(settingsFile({
      
      displayName: 'Mine',
      allowCloudFallback: false,
    }));
    writeFileSync(mod.USER_SETTINGS_PATH, healthy);
    writeFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, healthy);
    mod._resetUserSettingsCache();
  };

  beforeEach(async () => {
    mod = await import('./user-settings.js');
    mod._resetUserSettingsCache();
  });

  it('does not flag corruption, re-reads the healthy file next time, and a writer keeps allowCloudFallback:false', async () => {
    seedHealthy();
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings();
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
    expect((await mod.readUserSettings()).displayName).toBe('Mine');

    // Same hiccup, then a writer: it must re-read, never persist boot-fallback defaults.
    mod._resetUserSettingsCache();
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings();
    await mod.writeUpgradeMeta({ showWhatsNew: false });
    const onDisk = JSON.parse(readFileSync(mod.USER_SETTINGS_PATH, 'utf8'));
    expect(onDisk.allowCloudFallback).toBe(false);
    expect(onDisk.displayName).toBe('Mine');
  });

  it('a writer whose own re-read also fails refuses instead of persisting defaults', async () => {
    seedHealthy();
    diskRead.spy.mockImplementationOnce(ebusy).mockImplementationOnce(ebusy);
    await mod.readUserSettings();
    await expect(mod.writeUpgradeMeta({ showWhatsNew: false })).rejects.toThrow();
    const onDisk = JSON.parse(readFileSync(mod.USER_SETTINGS_PATH, 'utf8'));
    expect(onDisk.allowCloudFallback).toBe(false);
    expect(onDisk.displayName).toBe('Mine');
  });

  it('keeps the warm cache when a later re-read hits the hiccup', async () => {
    seedHealthy();
    expect((await mod.readUserSettings()).displayName).toBe('Mine');
    // out-of-band change forces a re-read; that re-read hits EBUSY
    const changed = JSON.stringify(settingsFile({  displayName: 'Mine2', allowCloudFallback: false }));
    writeFileSync(mod.USER_SETTINGS_PATH, changed);
    diskRead.spy.mockImplementationOnce(ebusy);
    const during = await mod.readUserSettings();
    expect(during.displayName).toBe('Mine');
    expect(during.allowCloudFallback).toBe(false);
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
  });

  /* #3625 pass 4 (4a): the refusal flag must not outlive the hiccup just because
     the file then goes absent — cacheMatchesDisk() calls an absent file
     "unchanged", so nothing re-read and every writer stayed refused until a
     restart. A successful read of ANY outcome (ENOENT = "no file") clears it. */
  it('a later read clears the refusal when the file is then absent (first run / no file)', async () => {
    seedHealthy();
    await mod.readUserSettings(); // warm
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({  displayName: 'Mine2', allowCloudFallback: false })),
    );
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings(); // hiccup: warm cache kept, readUnverified set
    expect(mod.isUserSettingsFileUnreadable()).toBe(true);
    for (const p of [mod.USER_SETTINGS_PATH, ...[1, 2, 3].map((n) => `${mod.USER_SETTINGS_PATH}.bak.${n}`)]) {
      rmSync(p, { force: true }); // first run: main AND every backup absent
    }

    await mod.readUserSettings();
    expect(mod.isUserSettingsFileUnreadable()).toBe(false);
    await expect(mod.writeUpgradeMeta({ showWhatsNew: false })).resolves.not.toThrow();
  });

  /* #3625 delta review (3) + review 2: an absent main with a `.bak.N` is a
     STRANDED file only when a rotating write left its in-flight marker
     (`<file>.writing-*`, created before the rename-away, removed after the
     rename-in). A bare absent main is the user deleting the file: a reset. */
  const markWriteInFlight = () => writeFileSync(`${mod.USER_SETTINGS_PATH}.writing-999-1`, '');

  it('a read during a sibling rotation gap (marker + main absent + a backup) recovers the newest backup, never defaults', async () => {
    seedHealthy();
    await mod.readUserSettings(); // warm
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({  displayName: 'Mine2', allowCloudFallback: false })),
    );
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings(); // hiccup: warm cache kept, readUnverified set
    renameSync(mod.USER_SETTINGS_PATH, `${mod.USER_SETTINGS_PATH}.bak.1`); // the gap
    markWriteInFlight();

    const during = await mod.readUserSettings();
    expect(during.displayName).toBe('Mine2');
    expect(mod.getResolvedAllowCloudFallback()).toBe(false);
    expect(mod.isUserSettingsFileUnreadable()).toBe(false);
  });

  it('a warm cache is kept (still refusing writers) when the gap has a marker, main absent and NO backup parses', async () => {
    seedHealthy();
    await mod.readUserSettings(); // warm
    renameSync(mod.USER_SETTINGS_PATH, `${mod.USER_SETTINGS_PATH}.bak.1`);
    writeFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, '{ torn');
    markWriteInFlight();

    const during = await mod.readUserSettings();
    expect(during.displayName).toBe('Mine');
    expect(mod.getResolvedAllowCloudFallback()).toBe(false);
    expect(mod.isUserSettingsFileUnreadable()).toBe(true);
    await expect(mod.writeUpgradeMeta({ showWhatsNew: false })).rejects.toThrow();
    expect(existsSync(mod.USER_SETTINGS_PATH)).toBe(false);
  });

  it('a cold boot with a marker, main absent and a good backup recovers from the backup, not defaults', async () => {
    seedHealthy();
    renameSync(mod.USER_SETTINGS_PATH, `${mod.USER_SETTINGS_PATH}.bak.2`);
    markWriteInFlight();
    const s = await mod.readUserSettings();
    expect(s.displayName).toBe('Mine');
    expect(mod.getResolvedAllowCloudFallback()).toBe(false);
  });

  it('a cold boot with a marker, main absent and every backup torn is total loss: defaults flagged corrupt', async () => {
    seedHealthy();
    renameSync(mod.USER_SETTINGS_PATH, `${mod.USER_SETTINGS_PATH}.bak.1`);
    writeFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, '{ torn');
    markWriteInFlight();
    const s = await mod.readUserSettings();
    expect(s.displayName).toBe(DEFAULT_USER_SETTINGS.displayName);
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);
  });

  /* The corrupt banner promises a `.corrupt-<timestamp>` snapshot of the damaged file
     on the next save. With main ABSENT the damaged bytes are the newest backup's. */
  it('the next save after a stranded total loss snapshots the damaged backup as .corrupt-<ts> and clears the flag', async () => {
    seedHealthy();
    renameSync(mod.USER_SETTINGS_PATH, `${mod.USER_SETTINGS_PATH}.bak.1`);
    writeFileSync(`${mod.USER_SETTINGS_PATH}.bak.1`, '{ torn');
    markWriteInFlight();
    await mod.readUserSettings();
    expect(mod.isUserSettingsFileCorrupt()).toBe(true);

    await mod.writeUserSettings({ displayName: 'After' });

    const dir = dirname(mod.USER_SETTINGS_PATH);
    const snaps = readdirSync(dir).filter((n) => n.startsWith(`${basename(mod.USER_SETTINGS_PATH)}.corrupt-`));
    expect(snaps).toHaveLength(1);
    expect(readFileSync(join(dir, snaps[0]), 'utf8')).toBe('{ torn');
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
  });

  /* The operator's decision: deleting user-settings.json still RESETS settings. */
  it('a user who deletes the file (warm) gets first-run defaults, the stale backups are removed, and a new save works and sticks', async () => {
    seedHealthy();
    expect((await mod.readUserSettings()).displayName).toBe('Mine'); // warm
    rmSync(mod.USER_SETTINGS_PATH);

    const after = await mod.readUserSettings();
    expect(after.displayName).toBe(DEFAULT_USER_SETTINGS.displayName);
    expect(mod.isUserSettingsFileUnreadable()).toBe(false);
    for (const n of [1, 2, 3]) expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.${n}`)).toBe(false);

    await mod.writeUserSettings({ displayName: 'Fresh' });
    mod._resetUserSettingsCache();
    expect((await mod.readUserSettings()).displayName).toBe('Fresh');
  });

  it('a user who deleted the file before a restart (cold) gets defaults, not the stale backup', async () => {
    seedHealthy();
    rmSync(mod.USER_SETTINGS_PATH);
    const s = await mod.readUserSettings();
    expect(s.displayName).toBe(DEFAULT_USER_SETTINGS.displayName);
    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(false);
  });

  /* Probe A (delta review 2): one hiccup, then main stays absent in a real gap —
     the warm path used to return the cache forever and refuse every writer. */
  it('after a hiccup, a later read clears the refusal and a write succeeds while a backup is still on disk', async () => {
    seedHealthy();
    await mod.readUserSettings(); // warm
    writeFileSync(
      mod.USER_SETTINGS_PATH,
      JSON.stringify(settingsFile({  displayName: 'Mine2', allowCloudFallback: false })),
    );
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings(); // hiccup -> readUnverified
    expect(mod.isUserSettingsFileUnreadable()).toBe(true);
    renameSync(mod.USER_SETTINGS_PATH, `${mod.USER_SETTINGS_PATH}.bak.1`);
    markWriteInFlight();

    await mod.readUserSettings();
    expect(mod.isUserSettingsFileUnreadable()).toBe(false);
    await expect(mod.writeUpgradeMeta({ showWhatsNew: false })).resolves.not.toThrow();
    expect(existsSync(`${mod.USER_SETTINGS_PATH}.bak.1`)).toBe(true);
  });

  /* #3625 delta review 3 (M5): the null read and the presence check are two
     steps; a rename-in landing between them must be RE-READ, never committed
     as unflagged first-run defaults. */
  it('re-reads when main reappears after a null read (a rename-in landed in between)', async () => {
    seedHealthy();
    diskRead.spy.mockImplementationOnce(async () => null); // main "absent" at read time
    const s = await mod.readUserSettings();
    expect(s.displayName).toBe('Mine');
    expect(mod.getResolvedAllowCloudFallback()).toBe(false);
  });

  /* #3625 pass 4 (4b): a persistent error shows defaults with no explanation, so
     it is surfaced as its own flag (rendered by the settings banner). */
  it('isUserSettingsFileUnreadable is true while reads keep failing, at boot and warm, and clears on a good read', async () => {
    seedHealthy();
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings(); // boot: nothing cached
    expect(mod.isUserSettingsFileUnreadable()).toBe(true);
    expect(mod.isUserSettingsFileCorrupt()).toBe(false);
    diskRead.spy.mockImplementationOnce(ebusy);
    await mod.readUserSettings(); // still failing on the retry
    expect(mod.isUserSettingsFileUnreadable()).toBe(true);
    await mod.readUserSettings(); // the file reads again
    expect(mod.isUserSettingsFileUnreadable()).toBe(false);
  });

  /* #3625 pass 4 (4c): the boot defaults were ASSIGNED to `cached`, so the
     ANALYZER_ALLOW_CLOUD_FALLBACK=0 pre-cache under-ride stopped applying until
     the next read. They are returned without being cached. */
  it('the cloud-fallback env under-ride still applies after a boot read error', async () => {
    seedHealthy();
    process.env.ANALYZER_ALLOW_CLOUD_FALLBACK = '0';
    try {
      diskRead.spy.mockImplementationOnce(ebusy);
      await mod.readUserSettings();
      expect(mod.getResolvedAllowCloudFallback()).toBe(false);
    } finally {
      delete process.env.ANALYZER_ALLOW_CLOUD_FALLBACK;
    }
  });
});

describe('writeAnalyzerCapabilityRecord — merges each Test into one record per model (N14, A2, N7)', () => {
  const URL_A = 'http://127.0.0.1:11434';
  const T1 = '2026-09-10T10:00:00.000Z';
  const T2 = '2026-09-12T09:00:00.000Z';
  const rec = (over: Record<string, unknown> = {}) =>
    ({ serverUrl: URL_A, testedAt: T2, control: { ok: true as const }, structuredOutput: {}, reasoning: {}, ...over }) as Parameters<
      typeof writeAnalyzerCapabilityRecord
    >[1];

  beforeEach(() => {
    _resetUserSettingsCache();
  });
  afterEach(() => {
    _resetUserSettingsCache();
  });

  it('the schema keeps verdictTestedAt on parse', () => {
    const dates = { reasoning: { on: T1 }, structuredOutput: { schema: { on: T1 } } };
    expect(modelCapabilityRecordSchema.parse(rec({ verdictTestedAt: dates })).verdictTestedAt).toEqual(dates);
  });

  it('a configured Test merges its verdicts into the earlier record for the same server (N14)', async () => {
    await writeAnalyzerCapabilityRecord('q:4b', rec({ testedAt: T1, reasoning: { on: 'rejected', low: 'accepted' } }));
    await writeAnalyzerCapabilityRecord('q:4b', rec({ reasoning: { off: 'accepted' } }));
    const stored = (await readUserSettings()).analyzerCapabilitiesByModel['q:4b'];
    expect(stored.reasoning).toEqual({ on: 'rejected', low: 'accepted', off: 'accepted' });
    expect(stored.testedAt).toBe(T2);
    expect(stored.verdictTestedAt?.reasoning).toEqual({ on: T1, low: T1, off: T2 });
  });

  it('a record W3c saved under :latest is found, merged into and rewritten under the canonical tag (A2, N7)', async () => {
    /* Seed the pre-N7 shape through the writer itself, with an exact-match predicate so it stays under :latest. */
    await writeAnalyzerCapabilityRecord('qwen3:latest', rec({ testedAt: T1, reasoning: { on: 'rejected' } }), (key) => key === 'qwen3:latest');
    await writeAnalyzerCapabilityRecord('qwen3', rec({ reasoning: { off: 'accepted' } }));
    const records = (await readUserSettings()).analyzerCapabilitiesByModel;
    expect(Object.keys(records).filter((key) => key.startsWith('qwen3'))).toEqual(['qwen3']);
    expect(records.qwen3.reasoning).toEqual({ on: 'rejected', off: 'accepted' });
    expect(records.qwen3.verdictTestedAt?.reasoning?.on).toBe(T1);
  });

  it('the default matcher compares an endpoint id exactly: `:latest` is a different model there (A2, N7)', async () => {
    const ENDPOINT_URL = 'https://lab.example';
    await writeAnalyzerCapabilityRecord('openai:lab::qwen3', rec({ serverUrl: ENDPOINT_URL, testedAt: T1, reasoning: { on: 'rejected' } }));
    await writeAnalyzerCapabilityRecord('openai:lab::qwen3:latest', rec({ serverUrl: ENDPOINT_URL, reasoning: { off: 'accepted' } }));
    const records = (await readUserSettings()).analyzerCapabilitiesByModel;
    expect(Object.keys(records).filter((key) => key.startsWith('openai:')).sort()).toEqual([
      'openai:lab::qwen3',
      'openai:lab::qwen3:latest',
    ]);
    expect(records['openai:lab::qwen3'].reasoning).toEqual({ on: 'rejected' });
    expect(records['openai:lab::qwen3:latest'].reasoning).toEqual({ off: 'accepted' });
  });

  it('a Test whose digest differs replaces the record instead of merging it (A2)', async () => {
    await writeAnalyzerCapabilityRecord('q:4b', rec({ testedAt: T1, reasoning: { on: 'rejected' }, digest: 'sha256-old' }));
    await writeAnalyzerCapabilityRecord('q:4b', rec({ reasoning: { off: 'accepted' }, digest: 'sha256-new' }));
    const stored = (await readUserSettings()).analyzerCapabilitiesByModel['q:4b'];
    expect(stored.reasoning).toEqual({ off: 'accepted' });
    expect(stored.digest).toBe('sha256-new');
  });
});

describe('primeUserSettingsCacheReadOnly — fills the cache and writes nothing (#2254 runner)', () => {
  const dirFiles = (d: string): string => readdirSync(d).sort().join(',');

  it('serves the saved overrides through getCachedUserSettings', () => {
    const file = join(workspaceRoot, 'saved-settings.json');
    writeFileSync(file, JSON.stringify({ configOverrides: { 'analyzer.ollama.numCtx': 4096 } }));
    _resetUserSettingsCache();
    primeUserSettingsCacheReadOnly(file);
    expect(getCachedUserSettings().configOverrides['analyzer.ollama.numCtx']).toBe(4096);
  });

  it('does not rewrite a file that needs a legacy migration, and leaves no backup or marker', () => {
    const file = join(workspaceRoot, 'legacy-settings.json');
    const text = JSON.stringify({ eagerLoadKokoro: false, configOverrides: { 'analyzer.ollama.numCtx': 4096 } });
    writeFileSync(file, text);
    const before = dirFiles(workspaceRoot);
    _resetUserSettingsCache();
    primeUserSettingsCacheReadOnly(file);
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(dirFiles(workspaceRoot)).toBe(before);
    // the migration still applies in memory
    expect(getCachedUserSettings().configOverrides['tts.preload.kokoro']).toBe(false);
  });

  it('treats an absent file as the defaults and creates nothing', () => {
    const file = join(workspaceRoot, 'absent-settings.json');
    _resetUserSettingsCache();
    primeUserSettingsCacheReadOnly(file);
    expect(getCachedUserSettings().configOverrides).toEqual(DEFAULT_USER_SETTINGS.configOverrides);
    expect(existsSync(file)).toBe(false);
  });

  it('throws on an unparseable file rather than serving defaults', () => {
    const file = join(workspaceRoot, 'bad-settings.json');
    writeFileSync(file, '{ not json');
    _resetUserSettingsCache();
    expect(() => primeUserSettingsCacheReadOnly(file)).toThrow(/could not be read/);
  });
});

describe('primeUserSettingsCacheReadOnly agrees with readUserSettings on what a file means (#2254 runner)', () => {
  const clean = (): void => {
    for (const f of readdirSync(dirname(USER_SETTINGS_PATH))) {
      if (f.startsWith(basename(USER_SETTINGS_PATH))) rmSync(join(dirname(USER_SETTINGS_PATH), f), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
    }
    rmSync(invalidEndpointsArchivePath(), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
    rmSync(droppedEndpointEntriesAcknowledgedPath(), { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  };
  beforeEach(() => {
    clean();
    _resetUserSettingsCache();
  });
  afterEach(() => {
    clean();
    _resetUserSettingsCache();
  });

  const fixtures: Array<{ name: string; file: Record<string, unknown>; shows: (s: ReturnType<typeof getCachedUserSettings>) => void }> = [
    {
      name: 'the legacy eager-load fields',
      file: { eagerLoadKokoro: false, eagerLoadQwen: true },
      shows: (s) => expect(s.configOverrides['tts.preload.kokoro']).toBe(false),
    },
    {
      name: 'a retired rate-limit override',
      file: { configOverrides: { 'rate.rpm.gemma': 12 } },
      shows: (s) => expect(s.analyzerRateLimitsByModel['gemma-4-31b-it']?.rpm).toBe(12),
    },
    {
      name: 'the legacy analyzer model fields',
      file: { ollamaUrl: 'http://box:11434', analyzerPhase0Model: 'p0:1b' },
      shows: (s) => {
        expect(s.configOverrides['analyzer.ollama.url']).toBe('http://box:11434');
        expect(s.configOverrides['analyzer.phase0.model']).toBe('p0:1b');
      },
    },
    {
      // A legacy file on purpose: the factory URL, and no stamp.
      name: 'an unstamped factory sidecar URL',
      file: { sidecarUrl: 'http://localhost:9000' },
      shows: (s) => expect(s.sidecarUrl).toBeNull(),
    },
    {
      name: 'a factory sidecar URL an older build put back',
      file: { sidecarUrl: 'http://localhost:9000', schemaVersion: 2 },
      shows: (s) => expect(s.sidecarUrl).toBeNull(),
    },
    {
      name: 'an invalid endpoint entry',
      file: { analyzerEndpoints: [{ id: 'Bad_Id', name: 'Lab', baseUrl: 'not a url' }] },
      shows: (s) => expect(s.analyzerEndpoints).toEqual([]),
    },
    {
      name: 'all of them with a plain saved key',
      file: {
        defaultThemePreference: 'dark',
        eagerLoadKokoro: false,
        ollamaUrl: 'http://box:11434',
        configOverrides: { 'rate.rpm.gemma': 12 },
        analyzerEndpoints: [{ id: 'Bad_Id', name: 'Lab', baseUrl: 'not a url' }],
      },
      shows: (s) => {
        expect(s.defaultThemePreference).toBe('dark');
        expect(s.configOverrides['tts.preload.kokoro']).toBe(false);
        expect(s.configOverrides['analyzer.ollama.url']).toBe('http://box:11434');
        expect(s.analyzerRateLimitsByModel['gemma-4-31b-it']?.rpm).toBe(12);
        expect(s.analyzerEndpoints).toEqual([]);
      },
    },
  ];

  for (const fx of fixtures) {
    it(`serves the same settings as a real read for ${fx.name}`, async () => {
      const text = JSON.stringify(fx.file);
      writeFileSync(USER_SETTINGS_PATH, text);
      _resetUserSettingsCache();
      primeUserSettingsCacheReadOnly(USER_SETTINGS_PATH);
      const primed = structuredClone(getCachedUserSettings());
      fx.shows(primed);

      // a real read of the same bytes (it may rewrite the file, so restore it first)
      writeFileSync(USER_SETTINGS_PATH, text);
      _resetUserSettingsCache();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const read = await readUserSettings();
        expect(primed).toEqual(read);
      } finally {
        warn.mockRestore();
      }
    });
  }
});

describe('analysis model: "not chosen" is null in memory and an absent key on disk (#5127)', () => {
  const savedOllamaModel = process.env.OLLAMA_MODEL;
  const clean = () => {
    rmSync(USER_SETTINGS_PATH, { force: true });
    _resetUserSettingsCache();
  };
  beforeEach(clean);
  afterEach(() => {
    clean();
    if (savedOllamaModel === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = savedOllamaModel;
  });

  const rawFile = () => JSON.parse(readFileSync(USER_SETTINGS_PATH, 'utf8')) as Record<string, unknown>;
  const reread = async () => {
    _resetUserSettingsCache();
    return readUserSettings();
  };

  const WRITERS: [string, () => Promise<unknown>][] = [
    ['writeUserSettings', () => writeUserSettings({ displayName: 'Scratch' })],
    ['writeGeminiApiKey', () => writeGeminiApiKey('k')],
    ['mutateUserSettings', () => mutateUserSettings(() => ({ displayName: 'Scratch' }))],
    ['writeUpgradeMeta', () => writeUpgradeMeta({ showWhatsNew: true })],
    ['writeSetupCompletedAt', () => writeSetupCompletedAt('2026-06-12T00:00:00.000Z')],
    ['writeTourCompletedAt', () => writeTourCompletedAt('2026-06-12T00:00:00.000Z')],
  ];

  it.each(WRITERS)('S1: %s with nothing chosen writes neither model key', async (_name, write) => {
    await write();
    expect(rawFile()).not.toHaveProperty('defaultAnalysisModel');
    expect(rawFile()).not.toHaveProperty('defaultAnalysisModelChosen');
    expect((await reread()).defaultAnalysisModel).toBeNull();
  });

  it.each(WRITERS)('S2: %s keeps a chosen model and its marker', async (_name, write) => {
    await writeUserSettings({ defaultAnalysisModel: 'gemma3:12b' });
    await write();
    expect(rawFile()).toMatchObject({ defaultAnalysisModel: 'gemma3:12b', defaultAnalysisModelChosen: true });
  });

  it.each<[string, Record<string, unknown>, string | null]>([
    ['absent, no marker, local', { analysisEngine: 'local' }, null],
    ['absent, marker, gemini', { analysisEngine: 'gemini', defaultAnalysisModelChosen: true }, null],
    ['not a string, marker, local', { analysisEngine: 'local', defaultAnalysisModel: 5, defaultAnalysisModelChosen: true }, null],
    ['empty string, no marker, openai', { analysisEngine: 'openai', defaultAnalysisModel: '' }, null],
    ['null, no marker, local', { analysisEngine: 'local', defaultAnalysisModel: null }, null],
    ['qwen3.5:4b, no marker, local', { analysisEngine: 'local', defaultAnalysisModel: 'qwen3.5:4b' }, null],
    ['qwen3.5:4b, no marker, engine absent', { defaultAnalysisModel: 'qwen3.5:4b' }, null],
    ['qwen3.5:4b, marker not true, local', { analysisEngine: 'local', defaultAnalysisModel: 'qwen3.5:4b', defaultAnalysisModelChosen: 'true' }, null],
    ['qwen3.5:4b, no marker, gemini', { analysisEngine: 'gemini', defaultAnalysisModel: 'qwen3.5:4b' }, 'qwen3.5:4b'],
    ['qwen3.5:4b, no marker, openai', { analysisEngine: 'openai', defaultAnalysisModel: 'qwen3.5:4b' }, 'qwen3.5:4b'],
    ['qwen3.5:4b, marker, local', { analysisEngine: 'local', defaultAnalysisModel: 'qwen3.5:4b', defaultAnalysisModelChosen: true }, 'qwen3.5:4b'],
    ['qwen3.5:4b, marker, engine absent', { defaultAnalysisModel: 'qwen3.5:4b', defaultAnalysisModelChosen: true }, 'qwen3.5:4b'],
    ['another string, no marker, local', { analysisEngine: 'local', defaultAnalysisModel: 'gemma3:12b' }, 'gemma3:12b'],
  ])('S3: read table — %s', async (_row, fields, expected) => {
    writeFileSync(USER_SETTINGS_PATH, JSON.stringify({ schemaVersion: 2, displayName: 'Scratch', ...fields }), 'utf8');
    const before = readFileSync(USER_SETTINGS_PATH, 'utf8');
    const settings = await reread();
    expect(settings.defaultAnalysisModel).toBe(expected);
    expect(settings.displayName).toBe('Scratch');
    expect(readFileSync(USER_SETTINGS_PATH, 'utf8')).toBe(before);
  });

  const OTHER_BUILD_FILE = { defaultAnalysisModel: 'qwen3.5:4b', schemaVersion: 2, displayName: 'Scratch' };

  it('S4: the file another build leaves under engine local reads as nothing chosen', async () => {
    writeFileSync(USER_SETTINGS_PATH, JSON.stringify(OTHER_BUILD_FILE), 'utf8');
    const settings = await reread();
    expect(settings.defaultAnalysisModel).toBeNull();
    expect(settings.displayName).toBe('Scratch');
    process.env.OLLAMA_MODEL = 'some:tag';
    expect(getResolvedOllamaModel()).toBe('some:tag');
  });

  it('S4g: the same file under engine gemini keeps the model chosen, through a switch to Local', async () => {
    writeFileSync(USER_SETTINGS_PATH, JSON.stringify({ ...OTHER_BUILD_FILE, analysisEngine: 'gemini' }), 'utf8');
    expect((await reread()).defaultAnalysisModel).toBe('qwen3.5:4b');
    await writeUserSettings({ analysisEngine: 'local' });
    expect((await reread()).defaultAnalysisModel).toBe('qwen3.5:4b');
    expect(rawFile()).toMatchObject({ defaultAnalysisModelChosen: true });
  });

  it('S4o: the same file under engine openai keeps the model chosen', async () => {
    writeFileSync(USER_SETTINGS_PATH, JSON.stringify({ ...OTHER_BUILD_FILE, analysisEngine: 'openai' }), 'utf8');
    expect((await reread()).defaultAnalysisModel).toBe('qwen3.5:4b');
  });

  it('S5: clearing a chosen model returns null and removes both keys', async () => {
    await writeUserSettings({ defaultAnalysisModel: 'gemma3:12b' });
    const cleared = await writeUserSettings({ defaultAnalysisModel: null });
    expect(cleared.defaultAnalysisModel).toBeNull();
    expect(rawFile()).not.toHaveProperty('defaultAnalysisModel');
    expect(rawFile()).not.toHaveProperty('defaultAnalysisModelChosen');
  });

  it('S6: the marker stays out of memory', async () => {
    await writeUserSettings({ defaultAnalysisModel: 'gemma3:12b' });
    expect(getCachedUserSettings()).not.toHaveProperty('defaultAnalysisModelChosen');
    await reread();
    expect(getCachedUserSettings()).not.toHaveProperty('defaultAnalysisModelChosen');
  });

  it('S7: the fixture helper writes the shape production writes', () => {
    expect(settingsFile()).not.toHaveProperty('defaultAnalysisModel');
    expect(settingsFile({ defaultAnalysisModel: 'gemma3:12b' })).toMatchObject({
      defaultAnalysisModel: 'gemma3:12b',
      defaultAnalysisModelChosen: true,
    });
  });

  it('normalizeAnalysisModelChoice returns its input itself when there is nothing to change', () => {
    expect(OLDER_BUILD_ANALYSIS_MODEL_FILL).toBe('qwen3.5:4b');
    for (const raw of [null, undefined, 'x', 7, {}, { defaultAnalysisModel: 'gemma3:12b' }]) {
      expect(normalizeAnalysisModelChoice(raw)).toBe(raw);
    }
  });
});
