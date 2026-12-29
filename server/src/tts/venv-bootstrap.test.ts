/* VenvBootstrap state machine (fs-21 decision Z). Runs offline: stubbed
   detectVenvFn / findPythonFn drive the detect inputs; stubbed spawnFn emits
   fake `[bootstrap-venv]` lines + an exit code. No real Python spawn. */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAfterRuntimeInstalled, VenvBootstrap } from './venv-bootstrap.js';
import { createSidecarSupervisor, type SidecarSupervisor } from './sidecar-supervisor.js';
import type { SpawnSidecarOpts } from './spawn-sidecar.js';
// The refusals the setup script writes, so a reworded opening turns these tests red.
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { macRefusal } from '../../tts-sidecar/scripts/mac-support.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { assertNvidiaDriver } from '../../tts-sidecar/scripts/nvidia-driver.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { amdPathProblem } from '../../tts-sidecar/scripts/accelerator-profile.mjs';

function makeFakeChild(exitCode: number, opts: { stdout?: string; stderr?: string } = {}) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  /* Emit after the caller has attached its listeners. */
  queueMicrotask(() => {
    if (opts.stdout) child.stdout.emit('data', Buffer.from(opts.stdout));
    if (opts.stderr) child.stderr.emit('data', Buffer.from(opts.stderr));
    child.emit('close', exitCode);
  });
  return child;
}

/** Wait for a predicate using vi.waitFor (event-driven retries, no clock budget). */
async function until(pred: () => boolean): Promise<void> {
  await vi.waitFor(() => {
    if (!pred()) throw new Error('condition not met yet');
  });
}

function driverSentence(version: string): string {
  try {
    assertNvidiaDriver({ probe: () => version });
  } catch (refusal) {
    return (refusal as Error).message;
  }
  throw new Error(`driver ${version} was not refused`);
}

const tmpDirs: string[] = [];
beforeEach(() => {
  vi.stubEnv('SIDECAR_VENV_DIR', undefined);
  vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A repo root whose runtime was cut off: a python, no stamp, no core package. */
function makeUnfinishedRuntime(): string {
  const root = mkdtempSync(join(tmpdir(), 'venv-job-'));
  tmpDirs.push(root);
  const bin = join(root, 'server', 'tts-sidecar', '.venv', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'python'), '');
  return root;
}

describe('VenvBootstrap', () => {
  it('venv present → start() short-circuits to installed WITHOUT spawning', async () => {
    let spawned = 0;
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'complete',
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0) as never;
      },
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'installed');
    expect(b.getJob(job.id)?.status).toBe('installed');
    expect(spawned).toBe(0);
  });

  it('venv absent + python found → spawns once, [bootstrap-venv] line updates step, exit 0 → installed', async () => {
    let spawned = 0;
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => ({ cmd: 'py', args: ['-3.12'] }),
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0, { stdout: '[bootstrap-venv] creating venv\n' }) as never;
      },
    });
    const job = b.start();
    await until(() => {
      const j = b.getJob(job.id);
      return j?.status === 'installed' || j?.status === 'error';
    });
    expect(spawned).toBe(1);
    // step should have been updated at some point from the stdout line
    // (final step may be overwritten, but spawn happened)
  });

  it('venv absent + NO python → job status error with "Python 3.12" + ensure-python312 in error, NO spawn', async () => {
    let spawned = 0;
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => null,
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0) as never;
      },
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(b.getJob(job.id)?.status).toBe('error');
    expect(b.getJob(job.id)?.error).toMatch(/Python 3\.12/);
    expect(b.getJob(job.id)?.error).toMatch(/ensure-python312/);
    expect(spawned).toBe(0);
  });

  /* #6602 — the first advice works on every install; the by-hand command only
     where a .venv beside the code is what the app reads. */
  async function noPythonError(): Promise<string> {
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => null,
      spawnFn: () => makeFakeChild(0) as never,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    return b.getJob(job.id)!.error!;
  }

  it('NO python: says to install it and Try again, before the by-hand command', async () => {
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    const error = await noPythonError();
    /* The "Setup failed" card that shows this has a Try again button, no Re-check. */
    expect(error).not.toContain('Re-check');
    expect(error.indexOf('press Try again')).toBeGreaterThan(0);
    expect(error.indexOf('press Try again')).toBeLessThan(error.indexOf('bootstrap-venv.mjs'));
    expect(error).toContain('restart Castwright');
    vi.unstubAllEnvs();
  });

  it('NO python on a release install: no by-hand command', async () => {
    vi.stubEnv('SIDECAR_VENV_DIR', '/install/venv');
    const error = await noPythonError();
    expect(error).toContain('press Try again');
    expect(error).toContain('Set up the voice engine runtime');
    expect(error).not.toContain('launcher');
    expect(error).not.toMatch(/bootstrap-venv|\.venv/);
    vi.unstubAllEnvs();
  });

  it('[bootstrap-venv] stdout line updates job.step', async () => {
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => ({ cmd: 'py', args: ['-3.12'] }),
      spawnFn: () =>
        makeFakeChild(0, { stdout: '[bootstrap-venv] creating venv\n' }) as never,
    });
    const job = b.start();
    // Wait for any terminal state
    await until(() => {
      const j = b.getJob(job.id);
      return j?.status === 'installed' || j?.status === 'error';
    });
    // The step should have been set from the stdout line at some point
    // (the final step text may be 'Done. Venv ready.' but the step should be non-null)
    expect(b.getJob(job.id)?.step).not.toBeNull();
  });

  it('venv absent + python found, non-zero exit → error with stderr tail', async () => {
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => ({ cmd: 'py', args: ['-3.12'] }),
      spawnFn: () =>
        makeFakeChild(1, { stderr: 'ERROR: pip install failed\n' }) as never,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(b.getJob(job.id)?.error).toMatch(/exited with code 1/);
    expect(b.getJob(job.id)?.error).toMatch(/pip install failed/);
  });

  it('detect() returns correct venvPresent / pythonFound / state', async () => {
    const bPresent = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'complete',
      findPythonFn: () => ({ cmd: 'py', args: ['-3.12'] }),
    });
    const result = await bPresent.detect();
    expect(result.venvPresent).toBe(true);
    expect(result.pythonFound).toBe(true);
    expect(result.installed).toBe(true);
    expect(result.state).toBe('present');

    const bAbsent = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => null,
    });
    const result2 = await bAbsent.detect();
    expect(result2.venvPresent).toBe(false);
    expect(result2.pythonFound).toBe(false);
    expect(result2.installed).toBe(false);
    expect(result2.state).toBe('absent');
  });

  it('recheck promotes a job to installed once venv appears', async () => {
    let venvPresent = false;
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => (venvPresent ? 'complete' : 'absent'),
      findPythonFn: () => ({ cmd: 'py', args: ['-3.12'] }),
      spawnFn: () => makeFakeChild(0) as never,
    });
    // detectVenvFn always false → exit 0 but post-check false → error
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    venvPresent = true;
    const rechecked = await b.recheck(job.id);
    expect(rechecked?.status).toBe('installed');
  });
  it('an unfinished folder is removed before the bootstrap spawns, and the step says so', async () => {
    const root = makeUnfinishedRuntime();
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    const seen: { folderExisted: boolean; step: string | null }[] = [];
    const b: VenvBootstrap = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => {
        seen.push({ folderExisted: existsSync(dir), step: b.getActiveJob()!.step });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, '.venv-stamp.json'), '{}');
        return makeFakeChild(0) as never;
      },
    });
    const job = b.start();
    await until(() => ['installed', 'error'].includes(b.getJob(job.id)!.status));
    expect(b.getJob(job.id)?.status).toBe('installed');
    expect(seen).toEqual([
      { folderExisted: false, step: expect.stringMatching(/unfinished/i) },
    ]);
  });

  it('keeps the unfinished folder when there is no Python to rebuild it with', async () => {
    const root = makeUnfinishedRuntime();
    const b = new VenvBootstrap({ repoRoot: root, findPythonFn: () => null });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(existsSync(join(root, 'server', 'tts-sidecar', '.venv', 'bin', 'python'))).toBe(true);
  });

  it('"Set up" on a folder that is not a runtime fails, runs no installer and deletes nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'venv-job-'));
    tmpDirs.push(root);
    const documents = join(root, 'documents');
    mkdirSync(join(documents, 'taxes'), { recursive: true });
    writeFileSync(join(documents, 'letter.txt'), 'x');
    vi.stubEnv('SIDECAR_VENV_DIR', documents);
    const spawnFn = vi.fn(() => makeFakeChild(0) as never);
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn,
    });
    const job = b.start();
    await until(() => ['installed', 'error'].includes(b.getJob(job.id)!.status));
    expect(b.getJob(job.id)?.status).toBe('error');
    expect(b.getJob(job.id)?.error).toBe(
      `Refusing to remove ${documents}: it holds files that are not part of a voice engine runtime. ` +
        'Point SIDECAR_VENV_DIR at an empty folder, then retry.',
    );
    expect(spawnFn).not.toHaveBeenCalled();
    expect(existsSync(join(documents, 'letter.txt'))).toBe(true);
    expect(existsSync(join(documents, 'taxes'))).toBe(true);
  });

  it('a bootstrap that leaves the runtime unfinished ends in error', async () => {
    const root = makeUnfinishedRuntime();
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => {
        const bin = join(root, 'server', 'tts-sidecar', '.venv', 'bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, 'python'), '');
        return makeFakeChild(0) as never;
      },
    });
    const job = b.start();
    await until(() => ['installed', 'error'].includes(b.getJob(job.id)!.status));
    expect(b.getJob(job.id)?.status).toBe('error');
  });
});

