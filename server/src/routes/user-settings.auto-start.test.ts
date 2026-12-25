/* #433 — PUT /api/user/settings and a parked voice engine. Turning auto-start
   off releases the hold (the person runs their own engine, so the queue must not
   wait); turning it on parks again by the boot rule. Real supervisor and
   settings file; the runtime probes and the spawn are fakes. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { SidecarSupervisor } from '../tts/sidecar-supervisor.js';
import type { SpawnSidecarOpts } from '../tts/spawn-sidecar.js';

const runtime = vi.hoisted(() => ({
  state: 'absent' as 'absent' | 'unfinished' | 'complete',
  pythonRebuild: false,
}));

vi.mock('../diagnostics/venv.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../diagnostics/venv.js')>()),
  runtimeState: () => runtime.state,
}));
vi.mock('../tts/runtime-rebuild.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/runtime-rebuild.js')>()),
  needsPythonRebuild: () => runtime.pythonRebuild,
}));

const REASON = 'The voice engine runtime is not installed yet.';

let workspaceRoot: string;
let app: Express;
let settings: typeof import('../workspace/user-settings.js');
let supervisorModule: typeof import('../tts/sidecar-supervisor.js');
let bootstrapModule: typeof import('../tts/venv-bootstrap.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-auto-start-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const [{ userSettingsRouter }, s, sup, boot] = await Promise.all([
    import('./user-settings.js'),
    import('../workspace/user-settings.js'),
    import('../tts/sidecar-supervisor.js'),
    import('../tts/venv-bootstrap.js'),
  ]);
  settings = s;
  supervisorModule = sup;
  bootstrapModule = boot;
  app = express();
  app.use(express.json());
  app.use('/api/user/settings', userSettingsRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
  if (existsSync(settings.USER_SETTINGS_PATH)) rmSync(settings.USER_SETTINGS_PATH, { force: true });
  settings._resetUserSettingsCache();
  runtime.state = 'absent';
  runtime.pythonRebuild = false;
});

afterEach(() => {
  supervisorModule.registerActiveSupervisor(null);
  bootstrapModule.registerVenvBootstrap(null as never);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const put = (body: object) => request(app).put('/api/user/settings').send(body);

async function engine({ autoStart = true, parked = null as string | null } = {}) {
  await settings.writeUserSettings({ autoStartSidecar: autoStart });
  const spawnFn = vi.fn(async (o: SpawnSidecarOpts) =>
    o.autoStart ? ({ pid: 1, child: {}, kill: async () => {} } as never) : null,
  );
  const sup: SidecarSupervisor = supervisorModule.createSidecarSupervisor({
    buildOpts: async () => ({
      autoStart: settings.getResolvedAutoStartSidecar(),
      modelKey: 'kokoro-v1' as never,
      repoRoot: '/repo',
    }),
    spawnFn,
    log: () => {},
    warn: () => {},
  });
  if (parked) sup.park(parked);
  await sup.start();
  supervisorModule.registerActiveSupervisor(sup);
  spawnFn.mockClear();
  return { sup, spawnFn };
}

/** A runtime install whose bootstrap process never exits. */
function runningInstall() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  const bootstrap = new bootstrapModule.VenvBootstrap({
    repoRoot: '/repo',
    detectVenvFn: () => 'absent',
    findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
    spawnFn: () => child as never,
  });
  bootstrapModule.registerVenvBootstrap(bootstrap);
  bootstrap.start();
  expect(bootstrap.getRunningJob()).not.toBeNull();
}

describe('PUT /api/user/settings — turning auto-start off (#433)', () => {
  it('releases a parked engine so the queue runs, and starts no engine', async () => {
    const { sup, spawnFn } = await engine({ parked: REASON });
    expect(sup.recycling()).toBe(true);

    const res = await put({ autoStartSidecar: false });

    expect(res.status).toBe(200);
    expect(sup.parked()).toBeNull();
    expect(sup.recycling()).toBe(false);
    expect(sup.current()).toBeNull();
    expect(spawnFn.mock.calls.every(([o]) => !o.autoStart)).toBe(true);
  });

  it('changes nothing while a runtime job is running', async () => {
    const { sup, spawnFn } = await engine({ parked: REASON });
    runningInstall();

    expect((await put({ autoStartSidecar: false })).status).toBe(200);

    expect(sup.parked()).toBe(REASON);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('changes nothing while boot is still updating the runtime', async () => {
    const { sup } = await engine({ parked: bootstrapModule.PARKED_RUNTIME_UPDATING });

    expect((await put({ autoStartSidecar: false })).status).toBe(200);

    expect(sup.parked()).toBe(bootstrapModule.PARKED_RUNTIME_UPDATING);
  });

  it('still saves when the release fails, and logs it', async () => {
    const { sup } = await engine({ parked: REASON });
    vi.spyOn(sup, 'unparkAndStart').mockRejectedValue(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await put({ autoStartSidecar: false });

    expect(res.status).toBe(200);
    expect(res.body.autoStartSidecar).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('auto-start'), expect.any(Error));
  });
});

describe('PUT /api/user/settings — turning auto-start on (#433)', () => {
  it.each(['absent', 'unfinished'] as const)('parks on a %s runtime', async (state) => {
    const { sup } = await engine({ autoStart: false });
    runtime.state = state;

    expect((await put({ autoStartSidecar: true })).status).toBe(200);

    expect(sup.parked()).toBe(REASON);
    expect(sup.recycling()).toBe(true);
  });

  it('parks when the runtime needs a Python rebuild', async () => {
    const { sup } = await engine({ autoStart: false });
    runtime.state = 'complete';
    runtime.pythonRebuild = true;

    await put({ autoStartSidecar: true });

    expect(sup.parked()).toBe(REASON);
  });

  it('keeps the reason of an engine that is already parked', async () => {
    const { sup } = await engine({ autoStart: false, parked: bootstrapModule.PARKED_RUNTIME_UPDATING });

    await put({ autoStartSidecar: true });

    expect(sup.parked()).toBe(bootstrapModule.PARKED_RUNTIME_UPDATING);
  });

  it('leaves a complete runtime as it is: nothing parked, nothing started', async () => {
    const { sup, spawnFn } = await engine({ autoStart: false });
    runtime.state = 'complete';

    await put({ autoStartSidecar: true });

    expect(sup.parked()).toBeNull();
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

describe('PUT /api/user/settings — saves that do not change auto-start (#433)', () => {
  it.each([
    { autoStart: true, parked: REASON },
    { autoStart: false, parked: REASON },
    { autoStart: true, parked: null },
  ])('leaves the engine alone ($autoStart, $parked)', async ({ autoStart, parked }) => {
    const { sup, spawnFn } = await engine({ autoStart, parked });
    const park = vi.spyOn(sup, 'park');
    const unpark = vi.spyOn(sup, 'unparkAndStart');

    expect((await put({ displayName: 'Someone', autoStartSidecar: autoStart })).status).toBe(200);

    expect(park).not.toHaveBeenCalled();
    expect(unpark).not.toHaveBeenCalled();
    expect(sup.parked()).toBe(parked);
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
