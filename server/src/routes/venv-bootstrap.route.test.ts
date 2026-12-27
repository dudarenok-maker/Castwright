/* /api/setup/venv bootstrap routes (fs-21 decision Z). Injects a VenvBootstrap
   with a stubbed detect + spawn so the whole detect/bootstrap/poll/recheck
   surface runs offline (no real Python or venv needed).

   Pinned to the slow pool (vitest.config.slow.ts) — integration route test
   that supertest's a live Express instance, same class as
   setup-readiness.route.test.ts and kokoro-install.route.test.ts. */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSidecarSupervisor } from '../tts/sidecar-supervisor.js';

/* What the rebuild refusal reads. */
const busy = vi.hoisted(() => ({ books: [] as string[], design: false, analysis: false }));
vi.mock('./generation.js', () => ({ activeGenerationBooks: () => busy.books }));
vi.mock('../tts/design-lock.js', () => ({
  isAnyDesignBusy: () => busy.design,
  isAnyAnalysisBusy: () => busy.analysis,
}));
import express from 'express';
import request from 'supertest';
import {
  venvBootstrapRouter,
  setVenvBootstrap,
  _resetVenvBootstrap,
} from './venv-bootstrap.js';
import {
  VenvBootstrap,
  withBootInRuntime,
  type VenvBootstrapJobStatus,
} from '../tts/venv-bootstrap.js';
import { registerWhisperInstall } from '../tts/whisper-install-bootstrap.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/setup/venv', venvBootstrapRouter);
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
  until: (s: VenvBootstrapJobStatus) => boolean,
) {
  for (let i = 0; i < 200; i++) {
    const res = await request(app).get(`/api/setup/venv/bootstrap/${id}`);
    if (until(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('poll timed out');
}

afterEach(() => {
  _resetVenvBootstrap();
});

describe('GET /api/setup/venv/detect', () => {
  it('returns venvPresent:true and pythonFound:true when both are present', async () => {
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        detectVenvFn: () => 'complete',
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      }),
    );
    const res = await request(makeApp()).get('/api/setup/venv/detect');
    expect(res.status).toBe(200);
    expect(res.body.venvPresent).toBe(true);
    expect(res.body.pythonFound).toBe(true);
    expect(res.body.state).toBe('present');
  });

  it('returns venvPresent:false and pythonFound:false when both are absent', async () => {
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        detectVenvFn: () => 'absent',
        findPythonFn: () => null,
      }),
    );
    const res = await request(makeApp()).get('/api/setup/venv/detect');
    expect(res.status).toBe(200);
    expect(res.body.venvPresent).toBe(false);
    expect(res.body.pythonFound).toBe(false);
    expect(res.body.state).toBe('absent');
  });
});

describe('POST /api/setup/venv/bootstrap + poll', () => {
  it('starts a job (202) and returns a job with id and status', async () => {
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        detectVenvFn: () => 'complete',
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap');
    expect(start.status).toBe(202);
    expect(start.body.id).toBeTruthy();
    expect(start.body.status).toBeTruthy();
  });

  it('reaches installed once venv lands (python present, spawn exits 0)', async () => {
    let calls = 0;
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        /* First call (pre-install probe) → absent; second call (post-
           bootstrap probe) → present. */
        detectVenvFn: () => (calls++ > 0 ? 'complete' : 'absent'),
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
        spawnFn: () => fakeChild(0) as never,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap');
    expect(start.status).toBe(202);

    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
  });

  it('404s polling an unknown job id', async () => {
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        detectVenvFn: () => 'complete',
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      }),
    );
    const res = await request(makeApp()).get('/api/setup/venv/bootstrap/does-not-exist');
    expect(res.status).toBe(404);
  });

  it('error job carries instructions string when Python is not found', async () => {
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        detectVenvFn: () => 'absent',
        findPythonFn: () => null,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap');
    expect(start.status).toBe(202);

    const done = await poll(app, start.body.id, (s) => s === 'error' || s === 'installed');
    expect(done.status).toBe('error');
    expect(typeof done.error).toBe('string');
    expect(done.error.length).toBeGreaterThan(0);
  });
});

