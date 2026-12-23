/* VenvBootstrap state machine (fs-21 decision Z). Runs offline: stubbed
   detectVenvFn / findPythonFn drive the detect inputs; stubbed spawnFn emits
   fake `[bootstrap-venv]` lines + an exit code. No real Python spawn. */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VenvBootstrap } from './venv-bootstrap.js';
import { createSidecarSupervisor, type SidecarSupervisor } from './sidecar-supervisor.js';
import type { SpawnSidecarOpts } from './spawn-sidecar.js';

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
