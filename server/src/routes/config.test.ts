/* Integration tests for GET /api/config, PUT /api/config, POST /api/config/reset,
   and the prompt endpoints (GET/PUT /api/config/prompts/:id,
   POST /api/config/prompts/:id/reset).

   Test isolation: we point USER_SETTINGS_FILE at a throwaway temp file (same
   approach as user-settings.test.ts) so writes never touch real settings, then
   call _resetUserSettingsCache() between tests so the in-process cache is
   cold on every run. The configRouter import is dynamic (after env is set) to
   ensure the module's singleton import of user-settings sees the temp path.
   CASTWRIGHT_PROMPTS_DIR is also overridden so fork files land in the temp dir. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

let workspaceRoot: string;
let settingsPath: string;
let app: Express;
let resetCache: () => void;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'castwright-config-route-test-'));
  settingsPath = join(workspaceRoot, 'user-settings.json');
  process.env.USER_SETTINGS_FILE = settingsPath;
  process.env.CASTWRIGHT_PROMPTS_DIR = join(workspaceRoot, 'prompts');

  // Import AFTER setting env so user-settings.ts resolves to the temp path
  const [{ configRouter }, us] = await Promise.all([
    import('./config.js'),
    import('../workspace/user-settings.js'),
  ]);

  resetCache = us._resetUserSettingsCache;

  app = express();
  app.use(express.json());
  app.use('/api/config', configRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.USER_SETTINGS_FILE;
  delete process.env.CASTWRIGHT_PROMPTS_DIR;
  delete process.env.STAGE2_MIN_COVERAGE;
});

beforeEach(() => {
  // Wipe settings file and cache so each test starts fresh
  if (settingsPath && existsSync(settingsPath)) {
    rmSync(settingsPath, { force: true });
  }
  resetCache?.();
  delete process.env.STAGE2_MIN_COVERAGE;
});

describe('GET /api/config', () => {
  it('returns groups + descriptors + values', async () => {
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.groups)).toBe(true);
    expect(res.body.descriptors.length).toBeGreaterThan(20);
    expect(res.body.values['analyzer.stage2.minCoverage'].effective).toBeDefined();
    expect(res.body.values['GEMINI_API_KEY']).toBeUndefined(); // secret never present
  });

  it('prompts are excluded from values', async () => {
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    // Prompt keys have isPrompt=true — resolver skips them
    expect(res.body.values['prompt.castDetection']).toBeUndefined();
  });

  it('restartPending is false by default', async () => {
    const res = await request(app).get('/api/config');
    expect(res.body.restartPending).toBe(false);
  });

  /* toKnobDescriptor (server/src/config/descriptors.ts) deliberately drops
     `env` and `pattern` from a ConfigKnob before it reaches a client — its
     own header comment says so, but nothing mechanically enforced it. That
     matters more now: this projection also feeds the frontend's mock
     catalogue (src/lib/api.ts), so a future edit motivated by mock needs
     (e.g. exposing `pattern` so mockPutConfig can validate qa.speaker.device
     the same way it already hardcodes for qa.asr.device) could silently
     ship `env`/`pattern` to every real client too. Pin the exact key set of
     one descriptor to close that door.

     analyzer.stage2.minCoverage is numeric with min/max/step all set, so it
     exercises three of the projection's optional fields at once; `options`
     doesn't appear here because it's the alternate branch for enum-typed
     knobs (min/max/step and options are never both present on one
     descriptor) — see toKnobDescriptor for the full field list. The closed
     set below is exactly what JSON.stringify keeps once undefined-valued
     fields (min/max/step on an enum, options here) drop out; `env` and
     `pattern` are never in that set for ANY knob shape. */
  it('descriptor fields are exactly the client-safe set — env and pattern never leak', async () => {
    const res = await request(app).get('/api/config');
    const d = res.body.descriptors.find(
      (x: { key: string }) => x.key === 'analyzer.stage2.minCoverage',
    );
    expect(d).toBeDefined();
    expect(Object.keys(d).sort()).toEqual(
      [
        'apply',
        'default',
        'group',
        'help',
        'isPrompt',
        'key',
        'label',
        'max',
        'min',
        'risk',
        'step',
        'type',
      ].sort(),
    );
  });

  /* Backward compat for a removed knob. `voices.library.enabled` was deleted
     from the registry, but anyone who had flipped it still carries the key in
     their persisted `configOverrides`. `resolveAll()` walks `allKnobs()`, so
     an override with no matching knob is simply never visited — it can't
     surface in `values`, and it can't make a later write fail. Pinned here
     (not just in the frontend) because this is the path a real settings file
     takes; it fails loudly if anyone makes the resolver or the overrides zod
     record strict about unknown keys. */
  it('ignores a persisted override whose knob no longer exists in the registry', async () => {
    const { writeConfigOverride } = await import('../workspace/user-settings.js');
    await writeConfigOverride('voices.library.enabled', false);

    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(res.body.values['voices.library.enabled']).toBeUndefined();
    expect(res.body.descriptors.some((d: { key: string }) => d.key === 'voices.library.enabled')).toBe(false);

    // A normal write still round-trips with the orphan key sitting in the file.
    const put = await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    expect(put.status).toBe(200);
  });

  it('GET /api/config includes envCleanupCandidates array', async () => {
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.envCleanupCandidates)).toBe(true);
  });
});