describe('POST /api/setup/venv/bootstrap/:id/recheck', () => {
  it('promotes a stuck job to installed once the venv appears', async () => {
    let present = false;
    setVenvBootstrap(
      new VenvBootstrap({
        repoRoot: '/repo',
        detectVenvFn: () => (present ? 'complete' : 'absent'),
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
        spawnFn: () => fakeChild(0) as never,
      }),
    );
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap');
    // detectVenvFn always returns false → bootstrap exits 0 but venv still
    // missing → job lands in 'error'
    await poll(app, start.body.id, (s) => s === 'error');
    present = true;
    const res = await request(app).post(`/api/setup/venv/bootstrap/${start.body.id}/recheck`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('installed');
  });
});

/* Plan 307 task 4 (#433) — `{ rebuild: true }`, on a real supervisor. */
describe('POST /api/setup/venv/bootstrap { rebuild: true }', () => {
  const tmp: string[] = [];
  beforeEach(() => {
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    busy.books = [];
    busy.design = false;
    busy.analysis = false;
    for (const d of tmp.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function setUp() {
    const root = mkdtempSync(join(tmpdir(), 'venv-route-'));
    tmp.push(root);
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    const writeRuntime = (): void => {
      mkdirSync(join(dir, 'bin'), { recursive: true });
      writeFileSync(join(dir, 'bin', 'python'), '');
      writeFileSync(join(dir, '.venv-stamp.json'), '{}');
    };
    writeRuntime();
    const kill = vi.fn();
    const sup = createSidecarSupervisor({
      buildOpts: async () => ({ autoStart: true, modelKey: 'kokoro-v1' as never, repoRoot: root }),
      spawnFn: async (o) =>
        ({
          pid: 1,
          child: {},
          kill: async () => {
            kill();
            setTimeout(() => o.onExit?.(null, 'SIGTERM'), 0);
          },
        }) as never,
      log: () => {},
      warn: () => {},
    });
    await sup.start();
    const spawnFn = vi.fn(() => {
      writeRuntime();
      return fakeChild(0) as never;
    });
    const bootstrap = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn,
      getSupervisorFn: () => sup,
    });
    setVenvBootstrap(bootstrap);
    return { dir, kill, spawnFn, bootstrap };
  }

  it('rebuilds a finished runtime instead of answering "Already installed."', async () => {
    const { kill, spawnFn } = await setUp();
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap').send({ rebuild: true });
    expect(start.status).toBe(202);
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    /* The driver check (#6319), then the install. */
    const args = (spawnFn.mock.calls as unknown as [string, string[]][]).map((c) => c[1].slice(1));
    expect(args).toEqual([['--check'], ['python3.12']]);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a generation', () => (busy.books = ['book-1'])],
    ['a voice design', () => (busy.design = true)],
    ['an analysis', () => (busy.analysis = true)],
  ])('409s while %s runs, before the engine is stopped or anything is removed', async (_n, set) => {
    const { dir, kill, spawnFn, bootstrap } = await setUp();
    set();
    const res = await request(makeApp())
      .post('/api/setup/venv/bootstrap')
      .send({ rebuild: true });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/rebuild the voice engine runtime when the queue is idle/);
    expect(bootstrap.getActiveJob()).toBeNull();
    expect(kill).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
  });

  it.each([
    ['a generation', () => (busy.books = ['book-1'])],
    ['a voice design', () => (busy.design = true)],
    ['an analysis', () => (busy.analysis = true)],
  ])('ends the job when %s starts during the driver check, removing nothing', async (_n, set) => {
    const { dir, kill, spawnFn } = await setUp();
    let check: EventEmitter | undefined;
    spawnFn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      check = child;
      return child as never;
    });
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap').send({ rebuild: true });
    expect(start.status).toBe(202);
    set();
    check!.emit('close', 0);
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('error');
    expect(done.error).toMatch(/rebuild the voice engine runtime when the queue is idle/);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
  });
});