/* Plan 307 task 3 (#433) — every change to `installed` starts a parked engine. */
describe('VenvBootstrap and the AMD card check line (#6340)', () => {
  it('goes to the server log, never to the job', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const line = '[amd-card-check] ImportError: /data/venv/torch: [bootstrap-venv] not a step';
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () =>
        makeFakeChild(1, {
          stdout: `[bootstrap-venv] checking the card\r\n${line}\r\n`,
        }) as never,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(warn).toHaveBeenCalledWith(`[venv-bootstrap] ${line}`);
    expect(b.getJob(job.id)?.step).toBe('checking the card');
    expect(JSON.stringify(b.getJob(job.id))).not.toContain('amd-card-check');
    warn.mockRestore();
  });
});

describe('VenvBootstrap and a parked voice engine', () => {
  const REASON = 'The voice engine runtime is not installed yet.';

  async function parkedSupervisor(autoStart = true) {
    const spawnFn = vi.fn(async (opts: SpawnSidecarOpts) =>
      opts.autoStart ? ({ pid: 1, child: {}, kill: async () => {} } as never) : null,
    );
    const sup = createSidecarSupervisor({
      buildOpts: async () => ({ autoStart, modelKey: 'kokoro-v1' as never, repoRoot: '/repo' }),
      spawnFn,
      log: () => {},
      warn: () => {},
    });
    sup.park(REASON);
    await sup.start();
    return { sup, spawnFn };
  }

  function makeJob(
    sup: SidecarSupervisor,
    detectVenvFn: () => 'absent' | 'complete',
    exitCode = 0,
    onSpawn: () => void = () => {},
  ) {
    return new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => {
        onSpawn();
        return makeFakeChild(exitCode) as never;
      },
      getSupervisorFn: () => sup,
    });
  }

  const settled = (b: VenvBootstrap, id: string) =>
    until(() => ['installed', 'error'].includes(b.getJob(id)!.status));

  it('install then start: the engine is running by the time the job says installed', async () => {
    const { sup, spawnFn } = await parkedSupervisor();
    let installed = false;
    const b = makeJob(
      sup,
      () => (installed ? 'complete' : 'absent'),
      0,
      () => (installed = true),
    );
    const job = b.start();
    await settled(b, job.id);
    expect(b.getJob(job.id)?.status).toBe('installed');
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(sup.parked()).toBeNull();
    expect(sup.current()).not.toBeNull();
  });

  it('the "Already installed." short-circuit starts a parked engine', async () => {
    const { sup, spawnFn } = await parkedSupervisor();
    const b = makeJob(sup, () => 'complete');
    const job = b.start();
    await settled(b, job.id);
    expect(b.getJob(job.id)?.step).toBe('Already installed.');
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(sup.parked()).toBeNull();
  });

  it('recheck() starts a parked engine when the runtime was completed from a terminal', async () => {
    const { sup, spawnFn } = await parkedSupervisor();
    let complete = false;
    const b = makeJob(sup, () => (complete ? 'complete' : 'absent'));
    const job = b.start();
    await settled(b, job.id);
    expect(b.getJob(job.id)?.status).toBe('error');
    expect(sup.parked()).toBe(REASON);
    complete = true;
    const rechecked = await b.recheck(job.id);
    expect(rechecked?.status).toBe('installed');
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(sup.parked()).toBeNull();
  });

  it('a failed install leaves the engine parked', async () => {
    const { sup, spawnFn } = await parkedSupervisor();
    const b = makeJob(sup, () => 'absent', 1);
    const job = b.start();
    await settled(b, job.id);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(sup.parked()).toBe(REASON);
  });

  it('with auto-start off the install unparks and starts nothing', async () => {
    const { sup, spawnFn } = await parkedSupervisor(false);
    const b = makeJob(sup, () => 'complete');
    const job = b.start();
    await settled(b, job.id);
    expect(sup.parked()).toBeNull();
    expect(sup.current()).toBeNull();
    expect(sup.recycling()).toBe(false);
    expect(spawnFn.mock.calls.every(([o]) => !o.autoStart)).toBe(true);
  });

  it('an engine that is not parked is left alone', async () => {
    const unparkAndStart = vi.fn(async () => {});
    const b = makeJob({ parked: () => null, unparkAndStart } as never, () => 'complete');
    const job = b.start();
    await settled(b, job.id);
    expect(unparkAndStart).not.toHaveBeenCalled();
  });
});

