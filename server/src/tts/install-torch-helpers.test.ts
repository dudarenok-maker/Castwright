import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planTorchPreinstall, torchPreinstallPipArgs } from '../../tts-sidecar/scripts/install-torch.mjs';

describe('planTorchPreinstall', () => {
  // `install`, not a new action: v1.17 and v1.18 updaters hand the list to pip.
  it('nvidia → one install of eight specs from the cu132 index', () => {
    const p = planTorchPreinstall('nvidia', 'win32');
    expect(p.action).toBe('install');
    expect(p.wheels).toHaveLength(10);
    expect(p.wheels.slice(0, 2)).toEqual(['torch==2.14.1+cu132', 'torchaudio==2.11.1+cu132']);
    expect(p.wheels.slice(-2)).toEqual(['--index-url', 'https://download.pytorch.org/whl/cu132']);
  });

  it('cpu on linux → install-index from the cpu index; win32 and apple → skip', () => {
    expect(planTorchPreinstall('cpu', 'linux')).toEqual({
      action: 'install-index',
      url: 'https://download.pytorch.org/whl/cpu',
    });
    expect(planTorchPreinstall('cpu', 'win32').action).toBe('skip');
    expect(planTorchPreinstall('apple', 'darwin').action).toBe('skip');
  });

  it('amd+win → install the two ROCm wheels before the engine packages', () => {
    const p = planTorchPreinstall('amd', 'win32');
    expect(p.action).toBe('install');
    expect(p.wheels).toHaveLength(2);
    expect(p.wheels[0]).toMatch(/repo\.radeon\.com.*torch-2\.8\.0a0.*cp312.*win_amd64\.whl/);
    expect(p.wheels[1]).toMatch(/torchaudio-2\.6\.0a0.*cp312.*win_amd64\.whl/);
  });

  it('amd+linux → skip (no ROCm-Linux wheels pinned yet; resolved in Wave H)', () => {
    expect(planTorchPreinstall('amd', 'linux').action).toBe('skip');
  });
});

describe('planTorchPreinstall in a container', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('amd+linux → install-index from the ROCm index, passing the specs through', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    expect(planTorchPreinstall('amd', 'linux')).toEqual({
      action: 'install-index',
      url: 'https://download.pytorch.org/whl/rocm7.2',
      specs: ['torch==2.11.0+rocm7.2', 'torchaudio==2.11.0+rocm7.2'],
    });
  });
});

describe('torchPreinstallPipArgs (the standalone CLI)', () => {
  it('install → the wheel list', () => {
    expect(torchPreinstallPipArgs({ action: 'install', wheels: ['a.whl', 'b.whl'] }, [])).toEqual([
      'install',
      '--no-cache-dir',
      'a.whl',
      'b.whl',
    ]);
  });

  it('install-index with no specs in the plan → the overlay specs', () => {
    expect(torchPreinstallPipArgs({ action: 'install-index', url: 'u' }, ['torch==1'])).toEqual([
      'install',
      '--no-cache-dir',
      'torch==1',
      '--index-url',
      'u',
    ]);
  });

  it('install-index with specs in the plan → those, not the overlay', () => {
    expect(
      torchPreinstallPipArgs({ action: 'install-index', url: 'u', specs: ['torch==2'] }, ['torch==1']),
    ).toEqual(['install', '--no-cache-dir', 'torch==2', '--index-url', 'u']);
  });
});

describe('planTorchPreinstall and the NVIDIA driver (#6319)', () => {
  it('nvidia asks the injected probe first and refuses a driver below 580', () => {
    const probe = vi.fn(() => '572.16\r\n');
    expect(() => planTorchPreinstall('nvidia', 'linux', { probe })).toThrow(
      'Your NVIDIA driver is version 572.16. This release needs version 580 or newer.',
    );
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
