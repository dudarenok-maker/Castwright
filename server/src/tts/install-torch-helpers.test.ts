import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planTorchPreinstall, torchPreinstallPipArgs } from '../../tts-sidecar/scripts/install-torch.mjs';

// The default long-path probe runs `reg query`; it must never run for real.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

const AMD_WIN_WHEELS = [
  'torch[device-all]==2.11.0+rocm7.14.1',
  'torchaudio==2.11.0+rocm7.14.1',
  '--index-url',
  'https://repo.amd.com/rocm/whl-multi-arch',
  '--timeout',
  '120',
];

describe('planTorchPreinstall', () => {
  beforeEach(() => vi.stubEnv('SIDECAR_VENV_DIR', undefined));
  afterEach(() => vi.unstubAllEnvs());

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

  it('amd+win → install the ROCm specs from AMD’s index before the engine packages', () => {
    expect(planTorchPreinstall('amd', 'win32')).toEqual({ action: 'install', wheels: AMD_WIN_WHEELS });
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
      url: 'https://download.pytorch.org/whl/rocm7.14',
      specs: ['torch==2.14.1+rocm7.14', 'torchaudio==2.11.1+rocm7.14'],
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

/* #6340: older releases call the planner before any pip call, so the throw stops
   their in-app update there. */
describe('planTorchPreinstall and the AMD folder path', () => {
  const folder = (length: number) => `C:\\${'a'.repeat(length - 3)}`;
  const installs = { action: 'install', wheels: AMD_WIN_WHEELS };
  const REFUSAL = 'The folder of the voice engine runtime has a path of 77 characters.';

  beforeEach(() => {
    vi.stubEnv('SIDECAR_VENV_DIR', undefined);
    vi.mocked(execSync).mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('SIDECAR_VENV_DIR of 77 characters → throws the sentence', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', folder(77));
    expect(() => planTorchPreinstall('amd', 'win32')).toThrow(REFUSAL);
    expect(execSync).toHaveBeenCalledWith(expect.stringContaining('reg query'), expect.anything());
  });

  it('76 characters, or no SIDECAR_VENV_DIR → the install plan', () => {
    expect(planTorchPreinstall('amd', 'win32')).toEqual(installs);
    vi.stubEnv('SIDECAR_VENV_DIR', folder(76));
    expect(planTorchPreinstall('amd', 'win32')).toEqual(installs);
  });

  it('nvidia with the same folder does not throw', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', folder(77));
    expect(planTorchPreinstall('nvidia', 'win32', { probe: () => '621.47' }).action).toBe('install');
  });

  it('an injected venvDir and longPathProbe win over the defaults', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', folder(77));
    expect(planTorchPreinstall('amd', 'win32', { venvDir: folder(76) })).toEqual(installs);
    const longPathProbe = vi.fn(() => 'LongPathsEnabled    REG_DWORD    0x1');
    expect(planTorchPreinstall('amd', 'win32', { longPathProbe })).toEqual(installs);
    expect(longPathProbe).toHaveBeenCalledTimes(1);
    expect(execSync).not.toHaveBeenCalled();
  });
});
