import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planOrtSwap, extraRuntimeSteps, ortRepairSteps, runOrtSwapSteps, writeOrtMarker, isOurMarker, fallBackToCpuOrt, ortSwapComplete, kokoroCpuReason, ORT_CPU_STEP, ORT_LOAD_CHECK } from '../../tts-sidecar/scripts/install-ort.mjs';
import { fakeOrtVenv, NVIDIA_DISTS } from './test-support/fake-ort-venv.js';

describe('planOrtSwap', () => {
  // The overlay ALWAYS installs plain `onnxruntime` (kokoro-onnx's core dep). The
  // swap then replaces it with whatever GPU runtime the profile actually needs —
  // keyed on installRecipe.ortPackage. Any package other than plain 'onnxruntime'
  // (today: nvidia → onnxruntime-gpu; a future DirectML re-enable → -directml) is a
  // swap; 'onnxruntime' itself is a no-op.
  it('nvidia → swap: uninstall BOTH (bare names) then force-reinstall onnxruntime-gpu, version-constrained', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    expect(plan.action).toBe('swap');
    // The CLI's success message interpolates this rather than hardcoding a
    // package name (#1844 — it used to hardcode 'onnxruntime-directml' even
    // though nvidia is the only profile that reaches this code path).
    expect(plan.ortPackage).toBe('onnxruntime-gpu');
    // Uninstall plain onnxruntime AND any cached onnxruntime-gpu so the shared
    // namespace is cleared, then --force-reinstall lays it fresh (a plain install
    // is a no-op when onnxruntime-gpu is cached at a skewed version → broken import).
    // The uninstall step takes BARE package names (a version spec there is
    // meaningless to `pip uninstall`); side-28 adds an explicit floor-plus-cap
    // constraint to the INSTALL step only, so the runtime a user lands on isn't
    // just "whatever was latest on PyPI on their install date" — bump this
    // assertion's version alongside install-ort.mjs's ONNXRUNTIME_GPU_CONSTRAINT
    // when the pin is next deliberately moved.
    // #2600: onnxruntime-gpu declares nvidia-cudnn-cu12 only in its OPTIONAL
    // [cudnn] extra, and `--no-deps` on the install step above suppresses
    // extras entirely — so nothing here ever lands cuDNN, and a real
    // CUDAExecutionProvider InferenceSession silently falls back to CPU. The
    // cuDNN step below is separate and deliberately does NOT carry --no-deps:
    // cuDNN's own dependency tree (cublas) doesn't intersect the
    // overlay's numpy/protobuf/flatbuffers pins, so pulling it in full is safe
    // where dropping --no-deps on the onnxruntime-gpu step itself is not.
    // cublas is named alongside cuDNN (review finding M2) so pip's
    // resolver treats its pin as a top-level constraint rather than letting
    // cuDNN's own unpinned transitive requirement pick whatever is latest.
    // Pass 2 review (N4/N6, PR #2617): the cublas pin is a floor-plus-cap on
    // the 12.8.x line torch cu128 actually bundles (`~=12.8.0`, not the prior
    // `~=12.9` — see install-ort.mjs's own comment for why that excluded the
    // exact patch it meant to protect). nvrtc is DROPPED from this step:
    // onnxruntime's own preload_dlls() never looks for it on Windows (it's a
    // Linux-only entry in its DLL list there), so pinning it here bought
    // nothing on this platform.
    expect(plan.steps).toEqual([
      ['install', '--force-reinstall', '--no-deps', 'onnxruntime-gpu>=1.26,<1.27'],
      ['uninstall', '-y', 'onnxruntime'],
      ['install', '--force-reinstall', '--no-deps', 'onnxruntime-gpu>=1.26,<1.27'],
      [
        'install',
        'nvidia-cudnn-cu12~=9.19.0',
        'nvidia-cublas-cu12~=12.8.0',
        'nvidia-cufft-cu12~=11.3.3',
        'nvidia-cuda-runtime-cu12~=12.8.0',
      ],
    ]);
  });

  // extraRuntimeSteps is the exported gate itself — tested directly rather
  // than only indirectly through planOrtSwap, since no profile installed
  // TODAY exercises a non-onnxruntime-gpu SWAP (amd/apple/cpu are all
  // 'onnxruntime', i.e. skip): a future onnxruntime-directml re-enable must
  // not silently inherit a CUDA-only cuDNN package.
  //
  // cufft/cuda-runtime added 2026-08-31 (register row A28, discharged/on-box confirmed):
  // onnxruntime's Windows DLL list also wants cufft64_11.dll/cudart64_12.dll,
  // which neither the system CUDA toolkit nor any pip step here supplied —
  // real InferenceSession construction with CUDAExecutionProvider silently
  // fell back to CPU without them. curand/nvjitlink were tried on the same
  // box and confirmed NOT needed (same "Windows-unused" shape as nvrtc), so
  // they are deliberately not pinned here either.
  it('extraRuntimeSteps: only onnxruntime-gpu gets the cuDNN+cublas+cufft+cuda-runtime step (no nvrtc/curand/nvjitlink — Windows-unused)', () => {
    expect(extraRuntimeSteps('onnxruntime-gpu')).toEqual([
      [
        'install',
        'nvidia-cudnn-cu12~=9.19.0',
        'nvidia-cublas-cu12~=12.8.0',
        'nvidia-cufft-cu12~=11.3.3',
        'nvidia-cuda-runtime-cu12~=12.8.0',
      ],
    ]);
    expect(extraRuntimeSteps('onnxruntime-directml')).toEqual([]);
    expect(extraRuntimeSteps('onnxruntime')).toEqual([]);
  });

  // S0.1 RESOLVED (2026-06-15): DirectML can't run the Kokoro model, so the AMD
  // profile installs plain onnxruntime (CPU EP) — no swap on any OS.
  it('amd → skip on every OS (DirectML disabled; plain onnxruntime, no swap)', () => {
    expect(planOrtSwap('amd', 'win32').action).toBe('skip');
    expect(planOrtSwap('amd', 'linux').action).toBe('skip');
  });

  it('cpu → skip (plain onnxruntime installed by the overlay)', () => {
    expect(planOrtSwap('cpu', 'win32').action).toBe('skip');
  });
});