describe('PUT /api/config', () => {
  it('validates range and rejects out-of-bounds', async () => {
    const ok = await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    expect(ok.status).toBe(200);
    const bad = await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 9 });
    expect(bad.status).toBe(400);
  });

  it('PUT rejects an env-locked key with 409', async () => {
    process.env.STAGE2_MIN_COVERAGE = '0.7';
    const res = await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    expect(res.status).toBe(409);
    delete process.env.STAGE2_MIN_COVERAGE;
  });

  it.each(['sidecar.restartMb', 'sidecar.vramRecycleSoftMb', 'sidecar.vramRestartMb'])(
    'PUT %s accepts 0 (auto) and -1 (off), and nothing lower (#6775)',
    async (key) => {
      for (const value of [0, -1]) {
        const res = await request(app).put('/api/config').send({ [key]: value });
        expect(res.status).toBe(200);
        expect(res.body.values[key].effective).toBe(value);
      }
      expect((await request(app).put('/api/config').send({ [key]: -2 })).status).toBe(400);
    },
  );

  it('PUT rejects an unknown key with 400', async () => {
    const res = await request(app).put('/api/config').send({ 'no.such.knob': 1 });
    expect(res.status).toBe(400);
  });

  it('PUT rejects a prompt key with 400', async () => {
    const res = await request(app).put('/api/config').send({ 'prompt.castDetection': 'some-path.md' });
    expect(res.status).toBe(400);
  });

  /* #5127, plan 301 Task 5 — the canonical Ollama name is applied where the model is resolved
     for use; the Advanced Settings field keeps showing what was typed. */
  it('reports a tagless analyzer.ollama.model override exactly as typed', async () => {
    vi.stubEnv('OLLAMA_MODEL', undefined);
    try {
      const put = await request(app).put('/api/config').send({ 'analyzer.ollama.model': 'llama2' });
      expect(put.status).toBe(200);
      expect(put.body.values['analyzer.ollama.model'].effective).toBe('llama2');
      const res = await request(app).get('/api/config');
      expect(res.body.values['analyzer.ollama.model'].effective).toBe('llama2');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('PUT applies and reflects override in values', async () => {
    const res = await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.applied).toContain('analyzer.stage2.minCoverage');
    expect(res.body.values['analyzer.stage2.minCoverage'].effective).toBe(0.5);
    expect(res.body.values['analyzer.stage2.minCoverage'].overridden).toBe(true);
  });
});

/* #2180 — PUT /api/config validates the qa.asr.device / qa.asr.computeType
   pair against the RESULTING EFFECTIVE config, not just the incoming patch,
   so setting one field can't leave the pair in a combination that 500s
   every /transcribe. Measured (ctranslate2 4.8.0, this dev box, 2026-08):
     cpu  -> float32, int8, int8_float32
     cuda -> bfloat16, float16, float32, int8, int8_bfloat16, int8_float16, int8_float32
   Sentinels (sidecar-default, auto, default) are always accepted. */
