/* Integration test for the user-settings route.

   Asserts:
     1. GET seeds defaults on first call (no file on disk).
     2. PUT persists a partial patch and the merged shape comes back.
     3. PUT drops secret-shaped fields (geminiApiKey, apiKey, etc.) —
        nothing reaches user-settings.json.
     4. GET reports apiKeyStatus='set' iff GEMINI_API_KEY is present.
     5. Read-only fields (apiKeyStatus, workspaceRoot, workspaceSource)
        submitted in PUT are ignored, not stored, not echoed verbatim. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

type SettingsModule = typeof import('../workspace/user-settings.js');

let workspaceRoot: string;
let app: Express;
let userSettingsPath: string;
let resetCache: () => void;
let userSettingsSchema: SettingsModule['userSettingsSchema'];
let writeUserSettings: SettingsModule['writeUserSettings'];
let _setUserSettingsCacheForTest: SettingsModule['_setUserSettingsCacheForTest'];
let getResolvedOllamaUrl: () => string;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-user-settings-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  delete process.env.GEMINI_API_KEY;

  const [{ userSettingsRouter }, settings, ollamaResolved] = await Promise.all([
    import('./user-settings.js'),
    import('../workspace/user-settings.js'),
    import('../config/ollama-resolved.js'),
  ]);
  _setUserSettingsCacheForTest = settings._setUserSettingsCacheForTest;
  getResolvedOllamaUrl = ollamaResolved.getResolvedOllamaUrl;

  userSettingsPath = settings.USER_SETTINGS_PATH;
  resetCache = settings._resetUserSettingsCache;
  userSettingsSchema = settings.userSettingsSchema;
  writeUserSettings = settings.writeUserSettings;

  app = express();
  app.use(express.json());
  app.use('/api/user/settings', userSettingsRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.GEMINI_API_KEY;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  /* Wipe the user-settings.json between tests so each starts fresh. The
     route's first GET will recreate it from defaults. */
  if (userSettingsPath && existsSync(userSettingsPath)) {
    rmSync(userSettingsPath, { force: true });
  }
  resetCache();
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEN_WORKERS;
});

