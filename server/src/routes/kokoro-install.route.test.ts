/* /api/kokoro install routes (fs-21). Injects a KokoroInstallBootstrap with a
   stubbed detect + spawn so the whole detect/install/poll/recheck surface runs
   offline (no real download or weight files needed).

   Pinned to the slow pool (vitest.config.slow.ts) — integration route test
   that supertest's a live Express instance, same class as
   setup-readiness.route.test.ts and the coqui/whisper install tests. */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeOrtVenv } from '../tts/test-support/fake-ort-venv.js';
import express from 'express';
import request from 'supertest';
import {
  kokoroInstallRouter,
  setKokoroInstallBootstrap,
  _resetKokoroInstallBootstrap,
} from './kokoro-install.js';
import {
  KokoroInstallBootstrap,
  type KokoroInstallJobStatus,
  type KokoroInstallOptions,
} from '../tts/kokoro-install-bootstrap.js';

let probeResult: {
  status?: 'reachable' | 'unreachable';
  kokoroImportOk?: boolean;
  kokoroPackageInstalled?: boolean;
} = {};
vi.mock('./sidecar-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sidecar-health.js')>()),
  probeSidecarHealth: async () => probeResult,
}));
/* The default bootstrap's disk probe: always installed (weight files present). */
vi.mock('../tts/kokoro-install-detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/kokoro-install-detect.js')>()),
  detectKokoroInstalledOnDisk: () => true,
}));

/* Offline seams for the install path (#2192 / #3039): no real sidecar hold,
   no real pip swap into a venv, and no fail-closed generation gate
   (routes/generation.ts is not loaded here, so the real gate reads "a render
   may be running" and would refuse every install). */
const OFFLINE: Pick<KokoroInstallOptions, 'holdSidecarFn' | 'restoreOrtFn' | 'generationActiveFn'> = {
  holdSidecarFn: (fn) => fn(),
  restoreOrtFn: async () => 'not-needed',
  generationActiveFn: () => false,
};

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/kokoro', kokoroInstallRouter);
  return app;
}

function fakeChild(code: number) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => child.emit('close', code));
  return child;
}

async function poll(
  app: express.Express,
  id: string,
  until: (s: KokoroInstallJobStatus) => boolean,
) {
  for (let i = 0; i < 200; i++) {
    const res = await request(app).get(`/api/kokoro/install/${id}`);
    if (until(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('poll timed out');
}

afterEach(() => {
  _resetKokoroInstallBootstrap();
});

describe('GET /api/kokoro/detect', () => {
  it('returns installed:true when weights are present', async () => {
    setKokoroInstallBootstrap(
      new KokoroInstallBootstrap({ repoRoot: '/repo', detectFn: () => true, ...OFFLINE }),
    );
    const res = await request(makeApp()).get('/api/kokoro/detect');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'installed', installed: true });
  });

  it('returns installed:false when weights are absent', async () => {
    setKokoroInstallBootstrap(
      new KokoroInstallBootstrap({ repoRoot: '/repo', detectFn: () => false, ...OFFLINE }),
    );
    const res = await request(makeApp()).get('/api/kokoro/detect');
    expect(res.body).toEqual({ state: 'not-installed', installed: false });
  });
});

describe('POST /api/kokoro/install + poll', () => {
  it('starts a job (202) and reaches installed once weights land', async () => {
    let calls = 0;
    setKokoroInstallBootstrap(
      new KokoroInstallBootstrap({
        repoRoot: '/repo',
        /* First call (pre-install probe) → not installed; second call (post-
           install probe) → installed. */
        detectFn: () => calls++ > 0,
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/kokoro/install');
    expect(start.status).toBe(202);
    expect(start.body.id).toBeTruthy();
    expect(start.body.status).toBeTruthy();

    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
  });

  it('404s polling an unknown job id', async () => {
    setKokoroInstallBootstrap(
      new KokoroInstallBootstrap({ repoRoot: '/repo', detectFn: () => true, ...OFFLINE }),
    );
    const res = await request(makeApp()).get('/api/kokoro/install/does-not-exist');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/kokoro/install/:id/recheck', () => {
  it('promotes a stuck job to installed once the weights appear', async () => {
    let installed = false;
    setKokoroInstallBootstrap(
      new KokoroInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => installed,
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/kokoro/install');
    // detectFn always returns false → installer exits 0 but weights still
    // missing → job lands in 'error'
    await poll(app, start.body.id, (s) => s === 'error');
    installed = true;
    const res = await request(app).post(`/api/kokoro/install/${start.body.id}/recheck`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('installed');
  });
});

/* The DEFAULT bootstrap's importBrokenFn is wired to the live sidecar probe
   (#6044). Disk reads installed and the sidecar probe is mocked; with no
   generation-gate accessor registered the real gate fails closed, so a run
   that gets past the "Already installed." short-circuit ends in an error. */
describe('default bootstrap wiring to probeSidecarHealth (#6044)', () => {
  it('does not short-circuit to "Already installed." when the sidecar reports kokoroImportOk:false', async () => {
    probeResult = { status: 'reachable', kokoroImportOk: false };
    const app = makeApp();
    const start = await request(app).post('/api/kokoro/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.step).not.toBe('Already installed.');
  });

  it('does not short-circuit to "Already installed." when the sidecar is unreachable', async () => {
    probeResult = { status: 'unreachable' };
    const app = makeApp();
    const start = await request(app).post('/api/kokoro/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.step).not.toBe('Already installed.');
  });

  it('short-circuits to "Already installed." when the sidecar import is fine', async () => {
    probeResult = { status: 'reachable', kokoroImportOk: true };
    const app = makeApp();
    const start = await request(app).post('/api/kokoro/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    expect(done.step).toBe('Already installed.');
  });
});

/* #6170 — the default bootstrap's own wiring. The generation gate fails closed
   here (routes/generation.ts is not loaded), so every retry is refused before
   anything runs. */
describe('the default bootstrap on a refused GPU retry (#6170)', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const realArch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  let venv: string | null = null;

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    Object.defineProperty(process, 'arch', realArch);
    vi.unstubAllEnvs();
    probeResult = {};
    if (venv) rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each([
    ['a missing package', { status: 'reachable', kokoroPackageInstalled: false }, false],
    ['a failed import', { status: 'reachable', kokoroImportOk: false }, false],
    ['nothing wrong', { status: 'reachable', kokoroPackageInstalled: true }, true],
    ['no answer', { status: 'unreachable' }, true],
  ] as const)('%s: kokoroUsable follows what is known', async (_name, probe, usable) => {
    venv = fakeOrtVenv({ owner: 'plain' });
    writeFileSync(join(venv, '.venv-stamp.json'), JSON.stringify({ profile: 'nvidia' }));
    writeFileSync(join(venv, 'kokoro.onnx'), 'x');
    vi.stubEnv('SIDECAR_VENV_DIR', venv);
    vi.stubEnv('KOKORO_MODEL_PATH', join(venv, 'kokoro.onnx'));
    vi.stubEnv('ACCELERATOR', undefined);
    vi.stubEnv('KOKORO_DEVICE', undefined);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    Object.defineProperty(process, 'arch', { ...realArch, value: 'x64' });
    probeResult = probe;

    const app = makeApp();
    const started = await request(app).post('/api/kokoro/install');
    const job = await vi.waitFor(async () => {
      const res = await request(app).get(`/api/kokoro/install/${started.body.id}`);
      expect(res.body.status).toBe('error');
      return res.body;
    });
    expect(job.gpuRetry).toBe(true);
    expect(job.kokoroUsable).toBe(usable);
  });
});
