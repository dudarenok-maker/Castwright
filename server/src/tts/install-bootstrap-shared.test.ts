/* #4961 review S3 — the idle watchdog must kill the child's whole process tree
   (the installer's pip grandchild), and report the stall only once the tree is
   gone, so a caller that starts the sidecar next never races a live pip. */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { runChild } from './install-bootstrap-shared.js';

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
