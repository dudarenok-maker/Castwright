/* Plan 307 task 5 (#433) — knowing when the runtime needs a rebuild. Real
   runtime folders in temp dirs; the card probe is injected. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRequired } from '../../tts-sidecar/scripts/venv-migration.mjs';
import {
  mayNeedRuntimeUpdate,
  needsPythonRebuild,
  needsRuntimeUpdate,
  readRuntimeRebuildInfo,
  _resetDetectedVendorForTests,
} from './runtime-rebuild.js';

const tmpDirs: string[] = [];
beforeEach(() => {
  vi.stubEnv('SIDECAR_VENV_DIR', undefined);
  vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
  vi.stubEnv('ACCELERATOR', undefined);
  _resetDetectedVendorForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  _resetDetectedVendorForTests();
  for (const d of tmpDirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A repo root that requires cp312, with a finished runtime stamped as given. */
function makeRuntime(
  stamp: Record<string, string> = { profile: 'cpu', pythonTag: 'cp312' },
  opts: { python?: boolean; fallback?: string } = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'rebuild-'));
  tmpDirs.push(root);
  const sidecar = join(root, 'server', 'tts-sidecar');
  const venv = join(sidecar, '.venv');
  mkdirSync(venv, { recursive: true });
  writeFileSync(join(sidecar, 'python-tag.txt'), 'cp312\n');
  writeFileSync(join(venv, '.venv-stamp.json'), JSON.stringify(stamp));
  if (opts.python !== false) {
    for (const [dir, exe] of [
      ['bin', 'python'],
      ['Scripts', 'python.exe'],
    ]) {
      mkdirSync(join(venv, dir), { recursive: true });
      writeFileSync(join(venv, dir, exe), '');
    }
  }
  if (opts.fallback !== undefined)
    writeFileSync(join(venv, '.accelerator-fallback.json'), opts.fallback);
  return root;
}

/** A probe for a container with (or without) an NVIDIA card passed in. */
const nvidiaContainer = () => 'GPU 0: NVIDIA';
const noCard = () => {
  throw new Error('nvidia-smi: not found');
};
const container = (probe: (cmd: string) => string) => ({
  platform: 'linux' as const,
  probe,
  exists: () => false,
});