describe('PUT /api/config — qa.asr.device / qa.asr.computeType cross-field validation (#2180)', () => {
  it('rejects qa.asr.device=cuda1 (typo — fails the device pattern, not the pair rule)', async () => {
    const res = await request(app).put('/api/config').send({ 'qa.asr.device': 'cuda1' });
    expect(res.status).toBe(400);
  });

  // Must-fail-first (per the brief): reproduces the recorded on-box failure
  // — qa.asr.device defaults to "cpu" and was never touched; only
  // computeType is patched. Before the fix, PUT validated the incoming
  // patch key in isolation and had no view of the already-effective device.
  it('rejects computeType=int8_float16 patched ALONE while device is already effective as the default cpu', async () => {
    const res = await request(app).put('/api/config').send({ 'qa.asr.computeType': 'int8_float16' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/qa\.asr\.device/);
    expect(res.body.error).toMatch(/qa\.asr\.computeType/);
  });

  it('rejects the same bad pair when both fields are in the same patch', async () => {
    const res = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cpu', 'qa.asr.computeType': 'int8_float16' });
    expect(res.status).toBe(400);
  });

  it('rejects device=cpu patched ALONE while computeType is already effective as int8_float16 (symmetric direction)', async () => {
    const setup = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'int8_float16' });
    expect(setup.status).toBe(200);

    const res = await request(app).put('/api/config').send({ 'qa.asr.device': 'cpu' });
    expect(res.status).toBe(400);
  });

  it('accepts every sentinel computeType on both cpu and cuda', async () => {
    for (const device of ['cpu', 'cuda']) {
      for (const computeType of ['sidecar-default', 'auto', 'default']) {
        const res = await request(app)
          .put('/api/config')
          .send({ 'qa.asr.device': device, 'qa.asr.computeType': computeType });
        expect(res.status).toBe(200);
      }
    }
  });

  it('a valid pair still saves (cuda + float16, and cuda:1 + int8_bfloat16)', async () => {
    const a = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'float16' });
    expect(a.status).toBe(200);
    expect(a.body.values['qa.asr.device'].effective).toBe('cuda');
    expect(a.body.values['qa.asr.computeType'].effective).toBe('float16');

    const b = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda:1', 'qa.asr.computeType': 'int8_bfloat16' });
    expect(b.status).toBe(200);
  });

  it('a valid cpu pair still saves (cpu + int8)', async () => {
    const res = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cpu', 'qa.asr.computeType': 'int8' });
    expect(res.status).toBe(200);
  });
});

/* Independent review of PR #2205, finding F1 — POST /api/config/reset never
   consulted PAIR_RULES, so a per-key Revert (every Advanced Settings row's
   Revert button posts `{ keys: [key] }` here) could clear one half of a
   validated qa.asr.device/qa.asr.computeType pair while leaving the other
   half's override in place, reproducing the exact save-time hazard #2180
   closed for PUT — just through the reset path PUT's own fix never touched.
   Mirrors the PUT describe block above: validate against the RESULTING
   EFFECTIVE config a requested clear would produce, reject (don't cascade),
   and clear nothing at all when a rule fails. */