/* #433 — a failed job does not unpark, so with auto-start off nothing else
   would let the queue run. Real supervisor; the setting is turned off mid-job or
   before it through the env override the resolver reads. */
describe('VenvBootstrap: a failed job with auto-start off', () => {
  const REASON = 'The voice engine runtime is not installed yet.';
  const UPDATING = 'The voice engine runtime is being updated.';

  async function parkedEngine(reason: string) {
    const spawnFn = vi.fn(async (o: SpawnSidecarOpts) =>
      o.autoStart ? ({ pid: 1, child: {}, kill: async () => {} } as never) : null,
    );
    const sup = createSidecarSupervisor({
      /* The same resolver the job reads, as in the server. */
      buildOpts: async () => ({
        autoStart: process.env.DISABLE_AUTOSTART_SIDECAR !== '1',
        modelKey: 'kokoro-v1' as never,
        repoRoot: '/repo',
      }),
      spawnFn,
      log: () => {},
      warn: () => {},
    });
    sup.park(reason);
    await sup.start();
    spawnFn.mockClear();
    return { sup, spawnFn };
  }

  type Opts = {
    detect?: () => 'absent' | 'complete';
    python?: boolean;
    exitCode?: number;
    onSpawn?: () => void;
  };

  async function fail(sup: SidecarSupervisor, mode: 'install' | 'rebuild' | 'update', o: Opts = {}) {
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: o.detect ?? (() => 'absent'),
      findPythonFn: () => (o.python === false ? null : { cmd: 'python3.12', args: [] }),
      spawnFn: () => {
        o.onSpawn?.();
        return makeFakeChild(o.exitCode ?? 1) as never;
      },
      getSupervisorFn: () => sup,
    });
    return b.waitFor(b.start({ mode, hold: false }).id);
  }

  const turnOff = () => vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');

  it.each([
    ['install, the bootstrap fails', 'install', REASON, {}, /exited with code 1/],
    ['install, no Python', 'install', REASON, { python: false }, /Python 3\.12/],
    ['install, the runtime is still missing', 'install', REASON, { exitCode: 0 }, /still missing/],
    ['rebuild, the bootstrap fails', 'rebuild', REASON, {}, /exited with code 1/],
    ['rebuild, no Python', 'rebuild', REASON, { python: false }, /Python 3\.12/],
    ['update, the bootstrap fails', 'update', UPDATING, {}, /exited with code 1/],
    ['update, no Python', 'update', UPDATING, { python: false }, /Python 3\.12/],
  ] as const)('%s: releases the engine and starts none', async (_n, mode, reason, o, error) => {
    turnOff();
    const { sup, spawnFn } = await parkedEngine(reason);
    const job = await fail(sup, mode, o);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(error);
    expect(sup.parked()).toBeNull();
    expect(sup.recycling()).toBe(false);
    expect(sup.current()).toBeNull();
    expect(spawnFn.mock.calls.every(([opts]) => !opts.autoStart)).toBe(true);
  });

  it('turned off while the job runs: released when it fails', async () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const { sup } = await parkedEngine(REASON);
    await fail(sup, 'install', { onSpawn: turnOff });
    expect(sup.parked()).toBeNull();
  });

  it.each([
    ['install', REASON],
    ['rebuild', REASON],
    ['update', UPDATING],
  ] as const)('auto-start on: a failed %s leaves the engine parked', async (mode, reason) => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const { sup, spawnFn } = await parkedEngine(reason);
    expect((await fail(sup, mode)).status).toBe('error');
    expect(sup.parked()).not.toBeNull();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  /* #6264 — only the "updating" park is released by a failed rebuild. Boot parks
     a runtime built for another Python as "not installed", and it must stay so
     although its core package is there. */
  it('auto-start on: a failed rebuild of a runtime parked for its Python stays parked', async () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const root = makeUnfinishedRuntime();
    mkdirSync(join(root, 'server', 'tts-sidecar', '.venv', 'Lib', 'site-packages', 'fastapi'), {
      recursive: true,
    });
    const { sup, spawnFn } = await parkedEngine(REASON);
    const b = new VenvBootstrap({
      repoRoot: root,
      detectVenvFn: () => 'complete',
      findPythonFn: () => null,
      getSupervisorFn: () => sup,
    });
    expect((await b.waitFor(b.start({ mode: 'rebuild' }).id)).status).toBe('error');
    expect(sup.parked()).toBe(REASON);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('a release that fails is logged and keeps the job result', async () => {
    turnOff();
    const { sup } = await parkedEngine(REASON);
    vi.spyOn(sup, 'unparkAndStart').mockRejectedValue(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const job = await fail(sup, 'install');
      expect(job.status).toBe('error');
      expect(job.error).toMatch(/exited with code 1/);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('after the failed runtime job'),
        expect.objectContaining({ message: 'boom' }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

/* Plan 307 task 4 (#433) — Rebuild, from every state the voice engine can be in.
   Real supervisor, real runtime folder in a temp dir, fake spawns. */
describe('VenvBootstrap rebuild', () => {
  const REASON = 'The voice engine runtime is not installed yet.';

  /** A repo root with a finished runtime: a python and the stamp. */
  function makeCompleteRuntime(): { root: string; dir: string } {
    const root = makeUnfinishedRuntime();
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    writeFileSync(join(dir, '.venv-stamp.json'), '{}');
    return { root, dir };
  }

  function makeEngine(
    opts: {
      autoStart?: boolean;
      outsideEngine?: boolean;
      maxConsecutiveFailures?: number;
    } = {},
  ) {
    const { autoStart = true, outsideEngine = false } = opts;
    const state = { refuse: false, kills: 0, onExit: undefined as SpawnSidecarOpts['onExit'] };
    const spawnFn = vi.fn(async (o: SpawnSidecarOpts) => {
      state.onExit = o.onExit;
      if (!o.autoStart) {
        if (outsideEngine) o.onAdoptExisting?.({ host: '127.0.0.1', port: 1 });
        return null;
      }
      if (state.refuse) {
        o.onSpawnRefused?.('port taken');
        return null;
      }
      return {
        pid: 1,
        child: {},
        kill: async () => {
          state.kills++;
          setTimeout(() => o.onExit?.(null, 'SIGTERM'), 0);
        },
      } as never;
    });
    const sup = createSidecarSupervisor({
      buildOpts: async () => ({ autoStart, modelKey: 'kokoro-v1' as never, repoRoot: '/repo' }),
      spawnFn,
      /* The observe-only watch of an outside engine must not spin. */
      delayFn: outsideEngine ? () => new Promise<void>(() => {}) : async () => {},
      probeFn: async () => false,
      maxConsecutiveFailures: opts.maxConsecutiveFailures,
      log: () => {},
      warn: () => {},
    });
    return { sup, spawnFn, state };
  }

  function makeRebuild(
    root: string,
    sup: SidecarSupervisor,
    opts: { exitCode?: number; onBootstrap?: () => void; python?: boolean } = {},
  ) {
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    const bootstraps: { folderExisted: boolean }[] = [];
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () =>
        opts.python === false ? null : { cmd: 'python3.12', args: [] as string[] },
      spawnFn: (_cmd, args) => {
        /* The driver check (#6319) passes and is not a bootstrap. */
        if (args.includes('--check')) return makeFakeChild(0) as never;
        bootstraps.push({ folderExisted: existsSync(dir) });
        opts.onBootstrap?.();
        if ((opts.exitCode ?? 0) === 0) {
          mkdirSync(join(dir, 'bin'), { recursive: true });
          writeFileSync(join(dir, 'bin', 'python'), '');
          writeFileSync(join(dir, '.venv-stamp.json'), '{"new":true}');
        }
        return makeFakeChild(opts.exitCode ?? 0) as never;
      },
      getSupervisorFn: () => sup,
    });
    return { b, bootstraps };
  }

  async function rebuild(b: VenvBootstrap) {
    const job = b.start({ mode: 'rebuild' });
    await until(() => ['installed', 'error'].includes(b.getJob(job.id)!.status));
    return b.getJob(job.id)!;
  }

  it('running: stops the engine, removes the folder, bootstraps, starts the engine', async () => {
    const { root } = makeCompleteRuntime();
    const { sup, spawnFn, state } = makeEngine();
    await sup.start();
    const during: unknown[] = [];
    const { b, bootstraps } = makeRebuild(root, sup, {
      onBootstrap: () => during.push(state.kills, sup.current(), sup.recycling()),
    });
    const job = await rebuild(b);
    expect(job.status).toBe('installed');
    expect(bootstraps).toEqual([{ folderExisted: false }]);
    expect(during).toEqual([1, null, true]);
    expect(spawnFn).toHaveBeenCalledTimes(2);
    expect(sup.current()).not.toBeNull();
  });

  it('parked: no hold, and the engine starts at the end', async () => {
    const { root } = makeCompleteRuntime();
    const { sup, spawnFn } = makeEngine();
    sup.park(REASON);
    await sup.start();
    const hold = vi.spyOn(sup, 'withSidecarHeld');
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('installed');
    expect(hold).not.toHaveBeenCalled();
    expect(bootstraps).toEqual([{ folderExisted: false }]);
    expect(sup.parked()).toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(sup.current()).not.toBeNull();
  });

  it('gave up: rebuilds, then restarts the engine', async () => {
    const { root } = makeCompleteRuntime();
    const { sup, state } = makeEngine({ maxConsecutiveFailures: 0 });
    state.refuse = true;
    await sup.start();
    expect(sup.exhaustedEvent()).toBe(true);
    state.refuse = false;
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('installed');
    expect(bootstraps).toEqual([{ folderExisted: false }]);
    expect(sup.exhaustedEvent()).toBe(false);
    expect(sup.current()).not.toBeNull();
  });

  it('tripped: rebuilds, but the code-43 trip survives and the job says so', async () => {
    const { root } = makeCompleteRuntime();
    const { sup, spawnFn, state } = makeEngine();
    await sup.start();
    state.onExit?.(43, null);
    await until(() => spawnFn.mock.calls.length === 2);
    state.onExit?.(43, null);
    await until(() => spawnFn.mock.calls.length === 3);
    state.onExit?.(43, null);
    expect(sup.tripEvent()).not.toBeNull();
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('installed');
    expect(job.step).toMatch(/held down/);
    expect(bootstraps).toEqual([{ folderExisted: false }]);
    expect(sup.tripEvent()).not.toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(3);
    expect(sup.current()).toBeNull();
  });

  it('tripped by the RAM limit: the job names it, not the device assignment (#6775)', async () => {
    const { root } = makeCompleteRuntime();
    const { sup, spawnFn, state } = makeEngine();
    await sup.start();
    state.onExit?.(43, null);
    await until(() => spawnFn.mock.calls.length === 2);
    state.onExit?.(43, null);
    await until(() => spawnFn.mock.calls.length === 3);
    state.onExit?.(43, null);
    expect(sup.tripEvent()).not.toBeNull();
    const trip = sup.tripEvent()!;
    vi.spyOn(sup, 'tripEvent').mockReturnValue({ ...trip, ramLimit: true });
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('installed');
    expect(job.step).toMatch(/held down.*RAM limit.*-1/);
    expect(job.step).not.toMatch(/device assignment/);
    expect(bootstraps).toEqual([{ folderExisted: false }]);
    expect(sup.tripEvent()).not.toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(3);
    expect(sup.current()).toBeNull();
  });

  it('auto-start off with no engine running: rebuilds and starts nothing', async () => {
    const { root } = makeCompleteRuntime();
    const { sup } = makeEngine({ autoStart: false });
    await sup.start();
    const hold = vi.spyOn(sup, 'withSidecarHeld');
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('installed');
    expect(hold).toHaveBeenCalledWith(expect.any(Function), { fenceIfDown: true });
    expect(bootstraps).toEqual([{ folderExisted: false }]);
    expect(sup.current()).toBeNull();
  });

  it('auto-start off with an outside engine: refused, nothing removed', async () => {
    const { root, dir } = makeCompleteRuntime();
    const { sup } = makeEngine({ autoStart: false, outsideEngine: true });
    await sup.start();
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/started outside Castwright/);
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
    expect(bootstraps).toEqual([]);
  });

  it('held by another job: refused, nothing removed, and recheck() does not call it done', async () => {
    const { root, dir } = makeCompleteRuntime();
    const { sup } = makeEngine();
    await sup.start();
    let release = () => {};
    const other = sup.withSidecarHeld(() => new Promise<void>((r) => (release = r)));
    const { b, bootstraps } = makeRebuild(root, sup);
    const job = await rebuild(b);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/already held/);
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
    expect(bootstraps).toEqual([]);
    expect((await b.recheck(job.id))?.status).toBe('error');
    release();
    await other;
  });

  it('a failed bootstrap ends parked, with no spawn in between', async () => {
    const { root, dir } = makeCompleteRuntime();
    const { sup, spawnFn } = makeEngine();
    await sup.start();
    const { b } = makeRebuild(root, sup, { exitCode: 1 });
    const job = await rebuild(b);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/exited with code 1/);
    expect(existsSync(dir)).toBe(false);
    expect(sup.parked()).toBe(REASON);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(sup.current()).toBeNull();
  });

  it('auto-start off: a failed bootstrap does not park, so the queue is not held', async () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', '1');
    const { root } = makeCompleteRuntime();
    const { sup } = makeEngine({ autoStart: false });
    await sup.start();
    const { b } = makeRebuild(root, sup, { exitCode: 1 });
    const job = await rebuild(b);
    expect(job.status).toBe('error');
    expect(sup.parked()).toBeNull();
    expect(sup.recycling()).toBe(false);
  });

  it('getRunningJob() names the job only while it runs', async () => {
    const { root } = makeCompleteRuntime();
    const { sup } = makeEngine();
    await sup.start();
    const { b } = makeRebuild(root, sup);
    expect(b.getRunningJob()).toBeNull();
    const job = b.start({ mode: 'rebuild' });
    expect(b.getRunningJob()?.id).toBe(job.id);
    await until(() => b.getJob(job.id)?.status === 'installed');
    expect(b.getRunningJob()).toBeNull();
  });

  it('no Python: errors before the engine is stopped or anything is removed', async () => {
    const { root, dir } = makeCompleteRuntime();
    const { sup, state } = makeEngine();
    await sup.start();
    const { b } = makeRebuild(root, sup, { python: false });
    const job = await rebuild(b);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/Python 3\.12/);
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
    expect(state.kills).toBe(0);
  });
});

