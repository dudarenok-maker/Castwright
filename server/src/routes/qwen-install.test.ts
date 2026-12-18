/* /api/qwen install routes (qwen-default phase 3). Uses an injected
   QwenInstallBootstrap with a stubbed detect + spawn so the whole
   detect/install/poll/recheck surface runs offline. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import {
  qwenInstallRouter,
  setQwenInstallBootstrap,
  _resetQwenInstallBootstrap,
} from './qwen-install.js';
import { QwenInstallBootstrap, type QwenInstallOptions } from '../tts/qwen-install-bootstrap.js';
import {
  _resetUserSettingsCache,
  getLastKnownQwenInstallState,
} from '../workspace/user-settings.js';
import type { QwenInstallState } from '../workspace/user-settings.js';

let probeResult: { status?: 'reachable' | 'unreachable'; qwenImportOk?: boolean } = {};
vi.mock('./sidecar-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sidecar-health.js')>()),
  probeSidecarHealth: async () => probeResult,
}));
/* The default bootstrap's disk probe: always 'ready' (package + weights). */
vi.mock('../tts/qwen-install-detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/qwen-install-detect.js')>()),
  detectQwenInstallStateOnDisk: () => 'ready',
}));

/* Offline seams for the install path (#2192 / #3039): no real sidecar hold,
   no real pip swap into a venv, and no fail-closed generation gate
   (routes/generation.ts is not loaded here, so the real gate reads "a render
   may be running" and would refuse every install). */
const OFFLINE: Pick<QwenInstallOptions, 'holdSidecarFn' | 'restoreOrtFn' | 'generationActiveFn'> = {
  holdSidecarFn: (fn) => fn(),
  restoreOrtFn: async () => 'not-needed',
  generationActiveFn: () => false,
};

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/qwen', qwenInstallRouter);
  return app;
}

function fakeChild(code: number) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  queueMicrotask(() => child.emit('close', code));
  return child;
}

async function poll(app: express.Express, id: string, until: (s: string) => boolean) {
  for (let i = 0; i < 200; i++) {
    const res = await request(app).get(`/api/qwen/install/${id}`);
    if (until(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('poll timed out');
}

beforeEach(() => {
  _resetUserSettingsCache();
});

afterEach(() => {
  _resetQwenInstallBootstrap();
});

describe('GET /api/qwen/detect', () => {
  it('returns the install-state + installed flag and seeds the resolver cache', async () => {
    setQwenInstallBootstrap(
      new QwenInstallBootstrap({ repoRoot: '/repo', detectFn: () => 'ready' }),
    );
    const res = await request(makeApp()).get('/api/qwen/detect');
    expect(res.body).toEqual({ state: 'ready', installed: true });
    /* The resolver cache now reads 'ready' so the default flips to Qwen. */
    expect(getLastKnownQwenInstallState()).toBe('ready');
  });
});

describe('POST /api/qwen/install + poll', () => {
  it('starts a job (202) and reaches installed; recheck/poll flips the resolver cache to ready', async () => {
    const detectStates: QwenInstallState[] = ['not-installed', 'ready'];
    let i = 0;
    setQwenInstallBootstrap(
      new QwenInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => detectStates[Math.min(i++, detectStates.length - 1)],
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/qwen/install');
    expect(start.status).toBe(202);
    expect(start.body.id).toBeTruthy();

    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    /* Polling an installed job syncs the resolver cache to ready. */
    expect(getLastKnownQwenInstallState()).toBe('ready');
  });

  it('404s polling an unknown job id', async () => {
    setQwenInstallBootstrap(new QwenInstallBootstrap({ repoRoot: '/repo', detectFn: () => 'ready' }));
    const res = await request(makeApp()).get('/api/qwen/install/does-not-exist');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/qwen/install/:id/recheck', () => {
  it('promotes a stuck job to installed once weights are present', async () => {
    let cur: QwenInstallState = 'not-installed';
    setQwenInstallBootstrap(
      new QwenInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => cur,
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/qwen/install');
    await poll(app, start.body.id, (s) => s === 'error'); // exit 0 but still not-installed → error
    cur = 'ready';
    const res = await request(app).post(`/api/qwen/install/${start.body.id}/recheck`);
    expect(res.body.status).toBe('installed');
    expect(getLastKnownQwenInstallState()).toBe('ready');
  });
});

/* The DEFAULT bootstrap's importBrokenFn is wired to the live sidecar probe
   (#6044). Disk reads 'ready' and the sidecar probe is mocked; with no
   generation-gate accessor registered the real gate fails closed, so a run
   that gets past the "Already installed." short-circuit ends in an error. */
describe('default bootstrap wiring to probeSidecarHealth (#6044)', () => {
  it('does not short-circuit to "Already installed." when the sidecar reports qwenImportOk:false', async () => {
    probeResult = { status: 'reachable', qwenImportOk: false };
    const app = makeApp();
    const start = await request(app).post('/api/qwen/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.step).not.toBe('Already installed.');
  });

  it('does not short-circuit to "Already installed." when the sidecar is unreachable', async () => {
    probeResult = { status: 'unreachable' };
    const app = makeApp();
    const start = await request(app).post('/api/qwen/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.step).not.toBe('Already installed.');
  });

  it('short-circuits to "Already installed." when the sidecar import is fine', async () => {
    probeResult = { status: 'reachable', qwenImportOk: true };
    const app = makeApp();
    const start = await request(app).post('/api/qwen/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    expect(done.step).toBe('Already installed.');
  });
});