describe('planOrtSwap marker action', () => {
  it('nvidia → write', () => {
    expect(planOrtSwap('nvidia', 'win32').marker).toEqual({ action: 'write' });
  });

  it('cpu, amd and apple → delete (they are NOT GPU-swap profiles)', () => {
    for (const p of ['cpu', 'amd', 'apple']) {
      expect(planOrtSwap(p, 'win32').marker).toEqual({ action: 'delete' });
    }
  });

  it('the skip variant carries NO ortPackage — a write there would glob undefined', () => {
    expect(planOrtSwap('cpu', 'win32').ortPackage).toBeUndefined();
  });
});

describe('planOrtSwap install-before-uninstall (#5771)', () => {
  const plan = planOrtSwap('nvidia', 'win32');

  it('lays the GPU wheel BEFORE it uninstalls plain onnxruntime, then lays it again', () => {
    const kinds = plan.steps.map((s: string[]) => s[0]);
    expect(kinds.slice(0, 3)).toEqual(['install', 'uninstall', 'install']);
    expect(plan.steps[1]).toEqual(['uninstall', '-y', 'onnxruntime']);
    expect(plan.steps[0]).toEqual(plan.steps[2]);
    expect(plan.destructiveFrom).toBe(1);
  });

  it('no step before the plain uninstall removes anything', () => {
    for (const s of plan.steps.slice(0, plan.destructiveFrom)) expect(s[0]).not.toBe('uninstall');
  });

  it('ortRepairSteps: nothing to repair when the failure precedes the uninstall', () => {
    expect(ortRepairSteps(plan, 0)).toEqual([]);
  });

  it('ortRepairSteps: reinstalls the GPU wheel when the failure is at/after the uninstall', () => {
    const fix = [['install', '--force-reinstall', '--no-deps', 'onnxruntime-gpu>=1.26,<1.27']];
    expect(ortRepairSteps(plan, 1)).toEqual(fix);
    expect(ortRepairSteps(plan, 2)).toEqual(fix);
    expect(ortRepairSteps(plan, 3)).toEqual(fix);
  });

  it('ortRepairSteps: a skip plan never repairs', () => {
    expect(ortRepairSteps(planOrtSwap('cpu', 'win32'), 5)).toEqual([]);
  });
});

