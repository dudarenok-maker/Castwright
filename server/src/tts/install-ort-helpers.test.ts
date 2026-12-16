import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planOrtSwap, extraRuntimeSteps, ortRepairSteps, runOrtSwapSteps, writeOrtMarker, isOurMarker } from '../../tts-sidecar/scripts/install-ort.mjs';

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
  it('a failing step past the uninstall runs the repair and returns the ORIGINAL exit code, even if the repair fails', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    const calls: string[][] = [];
    let installs = 0;
    const spawn = (_py: string, args: string[]) => {
      calls.push(args.slice(2));
      if (args[2] === 'install') {
        installs += 1;
        if (installs === 2) return { status: 7 }; // the relay install fails
        if (installs === 3) return { status: 9 }; // ...and the repair fails too
      }
      return { status: 0 };
    };
    try {
      expect(runOrtSwapSteps('python', venv, plan, spawn)).toBe(7);
    } finally {
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    expect(installs).toBe(3); // the repair really ran
    expect(calls[calls.length - 1]).toEqual(ortRepairSteps(plan, 2)[0]);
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

  it('a failure at the first step runs no repair', () => {
    const plan = planOrtSwap('nvidia', 'win32');
    const venv = mkdtempSync(join(tmpdir(), 'ort-cli-'));
    const calls: string[][] = [];
    try {
      expect(runOrtSwapSteps('python', venv, plan, (_p: string, a: string[]) => (calls.push(a), { status: 3 }))).toBe(3);
    } finally {
      rmSync(venv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    expect(calls).toHaveLength(1);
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
