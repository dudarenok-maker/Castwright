/* /api/coqui install routes. Uses an injected CoquiInstallBootstrap with a
   stubbed detect + spawn so the whole detect/install/poll/recheck surface runs
   offline. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import {
  coquiInstallRouter,
  coquiImportBroken,
  setCoquiInstallBootstrap,
  _resetCoquiInstallBootstrap,
} from './coqui-install.js';
import { CoquiInstallBootstrap, type CoquiInstallOptions } from '../tts/coqui-install-bootstrap.js';
import type { CoquiInstallState } from '../tts/coqui-install-detect.js';
import {
  _resetUserSettingsCache,
  getLastKnownCoquiInstallState,
} from '../workspace/user-settings.js';

let probeResult: { status?: 'reachable' | 'unreachable'; coquiImportOk?: boolean | null } = {};
vi.mock('./sidecar-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sidecar-health.js')>()),
  probeSidecarHealth: async () => probeResult,
}));
/* The default bootstrap's disk probe: always 'ready' (weights + TTS dir). */
vi.mock('../tts/coqui-install-detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/coqui-install-detect.js')>()),
  detectCoquiInstallStateOnDisk: () => 'ready',
}));

/* Offline seams for the install path (#2192 / #3039): no real sidecar hold,
   no real pip swap into a venv, and no fail-closed generation gate
   (routes/generation.ts is not loaded here, so the real gate reads "a render
   may be running" and would refuse every install). */
const OFFLINE: Pick<CoquiInstallOptions, 'holdSidecarFn' | 'restoreOrtFn' | 'generationActiveFn'> = {
  holdSidecarFn: (fn) => fn(),
  restoreOrtFn: async () => 'not-needed',
  generationActiveFn: () => false,
};

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/coqui', coquiInstallRouter);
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
    const res = await request(app).get(`/api/coqui/install/${id}`);
    if (until(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('poll timed out');
}

beforeEach(() => {
  _resetUserSettingsCache();
});

afterEach(() => {
  _resetCoquiInstallBootstrap();
});

describe('GET /api/coqui/detect', () => {
  it('returns the install-state + installed flag and seeds the resolver cache', async () => {
    setCoquiInstallBootstrap(
      new CoquiInstallBootstrap({ repoRoot: '/repo', detectFn: () => 'ready' }),
    );
    const res = await request(makeApp()).get('/api/coqui/detect');
    expect(res.body).toEqual({ state: 'ready', installed: true });
    /* fs-38 Wave 3c Task 19 — the resolver cache now reads 'ready', through
       the same per-engine shape getLastKnownQwenInstallState uses. */
    expect(getLastKnownCoquiInstallState()).toBe('ready');
  });

  it('reports installed:false for weights-missing, and the resolver cache observes it (coqui-uninstalled is observable through the same shape as qwen)', async () => {
    setCoquiInstallBootstrap(
      new CoquiInstallBootstrap({ repoRoot: '/repo', detectFn: () => 'weights-missing' }),
    );
    const res = await request(makeApp()).get('/api/coqui/detect');
    expect(res.body).toEqual({ state: 'weights-missing', installed: false });
    expect(getLastKnownCoquiInstallState()).toBe('weights-missing');
  });
});

describe('POST /api/coqui/install + poll', () => {
  it('starts a job (202) and reaches installed', async () => {
    const detectStates: CoquiInstallState[] = ['weights-missing', 'ready'];
    let i = 0;
    setCoquiInstallBootstrap(
      new CoquiInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => detectStates[Math.min(i++, detectStates.length - 1)],
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/coqui/install');
    expect(start.status).toBe(202);
    expect(start.body.id).toBeTruthy();

    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    /* Polling an installed job syncs the resolver cache to ready. */
    expect(getLastKnownCoquiInstallState()).toBe('ready');
  });

  it('records weights-missing, not ready, when a fresh install lands without its weights (#6045)', async () => {
    const detectStates: CoquiInstallState[] = ['not-installed', 'weights-missing'];
    let i = 0;
    setCoquiInstallBootstrap(
      new CoquiInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => detectStates[Math.min(i++, detectStates.length - 1)],
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/coqui/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    expect(getLastKnownCoquiInstallState()).toBe('weights-missing');
  });

  it('404s polling an unknown job id', async () => {
    setCoquiInstallBootstrap(
      new CoquiInstallBootstrap({ repoRoot: '/repo', detectFn: () => 'ready' }),
    );
    const res = await request(makeApp()).get('/api/coqui/install/does-not-exist');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/coqui/install/:id/recheck', () => {
  it('promotes a stuck job to installed once weights are present', async () => {
    let cur: CoquiInstallState = 'not-installed';
    setCoquiInstallBootstrap(
      new CoquiInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => cur,
        spawnFn: () => fakeChild(0) as never,
        ...OFFLINE,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/coqui/install');
    await poll(app, start.body.id, (s) => s === 'error'); // exit 0 but package still not importable → error
    cur = 'ready';
    const res = await request(app).post(`/api/coqui/install/${start.body.id}/recheck`);
    expect(res.body.status).toBe('installed');
    expect(getLastKnownCoquiInstallState()).toBe('ready');
  });
});

/* The probe's truth table (#6045). `coquiImportOk: null` is the common wire
   value on a weights-missing box (the sidecar never imports TTS at boot), and
   with a reachable sidecar it must read "not broken" so Download weights errors
   instead of silently reinstalling. */
describe('coquiImportBroken', () => {
  it.each([
    [{ status: 'reachable', coquiImportOk: false }, true],
    [{ status: 'unreachable' }, true],
    [{ status: 'unreachable', coquiImportOk: null }, true],
    [{ status: 'reachable', coquiImportOk: true }, false],
    [{ status: 'reachable', coquiImportOk: null }, false],
  ] as const)('%j -> broken=%s', async (probe, broken) => {
    probeResult = { ...probe };
    expect(await coquiImportBroken()).toBe(broken);
  });
});

/* The DEFAULT bootstrap's importBrokenFn is wired to the live sidecar probe
   (#6044). Disk reads 'ready' and the sidecar probe is mocked; with no
   generation-gate accessor registered the real gate fails closed, so a run
   that gets past the "Already installed." short-circuit ends in an error. */
describe('default bootstrap wiring to probeSidecarHealth (#6044)', () => {
  it('does not short-circuit to "Already installed." when the sidecar reports coquiImportOk:false', async () => {
    probeResult = { status: 'reachable', coquiImportOk: false };
    const app = makeApp();
    const start = await request(app).post('/api/coqui/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.step).not.toBe('Already installed.');
  });

  /* Right after a failed Repair the sidecar is still restarting (socket closed
     while _pin_coqui_import_order runs), so the probe answers unreachable with
     no coquiImportOk — absent evidence must not read as "import fine". */
  it('does not short-circuit to "Already installed." when the sidecar is unreachable', async () => {
    probeResult = { status: 'unreachable' };
    const app = makeApp();
    const start = await request(app).post('/api/coqui/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.step).not.toBe('Already installed.');
  });

  it('short-circuits to "Already installed." when the sidecar import is fine', async () => {
    probeResult = { status: 'reachable', coquiImportOk: true };
    const app = makeApp();
    const start = await request(app).post('/api/coqui/install');
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    expect(done.step).toBe('Already installed.');
  });
});