describe('runOrtSwapSteps (the CLI loop)', () => {
  it('a failing step past the uninstall falls back to the CPU and returns the ORIGINAL exit code', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    const calls: string[][] = [];
    let installs = 0;
    let checks = 0;
    const spawn = (_py: string, args: string[]) => {
      if (args[0] === '-c') {
        calls.push(args);
        return { status: ++checks === 1 ? 1 : 0 }; // nothing loads until the CPU step
      }
      calls.push(args.slice(2));
      if (args[2] === 'install' && ++installs === 2) return { status: 7 };
      return { status: 0 };
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(runOrtSwapSteps('python', venv, plan, spawn)).toBe(7);
      expect(calls.slice(3)).toEqual([ORT_LOAD_CHECK, ORT_CPU_STEP, ORT_LOAD_CHECK]);
      expect(out.mock.calls.map((c) => String(c[0])).join('')).toContain('Kokoro can run on the CPU');
    } finally {
      out.mockRestore();
      err.mockRestore();
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('says so when Kokoro cannot run on the CPU either', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(runOrtSwapSteps('python', venv, plan, () => ({ status: 3 }))).toBe(3);
      expect(out.mock.calls.map((c) => String(c[0])).join('')).toContain(
        'Kokoro cannot run on the CPU',
      );
    } finally {
      out.mockRestore();
      err.mockRestore();
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('deletes our marker BEFORE the first pip call, and again when a step fails (#2192)', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    const sp = join(venv, 'Lib', 'site-packages');
    mkdirSync(sp, { recursive: true });
    const markers = () =>
      readdirSync(sp).filter((d) => /^onnxruntime-\d.*\.dist-info$/.test(d) && isOurMarker(join(sp, d))).length;
    writeOrtMarker(sp, '1.26.0'); // a stale marker certifying an earlier swap
    expect(markers()).toBe(1);
    const seen: number[] = [];
    let n = 0;
    const spawn = () => {
      seen.push(markers());
      // A stale marker re-appears mid-run; the failure path must clear it again.
      if (++n === 2) {
        writeOrtMarker(sp, '1.26.0');
        return { status: 7 };
      }
      return { status: 0 };
    };
    try {
      expect(runOrtSwapSteps('python', venv, plan, spawn)).toBe(7);
      // No marker at the first call; the repair call runs after the failure-path delete.
      expect(seen[0]).toBe(0);
      expect(seen[seen.length - 1]).toBe(0);
      expect(markers()).toBe(0);
    } finally {
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('a failure at the first step with a loading runtime runs no further pip call', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    const calls: string[][] = [];
    const spawn = (_p: string, a: string[]) => {
      calls.push(a);
      return { status: a[0] === '-c' ? 0 : 3 };
    };
    try {
      expect(runOrtSwapSteps('python', venv, plan, spawn)).toBe(3);
    } finally {
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(ORT_LOAD_CHECK);
  });

  it('returns 0 when every step succeeds', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    try {
      expect(runOrtSwapSteps('python', venv, plan, () => ({ status: 0 }))).toBe(0);
    } finally {
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('fallBackToCpuOrt (#6170)', () => {
  it('loads: true, no pip call', () => {
    const runPip = vi.fn(() => true);
    expect(fallBackToCpuOrt({ runPip, ortLoads: () => true })).toBe(true);
    expect(runPip).not.toHaveBeenCalled();
  });

  it('does not load: installs the plain build, then asks again', () => {
    const runPip = vi.fn(() => true);
    const ortLoads = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(fallBackToCpuOrt({ runPip, ortLoads })).toBe(true);
    expect(runPip.mock.calls).toEqual([[ORT_CPU_STEP]]);
  });

  it('false when the CPU step fails, still does not load, or anything throws', () => {
    expect(fallBackToCpuOrt({ runPip: () => false, ortLoads: () => false })).toBe(false);
    expect(fallBackToCpuOrt({ runPip: () => true, ortLoads: () => false })).toBe(false);
    const boom = () => {
      throw new Error('boom');
    };
    expect(fallBackToCpuOrt({ runPip: () => true, ortLoads: boom })).toBe(false);
  });
});

describe('ortSwapComplete and kokoroCpuReason (#6170)', () => {
  const venvs: string[] = [];
  afterEach(() => {
    for (const d of venvs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const venv = (opts?: Parameters<typeof fakeOrtVenv>[0]) => {
    const d = fakeOrtVenv(opts);
    venvs.push(d);
    return d;
  };
  const reason = (venvDir: string, platform = 'linux', arch = 'x64', profile = 'nvidia') =>
    kokoroCpuReason({ venvDir, profile, platform, arch });
  const complete = (d: string) => ortSwapComplete(d, 'onnxruntime-gpu');

  it('a complete GPU runtime: complete, no reason', () => {
    const d = venv();
    expect(complete(d)).toBe(true);
    expect(reason(d)).toBeNull();
  });

  it('plain build: incomplete, not-installed', () => {
    const d = venv({ owner: 'plain' });
    expect(complete(d)).toBe(false);
    expect(reason(d)).toBe('not-installed');
  });

  it('GPU files beside a real plain dist-info: incomplete', () => {
    const d = venv({ plainDist: true });
    expect(complete(d)).toBe(false);
    expect(reason(d)).toBe('not-installed');
  });

  it.each(NVIDIA_DISTS)('GPU without %s: incomplete', (missing) => {
    const d = venv({ nvidia: NVIDIA_DISTS.filter((n) => n !== missing) });
    expect(complete(d)).toBe(false);
    expect(reason(d)).toBe('not-installed');
  });

  it.each(['gutted', 'empty'] as const)('%s runtime: incomplete, no reason', (owner) => {
    const d = venv({ owner });
    expect(complete(d)).toBe(false);
    expect(reason(d)).toBeNull();
  });

  it('missing venv: incomplete, no reason', () => {
    const d = join(tmpdir(), 'ort-venv-does-not-exist');
    expect(complete(d)).toBe(false);
    expect(reason(d)).toBeNull();
  });

  it.each([
    ['linux', 'arm64', 'no-build'],
    ['win32', 'arm64', 'no-build'],
    ['linux', 'x64', 'not-installed'],
    ['win32', 'x64', 'not-installed'],
    ['darwin', 'arm64', null],
  ])('%s/%s with the plain build → %s', (platform, arch, expected) => {
    expect(reason(venv({ owner: 'plain' }), platform, arch)).toBe(expected);
  });

  it.each(['cpu', 'amd', 'apple'])('the %s profile wants no swap: null', (profile) => {
    expect(reason(venv({ owner: 'plain' }), 'linux', 'x64', profile)).toBeNull();
  });
});