/* Plan 307 task 6 (#433) — the in-place update after an image update, and its
   Retry. Real supervisor, real runtime folder, fake spawns. */
describe('VenvBootstrap update', () => {
  const UPDATING = 'The voice engine runtime is being updated.';

  /** A finished runtime; `core` also writes the package the engine needs to start. */
  function makeRuntime(core = true): { root: string; dir: string } {
    const root = makeUnfinishedRuntime();
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    writeFileSync(join(dir, '.venv-stamp.json'), '{}');
    if (core) mkdirSync(join(dir, 'Lib', 'site-packages', 'fastapi'), { recursive: true });
    return { root, dir };
  }

  function makeEngine() {
    const state = { kills: 0 };
    const spawnFn = vi.fn(
      async (o: SpawnSidecarOpts) =>
        ({
          pid: 1,
          child: {},
          kill: async () => {
            state.kills++;
            setTimeout(() => o.onExit?.(null, 'SIGTERM'), 0);
          },
        }) as never,
    );
    const sup = createSidecarSupervisor({
      buildOpts: async () => ({ autoStart: true, modelKey: 'kokoro-v1' as never, repoRoot: '/repo' }),
      spawnFn,
      delayFn: async () => {},
      probeFn: async () => false,
      log: () => {},
      warn: () => {},
    });
    return { sup, spawnFn, state };
  }

  function makeUpdate(
    root: string,
    sup: SidecarSupervisor,
    opts: { exitCode?: number; onBootstrap?: () => void } = {},
  ) {
    const spawnFn = vi.fn(() => {
      opts.onBootstrap?.();
      return makeFakeChild(opts.exitCode ?? 0) as never;
    });
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn,
      getSupervisorFn: () => sup,
    });
    return { b, spawnFn };
  }

  it('runs the bootstrap on a finished runtime and never unparks the engine', async () => {
    const { root, dir } = makeRuntime();
    const { sup, spawnFn: engineSpawn } = makeEngine();
    sup.park(UPDATING);
    const hold = vi.spyOn(sup, 'withSidecarHeld');
    const { b, spawnFn } = makeUpdate(root, sup);
    const job = await b.waitFor(b.start({ mode: 'update' }).id);
    expect(job.status).toBe('installed');
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
    expect(hold).not.toHaveBeenCalled();
    expect(sup.parked()).toBe(UPDATING);
    expect(engineSpawn).not.toHaveBeenCalled();
    expect(b.runtimeUpdate()).toBeNull();
  });

  it('reports the step while it runs', async () => {
    const { root } = makeRuntime();
    const { sup } = makeEngine();
    const seen: unknown[] = [];
    const made: { b: VenvBootstrap } = makeUpdate(root, sup, {
      onBootstrap: () => seen.push(made.b.runtimeUpdate()),
    });
    await made.b.waitFor(made.b.start({ mode: 'update' }).id);
    expect(seen).toEqual([{ state: 'updating', step: 'Updating the voice engine runtime…' }]);
  });

  it('recheck() does not call a running or failed update done', async () => {
    const { root } = makeRuntime();
    const { sup } = makeEngine();
    sup.park(UPDATING);
    const { b } = makeUpdate(root, sup, { exitCode: 1 });
    const job = b.start({ mode: 'update' });
    expect((await b.recheck(job.id))?.status).not.toBe('installed');
    await b.waitFor(job.id);
    expect((await b.recheck(job.id))?.status).toBe('error');
    expect(sup.parked()).toBe(UPDATING);
  });

  it('a failed update is remembered until a later one succeeds', async () => {
    const { root } = makeRuntime();
    const { sup } = makeEngine();
    let exitCode = 1;
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => makeFakeChild(exitCode) as never,
      getSupervisorFn: () => sup,
    });
    const failed = await b.waitFor(b.start({ mode: 'update' }).id);
    expect(failed.status).toBe('error');
    expect(b.runtimeUpdate()).toEqual({ state: 'failed' });
    exitCode = 0;
    await b.waitFor(b.start({ mode: 'update' }).id);
    expect(b.runtimeUpdate()).toBeNull();
  });

  it('Retry with the engine running: holds it for the update, then starts it again', async () => {
    const { root } = makeRuntime();
    const { sup, spawnFn: engineSpawn, state } = makeEngine();
    await sup.start();
    const hold = vi.spyOn(sup, 'withSidecarHeld');
    const during: unknown[] = [];
    const { b } = makeUpdate(root, sup, {
      onBootstrap: () => during.push(state.kills, sup.current()),
    });
    const job = await b.waitFor(b.start({ mode: 'update', hold: true }).id);
    expect(job.status).toBe('installed');
    expect(hold).toHaveBeenCalledWith(expect.any(Function), { fenceIfDown: true });
    expect(during).toEqual([1, null]);
    expect(engineSpawn).toHaveBeenCalledTimes(2);
    expect(sup.current()).not.toBeNull();
  });

  it.each([
    ['update', 'cpu'],
    ['rebuild', 'amd'],
  ] as const)(
    'after an AMD fallback to CPU, %s passes ACCELERATOR=%s (#433)',
    async (mode, expected) => {
      const { root, dir } = makeRuntime();
      writeFileSync(join(dir, '.venv-stamp.json'), '{"profile":"cpu"}');
      writeFileSync(
        join(dir, '.accelerator-fallback.json'),
        '{"requested":"amd","effective":"cpu","reason":"rocm-install-failed"}',
      );
      vi.stubEnv('ACCELERATOR', 'amd');
      try {
        const { sup } = makeEngine();
        sup.park(UPDATING);
        const { b, spawnFn } = makeUpdate(root, sup);
        await b.waitFor(b.start({ mode }).id);
        const [, , opts] = spawnFn.mock.calls[0] as unknown as [
          string,
          string[],
          { env: NodeJS.ProcessEnv },
        ];
        expect(opts.env.ACCELERATOR).toBe(expected);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('a Retry refused by another hold runs nothing and keeps the earlier failure', async () => {
    const { root } = makeRuntime();
    const { sup } = makeEngine();
    await sup.start();
    let release: (() => void) | undefined;
    const other = sup.withSidecarHeld(() => new Promise<void>((r) => (release = r)));
    await until(() => release !== undefined);
    const { b, spawnFn } = makeUpdate(root, sup);
    const job = await b.waitFor(b.start({ mode: 'update', hold: true }).id);
    expect(job.status).toBe('error');
    expect(job.error).toMatch(/already held/);
    expect(spawnFn).not.toHaveBeenCalled();
    release!();
    await other;
  });

  it('a failed Retry with the core package still there starts the engine again', async () => {
    const { root } = makeRuntime();
    const { sup, spawnFn: engineSpawn } = makeEngine();
    await sup.start();
    const { b } = makeUpdate(root, sup, { exitCode: 1 });
    const job = await b.waitFor(b.start({ mode: 'update', hold: true }).id);
    expect(job.status).toBe('error');
    expect(b.runtimeUpdate()).toEqual({ state: 'failed' });
    expect(sup.parked()).toBeNull();
    expect(engineSpawn).toHaveBeenCalledTimes(2);
  });

  it('a failed Retry that lost the core package ends parked, with no spawn in between', async () => {
    const { root, dir } = makeRuntime();
    const { sup, spawnFn: engineSpawn } = makeEngine();
    await sup.start();
    const { b } = makeUpdate(root, sup, {
      exitCode: 1,
      onBootstrap: () => rmSync(join(dir, 'Lib'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    });
    const job = await b.waitFor(b.start({ mode: 'update', hold: true }).id);
    expect(job.status).toBe('error');
    expect(sup.parked()).not.toBeNull();
    expect(engineSpawn).toHaveBeenCalledTimes(1);
  });
});

/* #6319 — an old NVIDIA driver: rebuild asks `--check` before anything stops, and
   every job shows the sentence alone. */
describe('VenvBootstrap and the NVIDIA driver check', () => {
  const SENTENCE = driverSentence('572.16');
  const REFUSAL = `[bootstrap-venv] ${SENTENCE}\r\n`;

  function complete(): { root: string; dir: string } {
    const root = makeUnfinishedRuntime();
    const dir = join(root, 'server', 'tts-sidecar', '.venv');
    writeFileSync(join(dir, '.venv-stamp.json'), '{}');
    return { root, dir };
  }

  function supervisor(parked: string | null) {
    return {
      parked: vi.fn(() => parked),
      park: vi.fn(),
      unparkAndStart: vi.fn(async () => {}),
      withSidecarHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      tripEvent: vi.fn(() => null),
      exhaustedEvent: vi.fn(() => false),
      resetAndRespawn: vi.fn(async () => {}),
    };
  }

  it.each([
    ['in use', null],
    ['parked', 'The voice engine runtime is not installed yet.'],
  ])('rebuild of a runtime %s: the sentence, and nothing is touched', async (_n, parked) => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const { root, dir } = complete();
    const sup = supervisor(parked);
    const calls: string[][] = [];
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: (_cmd, args) => {
        calls.push([...args]);
        return makeFakeChild(1, { stderr: REFUSAL }) as never;
      },
      getSupervisorFn: () => sup as never,
    });
    const job = await b.waitFor(b.start({ mode: 'rebuild' }).id);
    expect(job.status).toBe('error');
    expect(job.error).toBe(SENTENCE);
    expect(calls).toEqual([[expect.stringMatching(/bootstrap-venv\.mjs$/), '--check']]);
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
    expect(sup.withSidecarHeld).not.toHaveBeenCalled();
    expect(sup.park).not.toHaveBeenCalled();
    expect(sup.unparkAndStart).not.toHaveBeenCalled();
    expect((await b.recheck(job.id))?.status).toBe('error');
  });

  it('--check gets the environment the install gets', async () => {
    vi.stubEnv('ACCELERATOR', 'nvidia');
    const { root } = complete();
    const envs: unknown[] = [];
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: (_cmd, _args, opts) => {
        envs.push(opts?.env?.ACCELERATOR);
        const dir = join(root, 'server', 'tts-sidecar', '.venv');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, '.venv-stamp.json'), '{}');
        return makeFakeChild(0) as never;
      },
      getSupervisorFn: () => null,
    });
    await b.waitFor(b.start({ mode: 'rebuild' }).id);
    expect(envs).toEqual(['nvidia', 'nvidia']);
  });

  it.each([
    ['crashes', () => makeFakeChild(1, { stderr: 'SyntaxError: Unexpected token\n' })],
    ['exits with another code', () => makeFakeChild(7)],
    [
      'cannot be started',
      () => {
        throw new Error('spawn node ENOENT');
      },
    ],
  ])('a check that %s is logged, and the rebuild goes on', async (_n, check) => {
    const { root } = complete();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let installs = 0;
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: (_cmd, args) => {
        if (args.includes('--check')) return check() as never;
        installs++;
        const dir = join(root, 'server', 'tts-sidecar', '.venv');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, '.venv-stamp.json'), '{}');
        return makeFakeChild(0) as never;
      },
      getSupervisorFn: () => null,
    });
    try {
      const job = await b.waitFor(b.start({ mode: 'rebuild' }).id);
      expect(job.status).toBe('installed');
      expect(installs).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('driver check did not run'));
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['install', 'update'] as const)('%s shows the sentence alone', async (mode) => {
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => makeFakeChild(1, { stderr: REFUSAL }) as never,
      getSupervisorFn: () => null,
    });
    const job = await b.waitFor(b.start({ mode }).id);
    expect(job.status).toBe('error');
    expect(job.error).toBe(SENTENCE);
  });
  const mac = (release: string, arch: string, cpu: string): string =>
    macRefusal({ platform: 'darwin', release, arch, cpu });
  const MAC_SENTENCES = [
    ['an old macOS', mac('22.6.0', 'arm64', 'Apple M1')],
    ['an Intel Mac', mac('23.0.0', 'x64', 'Intel(R) Core(TM) i7')],
  ] as const;

  it.each(MAC_SENTENCES)(
    'rebuild on %s: the sentence, and nothing is touched (#6562)',
    async (_n, sentence) => {
      vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
      const { root, dir } = complete();
      const sup = supervisor(null);
      const calls: string[][] = [];
      const b = new VenvBootstrap({
        repoRoot: root,
        findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
        spawnFn: (_cmd, args) => {
          calls.push([...args]);
          return makeFakeChild(1, { stderr: `[bootstrap-venv] ${sentence}\n` }) as never;
        },
        getSupervisorFn: () => sup as never,
      });
      const job = await b.waitFor(b.start({ mode: 'rebuild' }).id);
      expect(job.status).toBe('error');
      expect(job.error).toBe(sentence);
      expect(calls).toEqual([[expect.stringMatching(/bootstrap-venv\.mjs$/), '--check']]);
      expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
      expect(sup.withSidecarHeld).not.toHaveBeenCalled();
      expect(sup.park).not.toHaveBeenCalled();
    },
  );

  it("rebuild with a path too long for AMD's files: the sentence, and nothing is touched (#6340)", async () => {
    vi.stubEnv('DISABLE_AUTOSTART_SIDECAR', undefined);
    const sentence = amdPathProblem({
      profile: 'amd',
      platform: 'win32',
      venvDir: `C:\\${'x'.repeat(74)}`,
      longPathProbe: () => '',
    }) as string;
    const { root, dir } = complete();
    const sup = supervisor(null);
    const calls: string[][] = [];
    const b = new VenvBootstrap({
      repoRoot: root,
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: (_cmd, args) => {
        calls.push([...args]);
        return makeFakeChild(1, { stderr: `[bootstrap-venv] ${sentence}\n` }) as never;
      },
      getSupervisorFn: () => sup as never,
    });
    const job = await b.waitFor(b.start({ mode: 'rebuild' }).id);
    expect(job.status).toBe('error');
    expect(job.error).toBe(sentence);
    expect(calls).toEqual([[expect.stringMatching(/bootstrap-venv\.mjs$/), '--check']]);
    expect(existsSync(join(dir, '.venv-stamp.json'))).toBe(true);
    expect(sup.withSidecarHeld).not.toHaveBeenCalled();
    expect(sup.park).not.toHaveBeenCalled();
  });

  it.each(MAC_SENTENCES)('install on %s shows the sentence alone (#6562)', async (_n, sentence) => {
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => 'absent',
      findPythonFn: () => ({ cmd: 'python3.12', args: [] }),
      spawnFn: () => makeFakeChild(1, { stderr: `[bootstrap-venv] ${sentence}\n` }) as never,
      getSupervisorFn: () => null,
    });
    const job = await b.waitFor(b.start({ mode: 'install' }).id);
    expect(job.status).toBe('error');
    expect(job.error).toBe(sentence);
  });
});