describe('POST /api/config/reset — qa.asr.device / qa.asr.computeType cross-field validation (#2205 review F1)', () => {
  it('rejects a per-key revert of qa.asr.device that would leave computeType a cuda-only override on the (reverted) cpu default', async () => {
    const setup = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'float16' });
    expect(setup.status).toBe(200);

    const res = await request(app).post('/api/config/reset').send({ keys: ['qa.asr.device'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/qa\.asr\.device/);
    expect(res.body.error).toMatch(/qa\.asr\.computeType/);

    // Nothing was cleared — computeType is still overridden, not cascaded.
    const after = await request(app).get('/api/config');
    expect(after.body.values['qa.asr.device'].overridden).toBe(true);
    expect(after.body.values['qa.asr.device'].effective).toBe('cuda');
    expect(after.body.values['qa.asr.computeType'].overridden).toBe(true);
    expect(after.body.values['qa.asr.computeType'].effective).toBe('float16');
  });

  /* qa.asr.computeType's own default is the sentinel 'sidecar-default',
     which PAIR_RULES accepts on every device — so reverting computeType
     alone can never itself produce an invalid pair, only reverting device
     (whose default 'cpu' is NOT a sentinel) can. This test locks that
     asymmetry down and, more importantly, proves an offending key isn't
     immune just because it rides alongside an unrelated, otherwise-clearable
     key in the same request: the whole reset is rejected and NEITHER key is
     cleared, not just the bad one. */
  it('a mixed-keys reset that includes the offending device key is rejected wholesale — the benign key is not cleared either', async () => {
    await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    const setup = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'int8_bfloat16' });
    expect(setup.status).toBe(200);

    const res = await request(app)
      .post('/api/config/reset')
      .send({ keys: ['analyzer.stage2.minCoverage', 'qa.asr.device'] });
    expect(res.status).toBe(400);

    const after = await request(app).get('/api/config');
    expect(after.body.values['qa.asr.device'].overridden).toBe(true);
    expect(after.body.values['analyzer.stage2.minCoverage'].overridden).toBe(true);
  });

  it('a group reset of qa-gates still succeeds (both pair keys clear together, so the result is valid)', async () => {
    const setup = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'float16' });
    expect(setup.status).toBe(200);

    const res = await request(app).post('/api/config/reset').send({ group: 'qa-gates' });
    expect(res.status).toBe(200);

    const after = await request(app).get('/api/config');
    expect(after.body.values['qa.asr.device'].overridden).toBe(false);
    expect(after.body.values['qa.asr.computeType'].overridden).toBe(false);
    expect(after.body.values['qa.asr.device'].effective).toBe('cpu');
  });

  it('an "all" reset still succeeds', async () => {
    const setup = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'float16' });
    expect(setup.status).toBe(200);

    const res = await request(app).post('/api/config/reset').send({ all: true });
    expect(res.status).toBe(200);

    const after = await request(app).get('/api/config');
    expect(after.body.values['qa.asr.device'].overridden).toBe(false);
    expect(after.body.values['qa.asr.computeType'].overridden).toBe(false);
  });

  it('a per-key revert that leaves a valid pair still succeeds', async () => {
    // Both fields overridden to a valid cuda pair; revert computeType only —
    // device stays cuda (still overridden), computeType falls back to its
    // sidecar-default sentinel, which is accepted on every device, so the
    // resulting pair is still valid.
    const setup = await request(app)
      .put('/api/config')
      .send({ 'qa.asr.device': 'cuda', 'qa.asr.computeType': 'int8_bfloat16' });
    expect(setup.status).toBe(200);

    const res = await request(app).post('/api/config/reset').send({ keys: ['qa.asr.computeType'] });
    expect(res.status).toBe(200);

    const after = await request(app).get('/api/config');
    expect(after.body.values['qa.asr.device'].overridden).toBe(true);
    expect(after.body.values['qa.asr.device'].effective).toBe('cuda');
    expect(after.body.values['qa.asr.computeType'].overridden).toBe(false);
    expect(after.body.values['qa.asr.computeType'].effective).toBe('sidecar-default');
  });
});

describe('POST /api/config/reset', () => {
  it('reset by key clears the override', async () => {
    await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    const res = await request(app).post('/api/config/reset').send({ keys: ['analyzer.stage2.minCoverage'] });
    expect(res.status).toBe(200);
    const after = await request(app).get('/api/config');
    expect(after.body.values['analyzer.stage2.minCoverage'].overridden).toBe(false);
  });

  it('reset by group clears all overrides in that group', async () => {
    await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    await request(app).put('/api/config').send({ 'analyzer.stage2.maxCoverage': 2.0 });
    const res = await request(app).post('/api/config/reset').send({ group: 'analyzer-chunking' });
    expect(res.status).toBe(200);
    const after = await request(app).get('/api/config');
    expect(after.body.values['analyzer.stage2.minCoverage'].overridden).toBe(false);
    expect(after.body.values['analyzer.stage2.maxCoverage'].overridden).toBe(false);
  });

  it('reset all clears every override', async () => {
    await request(app).put('/api/config').send({ 'analyzer.stage2.minCoverage': 0.5 });
    const res = await request(app).post('/api/config/reset').send({ all: true });
    expect(res.status).toBe(200);
    const after = await request(app).get('/api/config');
    expect(after.body.values['analyzer.stage2.minCoverage'].overridden).toBe(false);
  });

  it('reset with no spec returns 400', async () => {
    const res = await request(app).post('/api/config/reset').send({});
    expect(res.status).toBe(400);
  });
});

