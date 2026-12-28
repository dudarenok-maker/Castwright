/* #6319 — the NVIDIA driver check. node:child_process is mocked and every other
   test injects its probe, so no real nvidia-smi can start. */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(() => '621.47\r\n'),
}));

import { execFileSync } from 'node:child_process';
import {
  MIN_NVIDIA_DRIVER,
  readNvidiaDriver,
  assertNvidiaDriver,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/nvidia-driver.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planTorchPreinstall } from '../../tts-sidecar/scripts/install-torch.mjs';

const answers = (out: string) => () => out;
const sentence = (version: string) =>
  `Your NVIDIA driver is version ${version}. This release needs version 580 or newer. ` +
  'Update the driver, then try again. The voice engine was not changed.';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(execFileSync).mockClear();
});

describe('assertNvidiaDriver', () => {
  it('needs driver 580', () => {
    expect(MIN_NVIDIA_DRIVER).toBe(580);
  });

  it('579.99 throws the sentence, with the version in it', () => {
    expect(() => assertNvidiaDriver({ probe: answers('579.99\n') })).toThrow(sentence('579.99'));
  });

  it.each(['580.00', '621.47'])('%s passes', (version) => {
    expect(() => assertNvidiaDriver({ probe: answers(`${version}\n`) })).not.toThrow();
  });

  it('two cards give two lines: the first one counts', () => {
    expect(readNvidiaDriver(answers('572.16\n572.16\n'))).toBe('572.16');
    expect(() => assertNvidiaDriver({ probe: answers('572.16\n572.16\n') })).toThrow(
      sentence('572.16'),
    );
  });

  it('reads CRLF lines and skips lines that are not a version', () => {
    expect(readNvidiaDriver(answers('warning\r\n621.47\r\n'))).toBe('621.47');
  });

  it.each([
    ['empty output', answers('')],
    ['[N/A]', answers('[N/A]\r\n')],
    [
      'an error',
      () => {
        throw new Error('spawn nvidia-smi ENOENT');
      },
    ],
    [
      'a timeout',
      () => {
        throw Object.assign(new Error('spawnSync nvidia-smi ETIMEDOUT'), { code: 'ETIMEDOUT' });
      },
    ],
  ])('%s goes on, and is logged', (_name, probe) => {
    const log = vi.fn();
    expect(readNvidiaDriver(probe)).toBeNull();
    expect(() => assertNvidiaDriver({ probe, log })).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/could not be read/));
  });
});

describe('the real probe', () => {
  it('under vitest it starts nothing and answers "not readable"', async () => {
    vi.resetModules();
    // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
    const fresh = await import('../../tts-sidecar/scripts/nvidia-driver.mjs');
    expect(fresh.readNvidiaDriver()).toBeNull();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('asks nvidia-smi once and keeps the answer; an injected probe is never kept', async () => {
    vi.stubEnv('VITEST', '');
    vi.resetModules();
    // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
    const fresh = await import('../../tts-sidecar/scripts/nvidia-driver.mjs');
    const child = await import('node:child_process');
    expect(fresh.readNvidiaDriver(answers('579.00'))).toBe('579.00');
    expect(fresh.readNvidiaDriver()).toBe('621.47');
    expect(fresh.readNvidiaDriver()).toBe('621.47');
    expect(child.execFileSync).toHaveBeenCalledTimes(1);
    expect(child.execFileSync).toHaveBeenCalledWith(
      'nvidia-smi',
      ['--query-gpu=driver_version', '--format=csv,noheader'],
      expect.objectContaining({
        windowsHide: true,
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    expect(fresh.readNvidiaDriver(answers('580.00'))).toBe('580.00');
  });

  it('keeps "not readable" too', async () => {
    vi.stubEnv('VITEST', '');
    vi.resetModules();
    const child = await import('node:child_process');
    vi.mocked(child.execFileSync).mockImplementationOnce(() => {
      throw new Error('ENOENT');
    });
    // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
    const fresh = await import('../../tts-sidecar/scripts/nvidia-driver.mjs');
    expect(fresh.readNvidiaDriver()).toBeNull();
    expect(fresh.readNvidiaDriver()).toBeNull();
    expect(child.execFileSync).toHaveBeenCalledTimes(1);
  });
});

describe('planTorchPreinstall and the driver', () => {
  it('nvidia with an old driver throws the sentence', () => {
    expect(() => planTorchPreinstall('nvidia', 'win32', { probe: answers('572.16') })).toThrow(
      sentence('572.16'),
    );
  });

  it('nvidia with a new driver plans as before', () => {
    expect(planTorchPreinstall('nvidia', 'win32', { probe: answers('621.47') }).action).toBe(
      'install',
    );
  });

  it.each(['amd', 'cpu', 'apple'])('%s never calls the probe', (profile) => {
    const probe = vi.fn(answers('100.00'));
    for (const platform of ['win32', 'linux', 'darwin']) {
      planTorchPreinstall(profile, platform, { probe });
    }
    expect(probe).not.toHaveBeenCalled();
  });
});