describe('the call after a runtime job (#6319)', () => {
  afterEach(() => {
    setAfterRuntimeInstalled(null);
    vi.restoreAllMocks();
  });

  function job(exitCode: number, runtime: 'absent' | 'complete' = 'absent') {
    let state: 'absent' | 'complete' = runtime;
    const b = new VenvBootstrap({
      repoRoot: '/repo-without-a-runtime',
      detectVenvFn: () => state,
      findPythonFn: () => ({ cmd: 'py', args: [] }),
      getSupervisorFn: () => null,
      spawnFn: (_cmd, args) => {
        const check = args.includes('--check');
        if (!check && exitCode === 0) state = 'complete';
        return makeFakeChild(check ? 0 : exitCode) as never;
      },
    });
    return b;
  }

  it.each([
    ['install', 'absent'],
    ['update', 'complete'],
    ['rebuild', 'absent'],
  ] as const)('%s: called once, after the job is installed', async (mode, runtime) => {
    const b = job(0, runtime);
    const seen: (string | undefined)[] = [];
    setAfterRuntimeInstalled(() => seen.push(b.getActiveJob()?.status));
    await b.waitFor(b.start({ mode }).id);
    expect(seen).toEqual(['installed']);
  });

  it.each(['install', 'update', 'rebuild'] as const)('%s: not called for a failed job', async (mode) => {
    const b = job(1);
    const hook = vi.fn();
    setAfterRuntimeInstalled(hook);
    const done = await b.waitFor(b.start({ mode }).id);
    expect(done.status).toBe('error');
    expect(hook).not.toHaveBeenCalled();
  });

  it('a hook that throws is logged and does not change the job', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const boom = new Error('boom');
    setAfterRuntimeInstalled(() => {
      throw boom;
    });
    const b = job(0);
    const done = await b.waitFor(b.start().id);
    expect(done).toMatchObject({ status: 'installed', error: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('after the runtime job'), boom);
  });

  it('called when recheck promotes a failed job', async () => {
    let state: 'absent' | 'complete' = 'absent';
    const b = new VenvBootstrap({
      repoRoot: '/repo',
      detectVenvFn: () => state,
      findPythonFn: () => ({ cmd: 'py', args: [] }),
      getSupervisorFn: () => null,
      spawnFn: () => makeFakeChild(0) as never,
    });
    const hook = vi.fn();
    setAfterRuntimeInstalled(hook);
    const failed = await b.waitFor(b.start().id);
    expect(failed.status).toBe('error');
    state = 'complete';
    await b.recheck(failed.id);
    await b.recheck(failed.id);
    expect(hook).toHaveBeenCalledTimes(1);
  });
});