describe('readRuntimeRebuildInfo (#433)', () => {
  it('a changed card with the setting on auto needs a rebuild', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const info = await readRuntimeRebuildInfo(makeRuntime(), container(nvidiaContainer));
    expect(info).toEqual({
      profile: 'cpu',
      wantedProfile: 'nvidia',
      needsRebuild: 'card',
      fallback: null,
    });
  });

  it('a changed setting needs a rebuild', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('ACCELERATOR', 'amd');
    const root = makeRuntime({ profile: 'nvidia', pythonTag: 'cp312' });
    const info = await readRuntimeRebuildInfo(root, container(nvidiaContainer));
    expect(info).toMatchObject({ profile: 'nvidia', wantedProfile: 'amd', needsRebuild: 'card' });
  });

  it('a fallback marker naming the wanted card asks for no rebuild', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('ACCELERATOR', 'amd');
    const root = makeRuntime(undefined, {
      fallback: JSON.stringify({
        requested: 'amd',
        effective: 'cpu',
        reason: 'rocm-install-failed',
      }),
    });
    const info = await readRuntimeRebuildInfo(root, container(noCard));
    expect(info.fallback).toEqual({ wanted: 'amd', reason: 'rocm-install-failed' });
    expect(info.needsRebuild).toBeNull();
  });

  it('a fallback marker does not hide a changed Python', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('ACCELERATOR', 'amd');
    const root = makeRuntime(
      { profile: 'cpu', pythonTag: 'cp311' },
      { fallback: JSON.stringify({ requested: 'amd', effective: 'cpu', reason: 'x' }) },
    );
    expect((await readRuntimeRebuildInfo(root, container(noCard))).needsRebuild).toBe('python');
  });

  it('a fallback marker naming another card does not hide the rebuild', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const root = makeRuntime(undefined, {
      fallback: JSON.stringify({ requested: 'amd', effective: 'cpu', reason: 'x' }),
    });
    expect((await readRuntimeRebuildInfo(root, container(nvidiaContainer))).needsRebuild).toBe('card');
  });

  it('a corrupt fallback marker reads as none', async () => {
    const root = makeRuntime(undefined, { fallback: '{not json' });
    expect((await readRuntimeRebuildInfo(root, container(noCard))).fallback).toBeNull();
  });

  it('a native nvidia stamp on a machine without a card asks for nothing', async () => {
    const root = makeRuntime({ profile: 'nvidia', pythonTag: 'cp312' });
    const info = await readRuntimeRebuildInfo(root, { platform: 'linux', probe: () => 'VGA: Intel' });
    expect(info).toMatchObject({ profile: 'nvidia', wantedProfile: 'cpu', needsRebuild: null });
  });

  it('a changed Python needs a rebuild', async () => {
    const root = makeRuntime({ profile: 'cpu', pythonTag: 'cp311' });
    expect((await readRuntimeRebuildInfo(root, container(noCard))).needsRebuild).toBe('python');
  });

  it('a runtime whose python is gone needs a rebuild', async () => {
    const root = makeRuntime(undefined, { python: false });
    expect((await readRuntimeRebuildInfo(root, container(noCard))).needsRebuild).toBe('python');
  });

  it('no runtime: nothing to rebuild', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rebuild-'));
    tmpDirs.push(root);
    const info = await readRuntimeRebuildInfo(root, container(noCard));
    expect(info).toMatchObject({ profile: null, needsRebuild: null, fallback: null });
  });

  it('the Python-only answer runs no card detection', async () => {
    expect(needsPythonRebuild(makeRuntime({ profile: 'cpu', pythonTag: 'cp311' }))).toBe(true);
    expect(needsPythonRebuild(makeRuntime())).toBe(false);
    /* Nothing was cached, so the next full read still has to probe. */
    const probe = vi.fn(() => 'VGA: Intel');
    await readRuntimeRebuildInfo(makeRuntime(), { platform: 'linux', probe });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('detects the card once per process', async () => {
    const probe = vi.fn(() => 'VGA: Intel');
    const root = makeRuntime();
    await readRuntimeRebuildInfo(root, { platform: 'linux', probe });
    await readRuntimeRebuildInfo(root, { platform: 'linux', probe });
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

/** #6340 — a Windows AMD runtime still holding the old torch. */
describe('readRuntimeRebuildInfo, outdated AMD torch (#6340)', () => {
  const OLD = '2.8.0a0+gitfc14c65';
  const amdRuntime = (
    torch: string | null,
    stamp: Record<string, string> = { profile: 'amd', pythonTag: 'cp312' },
  ): string => {
    const root = makeRuntime(stamp);
    const sp = join(root, 'server', 'tts-sidecar', '.venv', 'Lib', 'site-packages');
    mkdirSync(sp, { recursive: true });
    if (torch !== null) mkdirSync(join(sp, `torch-${torch}.dist-info`));
    return root;
  };
  const read = async (root: string, platform: NodeJS.Platform = 'win32') =>
    (await readRuntimeRebuildInfo(root, { platform, probe: () => 'AMD Radeon', exists: () => false }))
      .needsRebuild;

  it.each([OLD, '2.9.1+rocm7.10.0'])('on Windows, torch %s needs a rebuild', async (torch) => {
    expect(await read(amdRuntime(torch))).toBe('torch');
  });

  it.each(['2.10.0+rocm7.12.0', '2.11.0+rocm7.14.1', '3.0.0'])(
    'torch %s is new enough',
    async (torch) => {
      expect(await read(amdRuntime(torch))).toBeNull();
    },
  );

  it('a missing torch asks for nothing', async () => {
    expect(await read(amdRuntime(null))).toBeNull();
  });

  it('an unreadable version asks for nothing', async () => {
    expect(await read(amdRuntime('unknown'))).toBeNull();
  });

  it('a runtime without site-packages asks for nothing', async () => {
    expect(await read(makeRuntime({ profile: 'amd', pythonTag: 'cp312' }))).toBeNull();
  });

  it.each(['nvidia', 'cpu'])('a %s stamp asks for nothing', async (profile) => {
    expect(await read(amdRuntime(OLD, { profile, pythonTag: 'cp312' }))).toBeNull();
  });

  it('Linux asks for nothing', async () => {
    expect(await read(amdRuntime(OLD), 'linux')).toBeNull();
  });

  it('python wins over torch', async () => {
    expect(await read(amdRuntime(OLD, { profile: 'amd', pythonTag: 'cp311' }))).toBe('python');
  });
});

/** What exec's own timeout rejects with. */
const timedOut = () => Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' });
const linux = (probe: (cmd: string) => string | Promise<string>) => ({
  platform: 'linux' as const,
  probe,
});

describe('the card probe does not block, and a timeout is not an answer (#433)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('callers that ask while a probe runs share it', async () => {
    let finish: (text: string) => void = () => {};
    const probe = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const root = makeRuntime();
    const first = readRuntimeRebuildInfo(root, linux(probe));
    const second = readRuntimeRebuildInfo(root, linux(probe));
    finish('VGA: NVIDIA');
    expect((await first).wantedProfile).toBe('nvidia');
    expect((await second).wantedProfile).toBe('nvidia');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('a timed-out probe is tried again, at most once a minute', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const probe = vi
      .fn<(cmd: string) => Promise<string>>()
      .mockRejectedValueOnce(timedOut())
      .mockResolvedValue('VGA: NVIDIA');
    /* No runtime yet, so no stamp stands in for the card. */
    const root = mkdtempSync(join(tmpdir(), 'rebuild-'));
    tmpDirs.push(root);
    expect(await readRuntimeRebuildInfo(root, linux(probe))).toMatchObject({
      wantedProfile: 'cpu',
      cardGuessed: true,
    });

    now.mockReturnValue(1_059_999);
    await readRuntimeRebuildInfo(root, linux(probe));
    expect(probe).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_060_000);
    const info = await readRuntimeRebuildInfo(root, linux(probe));
    expect(info.wantedProfile).toBe('nvidia');
    expect(info).not.toHaveProperty('cardGuessed');
    now.mockReturnValue(9_000_000);
    await readRuntimeRebuildInfo(root, linux(probe));
    expect(probe).toHaveBeenCalledTimes(2);
  });

  /* #6264 — a child stuck in a driver cannot be killed, so the exec limit alone
     never ends the wait. Each caller below is read only after the clock moved, so
     a wait that never ends fails the assertion instead of the test timing out. */
  describe('a probe that cannot be ended', () => {
    afterEach(() => vi.useRealTimers());

    function hungProbe() {
      vi.useFakeTimers();
      const child = {
        answer: (_text: string): void => {},
        fail: (_err: Error): void => {},
      };
      const probe = vi.fn(
        () =>
          new Promise<string>((resolve, reject) => {
            child.answer = resolve;
            child.fail = reject;
          }),
      );
      /* No runtime, so no stamp stands in for the card. */
      const root = mkdtempSync(join(tmpdir(), 'rebuild-'));
      tmpDirs.push(root);
      const ask = () => {
        const seen: { info?: Awaited<ReturnType<typeof readRuntimeRebuildInfo>> } = {};
        void readRuntimeRebuildInfo(root, linux(probe)).then((info) => (seen.info = info));
        return seen;
      };
      return { child, probe, ask };
    }

    it('is waited for only just past the exec limit, and is not started again', async () => {
      const { probe, ask } = hungProbe();
      const first = ask();
      const second = ask();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(first.info).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.info).toMatchObject({ cardGuessed: true });
      expect(second.info).toMatchObject({ cardGuessed: true });

      await vi.advanceTimersByTimeAsync(600_000);
      const later = ask();
      await vi.advanceTimersByTimeAsync(0);
      expect(later.info).toMatchObject({ cardGuessed: true });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('its late answer is used', async () => {
      const { child, probe, ask } = hungProbe();
      ask();
      await vi.advanceTimersByTimeAsync(11_000);
      child.answer('VGA: NVIDIA');
      await vi.advanceTimersByTimeAsync(0);
      const later = ask();
      await vi.advanceTimersByTimeAsync(0);
      expect(later.info?.wantedProfile).toBe('nvidia');
      expect(later.info).not.toHaveProperty('cardGuessed');
      expect(probe).toHaveBeenCalledTimes(1);
    });

    it('once it does end without an answer, it is asked again a minute later', async () => {
      const { child, probe, ask } = hungProbe();
      ask();
      await vi.advanceTimersByTimeAsync(11_000);
      child.fail(timedOut());
      await vi.advanceTimersByTimeAsync(59_999);
      ask();
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      ask();
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledTimes(2);
    });
  });

  it('a probe command that fails or is absent has answered: no card, asked once', async () => {
    const probe = vi.fn(async (): Promise<string> => {
      throw Object.assign(new Error('lspci: not found'), { code: 127, killed: false });
    });
    const root = makeRuntime();
    const info = await readRuntimeRebuildInfo(root, linux(probe));
    await readRuntimeRebuildInfo(root, linux(probe));
    expect(info.wantedProfile).toBe('cpu');
    expect(info).not.toHaveProperty('cardGuessed');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('while the card is unknown the stamp is wanted and no card rebuild is asked for', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const root = makeRuntime({ profile: 'nvidia', pythonTag: 'cp312' });
    const info = await readRuntimeRebuildInfo(
      root,
      container(() => {
        throw timedOut();
      }),
    );
    expect(info).toMatchObject({ wantedProfile: 'nvidia', needsRebuild: null });
    expect(info).not.toHaveProperty('cardGuessed');
  });

  it('while the card is unknown the setting is wanted, still with no card rebuild', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('ACCELERATOR', 'amd');
    const info = await readRuntimeRebuildInfo(
      makeRuntime(),
      container(() => {
        throw timedOut();
      }),
    );
    expect(info).toMatchObject({ wantedProfile: 'amd', needsRebuild: null });
  });

  it('a timed-out probe does not switch off the boot update', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('PIP_CONSTRAINT', undefined);
    const root = makeRuntime();
    const sidecar = join(root, 'server', 'tts-sidecar');
    mkdirSync(join(sidecar, 'requirements'), { recursive: true });
    for (const f of ['cpu', 'nvidia-cuda', 'amd-rocm', 'base', 'speaker-qa'])
      writeFileSync(join(sidecar, 'requirements', `${f}.txt`), `${f}==1\n`);
    writeFileSync(
      join(sidecar, '.venv', '.venv-stamp.json'),
      JSON.stringify(resolveRequired(sidecar, 'nvidia')),
    );
    writeFileSync(join(sidecar, 'requirements', 'base.txt'), 'base==2\n');
    expect(mayNeedRuntimeUpdate(root)).toBe(true);
    const deps = container(() => {
      throw timedOut();
    });
    expect(await needsRuntimeUpdate(root, deps)).toBe(true);
    /* The same runtime with a probe that answered "no card" wants a rebuild instead. */
    _resetDetectedVendorForTests();
    expect(await needsRuntimeUpdate(root, container(noCard))).toBe(false);
  });
});
