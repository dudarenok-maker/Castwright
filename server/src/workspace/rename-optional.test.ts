/* #6656 -- an optional file that is not there costs one short recheck, not the
   backoff ladder; one that is there keeps every retry. */

import { describe, it, expect, vi, afterEach } from 'vitest';

const renameMock = vi.fn();
const statMock = vi.fn();

vi.mock('node:fs/promises', () => ({
  rename: (...args: unknown[]) => renameMock(...args),
  stat: (...args: unknown[]) => statMock(...args),
}));

/* test-setup.ts shortens the wait for the suite; this file pins the production one. */
const holder = globalThis as { castwrightAbsentRecheckMs?: number };
const suiteWait = holder.castwrightAbsentRecheckMs;
delete holder.castwrightAbsentRecheckMs;
const { renameOptionalWithRetry, ABSENT_RECHECK_MS } = await import('./rename-optional.js');
holder.castwrightAbsentRecheckMs = suiteWait;

afterEach(() => {
  vi.useRealTimers();
  renameMock.mockReset();
  statMock.mockReset();
});

function makeErr(code: string): Error {
  return Object.assign(new Error(`mock ${code}`), { code });
}

describe('the recheck wait (#6665)', () => {
  it('is 50 ms in production', () => {
    expect(ABSENT_RECHECK_MS).toBe(50);
  });

  it('is 1 ms under the server suite, after a module reset too', async () => {
    vi.resetModules();
    expect((await import('./rename-optional.js')).ABSENT_RECHECK_MS).toBe(1);
  });
});

describe('renameOptionalWithRetry', () => {
  it('an absent source is rechecked once and never renamed', async () => {
    statMock.mockRejectedValue(makeErr('ENOENT'));
    renameMock.mockRejectedValue(makeErr('ENOENT'));
    expect(await renameOptionalWithRetry('src', 'dest')).toBe(false);
    expect(statMock).toHaveBeenCalledTimes(2);
    expect(renameMock).not.toHaveBeenCalled();
  });

  /* The literal 50, not the constant: the wait itself is what is pinned. */
  it('an absent source is rechecked at 50 ms and not before', async () => {
    vi.useFakeTimers();
    statMock.mockRejectedValue(makeErr('ENOENT'));
    const done = renameOptionalWithRetry('src', 'dest');
    await vi.advanceTimersByTimeAsync(49);
    expect(statMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(statMock).toHaveBeenCalledTimes(2);
    await done;
    expect(renameMock).not.toHaveBeenCalled();
  });

  it('a source that appears by the recheck is renamed', async () => {
    statMock.mockRejectedValueOnce(makeErr('ENOENT')).mockResolvedValue({});
    renameMock.mockResolvedValue(undefined);
    expect(await renameOptionalWithRetry('src', 'dest')).toBe(true);
    expect(renameMock).toHaveBeenCalledWith('src', 'dest');
  });

  for (const code of ['EPERM', 'EBUSY']) {
    it(`an existing source still retries past ${code}`, async () => {
      statMock.mockResolvedValue({});
      renameMock
        .mockRejectedValueOnce(makeErr(code))
        .mockRejectedValueOnce(makeErr(code))
        .mockResolvedValue(undefined);
      await renameOptionalWithRetry('src', 'dest');
      expect(renameMock).toHaveBeenCalledTimes(3);
    });
  }

  /* Only ENOENT means absent: a stat that fails any other way says nothing. */
  it('a source that cannot be statted is still renamed', async () => {
    statMock.mockRejectedValue(makeErr('EPERM'));
    renameMock.mockResolvedValue(undefined);
    await renameOptionalWithRetry('src', 'dest');
    expect(renameMock).toHaveBeenCalledTimes(1);
  });
});