describe('GET /api/config/prompts/:id', () => {
  it('returns the shipped default before any fork', async () => {
    const res = await request(app).get('/api/config/prompts/prompt.sentenceAttribution');
    expect(res.status).toBe(200);
    expect(res.body.id).toBe('prompt.sentenceAttribution');
    expect(res.body.isForked).toBe(false);
    expect(typeof res.body.text).toBe('string');
    expect(res.body.text.length).toBeGreaterThan(0);
    expect(res.body.text).toBe(res.body.defaultText);
  });

  it('returns 404 for an unknown prompt id', async () => {
    const res = await request(app).get('/api/config/prompts/prompt.doesNotExist');
    expect(res.status).toBe(404);
  });
});

describe('PUT /api/config/prompts/:id', () => {
  it('fork via PUT then GET shows isForked:true with the forked text', async () => {
    const putRes = await request(app)
      .put('/api/config/prompts/prompt.castDetection')
      .send({ text: 'MY FORKED PROMPT TEXT' });
    expect(putRes.status).toBe(200);
    expect(putRes.body.ok).toBe(true);
    expect(putRes.body.isForked).toBe(true);
    expect(putRes.body.text).toBe('MY FORKED PROMPT TEXT');

    const getRes = await request(app).get('/api/config/prompts/prompt.castDetection');
    expect(getRes.status).toBe(200);
    expect(getRes.body.isForked).toBe(true);
    expect(getRes.body.text).toBe('MY FORKED PROMPT TEXT');
  });

  it('PUT returns 404 for unknown id', async () => {
    const res = await request(app)
      .put('/api/config/prompts/prompt.nope')
      .send({ text: 'something' });
    expect(res.status).toBe(404);
  });

  it('PUT returns 400 when text is missing', async () => {
    const res = await request(app)
      .put('/api/config/prompts/prompt.castDetection')
      .send({});
    expect(res.status).toBe(400);
  });

  it('PUT returns 400 when text is empty string', async () => {
    const res = await request(app)
      .put('/api/config/prompts/prompt.castDetection')
      .send({ text: '' });
    expect(res.status).toBe(400);
  });
});