describe('user-settings router', () => {
  it('GET returns built-in defaults when no file exists', async () => {
    const res = await request(app).get('/api/user/settings');
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Castwright');
    /* Local-first default (Part 0): the engine is local, and no analysis model
       is chosen (#5127). A brand-new box with no Ollama shows "Analyzer
       needed" until Ollama is set up or the user picks Gemini + adds a key
       (the wizard guides this). */
    expect(res.body.defaultAnalysisModel).toBeNull();
    expect(res.body.analysisEngine).toBe('local');
    expect(res.body.defaultTtsEngine).toBe('local');
    expect(res.body.defaultTtsModelKey).toBe('kokoro-v1');
    expect(res.body.sidecarUrl).toBeNull();
    expect(res.body.workspaceDirOverride).toBeNull();
    /* Minor-cast fold default — see server/src/analyzer/fold-minor-cast.ts. */
    expect(res.body.minorCastMinLines).toBe(3);
  });

  it('GET reflects the GEN_WORKERS env override in generationWorkers (deploy knob reaches the client)', async () => {
    /* The client queue-dispatcher reads `account.generationWorkers` from this
       response to cap concurrency. Without the env overlay the GEN_WORKERS
       deploy knob never reached it. */
    const def = await request(app).get('/api/user/settings');
    expect(def.body.generationWorkers).toBe(1); // no env → on-disk/default

    process.env.GEN_WORKERS = '1';
    resetCache();
    const withEnv = await request(app).get('/api/user/settings');
    expect(withEnv.body.generationWorkers).toBe(1); // env wins → dispatcher caps at 1

    delete process.env.GEN_WORKERS;
  });

  it('PUT round-trips minorCastMinLines and rejects out-of-range values', async () => {
    /* Happy path — explicit override persists. */
    const ok = await request(app).put('/api/user/settings').send({ minorCastMinLines: 5 });
    expect(ok.status).toBe(200);
    expect(ok.body.minorCastMinLines).toBe(5);
    const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    expect(onDisk.minorCastMinLines).toBe(5);

    /* 0 disables the line-count trigger entirely (still a valid setting). */
    const zero = await request(app).put('/api/user/settings').send({ minorCastMinLines: 0 });
    expect(zero.status).toBe(200);
    expect(zero.body.minorCastMinLines).toBe(0);

    /* Negative is out of schema range. */
    const neg = await request(app).put('/api/user/settings').send({ minorCastMinLines: -1 });
    expect(neg.status).toBe(400);

    /* > 50 cap. */
    const big = await request(app).put('/api/user/settings').send({ minorCastMinLines: 51 });
    expect(big.status).toBe(400);
  });

  it('PUT persists a partial patch and merges into the on-disk file', async () => {
    const res = await request(app)
      .put('/api/user/settings')
      .send({ displayName: 'Test User', defaultAnalysisModel: 'gemini-2.5-flash' });

    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Test User');
    expect(res.body.defaultAnalysisModel).toBe('gemini-2.5-flash');
    // Untouched defaults survive the merge.
    expect(res.body.sidecarUrl).toBeNull();

    // On disk
    expect(existsSync(userSettingsPath)).toBe(true);
    const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    expect(onDisk.displayName).toBe('Test User');
    expect(onDisk.defaultAnalysisModel).toBe('gemini-2.5-flash');
  });

  it('PUT { sidecarUrl: null } clears the choice (#2639)', async () => {
    await request(app).put('/api/user/settings').send({ sidecarUrl: 'http://192.168.1.20:9000' });

    const res = await request(app).put('/api/user/settings').send({ sidecarUrl: null });

    expect(res.status).toBe(200);
    expect(res.body.sidecarUrl).toBeNull();
    expect(JSON.parse(readFileSync(userSettingsPath, 'utf8'))).not.toHaveProperty('sidecarUrl');
  });

  it('PUT with an empty sidecarUrl answers 400 and leaves the file unchanged (#2639)', async () => {
    await request(app).put('/api/user/settings').send({ sidecarUrl: 'http://192.168.1.20:9000' });
    const before = readFileSync(userSettingsPath, 'utf8');

    const res = await request(app).put('/api/user/settings').send({ sidecarUrl: '' });

    expect(res.status).toBe(400);
    expect(readFileSync(userSettingsPath, 'utf8')).toBe(before);
  });

  it('PUT of the factory address answers with its stored spelling (#2639)', async () => {
    const res = await request(app).put('/api/user/settings').send({ sidecarUrl: 'http://localhost:9000' });

    expect(res.status).toBe(200);
    expect(res.body.sidecarUrl).toBe('http://localhost:9000/');
  });

  it("does not return the file's schemaVersion stamp (#2639)", async () => {
    const put = await request(app).put('/api/user/settings').send({ displayName: 'Stamped' });
    expect(JSON.parse(readFileSync(userSettingsPath, 'utf8')).schemaVersion).toBe(2);
    expect(put.body).not.toHaveProperty('schemaVersion');

    /* The stamp reaches the in-memory settings only through a read of the file. */
    resetCache();
    const res = await request(app).get('/api/user/settings');
    expect(res.body).not.toHaveProperty('schemaVersion');
  });

  it('GET reports the address a blank sidecarUrl resolves to (#2639)', async () => {
    vi.stubEnv('LOCAL_TTS_URL', '');
    vi.stubEnv('LOCAL_TTS_PORT', '9110');

    const res = await request(app).get('/api/user/settings');

    expect(res.body.sidecarUrl).toBeNull();
    expect(res.body.resolvedSidecarUrl).toBe('http://127.0.0.1:9110');
  });

  it('PUT and the next GET report a chosen sidecarUrl as resolvedSidecarUrl (#2639)', async () => {
    vi.stubEnv('LOCAL_TTS_URL', '');
    vi.stubEnv('LOCAL_TTS_PORT', '9110');

    const put = await request(app)
      .put('/api/user/settings')
      .send({ sidecarUrl: 'http://192.168.1.20:9000' });
    const get = await request(app).get('/api/user/settings');

    expect(put.body.resolvedSidecarUrl).toBe('http://192.168.1.20:9000');
    expect(get.body.resolvedSidecarUrl).toBe('http://192.168.1.20:9000');
  });

  it('resolvedSidecarUrl drops the stored trailing slash of the factory address (#2639)', async () => {
    vi.stubEnv('LOCAL_TTS_URL', '');
    vi.stubEnv('LOCAL_TTS_PORT', '9110');

    const res = await request(app).put('/api/user/settings').send({ sidecarUrl: 'http://localhost:9000' });

    expect(res.body.resolvedSidecarUrl).toBe('http://localhost:9000');
  });

  it('PUT drops secret-shaped fields — the API key never reaches disk', async () => {
    const res = await request(app).put('/api/user/settings').send({
      displayName: 'Phisher',
      geminiApiKey: 'leaked-key-12345',
      apiKey: 'another-leaked-key',
      GEMINI_API_KEY: 'shouted-leaked-key',
    });

    expect(res.status).toBe(200);
    // Echoed shape carries no api-key field
    expect((res.body as Record<string, unknown>).geminiApiKey).toBeUndefined();
    expect((res.body as Record<string, unknown>).apiKey).toBeUndefined();

    const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    /* The general PUT MUST NOT promote any of the secret-shaped payload
       fields to a saved value. The on-disk shape carries `geminiApiKey: null`
       by default (the dedicated /gemini-key endpoint owns that field), so
       we assert "still null", not "absent". The other two payload shapes
       (`apiKey`, `GEMINI_API_KEY`) aren't in the schema at all and must
       NEVER appear on disk. */
    expect(onDisk.geminiApiKey).toBeNull();
    expect(onDisk.apiKey).toBeUndefined();
    expect(onDisk.GEMINI_API_KEY).toBeUndefined();
  });

  it('GET reports apiKeyStatus=set when GEMINI_API_KEY is present, unset otherwise', async () => {
    const unset = await request(app).get('/api/user/settings');
    expect(unset.body.apiKeyStatus).toBe('unset');

    process.env.GEMINI_API_KEY = 'fake-but-non-empty';
    const set = await request(app).get('/api/user/settings');
    expect(set.body.apiKeyStatus).toBe('set');
  });

  it('GET exposes workspaceRoot + workspaceSource for the UI to display', async () => {
    const res = await request(app).get('/api/user/settings');
    expect(typeof res.body.workspaceRoot).toBe('string');
    expect(res.body.workspaceRoot.length).toBeGreaterThan(0);
    expect(['env', 'default', 'override']).toContain(res.body.workspaceSource);
  });

  /* #3175 layer 2 — surfaces isUserSettingsFileCorrupt() (layer 1) over the
     API so the frontend banner (layer 3) has something to read. */
  it('GET reports corruptSettingsFile=true after a total recovery failure, false once fixed', async () => {
    const clean = await request(app).get('/api/user/settings');
    expect(clean.body.corruptSettingsFile).toBe(false);

    /* Total-failure path requires every `.bak.N` to also be unparseable —
       earlier tests in this file may have left a valid one via PUT. */
    const dir = dirname(userSettingsPath);
    const base = basename(userSettingsPath);
    for (const name of readdirSync(dir)) {
      if (name.startsWith(`${base}.bak.`)) rmSync(join(dir, name), { force: true });
    }
    writeFileSync(userSettingsPath, '{ this is not valid json');
    resetCache();
    const corrupt = await request(app).get('/api/user/settings');
    expect(corrupt.body.corruptSettingsFile).toBe(true);

    // A subsequent successful write clears the flag on the next GET.
    const saved = await request(app).put('/api/user/settings').send({ displayName: 'Repaired' });
    expect(saved.body.corruptSettingsFile).toBe(false);
    const after = await request(app).get('/api/user/settings');
    expect(after.body.corruptSettingsFile).toBe(false);
  });

  /* #3625 pass 4 — a persistent non-parse read error (EPERM / EBUSY / EISDIR
     here: the path is a directory, which fails the read the same way an ACL
     denial does) is not corruption, but the UI would show defaults with no
     explanation. GET surfaces it as its own flag. */
  it('GET reports settingsFileUnreadable=true (and corruptSettingsFile=false) while the file cannot be read', async () => {
    const dir = dirname(userSettingsPath);
    const base = basename(userSettingsPath);
    for (const name of readdirSync(dir)) {
      if (name === base || name.startsWith(`${base}.bak.`)) rmSync(join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    mkdirSync(userSettingsPath);
    resetCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await request(app).get('/api/user/settings');
      expect(res.status).toBe(200);
      expect(res.body.settingsFileUnreadable).toBe(true);
      expect(res.body.corruptSettingsFile).toBe(false);
    } finally {
      rmSync(userSettingsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      resetCache();
    }
    const after = await request(app).get('/api/user/settings');
    expect(after.body.settingsFileUnreadable).toBe(false);
  });

  /* #3625 review 2 (🟠3): a whole-map editor (rate limits, keep-alive) seeded from the
     boot defaults must not be able to save them over a file nobody could read. */
  it('PUT of a whole map is refused (and writes nothing) while the file cannot be read', async () => {
    const dir = dirname(userSettingsPath);
    const base = basename(userSettingsPath);
    for (const name of readdirSync(dir)) {
      if (name === base || name.startsWith(`${base}.bak.`)) rmSync(join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    mkdirSync(userSettingsPath);
    resetCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app)
        .put('/api/user/settings')
        .send({ analyzerRateLimitsByModel: { 'gemini-3.6-flash': { rpm: 3 } } });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('Failed to write user settings.');
      expect(statSync(userSettingsPath).isDirectory()).toBe(true); // nothing replaced it
    } finally {
      rmSync(userSettingsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      resetCache();
    }
  });

  it('PUT ignores read-only fields submitted in the body', async () => {
    const res = await request(app).put('/api/user/settings').send({
      displayName: 'Adversary',
      apiKeyStatus: 'set', // can't be promoted by the client
      workspaceRoot: '/etc/secret', // can't be retargeted by the client
      workspaceSource: 'env',
      corruptSettingsFile: true, // can't be forced by the client either
    });

    expect(res.status).toBe(200);
    // Echoed values come from the env-derived layer, not the body.
    expect(res.body.apiKeyStatus).toBe('unset');
    expect(res.body.workspaceRoot).not.toBe('/etc/secret');
    expect(res.body.corruptSettingsFile).toBe(false);

    const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    expect(onDisk.apiKeyStatus).toBeUndefined();
    expect(onDisk.workspaceRoot).toBeUndefined();
    expect(onDisk.workspaceSource).toBeUndefined();
    expect(onDisk.corruptSettingsFile).toBeUndefined();
  });

  it('PUT rejects an out-of-range enum with 400', async () => {
    const res = await request(app)
      .put('/api/user/settings')
      .send({ defaultTtsEngine: 'definitely-not-an-engine' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid/i);
  });

  /* #3141 step 2 — ollamaUrl / analyzerPhase0Model / analyzerPhase1Model /
     analyzerPhase1MinLagChapters are no longer stored fields. GET still
     surfaces them, but sourced from the config resolver's effective value
     (env > saved Advanced Settings override > registry default) rather than
     a dedicated stored field, so the Model Manager UI keeps displaying them
     read-only. */
  describe('GET surfaces the four retired fields from the config resolver (#3141 step 2)', () => {
    it('reflects a configOverrides entry for analyzer.ollama.url as ollamaUrl', async () => {
      /* The OLLAMA_URL env outranks the saved override; unset it so the override wins even when
         the suite runs with the live-Ollama guard (OLLAMA_URL=http://127.0.0.1:1). */
      vi.stubEnv('OLLAMA_URL', undefined);
      await request(app)
        .put('/api/user/settings')
        .send({ configOverrides: { 'analyzer.ollama.url': 'http://192.168.1.20:11434' } });
      const res = await request(app).get('/api/user/settings');
      expect(res.body.ollamaUrl).toBe('http://192.168.1.20:11434');
    });

    it('reflects a configOverrides entry for analyzer.phase0.model as analyzerPhase0Model', async () => {
      await request(app)
        .put('/api/user/settings')
        .send({ configOverrides: { 'analyzer.phase0.model': 'gemma-4-31b-it' } });
      const res = await request(app).get('/api/user/settings');
      expect(res.body.analyzerPhase0Model).toBe('gemma-4-31b-it');
    });

    it('reflects a configOverrides entry for analyzer.phase1.minLagChapters as analyzerPhase1MinLagChapters', async () => {
      await request(app)
        .put('/api/user/settings')
        .send({ configOverrides: { 'analyzer.phase1.minLagChapters': 6 } });
      const res = await request(app).get('/api/user/settings');
      expect(res.body.analyzerPhase1MinLagChapters).toBe(6);
    });

    it('returns null (not empty string) for an unset phase model', async () => {
      const res = await request(app).get('/api/user/settings');
      expect(res.body.analyzerPhase0Model).toBeNull();
      expect(res.body.analyzerPhase1Model).toBeNull();
    });
  });

  /* #3141 step 2 — these four fields are now read-only, resolver-derived
     values. Accepting them silently on PUT (even to strip them) would tell
     the caller "saved" while the value is actually managed in Advanced
     Settings — reject outright instead. */
  describe('PUT rejects the four retired analyzer fields with 400 (#3141 step 2)', () => {
    const REJECTED_PAYLOADS: Array<[string, Record<string, unknown>]> = [
      ['ollamaUrl', { ollamaUrl: 'http://10.0.0.9:11434' }],
      ['analyzerPhase0Model', { analyzerPhase0Model: 'gemma-4-31b-it' }],
      ['analyzerPhase1Model', { analyzerPhase1Model: 'gemini-3.1-flash-lite' }],
      ['analyzerPhase1MinLagChapters', { analyzerPhase1MinLagChapters: 5 }],
    ];

    for (const [field, payload] of REJECTED_PAYLOADS) {
      it(`rejects a payload containing ${field}, and leaves the on-disk file unchanged`, async () => {
        // Seed the file so we can assert it is untouched afterward.
        await request(app).put('/api/user/settings').send({ displayName: 'Before Attempt' });
        const before = readFileSync(userSettingsPath, 'utf8');

        const res = await request(app).put('/api/user/settings').send(payload);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(new RegExp(field));

        const after = readFileSync(userSettingsPath, 'utf8');
        expect(after).toBe(before);
      });
    }

    it('rejects a payload containing all four fields at once, naming them', async () => {
      const res = await request(app).put('/api/user/settings').send({
        ollamaUrl: 'http://10.0.0.9:11434',
        analyzerPhase0Model: 'gemma-4-31b-it',
        analyzerPhase1Model: 'gemini-3.1-flash-lite',
        analyzerPhase1MinLagChapters: 5,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/ollamaUrl/);
      expect(res.body.error).toMatch(/analyzerPhase0Model/);
      expect(res.body.error).toMatch(/analyzerPhase1Model/);
      expect(res.body.error).toMatch(/analyzerPhase1MinLagChapters/);
    });
  });

  /* Regression — Qwen3-TTS (plan 108) is a valid default TTS model key. The
     PUT allow-list (TTS_MODEL_KEY_VALUES) was the one model-key surface that
     wasn't updated when the engine landed, so selecting it in Account
     settings 400'd. Round-trips through the body AND onto disk. */
  it('PUT accepts qwen3-tts-0.6b as defaultTtsModelKey and round-trips it', async () => {
    const res = await request(app)
      .put('/api/user/settings')
      .send({ defaultTtsModelKey: 'qwen3-tts-0.6b' });
    expect(res.status).toBe(200);
    expect(res.body.defaultTtsModelKey).toBe('qwen3-tts-0.6b');

    const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    expect(onDisk.defaultTtsModelKey).toBe('qwen3-tts-0.6b');
  });

  /* Regression — EVERY writable setting must survive PUT → GET → disk.
     The qwen bug above shipped because a new model key was added to the
     schema but missed from the PUT allow-list, so its save silently 400'd
     and the value "reverted" on the next load. This locks the whole object: one
     non-default sample per writable field, asserted in the PUT echo AND on
     disk. The key list is derived from the schema, so a future field added
     without a sample value fails the guard below — forcing it to be
     covered. geminiApiKey is excluded: it's intentionally stripped from the
     general PUT (see the secret-stripping test) and has its own endpoint. The
     fs-1 upgrade-bookkeeping fields (schemaVersion / lastSeenAppVersion /
     showWhatsNew) are likewise non-writable — stripped from the general PUT and
     set only by writeUpgradeMeta / the /api/info dismiss endpoint. */
  it('PUT round-trips every writable field onto disk and back (no silent drops)', async () => {
    const SAMPLE_VALUES: Record<string, unknown> = {
      displayName: 'Round Trip User',
      defaultAnalysisModel: 'gemini-2.5-flash',
      defaultTtsEngine: 'gemini',
      /* The user's exact TTS-model choice. The server stores engine +
         modelKey independently (no cross-field coherence check), so this is
         a valid persistence probe even though the UI pairs Qwen with the
         `local` engine. */
      defaultTtsModelKey: 'qwen3-tts-0.6b',
      /* true matches the auto-latch: changing defaultTtsModelKey from the
         factory default marks it explicit server-side, so the echo + disk
         both carry true regardless of what we send. */
      defaultTtsModelKeyExplicit: true,
      sidecarUrl: 'http://localhost:9100',
      analysisEngine: 'local',
      /* non-default (false) so the round-trip proves the opt-out persists. */
      allowCloudFallback: false,
      workspaceDirOverride: 'D:/audiobooks-ws',
      exportSyncFolder: '/tmp/export-sync',
      minorCastMinLines: 7,
      coverPickerDefaultTab: 'upload',
      defaultThemePreference: 'dark',
      autoStartSidecar: false,
      dualModelEnabled: true,
      generationWorkers: 4,
      backupEnabled: false,
      backupCadence: 'weekly',
      backupRetention: 30,
      configOverrides: { 'analyzer.stage2.minCoverage': 0.7 },
      /* Sparse per-model keep-alive override map (seconds). A non-empty map
         proves the field round-trips; the value is a plain integer-second. */
      analyzerKeepAliveByModel: { 'qwen3.5:4b': 300 },
      /* #3084 PR 3c.1 — the whole per-model rate-limit map is written by the
         general PUT (it is NOT in FORBIDDEN_KEYS), so it round-trips like any
         other writable field. */
      analyzerRateLimitsByModel: { 'gemma-4-31b-it': { rpm: 12 } },
      /* #3084 wave 5 — both levels pass the write rules with no Test record. */
      analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'on' }, gemini: { 'gemini-3.6-flash': 'low' } },
      /* #3084 wave 5b — a valid custom payload per engine (passes the write rules). */
      analyzerExtraParamsByEngine: { ollama: { options: { min_p: 0.05 } }, gemini: { config: { topK: 40 } } },
    };

    /* Guard: every writable schema field has a sample value here. A field
       added to userSettingsSchema without one trips this assertion. */
    const NON_WRITABLE = new Set([
      'geminiApiKey',
      'schemaVersion',
      'lastSeenAppVersion',
      'showWhatsNew',
      'setupCompletedAt',
      'tourCompletedAt',
      /* #3084 PR 3b — analyzer endpoints and their origin-bound keys are written
         only by the dedicated /api/analyzer/endpoints routes (they sit in the
         server's FORBIDDEN_KEYS), never by the general PUT this guard probes. */
      'analyzerEndpoints',
      'analyzerEndpointKeys',
      /* #3084 PR 3c.3 — Test-action capability records are written only by
         writeAnalyzerCapabilityRecord (they sit in the server's FORBIDDEN_KEYS),
         never by the general PUT this guard probes. */
      'analyzerCapabilitiesByModel',
    ]);
    const writableKeys = Object.keys(userSettingsSchema.shape).filter((k) => !NON_WRITABLE.has(k));
    for (const key of writableKeys) {
      expect(SAMPLE_VALUES, `add a SAMPLE_VALUES entry for new field "${key}"`).toHaveProperty(key);
    }

    const res = await request(app).put('/api/user/settings').send(SAMPLE_VALUES);
    expect(res.status).toBe(200);

    const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    for (const key of writableKeys) {
      expect(res.body[key], `GET echo for "${key}"`).toEqual(SAMPLE_VALUES[key]);
      expect(onDisk[key], `on-disk value for "${key}"`).toEqual(SAMPLE_VALUES[key]);
    }
  });

  it('PUT refuses a Gemini reasoning level the model does not offer and writes nothing', async () => {
    /* F2 — a 3.x id: gemini-3.8-flash rejects minimal (offered: model-default, low, medium, high). */
    const res = await request(app)
      .put('/api/user/settings')
      .send({ displayName: 'Changed', analyzerReasoningByEngine: { gemini: { 'gemini-3.8-flash': 'minimal' } } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid user settings.');
    expect(res.body.issues.map((i: { message: string }) => i.message)).toEqual([
      'Gemini reasoning "minimal" is not available for gemini-3.8-flash (offered: model-default, low, medium, high).',
    ]);
    expect(existsSync(userSettingsPath)).toBe(false);
  });

  it('PUT persists analyzerReasoningByEngine and GET returns it', async () => {
    const put = await request(app)
      .put('/api/user/settings')
      .send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'on' }, gemini: { 'gemini-3.6-flash': 'low' } } });
    expect(put.status).toBe(200);
    resetCache();
    const get = await request(app).get('/api/user/settings');
    expect(get.body.analyzerReasoningByEngine).toEqual({ ollama: { 'qwen3.5:4b': 'on' }, gemini: { 'gemini-3.6-flash': 'low' } });
  });

  it("PUT refuses a named Ollama level until that model's own Test accepted it (P18)", async () => {
    const refused = await request(app).put('/api/user/settings').send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'low' } } });
    expect(refused.status).toBe(400);
    expect(refused.body.issues.map((i: { message: string }) => i.message)).toEqual([
      'Ollama reasoning "low" for qwen3.5:4b needs a Test of that model that accepted it (offered now: model-default, off, on).',
    ]);
    expect(existsSync(userSettingsPath)).toBe(false);
    _setUserSettingsCacheForTest({
      analyzerCapabilitiesByModel: {
        'qwen3.5:4b': { serverUrl: getResolvedOllamaUrl(), testedAt: '2026-09-11T10:00:00.000Z', control: { ok: true }, structuredOutput: {}, reasoning: { low: 'accepted' } },
      },
    });
    const accepted = await request(app).put('/api/user/settings').send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'low' } } });
    expect(accepted.status).toBe(200);
  });

  it('PUT judges only what the save changes: a Gemini level saves while an unchanged stale Ollama entry stays (N6)', async () => {
    /* The record that accepted `low` was taken on another Ollama server, so capabilityRecordFor discards
       it for the current URL and the saved `low` is stale. The Settings UI still sends the whole map. */
    _setUserSettingsCacheForTest({
      analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'low' } },
      analyzerCapabilitiesByModel: {
        'qwen3.5:4b': { serverUrl: 'http://old-ollama.invalid:11434', testedAt: '2026-09-11T10:00:00.000Z', control: { ok: true }, structuredOutput: {}, reasoning: { low: 'accepted' } },
      },
    });
    const saved = await request(app)
      .put('/api/user/settings')
      .send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'low' }, gemini: { 'gemini-3.6-flash': 'low' } } });
    expect(saved.status).toBe(200);
    expect(saved.body.analyzerReasoningByEngine).toEqual({ ollama: { 'qwen3.5:4b': 'low' }, gemini: { 'gemini-3.6-flash': 'low' } });
    /* An entry the save changes is still judged. */
    const changed = await request(app)
      .put('/api/user/settings')
      .send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'low', 'qwen3.5:9b': 'low' } } });
    expect(changed.status).toBe(400);
  });

  it('PUT reads the stored Test records before judging, even when the save arrives before the boot read (N6)', async () => {
    /* The boot read (server/src/index.ts) is not awaited, so an early PUT can find the cache cold. The
       record exists only on disk here: a check against the cold cache would refuse this save. */
    resetCache();
    const serverUrl = getResolvedOllamaUrl();
    mkdirSync(dirname(userSettingsPath), { recursive: true });
    writeFileSync(
      userSettingsPath,
      JSON.stringify({
        analyzerCapabilitiesByModel: {
          'qwen3.5:4b': { serverUrl, testedAt: '2026-09-11T10:00:00.000Z', control: { ok: true }, structuredOutput: {}, reasoning: { low: 'accepted' } },
        },
      }),
    );
    const res = await request(app).put('/api/user/settings').send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'low' } } });
    expect(res.status).toBe(200);
  });

  it('PUT stores an Ollama reasoning level under the normalised tag (N7)', async () => {
    const put = await request(app).put('/api/user/settings').send({ analyzerReasoningByEngine: { ollama: { 'qwen3:latest': 'on' } } });
    expect(put.status).toBe(200);
    resetCache();
    expect((await request(app).get('/api/user/settings')).body.analyzerReasoningByEngine).toEqual({ ollama: { qwen3: 'on' } });
  });

  it('PUT replaces the whole analyzerReasoningByEngine map: an engine left out of the save loses its entries', async () => {
    /* `writeUserSettings` replaces each sent top-level key wholesale, which is what the OpenAPI
       description promises clients; a partial map is a removal, not a patch. */
    await request(app)
      .put('/api/user/settings')
      .send({ analyzerReasoningByEngine: { ollama: { 'qwen3.5:4b': 'on' }, gemini: { 'gemini-3.6-flash': 'low' } } });
    const put = await request(app).put('/api/user/settings').send({ analyzerReasoningByEngine: { gemini: { 'gemini-3.6-flash': 'low' } } });
    expect(put.status).toBe(200);
    resetCache();
    expect((await request(app).get('/api/user/settings')).body.analyzerReasoningByEngine).toEqual({ gemini: { 'gemini-3.6-flash': 'low' } });
  });

  it('PUT refuses a protected payload key and names it', async () => {
    const res = await request(app).put('/api/user/settings').send({ analyzerExtraParamsByEngine: { ollama: { keep_alive: -1 } } });
    expect(res.status).toBe(400);
    expect(res.body.issues.map((i: { message: string }) => i.message)).toEqual([
      'Ollama custom parameters: These keys are controlled by Castwright and cannot be set here: keep_alive.',
    ]);
  });
  it('PUT refuses a Gemini payload that sets config.httpOptions, naming it (P16)', async () => {
    const res = await request(app)
      .put('/api/user/settings')
      .send({ analyzerExtraParamsByEngine: { gemini: { config: { httpOptions: { baseUrl: 'http://evil' } } } } });
    expect(res.status).toBe(400);
    expect(res.body.issues.map((i: { message: string }) => i.message)).toEqual([
      'Gemini custom parameters: Gemini "config" accepts only temperature, topP, topK, maxOutputTokens, presencePenalty, frequencyPenalty, seed, safetySettings. Refused: config.httpOptions.',
    ]);
    expect(existsSync(userSettingsPath)).toBe(false);
  });
  it('PUT persists a valid payload and GET returns it', async () => {
    const payload = { ollama: { options: { min_p: 0.05 } }, gemini: { config: { topK: 40 } } };
    expect((await request(app).put('/api/user/settings').send({ analyzerExtraParamsByEngine: payload })).status).toBe(200);
    resetCache();
    expect((await request(app).get('/api/user/settings')).body.analyzerExtraParamsByEngine).toEqual(payload);
  });
  it('PUT: an unchanged stored payload a newer rule refuses does not block saving a reasoning level (N6)', async () => {
    _setUserSettingsCacheForTest({
      analyzerExtraParamsByEngine: { gemini: { config: { safetySettings: { category: 'HARM_CATEGORY_HARASSMENT' } } } },
    });
    const res = await request(app)
      .put('/api/user/settings')
      .send({
        analyzerReasoningByEngine: { gemini: { 'gemini-3.6-flash': 'low' } },
        analyzerExtraParamsByEngine: { gemini: { config: { safetySettings: { category: 'HARM_CATEGORY_HARASSMENT' } } } },
      });
    expect(res.status).toBe(200);
  });

  /* Plan 49 — dedicated Gemini-key PUT endpoint. The general PUT still
     strips secret-shaped fields (asserted above); this endpoint is the
     only sanctioned write path for the API key. */
  describe('PUT /gemini-key', () => {
    it('persists the key, flips apiKeyStatus to set, and never leaks the plaintext', async () => {
      const before = await request(app).get('/api/user/settings');
      expect(before.body.apiKeyStatus).toBe('unset');

      const save = await request(app)
        .put('/api/user/settings/gemini-key')
        .send({ key: 'my-real-key-12345' });
      expect(save.status).toBe(200);
      expect(save.body.apiKeyStatus).toBe('set');
      expect((save.body as Record<string, unknown>).geminiApiKey).toBeUndefined();

      /* Subsequent GET still reports `set` and still does NOT echo the key. */
      const after = await request(app).get('/api/user/settings');
      expect(after.body.apiKeyStatus).toBe('set');
      expect((after.body as Record<string, unknown>).geminiApiKey).toBeUndefined();

      /* On disk, the key IS stored (plaintext, same trust model as .env). */
      const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
      expect(onDisk.geminiApiKey).toBe('my-real-key-12345');
    });

    it('clears the key when the body sends null', async () => {
      /* Seed a saved key first. */
      await request(app)
        .put('/api/user/settings/gemini-key')
        .send({ key: 'temporary-key' });
      const set = await request(app).get('/api/user/settings');
      expect(set.body.apiKeyStatus).toBe('set');

      /* Clear it. */
      const cleared = await request(app)
        .put('/api/user/settings/gemini-key')
        .send({ key: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.apiKeyStatus).toBe('unset');

      const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
      expect(onDisk.geminiApiKey).toBeNull();
    });

    it('env GEMINI_API_KEY wins over the UI-saved value (apiKeyStatus stays set)', async () => {
      /* Save a UI key, then set env to a DIFFERENT value. The status pill
         must reflect env first — that's the documented precedence. */
      await request(app)
        .put('/api/user/settings/gemini-key')
        .send({ key: 'ui-saved-key' });
      process.env.GEMINI_API_KEY = 'env-key-wins';

      const res = await request(app).get('/api/user/settings');
      expect(res.body.apiKeyStatus).toBe('set');
    });

    it('empty / whitespace-only strings coerce to null on save', async () => {
      const res = await request(app)
        .put('/api/user/settings/gemini-key')
        .send({ key: '   ' });
      expect(res.status).toBe(200);
      expect(res.body.apiKeyStatus).toBe('unset');

      const onDisk = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
      expect(onDisk.geminiApiKey).toBeNull();
    });

    it('rejects a payload missing the key field with 400', async () => {
      const res = await request(app).put('/api/user/settings/gemini-key').send({});
      expect(res.status).toBe(400);
    });
  });

  /* Plan 79 — write-probe behind the export modal's "Test" button. The
     endpoint does mkdir + writeFile + unlink; success means "Node can
     write here right now", failure carries the underlying errno so the
     modal can show a Drive-specific hint. */
  describe('POST /sync-folder/test', () => {
    it('returns { ok: true } for an existing writable dir (no probe straggler)', async () => {
      /* srv-22: the probe requires an existing directory (it no longer
         mkdir-creates the path). Create one, then probe it. */
      const probeDir = mkdtempSync(join(tmpdir(), 'probe-ok-'));
      const res = await request(app)
        .post('/api/user/settings/sync-folder/test')
        .send({ path: probeDir });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      const stragglers = readdirSync(probeDir).filter((n) => n.includes('write-probe'));
      expect(stragglers).toEqual([]);
      rmSync(probeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('returns { ok: false, code: ENOENT } for a non-existent / non-dir path (no auto-create)', async () => {
      /* srv-22: a path whose parent is a file (or that simply does not
         exist) is reported ENOENT without creating anything — the old
         mkdir({recursive:true}) arbitrary-directory-creation primitive
         is gone. */
      const blocking = join(workspaceRoot, 'blocking-file');
      writeFileSync(blocking, 'not a directory');
      const res = await request(app)
        .post('/api/user/settings/sync-folder/test')
        .send({ path: join(blocking, 'cannot-mkdir-here') });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: false, code: 'ENOENT' });
    });

    it('rejects with 400 when the body is missing the path field', async () => {
      const res = await request(app).post('/api/user/settings/sync-folder/test').send({});
      expect(res.status).toBe(400);
    });

    it('rejects with 400 when the path is an empty string', async () => {
      const res = await request(app)
        .post('/api/user/settings/sync-folder/test')
        .send({ path: '' });
      expect(res.status).toBe(400);
    });
  });

  /* #5127, plan 301 Task 4 — what an unchosen analysis model resolves to. */
  describe('automaticAnalysisModel (#5127)', () => {
    it('GET reports the OLLAMA_MODEL value under the local engine', async () => {
      vi.stubEnv('OLLAMA_MODEL', 'some:tag');
      const res = await request(app).get('/api/user/settings');
      expect(res.status).toBe(200);
      expect(res.body.automaticAnalysisModel).toBe('some:tag');
    });

    it('GET reports a tagless OLLAMA_MODEL as the name Ollama reports', async () => {
      vi.stubEnv('OLLAMA_MODEL', 'llama2');
      const res = await request(app).get('/api/user/settings');
      expect(res.status).toBe(200);
      expect(res.body.automaticAnalysisModel).toBe('llama2:latest');
    });

    it('reports the analyzer.gemini.model value after a switch to the gemini engine', async () => {
      vi.stubEnv('GEMINI_MODEL', 'gemma-4-31b-it');
      const res = await request(app).put('/api/user/settings').send({ analysisEngine: 'gemini' });
      expect(res.status).toBe(200);
      expect(res.body.automaticAnalysisModel).toBe('gemma-4-31b-it');
    });

    it('omits the key under the openai engine with an endpoint model saved', async () => {
      const res = await request(app)
        .put('/api/user/settings')
        .send({ analysisEngine: 'openai', defaultAnalysisModel: 'openai:lab::qwen3:30b' });
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('automaticAnalysisModel');
      const after = await request(app).get('/api/user/settings');
      expect(after.body).not.toHaveProperty('automaticAnalysisModel');
    });

    it('ignores the read-only field on PUT', async () => {
      const res = await request(app).put('/api/user/settings').send({ automaticAnalysisModel: 'x:y' });
      expect(res.status).toBe(200);
      const after = await request(app).get('/api/user/settings');
      expect(after.body.automaticAnalysisModel).not.toBe('x:y');
      expect(readFileSync(userSettingsPath, 'utf8')).not.toContain('x:y');
    });
  });

  it('accepts analysisEngine "openai" now that endpoints are selectable (#3084 PR 3d)', async () => {
    /* #5127 — the engine needs an endpoint model with it: Automatic is not available there. */
    const res = await request(app).put('/api/user/settings').send({ analysisEngine: 'openai', defaultAnalysisModel: 'openai:lab::qwen3:30b' });
    expect(res.status).toBe(200);
    expect(res.body.analysisEngine).toBe('openai');
  });

  it('accepts an endpoint model id in defaultAnalysisModel now that endpoints are selectable (#3084 PR 3d)', async () => {
    const res = await request(app).put('/api/user/settings').send({ defaultAnalysisModel: 'openai:lab::qwen3:30b' });
    expect(res.status).toBe(200);
    expect(res.body.defaultAnalysisModel).toBe('openai:lab::qwen3:30b');
    const after = await request(app).get('/api/user/settings');
    expect(after.body.defaultAnalysisModel).toBe('openai:lab::qwen3:30b');
  });

  it('accepts an endpoint model id in a phase-model override, and still saves a still-writable field (#3084 PR 3d)', async () => {
    for (const key of ['analyzer.phase0.model', 'analyzer.phase1.model']) {
      const accepted = await request(app)
        .put('/api/user/settings')
        .send({ configOverrides: { [key]: 'openai:lab::m' } });
      expect(accepted.status).toBe(200);
      expect(accepted.body.configOverrides[key]).toBe('openai:lab::m');
    }
    /* `displayName`, not a retired field: main's RETIRED_ANALYZER_FIELDS check refuses those. */
    const ok = await request(app).put('/api/user/settings').send({ displayName: 'Still writable' });
    expect(ok.status).toBe(200);
    expect(ok.body.displayName).toBe('Still writable');
  });

  /* The one knob PR 3d never lifts: analyzer.ollama.model is the Ollama tag, so an endpoint id
     there is refused at save rather than accepted and silently ignored at run time (P23, coordinator ruling). */
  it('still refuses an endpoint model id in the analyzer.ollama.model override (#3084 P23)', async () => {
    const refused = await request(app)
      .put('/api/user/settings')
      .send({ configOverrides: { 'analyzer.ollama.model': 'openai:lab::m' } });
    expect(refused.status).toBe(400);
    expect(refused.body.issues.map((i: { path: string[] }) => i.path)).toEqual([
      ['configOverrides', 'analyzer.ollama.model'],
    ]);
    /* An Ollama tag that merely starts with "openai:" is still saved. */
    const ok = await request(app)
      .put('/api/user/settings')
      .send({ configOverrides: { 'analyzer.ollama.model': 'openai:latest' } });
    expect(ok.status).toBe(200);
    expect(ok.body.configOverrides['analyzer.ollama.model']).toBe('openai:latest');
  });

  it('refuses a fallback target naming an endpoint that is not saved, with the issue on its path (#3084 P30)', async () => {
    const res = await request(app).put('/api/user/settings').send({ configOverrides: { 'analyzer.fallback.target': 'openai:gone::m' } });
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([{ path: ['configOverrides', 'analyzer.fallback.target'], message: expect.stringMatching(/no analyzer endpoint "gone" is saved/) }]);
    expect((await request(app).get('/api/user/settings')).body.configOverrides['analyzer.fallback.target']).toBeUndefined();
  });

  it('an unrelated save that resends an older, now-unusable target still saves (#3084 P30)', async () => {
    /* Saved before its endpoint went away (seeded below the route, as a hand edit or an older build would). */
    await writeUserSettings({ configOverrides: { 'analyzer.fallback.target': 'openai:gone::m' } });
    /* `displayName`, not `ollamaUrl`: #3141 retired `ollamaUrl`, and the PUT refuses it with 400. */
    const res = await request(app)
      .put('/api/user/settings')
      .send({ displayName: 'Unrelated save', configOverrides: { 'analyzer.fallback.target': 'openai:gone::m' } });
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Unrelated save');
  });

  it('GET exposes analyzer endpoints and key status, never the keys (#3084 PR 3b)', async () => {
    writeFileSync(
      userSettingsPath,
      JSON.stringify({
        analyzerEndpoints: [
          { id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 },
          { id: 'moved', name: 'Moved', baseUrl: 'http://127.0.0.1:9090/v1', gpu: 'any', contextTokens: 32768 },
        ],
        analyzerEndpointKeys: {
          lab: { origin: 'http://127.0.0.1:8080', key: 'sk-lab-secret-1234' },
          moved: { origin: 'http://127.0.0.1:8080', key: 'sk-moved-secret-1234' },
        },
      }),
    );
    resetCache();
    const res = await request(app).get('/api/user/settings');
    expect(res.status).toBe(200);
    expect(res.body.analyzerEndpoints.map((e: { id: string }) => e.id)).toEqual(['lab', 'moved']);
    expect(res.body.analyzerEndpointKeyStatus).toEqual({ lab: 'set', moved: 'origin-mismatch' });
    expect(res.body).not.toHaveProperty('analyzerEndpointKeys');
    expect(JSON.stringify(res.body)).not.toMatch(/sk-(lab|moved)-secret/);
  });

  it('the general PUT cannot write analyzer endpoints, their keys, or the key status (#3084 PR 3b)', async () => {
    const res = await request(app)
      .put('/api/user/settings')
      .send({
        displayName: 'Still writable',
        analyzerEndpoints: [{ id: 'x', name: 'X', baseUrl: 'http://127.0.0.1:1/v1', gpu: 'any', contextTokens: 4096 }],
        analyzerEndpointKeys: { x: { origin: 'http://127.0.0.1:1', key: 'sk-smuggled-1234' } },
        analyzerEndpointKeyStatus: { x: 'set' },
      });
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Still writable');
    expect(res.body.analyzerEndpoints).toEqual([]);
    expect(res.body.analyzerEndpointKeyStatus).toEqual({});
    expect(readFileSync(userSettingsPath, 'utf8')).not.toContain('sk-smuggled');
  });

});