/* Plan 307 task 6 (#433) — `{ update: true }`, the Retry after a failed update. */
describe('POST /api/setup/venv/bootstrap { update: true }', () => {
  const tmp: string[] = [];
  beforeEach(() => {
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    busy.books = [];
    busy.design = false;
    busy.analysis = false;
    for (const d of tmp.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function setUp() {
    const root = mkdtempSync(join(tmpdir(), 'venv-update-route-'));
    tmp.push(root);
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, '.venv-stamp.json'), '{}');
    const kill = vi.fn();
    const sup = createSidecarSupervisor({
      buildOpts: async () => ({ autoStart: true, modelKey: 'kokoro-v1' as never, repoRoot: root }),
      spawnFn: async (o) =>
        ({
          pid: 1,
          child: {},
          kill: async () => {
            kill();
            setTimeout(() => o.onExit?.(null, 'SIGTERM'), 0);
          },
        }) as never,
      log: () => {},
      warn: () => {},
    });
    await sup.start();
    const spawnFn = vi.fn(() => fakeChild(0) as never);
    const bootstrap = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn,
      getSupervisorFn: () => sup,
    });
    setVenvBootstrap(bootstrap);
    return { kill, spawnFn, bootstrap };
  }

  it('updates a finished runtime with the running engine held', async () => {
    const { kill, spawnFn } = await setUp();
    const app = makeApp();
    const start = await request(app).post('/api/setup/venv/bootstrap').send({ update: true });
    expect(start.status).toBe(202);
    const done = await poll(app, start.body.id, (s) => s === 'installed' || s === 'error');
    expect(done.status).toBe('installed');
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a generation', () => (busy.books = ['book-1'])],
    ['a voice design', () => (busy.design = true)],
    ['an analysis', () => (busy.analysis = true)],
  ])('409s while %s runs, before the engine is stopped', async (_n, set) => {
    const { kill, spawnFn, bootstrap } = await setUp();
    set();
    const res = await request(makeApp()).post('/api/setup/venv/bootstrap').send({ update: true });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/update the voice engine runtime when the queue is idle/);
    expect(bootstrap.getActiveJob()).toBeNull();
    expect(kill).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

describe('POST /api/setup/venv/bootstrap while boot works in the runtime (#6264)', () => {
  it.each([
    ['install', {}],
    ['rebuild', { rebuild: true }],
    ['update', { update: true }],
  ])('409s a request to %s before it does anything, and takes it afterwards', async (_n, body) => {
    const findPythonFn = vi.fn(() => null);
    const detectVenvFn = vi.fn(() => 'absent' as const);
    setVenvBootstrap(new VenvBootstrap({ repoRoot: '/repo', findPythonFn, detectVenvFn }));
    const app = makeApp();
    let finish = (): void => {};
    const boot = withBootInRuntime(() => new Promise<void>((r) => (finish = r)));
    try {
      const res = await request(app).post('/api/setup/venv/bootstrap').send(body);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: 'The voice engine runtime is being updated. Try again in a few minutes.',
        busyBooks: [],
      });
      expect(findPythonFn).not.toHaveBeenCalled();
      expect(detectVenvFn).not.toHaveBeenCalled();
    } finally {
      finish();
      await boot;
    }
    const after = await request(app).post('/api/setup/venv/bootstrap').send(body);
    expect(after.status).toBe(202);
  });
});

/* #6319 — a Whisper job runs pip in the same runtime. */
describe('POST /api/setup/venv/bootstrap while a Whisper job runs', () => {
  const whisper = (running: boolean) =>
    registerWhisperInstall({ getRunningJob: () => (running ? { id: '1' } : null) } as never);

  afterEach(() => {
    whisper(false);
  });

  function setUp() {
    const findPythonFn = vi.fn(() => null);
    const bootstrap = new VenvBootstrap({
      repoRoot: '/repo',
      findPythonFn,
      detectVenvFn: () => 'complete',
    });
    setVenvBootstrap(bootstrap);
    return { bootstrap, findPythonFn, app: makeApp() };
  }

  it.each([
    ['rebuild', { rebuild: true }],
    ['update', { update: true }],
  ])('409s a %s before it does anything', async (name, body) => {
    const { bootstrap, findPythonFn, app } = setUp();
    whisper(true);
    const res = await request(app).post('/api/setup/venv/bootstrap').send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      `Whisper is being installed — ${name} the voice engine runtime when it has finished.`,
    );
    expect(bootstrap.getActiveJob()).toBeNull();
    expect(findPythonFn).not.toHaveBeenCalled();
    whisper(false);
    expect((await request(app).post('/api/setup/venv/bootstrap').send(body)).status).toBe(202);
  });
});