describe('PUT /api/config — device knob UUID translation (Plan 2 §2.1)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Mirrors gpu-devices.test.ts's fetch-stub convention: this file has no
  // existing device-knob test / mock plumbing to reuse, and writeConfigOverride
  // here is the REAL file-backed implementation (no mock) — so we assert the
  // persisted value via readConfigOverrides() rather than a spy.
  function mockGpuDevices(devices: Array<{ uuid: string; idx: number; name?: string; total_mb?: number; free_mb?: number }>) {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ devices, cpu: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }

  it('translates a cuda:N write into cuda-uuid:<uuid> before persisting', async () => {
    mockGpuDevices([{ uuid: 'GPU-1', idx: 1, name: 'x', total_mb: 16000, free_mb: 14000 }]);
    const res = await request(app).put('/api/config').send({ 'tts.qwen.device': 'cuda:1' });
    expect(res.status).toBe(200);
    const { readConfigOverrides } = await import('../workspace/user-settings.js');
    expect(readConfigOverrides()['tts.qwen.device']).toBe('cuda-uuid:GPU-1');
  });

  it('stores the raw cuda:N when the sidecar device list has no match yet (reconciled on next read)', async () => {
    mockGpuDevices([]);
    const res = await request(app).put('/api/config').send({ 'tts.qwen.device': 'cuda:9' });
    expect(res.status).toBe(200);
    const { readConfigOverrides } = await import('../workspace/user-settings.js');
    expect(readConfigOverrides()['tts.qwen.device']).toBe('cuda:9');
  });

  it('leaves auto/cpu/mps values untouched', async () => {
    const res = await request(app).put('/api/config').send({ 'tts.qwen.device': 'auto' });
    expect(res.status).toBe(200);
    const { readConfigOverrides } = await import('../workspace/user-settings.js');
    expect(readConfigOverrides()['tts.qwen.device']).toBe('auto');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /* issue #1225 — a PUT patching all three tts.*.device knobs in one body
     used to pay one sidecar /devices round-trip PER key (3 total) via
     toUuidForm's own unconditional fetch. The handler now resolves the
     list once for the whole request. */
  it('fetches the sidecar device list once for a PUT patching multiple device knobs', async () => {
    mockGpuDevices([
      { uuid: 'GPU-0', idx: 0, name: 'a', total_mb: 8000, free_mb: 6000 },
      { uuid: 'GPU-1', idx: 1, name: 'b', total_mb: 16000, free_mb: 14000 },
    ]);
    const res = await request(app).put('/api/config').send({
      'tts.qwen.device': 'cuda:1',
      'tts.coqui.device': 'cuda:0',
      'tts.kokoro.device': 'cuda:1',
    });
    expect(res.status).toBe(200);
    const { readConfigOverrides } = await import('../workspace/user-settings.js');
    expect(readConfigOverrides()['tts.qwen.device']).toBe('cuda-uuid:GPU-1');
    expect(readConfigOverrides()['tts.coqui.device']).toBe('cuda-uuid:GPU-0');
    expect(readConfigOverrides()['tts.kokoro.device']).toBe('cuda-uuid:GPU-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fetch the sidecar device list when the patch has no device knob', async () => {
    const res = await request(app).put('/api/config').send({ 'analyzer.ollama.temperature': 0.3 });
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /* Code-review on #1227 found a real fail-fast regression: an earlier draft
     pre-scanned the whole patch and fetched the sidecar device list BEFORE
     the per-key validation loop, so a patch with an unrelated invalid key
     ahead of a device key paid the sidecar round-trip even though it was
     always going to 400 on the earlier key. The fetch is now lazy, inside
     the loop, so an earlier failing key returns before it's ever reached. */
  it('returns 400 on an earlier invalid key without fetching the sidecar device list', async () => {
    mockGpuDevices([{ uuid: 'GPU-1', idx: 1, name: 'x', total_mb: 16000, free_mb: 14000 }]);
    const res = await request(app)
      .put('/api/config')
      .send({ bogus_key: 'x', 'tts.qwen.device': 'cuda:1' });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/* Mandatory PR code-review (#1224) found a real cold-start race: resolveAll()
   -> resolveKnob() reconciles a stored 'cuda-uuid:<uuid>' override against
   getLastKnownGpuDevices()'s cache SYNCHRONOUSLY, but that cache is only ever
   warmed by GET /api/gpu/devices's own handler (or a PUT's toUuidForm). On a
   fresh boot, AdvancedView's mount effect fires fetchConfig() and
   getGpuDevices() concurrently with no ordering — GET /api/config is a
   synchronous local computation and routinely resolves BEFORE the sidecar
   round-trip GET /api/gpu/devices needs, so a perfectly valid uuid pin got
   mislabeled staleReason:'uuid_unresolved' ("card no longer found") on the
   very first Advanced Settings load after a restart. Fixed by having GET /
   warm the cache itself (a no-op once anything else already has). */
describe('GET /api/config — warms the device-list cache before resolving (cold-start race)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not report uuid_unresolved for a valid pin when the cache starts cold', async () => {
    const { resetGpuDeviceListWarmForTests } = await import('../gpu/gpu-device-list-state.js');
    const { writeConfigOverride } = await import('../workspace/user-settings.js');

    // Simulate a pin already persisted from a PRIOR session (survives a restart).
    await writeConfigOverride('tts.qwen.device', 'cuda-uuid:GPU-1');
    // Simulate a fresh boot: the cache hasn't been warmed by anything yet.
    resetGpuDeviceListWarmForTests();
    // The sidecar (reached fresh by this route's own warm-up) reports the card is real.
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          devices: [{ uuid: 'GPU-1', idx: 1, name: 'x', total_mb: 16000, free_mb: 14000 }],
          cpu: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
    expect(res.body.values['tts.qwen.device'].staleReason).toBeUndefined();
    expect(res.body.values['tts.qwen.device'].effective).toBe('cuda:1');
  });

  it('skips the sidecar round-trip when the cache is already warm', async () => {
    const { setLastKnownGpuDevices } = await import('../gpu/gpu-device-list-state.js');
    const { writeConfigOverride } = await import('../workspace/user-settings.js');

    await writeConfigOverride('tts.qwen.device', 'cuda-uuid:GPU-1');
    setLastKnownGpuDevices([{ uuid: 'GPU-1', idx: 1 }]);

    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.body.values['tts.qwen.device'].effective).toBe('cuda:1');
  });

  it('still reports uuid_unresolved when the sidecar is genuinely unreachable', async () => {
    const { resetGpuDeviceListWarmForTests } = await import('../gpu/gpu-device-list-state.js');
    const { writeConfigOverride } = await import('../workspace/user-settings.js');

    await writeConfigOverride('tts.qwen.device', 'cuda-uuid:GPU-1');
    resetGpuDeviceListWarmForTests();
    fetchMock.mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
    );

    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
    expect(res.body.values['tts.qwen.device'].staleReason).toBe('uuid_unresolved');
  });
});

describe('POST /api/config/prompts/:id/reset', () => {
  it('fork then reset clears the fork — GET shows isForked:false', async () => {
    // Fork it first.
    await request(app)
      .put('/api/config/prompts/prompt.emotionAnnotation')
      .send({ text: 'FORKED' });
    let getRes = await request(app).get('/api/config/prompts/prompt.emotionAnnotation');
    expect(getRes.body.isForked).toBe(true);

    // Reset.
    const resetRes = await request(app).post(
      '/api/config/prompts/prompt.emotionAnnotation/reset',
    );
    expect(resetRes.status).toBe(200);
    expect(resetRes.body.ok).toBe(true);
    expect(resetRes.body.isForked).toBe(false);

    // GET after reset should be unforked.
    getRes = await request(app).get('/api/config/prompts/prompt.emotionAnnotation');
    expect(getRes.status).toBe(200);
    expect(getRes.body.isForked).toBe(false);
  });

  it('reset returns 404 for unknown id', async () => {
    const res = await request(app).post('/api/config/prompts/prompt.nope/reset');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/config — CUDA env-shadow surfacing (Plan 2 §2.5)', () => {
  const prevCVD = process.env.CUDA_VISIBLE_DEVICES;
  const prevCDO = process.env.CUDA_DEVICE_ORDER;
  afterEach(() => {
    if (prevCVD === undefined) delete process.env.CUDA_VISIBLE_DEVICES; else process.env.CUDA_VISIBLE_DEVICES = prevCVD;
    if (prevCDO === undefined) delete process.env.CUDA_DEVICE_ORDER; else process.env.CUDA_DEVICE_ORDER = prevCDO;
  });

  it('reports cudaEnvShadow true when CUDA_VISIBLE_DEVICES is set', async () => {
    process.env.CUDA_VISIBLE_DEVICES = '1,0';
    delete process.env.CUDA_DEVICE_ORDER;
    const res = await request(app).get('/api/config');
    expect(res.body.cudaEnvShadow).toBe(true);
  });

  it('reports cudaEnvShadow false when neither var is set', async () => {
    delete process.env.CUDA_VISIBLE_DEVICES;
    delete process.env.CUDA_DEVICE_ORDER;
    const res = await request(app).get('/api/config');
    expect(res.body.cudaEnvShadow).toBe(false);
  });
});

/* #3084 W4 — the persona engine knob accepts a saved endpoint's model id, and refuses a malformed id or an
   unsaved endpoint at save (owner decision 4.4-B1; mirrors analyzer.fallback.target's save check). */
describe('PUT /api/config — analyzer.personaGeneration.engine', () => {
  it('stores an openai:<endpointId>::<model> value whose endpoint is saved', async () => {
    /* beforeEach wipes settings, so seed the endpoint here. The route reads it from disk. */
    const { mutateUserSettings } = await import('../workspace/user-settings.js');
    const { analyzerEndpointSchema } = await import('../workspace/analyzer-endpoints.js');
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 });
    await mutateUserSettings(() => ({ analyzerEndpoints: [lab] }));
    const res = await request(app)
      .put('/api/config')
      .send({ 'analyzer.personaGeneration.engine': 'openai:lab::qwen3' });
    expect(res.status).toBe(200);
    expect(res.body.values['analyzer.personaGeneration.engine'].effective).toBe('openai:lab::qwen3');
  });

  it('refuses an endpoint model whose endpoint is not saved, naming the endpoint', async () => {
    const res = await request(app)
      .put('/api/config')
      .send({ 'analyzer.personaGeneration.engine': 'openai:ghost::m' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^analyzer\.personaGeneration\.engine: no analyzer endpoint "ghost" is saved/);
  });

  it('refuses a malformed id with the shape error', async () => {
    const res = await request(app)
      .put('/api/config')
      .send({ 'analyzer.personaGeneration.engine': 'openai:lab:qwen3' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^analyzer\.personaGeneration\.engine: does not match the required shape/);
  });
});