describe('user-settings router — an analysis model that is not chosen (#5127)', () => {
  const rawFile = () => JSON.parse(readFileSync(userSettingsPath, 'utf8')) as Record<string, unknown>;
  const put = (body: object) => request(app).put('/api/user/settings').send(body);
  const get = () => request(app).get('/api/user/settings');

  it('a fresh GET returns defaultAnalysisModel: null', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.defaultAnalysisModel).toBeNull();
    expect(res.body).not.toHaveProperty('defaultAnalysisModelChosen');
  });

  it('PUT { defaultAnalysisModel: null } under engine local answers 200', async () => {
    await put({ defaultAnalysisModel: 'gemma3:12b' });
    const res = await put({ defaultAnalysisModel: null });
    expect(res.status).toBe(200);
    expect(res.body.defaultAnalysisModel).toBeNull();
    expect(res.body).not.toHaveProperty('defaultAnalysisModelChosen');
    expect(rawFile()).not.toHaveProperty('defaultAnalysisModel');
  });

  it("PUT { defaultAnalysisModel: '' } answers 400 and leaves the file unchanged", async () => {
    await put({ defaultAnalysisModel: 'gemma3:12b' });
    const before = readFileSync(userSettingsPath, 'utf8');
    const res = await put({ defaultAnalysisModel: '' });
    expect(res.status).toBe(400);
    expect(readFileSync(userSettingsPath, 'utf8')).toBe(before);
  });

  it("PUT { defaultAnalysisModel: 'qwen3.5:4b' } holds it in the response and the next GET", async () => {
    const res = await put({ defaultAnalysisModel: 'qwen3.5:4b' });
    expect(res.body.defaultAnalysisModel).toBe('qwen3.5:4b');
    resetCache();
    const after = await get();
    expect(after.body.defaultAnalysisModel).toBe('qwen3.5:4b');
    expect(res.body).not.toHaveProperty('defaultAnalysisModelChosen');
    expect(after.body).not.toHaveProperty('defaultAnalysisModelChosen');
  });

  it('a stale pre-upgrade tab that sends the factory model on a save is stored as a pick (known limit, owner decision 4 on #5127)', async () => {
    await put({ displayName: 'Scratch' });
    expect(rawFile()).not.toHaveProperty('defaultAnalysisModel');
    const res = await put({ displayName: 'x', defaultAnalysisModel: 'qwen3.5:4b', analysisEngine: 'local' });
    expect(res.body.defaultAnalysisModel).toBe('qwen3.5:4b');
    expect(rawFile()).toMatchObject({ defaultAnalysisModel: 'qwen3.5:4b', defaultAnalysisModelChosen: true });
  });

  const noAutomaticUnderOpenAi = {
    error: 'Invalid user settings.',
    issues: [{ path: ['defaultAnalysisModel'], message: 'Automatic is not available for the OpenAI-compatible engine. Pick an endpoint model.' }],
  };

  it('PUT { defaultAnalysisModel: null } under engine openai with an endpoint model answers 400 and leaves the file unchanged', async () => {
    expect((await put({ analysisEngine: 'openai', defaultAnalysisModel: 'openai:lab::qwen3:30b' })).status).toBe(200);
    const before = readFileSync(userSettingsPath, 'utf8');
    const res = await put({ defaultAnalysisModel: null });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(noAutomaticUnderOpenAi);
    expect(readFileSync(userSettingsPath, 'utf8')).toBe(before);
  });

  it("PUT { analysisEngine: 'openai' } with nothing chosen answers the same 400 and writes nothing", async () => {
    await put({ displayName: 'Scratch' });
    const before = readFileSync(userSettingsPath, 'utf8');
    const res = await put({ analysisEngine: 'openai' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual(noAutomaticUnderOpenAi);
    expect(readFileSync(userSettingsPath, 'utf8')).toBe(before);
  });

  it('a save that touches neither key is accepted on a hand-written engine-openai file with no model', async () => {
    writeFileSync(userSettingsPath, JSON.stringify({ analysisEngine: 'openai' }), 'utf8');
    resetCache();
    const res = await put({ displayName: 'x' });
    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('x');
    expect(res.body.defaultAnalysisModel).toBeNull();
  });

  it('GET on a hand-written engine-gemini file keeps the unmarked factory model', async () => {
    writeFileSync(userSettingsPath, JSON.stringify({ analysisEngine: 'gemini', defaultAnalysisModel: 'qwen3.5:4b' }), 'utf8');
    resetCache();
    const res = await get();
    expect(res.body.defaultAnalysisModel).toBe('qwen3.5:4b');
  });
});
