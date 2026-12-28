/* accelerator-profile.mjs is side-effect-guarded (runs only when invoked
   directly), so importing it here is inert. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { parseVendorFromProbe, detectVendor, resolveProfile, resolveInstallProfile, runtimeBackend, ortProviders, installRecipe, describeResolved } from '../../tts-sidecar/scripts/accelerator-profile.mjs';

describe('parseVendorFromProbe', () => {
  it('detects NVIDIA from a Windows controller list', () => {
    expect(parseVendorFromProbe('win32', 'NVIDIA GeForce RTX 4070')).toBe('nvidia');
  });
  it('detects AMD from "Radeon"', () => {
    expect(parseVendorFromProbe('win32', 'AMD Radeon RX 7900 XTX')).toBe('amd');
  });
  it('NVIDIA wins when both an AMD iGPU and an NVIDIA dGPU are present (M1/N6)', () => {
    const probe = 'AMD Radeon(TM) Graphics\nNVIDIA GeForce RTX 4060 Laptop GPU';
    expect(parseVendorFromProbe('win32', probe)).toBe('nvidia');
  });
  it('detects AMD-only (APU, no NVIDIA)', () => {
    expect(parseVendorFromProbe('win32', 'AMD Radeon(TM) Graphics')).toBe('amd');
  });
  it('resolves apple on darwin regardless of probe text', () => {
    expect(parseVendorFromProbe('darwin', '')).toBe('apple');
  });
  it('detects AMD from a Linux lspci VGA line', () => {
    const lspci = '01:00.0 VGA compatible controller: Advanced Micro Devices, Inc. [AMD/ATI] Navi 31';
    expect(parseVendorFromProbe('linux', lspci)).toBe('amd');
  });
  it('falls back to cpu on empty/unrecognised probe', () => {
    expect(parseVendorFromProbe('linux', '')).toBe('cpu');
    expect(parseVendorFromProbe('win32', 'Microsoft Basic Display Adapter')).toBe('cpu');
  });
});

describe('detectVendor', () => {
  it('uses the injected probe output (Windows)', () => {
    const probe = () => 'NVIDIA GeForce RTX 4070';
    expect(detectVendor({ platform: 'win32', probe })).toBe('nvidia');
  });
  it('returns cpu when probe throws (probe unavailable)', () => {
    const probe = () => {
      throw new Error('no wmi');
    };
    expect(detectVendor({ platform: 'linux', probe })).toBe('cpu');
  });
  it('returns apple on darwin without invoking probe', () => {
    let called = false;
    const probe = () => {
      called = true;
      return '';
    };
    expect(detectVendor({ platform: 'darwin', probe })).toBe('apple');
    expect(called).toBe(false);
  });
});

describe('resolveProfile', () => {
  it('env override beats wizard choice and detection (N7)', () => {
    expect(resolveProfile({ envOverride: 'cpu', wizardChoice: 'amd', detected: 'nvidia' })).toBe('cpu');
  });
  it('wizard choice beats detection when no env override', () => {
    expect(resolveProfile({ envOverride: null, wizardChoice: 'amd', detected: 'nvidia' })).toBe('amd');
  });
  it('falls back to detection when neither override is set', () => {
    expect(resolveProfile({ envOverride: null, wizardChoice: null, detected: 'amd' })).toBe('amd');
  });
  it('maps unknown detection to cpu (never silently tries amd)', () => {
    expect(resolveProfile({ envOverride: null, wizardChoice: null, detected: 'unknown' })).toBe('cpu');
  });
  it('rejects an invalid override and falls through', () => {
    expect(resolveProfile({ envOverride: 'banana', wizardChoice: null, detected: 'nvidia' })).toBe('nvidia');
  });
});

describe('resolveInstallProfile (venv build/upgrade precedence: env → stamp carry-forward → detection)', () => {
  const amdExec = () => 'AMD Radeon RX 7900 XTX';
  const nvExec = () => 'NVIDIA GeForce RTX 4070';

  it('ACCELERATOR env override wins over the stamp AND detection', () => {
    expect(
      resolveInstallProfile({ envOverride: 'amd', stampProfile: 'nvidia', platform: 'win32', probe: nvExec }),
    ).toBe('amd');
  });

  it('carry-forward: an existing stamped profile beats detection (NO forced migration)', () => {
    // The classic regression: a box stamped nvidia by Phase 1 whose hardware now
    // detects amd must STAY nvidia on upgrade (else every existing install rebuilds).
    expect(
      resolveInstallProfile({ envOverride: null, stampProfile: 'nvidia', platform: 'win32', probe: amdExec }),
    ).toBe('nvidia');
  });

  it('fresh install (no stamp): falls through to hardware detection', () => {
    expect(
      resolveInstallProfile({ envOverride: null, stampProfile: null, platform: 'win32', probe: amdExec }),
    ).toBe('amd');
    expect(
      resolveInstallProfile({ envOverride: null, stampProfile: null, platform: 'win32', probe: nvExec }),
    ).toBe('nvidia');
  });

  it('fresh install on a box with no GPU probe → cpu (detection degrades, never amd)', () => {
    const bustedExec = () => {
      throw new Error('no wmi');
    };
    expect(
      resolveInstallProfile({ envOverride: null, stampProfile: null, platform: 'linux', probe: bustedExec }),
    ).toBe('cpu');
  });

  it('an invalid ACCELERATOR override is ignored (falls through to stamp/detection)', () => {
    expect(
      resolveInstallProfile({ envOverride: 'banana', stampProfile: 'cpu', platform: 'win32', probe: nvExec }),
    ).toBe('cpu');
  });
});

describe('runtimeBackend', () => {
  it('nvidia torch engines → cuda', () => {
    expect(runtimeBackend('nvidia', 'qwen', 'win32')).toBe('cuda');
    expect(runtimeBackend('nvidia', 'coqui', 'linux')).toBe('cuda');
  });
  it('amd torch engines → rocm (HIP aliases cuda at runtime)', () => {
    expect(runtimeBackend('amd', 'qwen', 'win32')).toBe('rocm');
  });
  // S0.1 RESOLVED (2026-06-15, on-box): DirectML can't run the Kokoro model
  // (ConvTranspose fails on onnxruntime-directml 1.24.4; CPU EP works), so AMD
  // Kokoro is CPU on every OS.
  it('amd Kokoro → cpu on every OS (S0.1 found DirectML can’t run the model)', () => {
    expect(runtimeBackend('amd', 'kokoro', 'win32')).toBe('cpu');
    expect(runtimeBackend('amd', 'kokoro', 'linux')).toBe('cpu');
  });
  it('apple torch → mps, apple kokoro → cpu', () => {
    expect(runtimeBackend('apple', 'qwen', 'darwin')).toBe('mps');
    expect(runtimeBackend('apple', 'kokoro', 'darwin')).toBe('cpu');
  });
  it('cpu profile → cpu everywhere', () => {
    expect(runtimeBackend('cpu', 'qwen', 'linux')).toBe('cpu');
    expect(runtimeBackend('cpu', 'kokoro', 'win32')).toBe('cpu');
  });
});

describe('ortProviders', () => {
  it('nvidia → CUDA then CPU', () => {
    expect(ortProviders('nvidia', 'win32')).toEqual(['CUDAExecutionProvider', 'CPUExecutionProvider']);
  });
  // S0.1 RESOLVED — DirectML can't run Kokoro, so AMD is CPU-only for ORT on
  // every OS (no DmlExecutionProvider).
  it('amd → CPU only on every OS (DirectML disabled after S0.1)', () => {
    expect(ortProviders('amd', 'win32')).toEqual(['CPUExecutionProvider']);
    expect(ortProviders('amd', 'linux')).toEqual(['CPUExecutionProvider']);
    expect(ortProviders('cpu', 'win32')).toEqual(['CPUExecutionProvider']);
  });
});

describe('installRecipe', () => {
  // PyPI's default torch wheel is CPU-only on Windows, so the nvidia profile
  // pre-installs torch/torchaudio from the cu132 index before the overlay, in the
  // same pip call as the CUDA 13 libraries torch was built with (#6319).
  it.each(['win32', 'linux'])(
    'nvidia on %s pre-installs torch and the CUDA libraries from the cu132 index + onnxruntime-gpu',
    (platform) => {
      const r = installRecipe('nvidia', platform);
      expect(r.torchPreinstall).toEqual({
        wheels: [
          'torch==2.14.1+cu132',
          'torchaudio==2.11.1+cu132',
          'nvidia-cudnn-cu13==9.24.0.43',
          'nvidia-cublas==13.4.1.3',
          'nvidia-cufft==12.2.0.57',
          'nvidia-cuda-runtime==13.2.86',
          'nvidia-cuda-nvrtc==13.2.86',
          'nvidia-nvjitlink==13.2.86',
          '--index-url',
          'https://download.pytorch.org/whl/cu132',
        ],
      });
      expect(r.ortPackage).toBe('onnxruntime-gpu');
    },
  );
  // S0.2 desk-pass-verified ROCm-Windows preview wheels (alpha; ROCm 6.4.4, cp312).
  // Import-ability + synthesis are OWED on real AMD hardware (Wave H2).
  // coqui-tts is used WITHOUT [codec] (no torchcodec). ORT is plain onnxruntime (NOT directml):
  // S0.1 found DirectML can't run the Kokoro model, so Kokoro stays on the CPU EP.
  it('amd torchPreinstall = the pinned ROCm 6.4.4 cp312 wheels (win); plain onnxruntime (no directml)', () => {
    const r = installRecipe('amd', 'win32');
    expect(r.torchPreinstall.wheels).toEqual([
      'https://repo.radeon.com/rocm/windows/rocm-rel-6.4.4/torch-2.8.0a0+gitfc14c65-cp312-cp312-win_amd64.whl',
      'https://repo.radeon.com/rocm/windows/rocm-rel-6.4.4/torchaudio-2.6.0a0+1a8f621-cp312-cp312-win_amd64.whl',
    ]);
    expect(r.ortPackage).toBe('onnxruntime');
    // Linux ROCm wheels are resolved in Wave H; the win-only list is empty there.
    const l = installRecipe('amd', 'linux');
    expect(l.torchPreinstall.wheels).toEqual([]);
    expect(l.ortPackage).toBe('onnxruntime');
  });
  it('cpu on linux → the cpu index (PyPI default torch is CUDA there); win32 and apple from the overlay', () => {
    expect(installRecipe('cpu', 'linux').torchPreinstall).toEqual({
      source: 'index',
      url: 'https://download.pytorch.org/whl/cpu',
    });
    expect(installRecipe('cpu', 'win32').torchPreinstall).toBeNull();
    expect(installRecipe('apple', 'darwin').torchPreinstall).toBeNull();
    expect(installRecipe('cpu', 'linux').ortPackage).toBe('onnxruntime');
  });
});

describe('describeResolved', () => {
  it('summarises the resolved profile + per-engine backends', () => {
    const out = describeResolved({ envOverride: null, wizardChoice: null, detected: 'nvidia', platform: 'win32' });
    expect(out.profile).toBe('nvidia');
    expect(out.backends.qwen).toBe('cuda');
    expect(out.backends.kokoro).toBe('cuda');
  });
});

/* #433 (plan 307, L5): in a container the card is what Docker passed in. */
describe('detectVendor in a container', () => {
  beforeEach(() => vi.stubEnv('CASTWRIGHT_CONTAINER', '1'));
  afterEach(() => vi.unstubAllEnvs());

  function seams({ smi, kfd }: { smi: boolean; kfd: boolean }) {
    const commands: string[] = [];
    const paths: string[] = [];
    const probe = (cmd: string) => {
      commands.push(cmd);
      if (!smi) throw new Error('nvidia-smi: not found');
      return 'GPU 0: NVIDIA GeForce RTX 4070';
    };
    const exists = (p: string) => {
      paths.push(p);
      return kfd;
    };
    return { commands, paths, probe, exists };
  }

  it('nvidia-smi -L succeeds → nvidia, even when /dev/kfd is there too', () => {
    const s = seams({ smi: true, kfd: true });
    expect(detectVendor({ platform: 'linux', probe: s.probe, exists: s.exists })).toBe('nvidia');
    expect(s.commands).toEqual(['nvidia-smi -L']);
  });

  it('no nvidia-smi but /dev/kfd → amd', () => {
    const s = seams({ smi: false, kfd: true });
    expect(detectVendor({ platform: 'linux', probe: s.probe, exists: s.exists })).toBe('amd');
    expect(s.paths).toEqual(['/dev/kfd']);
  });

  it('nvidia-smi fails and there is no /dev/kfd → cpu', () => {
    const s = seams({ smi: false, kfd: false });
    expect(detectVendor({ platform: 'linux', probe: s.probe, exists: s.exists })).toBe('cpu');
    expect(s.commands).toEqual(['nvidia-smi -L']);
  });

  it('outside a container lspci decides, and /dev/kfd is never looked at', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '');
    const commands: string[] = [];
    const exists = vi.fn(() => true);
    const probe = (cmd: string) => {
      commands.push(cmd);
      return '01:00.0 VGA compatible controller: NVIDIA Corporation AD106M';
    };
    expect(detectVendor({ platform: 'linux', probe, exists })).toBe('nvidia');
    expect(commands).toEqual(['lspci']);
    expect(exists).not.toHaveBeenCalled();
  });
});

