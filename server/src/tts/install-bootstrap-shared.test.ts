/* #4961 review S3 — the idle watchdog must kill the child's whole process tree
   (the installer's pip grandchild), and report the stall only once the tree is
   gone, so a caller that starts the sidecar next never races a live pip. */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { killLiveInstallChildren, liveInstallChildPids, runChild } from './install-bootstrap-shared.js';

function fakeProc(...args: [pid?: number]): ChildProcess {
  const pid = args.length ? args[0] : 4242;
  const proc = new EventEmitter() as unknown as ChildProcess & EventEmitter;
  (proc as unknown as { pid: number | undefined }).pid = pid;
  (proc as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
  (proc as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
  (proc as unknown as { kill: () => boolean }).kill = vi.fn(() => true);
  return proc;
}

const hooks = { failure: (code: number | null) => `exit ${code}` };
const opts = { engineLabel: 'test-install', childIdleTimeoutMs: 1000 };

const realPlatform = process.platform;
function setPlatform(p: string): void {
  Object.defineProperty(process, 'platform', { value: p });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setPlatform(realPlatform);
});

describe('runChild idle timeout kills the process tree (#4961 S3)', () => {
  it('win32: runs taskkill /T /F on the child pid and rejects only after it exits', async () => {
    setPlatform('win32');
    const child = fakeProc(4242);
    const killer = fakeProc(1);
    const spawnFn = vi.fn((cmd: string) => (cmd === 'taskkill' ? killer : child));
    let rejection: Error | null = null;
    const p = runChild(spawnFn, '/repo', 'node', ['x'], hooks, opts).catch((e: Error) => {
      rejection = e;
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(spawnFn).toHaveBeenCalledWith(
      'taskkill',
      ['/PID', '4242', '/T', '/F'],
      expect.objectContaining({ windowsHide: true }),
    );
    expect(rejection, 'must not report the stall while the tree is still dying').toBeNull();

    (killer as unknown as EventEmitter).emit('exit', 0);
    await p;
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as unknown as Error).message).toMatch(/no output/);
  });

  it('posix: signals the whole process group (-pid), which needs the child spawned detached', async () => {
    setPlatform('linux');
    const child = fakeProc(4242);
    const spawnFn = vi.fn(() => child);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const p = runChild(spawnFn, '/repo', 'node', ['x'], hooks, opts).catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBeInstanceOf(Error);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
    expect(spawnFn).toHaveBeenCalledWith(
      'node',
      ['x'],
      expect.objectContaining({ detached: true }),
    );
  });

  it('a child with no pid is still stopped and reported', async () => {
    setPlatform('win32');
    const child = fakeProc(undefined);
    const spawnFn = vi.fn(() => child);
    const p = runChild(spawnFn, '/repo', 'node', ['x'], hooks, opts).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBeInstanceOf(Error);
    expect(child.kill).toHaveBeenCalled();
  });
});

describe('runChild stall message resume claim (#6045)', () => {
  async function stallMessage(o: Parameters<typeof runChild>[5]): Promise<string> {
    setPlatform('linux');
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const p = runChild(vi.fn(() => fakeProc(4242)), '/repo', 'node', ['x'], hooks, o).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1000);
    return ((await p) as Error).message;
  }

  it('install-coqui makes no resume claim (a Coqui retry restarts from zero)', async () => {
    const msg = await stallMessage({ ...opts, engineLabel: 'install-coqui', downloadsResume: false });
    expect(msg).toMatch(/stopped as stalled/);
    expect(msg).not.toMatch(/resume/i);
    expect(msg).toMatch(/Retry the install/);
  });

  it('another engine keeps the resume wording by default', async () => {
    const msg = await stallMessage({ ...opts, engineLabel: 'install-kokoro' });
    expect(msg).toMatch(/Retry the install \(downloads resume\)/);
  });
});

describe('runChild live-child registry (#4961 N1)', () => {
  it('lists the pid while the child runs and drops it on exit', async () => {
    setPlatform('linux');
    const child = fakeProc(5151);
    const p = runChild(vi.fn(() => child), '/repo', 'node', ['x'], hooks, opts);
    expect(liveInstallChildPids()).toContain(5151);
    (child as unknown as EventEmitter).emit('close', 0);
    await p;
    expect(liveInstallChildPids()).not.toContain(5151);
  });

  it('drops the pid when the child fails or the idle watchdog kills it', async () => {
    setPlatform('linux');
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const failing = fakeProc(5252);
    const p1 = runChild(vi.fn(() => failing), '/repo', 'node', ['x'], hooks, opts).catch(() => undefined);
    (failing as unknown as EventEmitter).emit('close', 1);
    await p1;
    expect(liveInstallChildPids()).not.toContain(5252);

    const stalled = fakeProc(5353);
    const p2 = runChild(vi.fn(() => stalled), '/repo', 'node', ['x'], hooks, opts).catch(() => undefined);
    expect(liveInstallChildPids()).toContain(5353);
    await vi.advanceTimersByTimeAsync(1000);
    await p2;
    expect(liveInstallChildPids()).not.toContain(5353);
  });

  it('killLiveInstallChildren group-kills every running child on POSIX', async () => {
    setPlatform('linux');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const a = fakeProc(6161);
    const b = fakeProc(6262);
    const pa = runChild(vi.fn(() => a), '/repo', 'node', ['x'], hooks, opts).catch(() => undefined);
    const pb = runChild(vi.fn(() => b), '/repo', 'node', ['x'], hooks, opts).catch(() => undefined);
    await killLiveInstallChildren(vi.fn() as never);
    expect(kill).toHaveBeenCalledWith(-6161, 'SIGTERM');
    expect(kill).toHaveBeenCalledWith(-6262, 'SIGTERM');
    expect(liveInstallChildPids()).toEqual([]);
    (a as unknown as EventEmitter).emit('close', 1);
    (b as unknown as EventEmitter).emit('close', 1);
    await Promise.all([pa, pb]);
  });
});
