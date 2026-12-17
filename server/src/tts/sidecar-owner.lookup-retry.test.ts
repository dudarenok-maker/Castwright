// #5908 step 1: the boot-time owner check retries a null start-time lookup once
// with a longer budget. Separate file so the node:child_process mock below cannot
// disturb the large sidecar-owner.test.ts.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  START_LOOKUP_RETRY_TIMEOUT_MS,
  enforceSingleSidecarOwner,
  claimSidecarOwnership,
  findConflictingOwner,
  getProcessStartIdWithRetry,
  getProcessStartMsWithRetry,
  sidecarOwnerPath,
  type SidecarOwnerNote,
} from './sidecar-owner.js';

vi.mock('node:child_process', async (importOriginal) => {
  const a = await importOriginal<typeof import('node:child_process')>();
  return { ...a, execFileSync: vi.fn() };
});

describe('lookup wrappers (fake read, no spawn)', () => {
  it('id: first-try answer is returned with one call and only (pid)', () => {
    const read = vi.fn().mockReturnValueOnce('abc');
    expect(getProcessStartIdWithRetry(42, read as never)).toBe('abc');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(42);
    expect(read.mock.calls[0]).toHaveLength(1);
  });

  it('id: null then answer retries once with the long budget', () => {
    const read = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce('abc');
    expect(getProcessStartIdWithRetry(42, read as never)).toBe('abc');
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]).toEqual([42, undefined, START_LOOKUP_RETRY_TIMEOUT_MS]);
    expect(read.mock.calls[1]).toEqual([42, undefined, 15000]);
  });

  it('id: null twice stays null after exactly two calls', () => {
    const read = vi.fn().mockReturnValue(null);
    expect(getProcessStartIdWithRetry(42, read as never)).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('ms: first-try answer is returned with one call and only (pid)', () => {
    const read = vi.fn().mockReturnValueOnce(1234);
    expect(getProcessStartMsWithRetry(42, read as never)).toBe(1234);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(42);
    expect(read.mock.calls[0]).toHaveLength(1);
  });

  it('ms: null then answer retries once with the long budget', () => {
    const read = vi.fn().mockReturnValueOnce(null).mockReturnValueOnce(1234);
    expect(getProcessStartMsWithRetry(42, read as never)).toBe(1234);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]).toEqual([42, START_LOOKUP_RETRY_TIMEOUT_MS]);
    expect(read.mock.calls[1]).toEqual([42, 15000]);
  });

  it('ms: null twice stays null after exactly two calls', () => {
    const read = vi.fn().mockReturnValue(null);
    expect(getProcessStartMsWithRetry(42, read as never)).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('default wiring on the real code path (win32, mocked spawn)', () => {
  const realPlatform = process.platform;
  const exec = vi.mocked(execFileSync);
  const PORT = 9000;
  const OWNER_PID = 4242;
  const timeoutErr = () =>
    Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
  let runDir: string;

  const writeNote = (extra: Partial<SidecarOwnerNote>): string => {
    const note = { pid: OWNER_PID, ppid: 7777, port: PORT, startedAt: new Date().toISOString(), ...extra };
    const path = sidecarOwnerPath(runDir, PORT);
    writeFileSync(path, JSON.stringify(note), 'utf8');
    return path;
  };
  const timeouts = () => exec.mock.calls.map((c) => (c[2] as { timeout: number }).timeout);
  const conflictOpts = () => ({ runDir, pid: 100, ppid: 101, port: PORT, aliveFn: () => true });

  beforeEach(() => {
    runDir = mkdtempSync(join(tmpdir(), 'sidecar-owner-retry-'));
    exec.mockReset();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    expect(process.platform).toBe(realPlatform);
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('1. time out then a different identity: pid reused, start proceeds (5 s then 15 s)', () => {
    writeNote({ procStart: '133000000000000000' });
    exec.mockImplementationOnce(() => {
      throw timeoutErr();
    });
    exec.mockImplementationOnce(() => '133000000000000001\r\n');
    expect(findConflictingOwner(conflictOpts())).toBeNull();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(timeouts()).toEqual([5000, 15000]);

    exec.mockReset();
    exec.mockImplementationOnce(() => {
      throw timeoutErr();
    });
    exec.mockImplementationOnce(() => '133000000000000001\r\n');
    const exit = vi.fn();
    const log = vi.fn();
    expect(enforceSingleSidecarOwner({ ...conflictOpts(), pid: 200, exit, log })).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(timeouts()).toEqual([5000, 15000]);
  });

  it('2. time out then the same identity: live owner, refuse', () => {
    writeNote({ procStart: '133000000000000000' });
    exec.mockImplementationOnce(() => {
      throw timeoutErr();
    });
    exec.mockImplementationOnce(() => '133000000000000000\r\n');
    const got = findConflictingOwner(conflictOpts());
    expect(got?.pid).toBe(OWNER_PID);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('3. time out twice: refuses, FATAL + exit(1), note untouched, two spawns', () => {
    const path = writeNote({ procStart: '133000000000000000' });
    const before = readFileSync(path, 'utf8');
    exec.mockImplementation(() => {
      throw timeoutErr();
    });
    expect(findConflictingOwner(conflictOpts())?.pid).toBe(OWNER_PID);
    expect(exec).toHaveBeenCalledTimes(2);

    exec.mockClear();
    const exit = vi.fn();
    const log = vi.fn();
    expect(enforceSingleSidecarOwner({ ...conflictOpts(), pid: 200, exit, log })).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('FATAL'));
    expect(exec).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('4. first-try answer: no retry', () => {
    writeNote({ procStart: '133000000000000000' });
    exec.mockImplementationOnce(() => '133000000000000001\r\n');
    expect(findConflictingOwner(conflictOpts())).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(timeouts()).toEqual([5000]);
  });

  it('5. legacy note (no procStart): time out then a later start proceeds; twice refuses', () => {
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    writeNote({ startedAt: hourAgo });
    // FILETIME for "now": (unix ms + 11644473600000) * 10000
    const nowFiletime = String((Date.now() + 11_644_473_600_000) * 10_000);
    exec.mockImplementationOnce(() => {
      throw timeoutErr();
    });
    exec.mockImplementationOnce(() => `${nowFiletime}\r\n`);
    expect(findConflictingOwner(conflictOpts())).toBeNull();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(timeouts()).toEqual([5000, 15000]);

    exec.mockReset();
    exec.mockImplementation(() => {
      throw timeoutErr();
    });
    expect(findConflictingOwner(conflictOpts())?.pid).toBe(OWNER_PID);
    expect(exec).toHaveBeenCalledTimes(2);
  });
});

// #5908 step 2: the claiming server's OWN start-identity read gets the same single retry.
describe('own identity read (win32, mocked spawn, no startIdFn)', () => {
  const realPlatform = process.platform;
  const exec = vi.mocked(execFileSync);
  const PORT = 9000;
  const timeoutErr = () =>
    Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
  let runDir: string;

  const readNote = (): Record<string, unknown> =>
    JSON.parse(readFileSync(sidecarOwnerPath(runDir, PORT), 'utf8'));
  const timeouts = () => exec.mock.calls.map((c) => (c[2] as { timeout: number }).timeout);
  const claimOpts = () => ({ runDir, ppid: 8, port: PORT, portListeningFn: async () => false });

  beforeEach(() => {
    runDir = mkdtempSync(join(tmpdir(), 'sidecar-owner-own-'));
    exec.mockReset();
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    expect(process.platform).toBe(realPlatform);
    rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('(a) time out then answer: the note carries the second answer (5 s then 15 s)', async () => {
    exec.mockImplementationOnce(() => {
      throw timeoutErr();
    });
    exec.mockImplementationOnce(() => '133000000000000009\r\n');
    await claimSidecarOwnership({ ...claimOpts(), pid: process.pid });
    expect(readNote().procStart).toBe('133000000000000009');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(timeouts()).toEqual([5000, 15000]);
  });

  it('(b) time out twice: the claim still writes the note, without procStart', async () => {
    exec.mockImplementation(() => {
      throw timeoutErr();
    });
    await claimSidecarOwnership({ ...claimOpts(), pid: process.pid });
    const note = readNote();
    expect(note.pid).toBe(process.pid);
    expect('procStart' in note).toBe(false);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('(c) first-try answer: one call, the note carries it', async () => {
    exec.mockImplementationOnce(() => '133000000000000007\r\n');
    await claimSidecarOwnership({ ...claimOpts(), pid: process.pid });
    expect(readNote().procStart).toBe('133000000000000007');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(timeouts()).toEqual([5000]);
  });

  it('(d) through enforceSingleSidecarOwner: time out then answer, claims, no exit', () => {
    exec.mockImplementationOnce(() => {
      throw timeoutErr();
    });
    exec.mockImplementationOnce(() => '133000000000000005\r\n');
    const exit = vi.fn();
    const log = vi.fn();
    expect(
      enforceSingleSidecarOwner({ runDir, pid: process.pid, ppid: 8, port: PORT, aliveFn: () => true, exit, log }),
    ).toBe(true);
    expect(readNote().procStart).toBe('133000000000000005');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exit).not.toHaveBeenCalled();
  });

  it('(e) an injected startIdFn is not retried, and a foreign pid is not looked up', async () => {
    const spy = vi.fn().mockReturnValue(null);
    await claimSidecarOwnership({ ...claimOpts(), pid: process.pid, startIdFn: spy });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();

    await claimSidecarOwnership({ ...claimOpts(), pid: process.pid + 1 });
    expect(exec).not.toHaveBeenCalled();
  });
});
