import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import express from 'express';

/* vi.mock is hoisted above imports, so these stubs are active even though
   setup-readiness.ts is statically imported below via setupReadinessRouter. */
vi.mock('../tts/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/index.js')>();
  return {
    ...actual,
    selectTtsProvider: vi.fn(() => ({
      synthesize: vi.fn().mockResolvedValue({
        pcm: Buffer.alloc(24_000 * 2 * 0.3, 0),
        sampleRate: 24_000,
        mimeType: 'audio/L16',
      }),
    })),
  };
});

vi.mock('../tts/mp3.js', () => ({
  encodePcmToAudio: vi.fn().mockResolvedValue(Buffer.from([0xff])),
}));

/* #3712: the readiness probe must never run a real Python lookup. */
vi.mock('../tts/python-discovery.js', () => ({ findPython312: () => null }));

import { setupReadinessRouter } from './setup-readiness.js';
import { _resetPythonProbeCacheForTests } from './setup-diagnosis.js';
import { computeModelsStatus } from './models-status.js';
import { probeOllamaHealth } from './ollama-health.js';
import { getRuntimeUpdate } from '../tts/venv-bootstrap.js';
import { venvCorePackageInstalled } from '../tts/venv-core-package.js';
import { probeFfmpeg } from '../diagnostics/ffmpeg.js';

let audioDir: string;

beforeEach(() => {
  _resetPythonProbeCacheForTests();
});

beforeAll(() => {
  audioDir = mkdtempSync(join(tmpdir(), 'castwright-smoke-test-'));
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
});

afterAll(() => {
  if (audioDir) rmSync(audioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

describe('GET /api/setup/readiness route (integration — live probe)', () => {
  it('returns 200 with the readiness shape even when the sidecar is down', async () => {
    const app = express();
    app.use('/api/setup', setupReadinessRouter);
    const res = await request(app).get('/api/setup/readiness');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('ready');
    expect(res.body).toHaveProperty('blockers.sidecar');
    expect(res.body).toHaveProperty('info.gpu');
  });
});

describe('POST /api/setup/complete route', () => {
  it('POST /complete stamps setupCompletedAt and returns it', async () => {
    const app = express();
    app.use('/api/setup', setupReadinessRouter);
    const res = await request(app).post('/api/setup/complete');
    expect(res.status).toBe(200);
    expect(typeof res.body.completedAt).toBe('string');
    expect(new Date(res.body.completedAt).toISOString()).toBe(res.body.completedAt);
  });
});

describe('POST /api/setup/smoke', () => {
  it('returns 200 { ok: true, url: string, analyzerOk: boolean } when synth succeeds', async () => {
    const app = express();
    app.use('/api/setup', setupReadinessRouter);
    const res = await request(app).post('/api/setup/smoke');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(typeof res.body.url).toBe('string');
    expect(typeof res.body.analyzerOk).toBe('boolean');
  });

  it('returns 200 { ok: false, stage: "synth", error: string } when synth rejects — never 500', async () => {
    const { selectTtsProvider } = await import('../tts/index.js');
    const mockProvider = {
      synthesize: vi.fn().mockRejectedValue(new Error('sidecar down')),
    };
    vi.mocked(selectTtsProvider).mockReturnValueOnce(mockProvider as never);

    const app = express();
    app.use('/api/setup', setupReadinessRouter);
    const res = await request(app).post('/api/setup/smoke');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.stage).toBe('synth');
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).toContain('sidecar down');
  });

  it('never puts an absolute path in the response when an fs step throws (#4233)', async () => {
    const { encodePcmToAudio } = await import('../tts/mp3.js');
    const secret = join(tmpdir(), 'Some Author', 'setup-smoke.mp3');
    vi.mocked(encodePcmToAudio).mockRejectedValueOnce(
      Object.assign(new Error(`EBUSY: resource busy or locked, open '${secret}'`), {
        code: 'EBUSY',
        syscall: 'open',
        path: secret,
      }),
    );
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const app = express();
      app.use('/api/setup', setupReadinessRouter);
      const res = await request(app).post('/api/setup/smoke');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(false);
      expect(res.body.stage).toBe('synth');
      expect(res.body.error).not.toContain('Some Author');
      expect(res.body.error).not.toContain(tmpdir());
      expect(res.body.error).not.toContain('EBUSY');
    } finally {
      quiet.mockRestore();
    }
  });
});

/* The probes below run for real unless a test overrides them once. */
vi.mock('./models-status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./models-status.js')>();
  return { ...actual, computeModelsStatus: vi.fn(actual.computeModelsStatus) };
});
vi.mock('./ollama-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ollama-health.js')>();
  return { ...actual, probeOllamaHealth: vi.fn(actual.probeOllamaHealth) };
});
vi.mock('../tts/venv-bootstrap.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/venv-bootstrap.js')>();
  return { ...actual, getRuntimeUpdate: vi.fn(actual.getRuntimeUpdate) };
});
vi.mock('../tts/venv-core-package.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/venv-core-package.js')>();
  return { ...actual, venvCorePackageInstalled: vi.fn(actual.venvCorePackageInstalled) };
});
vi.mock('../diagnostics/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/ffmpeg.js')>();
  return { ...actual, probeFfmpeg: vi.fn(actual.probeFfmpeg) };
});

describe('GET /api/setup/readiness after a failed runtime update (#433)', () => {
  it('stays ready: the engine is running on the previous runtime', async () => {
    const ok = { state: 'ready', packageBroken: false, packageFault: 'ok' };
    const absent = { state: 'not-installed', packageBroken: false, packageFault: 'ok' };
    vi.mocked(computeModelsStatus).mockResolvedValueOnce({
      runtime: { installedOnDisk: true, pythonFound: true, process: 'ready', needsRebuild: null },
      engines: { kokoro: ok, qwen: absent, coqui: absent },
      info: { gpu: 'cpu', vramTotalMb: null },
    } as never);
    vi.mocked(getRuntimeUpdate).mockReturnValueOnce({ state: 'failed' } as never);
    vi.mocked(venvCorePackageInstalled).mockReturnValueOnce(true);
    vi.mocked(probeFfmpeg).mockReturnValueOnce({
      ffmpeg: true,
      ffprobe: true,
      version: '8.1',
      belowFloor: false,
      minimum: '6.0',
    } as never);
    vi.mocked(probeOllamaHealth).mockResolvedValueOnce({
      status: 'reachable',
      modelPulled: true,
      models: [],
      pullable: [],
      expectedModel: 'qwen3.5:4b',
    } as never);

    const app = express();
    app.use('/api/setup', setupReadinessRouter);
    const res = await request(app).get('/api/setup/readiness');

    expect(res.body.blockers.sidecar).toMatchObject({ status: 'warn', cause: 'venv-update-failed' });
    expect(res.body.blockers.tts).toMatchObject({ status: 'pass', cause: 'pass' });
    expect(res.body.ready).toBe(true);
  });
});