describe('installRecipe per container', () => {
  afterEach(() => vi.unstubAllEnvs());
  const ROCM_RECIPE = {
    source: 'index',
    url: 'https://download.pytorch.org/whl/rocm7.2',
    specs: ['torch==2.11.0+rocm7.2', 'torchaudio==2.11.0+rocm7.2'],
  };

  it('amd + linux in a container → the ROCm index with its own specs', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    expect(installRecipe('amd', 'linux').torchPreinstall).toEqual(ROCM_RECIPE);
    expect(installRecipe('amd', 'linux').ortPackage).toBe('onnxruntime');
  });

  it('amd + linux outside a container keeps the empty wheel list', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '');
    expect(installRecipe('amd', 'linux').torchPreinstall).toEqual({ wheels: [] });
  });

  it('the container changes nothing for amd on win32, or for nvidia, cpu and apple', () => {
    const table: Array<[string, string]> = [
      ['amd', 'win32'],
      ['nvidia', 'linux'],
      ['nvidia', 'win32'],
      ['cpu', 'linux'],
      ['cpu', 'win32'],
      ['cpu', 'darwin'],
      ['apple', 'darwin'],
    ];
    vi.stubEnv('CASTWRIGHT_CONTAINER', '');
    const native = table.map(([p, os]) => installRecipe(p, os));
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    expect(table.map(([p, os]) => installRecipe(p, os))).toEqual(native);
    expect(installRecipe('cpu', 'darwin').torchPreinstall).toBeNull();
  });
});
