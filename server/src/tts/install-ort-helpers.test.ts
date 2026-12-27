import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { planOrtSwap, extraRuntimeSteps, ortRepairSteps, runOrtSwapSteps, writeOrtMarker, isOurMarker, fallBackToCpuOrt, ortSwapComplete, kokoroCpuReason, applyOrtMarkerDelete, ortSwapFitsRuntime, runOrtCliSwap, ORT_CPU_STEP, ORT_LOAD_CHECK } from '../../tts-sidecar/scripts/install-ort.mjs';
import { fakeOrtVenv, addTorch, NVIDIA_DISTS } from './test-support/fake-ort-venv.js';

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
    // #2600: --no-deps above never lands cuDNN and the rest, so a separate step
    // without --no-deps installs the six libraries torch was built with (#6319).
    expect(plan.steps).toEqual([
      ['install', '--force-reinstall', '--no-deps', 'onnxruntime-gpu>=1.32,<1.33'],
      ['uninstall', '-y', 'onnxruntime'],
      ['install', '--force-reinstall', '--no-deps', 'onnxruntime-gpu>=1.32,<1.33'],
      [
        'install',
        'nvidia-cudnn-cu13==9.24.0.43',
        'nvidia-cublas==13.4.1.3',
        'nvidia-cufft==12.2.0.57',
        'nvidia-cuda-runtime==13.2.86',
        'nvidia-cuda-nvrtc==13.2.86',
        'nvidia-nvjitlink==13.2.86',
      ],
    ]);
  });

  // extraRuntimeSteps is the exported gate itself — tested directly rather
  // than only indirectly through planOrtSwap, since no profile installed
  // TODAY exercises a non-onnxruntime-gpu SWAP (amd/apple/cpu are all
  // 'onnxruntime', i.e. skip): a future onnxruntime-directml re-enable must
  // not silently inherit a CUDA-only cuDNN package.
  it('extraRuntimeSteps: only onnxruntime-gpu gets the six CUDA 13 libraries, without --no-deps', () => {
    expect(extraRuntimeSteps('onnxruntime-gpu')).toEqual([
      [
        'install',
        'nvidia-cudnn-cu13==9.24.0.43',
        'nvidia-cublas==13.4.1.3',
        'nvidia-cufft==12.2.0.57',
        'nvidia-cuda-runtime==13.2.86',
        'nvidia-cuda-nvrtc==13.2.86',
        'nvidia-nvjitlink==13.2.86',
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
    const fix = [['install', '--force-reinstall', '--no-deps', 'onnxruntime-gpu>=1.32,<1.33']];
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
    writeOrtMarker(sp, '1.32.0'); // a stale marker certifying an earlier swap
    expect(markers()).toBe(1);
    const seen: number[] = [];
    let n = 0;
    const spawn = () => {
      seen.push(markers());
      // A stale marker re-appears mid-run; the failure path must clear it again.
      if (++n === 2) {
        writeOrtMarker(sp, '1.32.0');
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

  it('a runtime with only the four -cu12 libraries is incomplete (#6319)', () => {
    const d = venv({
      nvidia: ['nvidia_cudnn_cu12', 'nvidia_cublas_cu12', 'nvidia_cufft_cu12', 'nvidia_cuda_runtime_cu12'],
    });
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
    ['linux', 'arm64', 'not-installed'],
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

describe('applyOrtMarkerDelete completes the RECORD of the GPU wheel (#6319)', () => {
  const venvs: string[] = [];
  afterEach(() => {
    for (const d of venvs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const DIST = 'onnxruntime_gpu-1.32.0.dist-info';
  const INSTALLER = `${DIST}/INSTALLER,,`;
  const REQUESTED = `${DIST}/REQUESTED,,`;
  const BODY = 'onnxruntime/__init__.py,sha256=abc,12';
  const swap = planOrtSwap('nvidia', 'win32');

  /** A GPU runtime whose RECORD is `record` (null: no RECORD file). */
  function gpuVenv(record: string | null) {
    const venv = fakeOrtVenv();
    venvs.push(venv);
    const dist = join(venv, 'Lib', 'site-packages', DIST);
    writeFileSync(join(dist, 'REQUESTED'), '');
    if (record !== null) writeFileSync(join(dist, 'RECORD'), record);
    const read = () => readFileSync(join(dist, 'RECORD'), 'utf8');
    return { venv, dist, read };
  }

  it('adds both lines when both are missing, and a second run adds nothing', () => {
    const { venv, read } = gpuVenv(`${BODY}\n`);
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(`${BODY}\n${INSTALLER}\n${REQUESTED}\n`);
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(`${BODY}\n${INSTALLER}\n${REQUESTED}\n`);
  });

  it.each([
    ['INSTALLER', INSTALLER, REQUESTED],
    ['REQUESTED', REQUESTED, INSTALLER],
  ])('adds only the other line when %s is already listed', (_name, listed, added) => {
    const { venv, read } = gpuVenv(`${BODY}\n${listed}\n`);
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(`${BODY}\n${listed}\n${added}\n`);
  });

  it('changes nothing when both are listed', () => {
    const record = `${BODY}\n${INSTALLER}\n${REQUESTED}\n`;
    const { venv, read } = gpuVenv(record);
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(record);
  });

  it('keeps CRLF line endings', () => {
    const { venv, read } = gpuVenv(`${BODY}\r\n`);
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(`${BODY}\r\n${INSTALLER}\r\n${REQUESTED}\r\n`);
  });

  it('adds a line break first when the file does not end in one', () => {
    const { venv, read } = gpuVenv(BODY);
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(`${BODY}\n${INSTALLER}\n${REQUESTED}\n`);
  });

  it('lists no file that does not exist', () => {
    const { venv, dist, read } = gpuVenv(`${BODY}\n`);
    rmSync(join(dist, 'REQUESTED'), { force: true });
    applyOrtMarkerDelete(venv, swap);
    expect(read()).toBe(`${BODY}\n${INSTALLER}\n`);
  });

  it('without a RECORD creates none and does not throw', () => {
    const { venv, dist } = gpuVenv(null);
    expect(() => applyOrtMarkerDelete(venv, swap)).not.toThrow();
    expect(existsSync(join(dist, 'RECORD'))).toBe(false);
  });

  it('does not throw when the RECORD cannot be read', () => {
    const { venv, dist } = gpuVenv(null);
    mkdirSync(join(dist, 'RECORD'));
    expect(() => applyOrtMarkerDelete(venv, swap)).not.toThrow();
  });

  it('leaves the RECORD alone for a skip plan', () => {
    const { venv, read } = gpuVenv(`${BODY}\n`);
    applyOrtMarkerDelete(venv, planOrtSwap('cpu', 'win32'));
    expect(read()).toBe(`${BODY}\n`);
  });
});

describe('a runtime older than the app (#6319)', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  function venvWith(torch: string | null, opts: Parameters<typeof fakeOrtVenv>[0] = {}): string {
    const venv = fakeOrtVenv(opts);
    made.push(venv);
    if (torch !== null) addTorch(join(venv, 'Lib', 'site-packages'), torch);
    return venv;
  }

  it.each([
    ['2.11.0+cu128', false],
    ['2.11.0', false],
    ['2.14.1+cu128', false],
    ['2.14.1+cu132', true],
    ['2.14.1', true],
    ['unknown', true],
    [null, true],
  ])('ortSwapFitsRuntime with torch %s is %s', (torch, fits) => {
    expect(ortSwapFitsRuntime(venvWith(torch))).toBe(fits);
  });

  it('ortSwapFitsRuntime does not read torchaudio as torch, and is true for a missing venv', () => {
    const venv = venvWith(null);
    mkdirSync(join(venv, 'Lib', 'site-packages', 'torchaudio-2.11.0.dist-info'));
    expect(ortSwapFitsRuntime(venv)).toBe(true);
    expect(ortSwapFitsRuntime(join(venv, 'nowhere'))).toBe(true);
  });

  it.each([
    ['2.11.0+cu128', 'gpu', null],
    ['2.11.0+cu128', 'plain', 'not-installed'],
    ['2.14.1+cu132', 'gpu', 'not-installed'],
  ] as const)('kokoroCpuReason with torch %s and %s-owned files is %s', (torch, owner, reason) => {
    const venvDir = venvWith(torch, { owner, nvidia: [] });
    expect(kokoroCpuReason({ venvDir, profile: 'nvidia', platform: 'win32', arch: 'x64' })).toBe(reason);
  });

  /* The command line the restore-failure text names: run by hand (#6319). */
  function runCli(torch: string, loads: (check: number) => boolean) {
    const venv = venvWith(torch);
    const sp = join(venv, 'Lib', 'site-packages');
    writeOrtMarker(sp, '1.32.0');
    const calls: string[][] = [];
    let checks = 0;
    const spawn = (_py: string, args: string[]) => {
      calls.push(args);
      return { status: args[0] === '-c' && !loads(++checks) ? 1 : 0 };
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = runOrtCliSwap('python', venv, planOrtSwap('nvidia', 'win32'), spawn);
      const text = [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join('');
      const marked = readdirSync(sp).some(
        (d) => /^onnxruntime-\d.*\.dist-info$/.test(d) && isOurMarker(join(sp, d)),
      );
      return { code, calls, text, marked };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }
  const OUTDATED =
    'The voice engine runtime is older than the app. Rebuild it in the Model Manager to use the graphics card.';

  it('the command line on a runtime that does not fit: no swap step, marker kept, exit 1', () => {
    const run = runCli('2.11.0+cu128', () => true);
    expect(run.code).toBe(1);
    expect(run.calls).toEqual([ORT_LOAD_CHECK]);
    expect(run.marked).toBe(true);
    expect(run.text).toContain(OUTDATED);
  });

  it('the command line on a runtime that does not fit installs the CPU build when nothing loads', () => {
    const run = runCli('2.11.0+cu128', (check) => check > 1);
    expect(run.code).toBe(1);
    expect(run.calls).toEqual([ORT_LOAD_CHECK, ['-m', 'pip', ...ORT_CPU_STEP], ORT_LOAD_CHECK]);
    expect(run.marked).toBe(true);
    expect(run.text).toContain(OUTDATED);
    expect(run.text).toContain('Kokoro can run on the CPU');
  });

  it('the command line on a runtime that fits runs the swap, writes the marker and exits 0', () => {
    const run = runCli('2.14.1+cu132', () => true);
    expect(run.code).toBe(0);
    expect(run.calls).toEqual(
      planOrtSwap('nvidia', 'win32').steps.map((step: string[]) => ['-m', 'pip', ...step]),
    );
    expect(run.marked).toBe(true);
    expect(run.text).not.toContain(OUTDATED);
  });
});
