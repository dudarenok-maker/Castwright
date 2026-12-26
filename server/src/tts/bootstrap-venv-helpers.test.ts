/* fs-21 — bootstrap-venv.mjs helpers. The script's main() is
   guarded (runs only when invoked directly), so importing it here is inert.
   installForProfile logs its progress to stdout even with a fake pip; these tests
   capture it so the suite never prints install-looking output (#3712). */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  venvPythonPath,
  venvAlreadyBootstrapped,
  installForProfile,
  main,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/bootstrap-venv.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { ORT_CPU_STEP, ORT_LOAD_CHECK } from '../../tts-sidecar/scripts/install-ort.mjs';
import { readStamp, writeStamp, resolveRequired } from '../../tts-sidecar/scripts/venv-migration.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeOrtVenv } from './test-support/fake-ort-venv.js';

// main() probes the GPU and creates the venv through these; neither may run for real.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ status: 0, stdout: 'cp312\n' })),
}));

const SIDECAR_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tts-sidecar');
const CPU_SENTENCE =
  'Kokoro will run on the CPU, which is slower: its GPU support could not be installed. ' +
  'The other voice engines still use the graphics card.';
const loads = () => true;
const loadsNothing = () => false;
const NVIDIA_PREINSTALL = [
  'install',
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
];

/** A fake `runPip` that records every pip arg list and fails the calls whose
    joined args match any `failOn` substring. */
function fakePip(failOn: string[] = []) {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    return !failOn.some((f) => args.join(' ').includes(f));
  };
  return { run, calls };
}

describe('bootstrap-venv helpers', () => {
  it('venvPythonPath: win32 → Scripts/python.exe, posix → bin/python', () => {
    expect(venvPythonPath('/v', 'win32')).toBe(join('/v', 'Scripts', 'python.exe'));
    expect(venvPythonPath('/v', 'linux')).toBe(join('/v', 'bin', 'python'));
  });
  it('venvAlreadyBootstrapped reflects the python binary presence', () => {
    const d = mkdtempSync(join(tmpdir(), 'v-'));
    expect(venvAlreadyBootstrapped(d, 'linux')).toBe(false);
    mkdirSync(join(d, 'bin'), { recursive: true });
    writeFileSync(join(d, 'bin', 'python'), '');
    expect(venvAlreadyBootstrapped(d, 'linux')).toBe(true);
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('installForProfile — Auto + CPU fallback (AMD phase 2)', () => {
  let stdoutSpy: MockInstance;
  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => stdoutSpy.mockRestore());

  it('nvidia pre-installs cu132 torch and the CUDA libraries, then the overlay, then swaps onnxruntime → onnxruntime-gpu', () => {
    const pip = fakePip();
    expect(installForProfile('/py', 'nvidia', pip.run, 'win32', null)).toBe('nvidia');
    const joined = pip.calls.map((c) => c.join(' '));
    // cu132 torch FIRST (PyPI default torch is CPU-only on Windows), in one call
    // with the libraries it was built with; no --no-cache-dir, so a retry does not
    // download everything again (#6319).
    expect(pip.calls[0]).toEqual(NVIDIA_PREINSTALL);
    // overlay next (pulls plain onnxruntime via kokoro-onnx), then the GPU swap —
    // so onnxruntime-gpu unambiguously owns the shared onnxruntime/ namespace.
    expect(joined[1]).toMatch(/install -r .*nvidia-cuda\.txt/);
    // INSTALL BEFORE UNINSTALL (#5771): GPU wheel first, then the plain uninstall, then the same install again.
    expect(joined[2]).toBe('install --force-reinstall --no-deps onnxruntime-gpu>=1.26,<1.27');
    // side-28: the install step now carries an explicit version constraint (see
    // install-ort.mjs's ONNXRUNTIME_GPU_CONSTRAINT) so the runtime isn't whatever
    // happened to be latest on PyPI on install date.
    expect(joined[3]).toBe('uninstall -y onnxruntime');
    expect(joined[4]).toBe('install --force-reinstall --no-deps onnxruntime-gpu>=1.26,<1.27');
    // #2600: a final, separate cuDNN(+cublas+cufft+cuda-runtime) install —
    // deliberately WITHOUT --no-deps (see install-ort.mjs's extraRuntimeSteps)
    // so onnxruntime-gpu's CUDAExecutionProvider can actually construct an
    // InferenceSession instead of silently falling back to CPU. cublas is
    // pinned alongside cuDNN (review finding M2) rather than left to resolve
    // unpinned. Pass 2 review (N4/N6, PR #2617): cublas is `~=12.8.0`, not
    // `~=12.9` — floor-plus-cap on the 12.8.x line torch cu128 bundles,
    // matching install-ort.mjs's own corrected comment — and nvrtc is
    // dropped entirely (onnxruntime's own DLL list never looks for it on
    // Windows). cuDNN tightened to `~=9.19.0` and cufft/cuda-runtime added
    // 2026-08-31 (register row A28, discharged/on-box confirmed) — see
    // install-ort.mjs's own comment on NVIDIA_CUDNN_CONSTRAINT for the real
    // torch-breaking regression an unpinned `~=9.0` caused on real hardware.
    expect(joined[5]).toBe(
      'install nvidia-cudnn-cu12~=9.19.0 nvidia-cublas-cu12~=12.8.0 nvidia-cufft-cu12~=11.3.3 nvidia-cuda-runtime-cu12~=12.8.0',
    );
    expect(pip.calls).toHaveLength(6);
  });

  it('nvidia: a failed ORT swap is fatal when nothing loads, with the original error', () => {
    const pip = fakePip(['onnxruntime-gpu']); // the GPU install step fails
    expect(() =>
      installForProfile('/py', 'nvidia', pip.run, 'win32', null, undefined, loadsNothing),
    ).toThrow(/ONNX runtime swap failed/);
  });

  // Pass 3 review finding N8 (PR #2617): the cuDNN step is named distinctly from
  // the ORT swap steps.
  it('nvidia: a failed cuDNN step (#2600) is fatal when nothing loads, and named correctly', () => {
    const pip = fakePip(['nvidia-cudnn-cu12']); // only the cuDNN step fails
    expect(() =>
      installForProfile('/py', 'nvidia', pip.run, 'win32', null, undefined, loadsNothing),
    ).toThrow(/cuDNN\/cublas runtime install failed/);
  });

  it('amd success: pre-installs ROCm wheels + amd overlay, returns amd', () => {
    const pip = fakePip();
    expect(installForProfile('/py', 'amd', pip.run, 'win32', null)).toBe('amd');
    const joined = pip.calls.map((c) => c.join(' '));
    expect(joined[0]).toMatch(/install --no-cache-dir .*torch-2\.8\.0a0.*\.whl/); // ROCm wheels
    expect(joined.some((c) => /install -r .*amd-rocm\.txt/.test(c))).toBe(true);
  });

  it('amd ROCm wheel failure → falls back to a CPU install (returns cpu + marker)', () => {
    const d = mkdtempSync(join(tmpdir(), 'venv-'));
    try {
      const pip = fakePip(['torch-2.8.0a0']); // the ROCm wheel install fails
      expect(installForProfile('/py', 'amd', pip.run, 'win32', d)).toBe('cpu');
      const joined = pip.calls.map((c) => c.join(' '));
      // fell back to the cpu overlay, and never installed the amd overlay
      expect(joined.some((c) => /install -r .*cpu\.txt/.test(c))).toBe(true);
      expect(joined.some((c) => /amd-rocm\.txt/.test(c))).toBe(false);
      // provenance (#3712): the FAILED line is installForProfile's own log(); only the fake pip ran
      expect(
        stdoutSpy.mock.calls.some((c) =>
          String(c[0]).includes('[bootstrap-venv] AMD ROCm install FAILED'),
        ),
      ).toBe(true);
      // and recorded the fallback marker for the runtime/UI to surface
      expect(existsSync(join(d, '.accelerator-fallback.json'))).toBe(true);
      expect(JSON.parse(readFileSync(join(d, '.accelerator-fallback.json'), 'utf8'))).toEqual({
        requested: 'amd',
        effective: 'cpu',
        reason: 'rocm-install-failed',
      });
    } finally {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('amd overlay failure (after torch ok) also falls back to cpu', () => {
    const pip = fakePip(['amd-rocm.txt']);
    expect(installForProfile('/py', 'amd', pip.run, 'win32', null)).toBe('cpu');
    expect(pip.calls.map((c) => c.join(' ')).some((c) => /cpu\.txt/.test(c))).toBe(true);
  });

  it('throws when even the CPU fallback install fails (genuinely fatal)', () => {
    const pip = fakePip(['torch-2.8.0a0', 'cpu.txt']); // ROCm + cpu both fail
    expect(() => installForProfile('/py', 'amd', pip.run, 'win32', null)).toThrow(/CPU fallback/);
  });
});

describe('installForProfile ORT marker wiring', () => {
  let stdoutSpy: MockInstance;
  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => stdoutSpy.mockRestore());

  function harness(profile: string, { failSwap = false } = {}) {
    const calls: string[] = [];
    const runPip = (args: string[]) => {
      calls.push(`pip ${args.join(' ')}`);
      if (failSwap && args[0] === 'install' && args.includes('--force-reinstall')) return false;
      return true;
    };
    const marker = {
      del: () => { calls.push('marker:delete'); },
      write: () => { calls.push('marker:write'); },
    };
    return { calls, runPip, marker, profile };
  }

  it('deletes the marker BEFORE any overlay install', () => {
    const h = harness('cpu');
    installForProfile('py', 'cpu', h.runPip, 'win32', '/venv', h.marker);
    const delIdx = h.calls.indexOf('marker:delete');
    const firstPip = h.calls.findIndex((c) => c.startsWith('pip install -r'));
    expect(delIdx).toBeGreaterThanOrEqual(0); // positive control: the delete actually happened
    expect(firstPip).toBeGreaterThanOrEqual(0); // positive control: an overlay install actually happened
    expect(delIdx).toBeLessThan(firstPip);
  });

  it('writes the marker only after a successful nvidia swap', () => {
    const h = harness('nvidia');
    installForProfile('py', 'nvidia', h.runPip, 'win32', '/venv', h.marker);
    const swapIdx = h.calls.findIndex((c) => c.includes('--force-reinstall'));
    const writeIdx = h.calls.indexOf('marker:write');
    expect(swapIdx).toBeGreaterThanOrEqual(0); // positive control: the swap step actually ran
    expect(writeIdx).toBeGreaterThanOrEqual(0); // positive control: the write actually happened
    expect(writeIdx).toBeGreaterThan(swapIdx);
  });

  it('never writes on cpu', () => {
    const h = harness('cpu');
    installForProfile('py', 'cpu', h.runPip, 'win32', '/venv', h.marker);
    expect(h.calls).toContain('marker:delete'); // positive control: the seam IS wired on cpu
    expect(h.calls).not.toContain('marker:write'); // and it correctly does not write
  });

  it('deletes the marker when the swap FAILS, before rethrowing', () => {
    const h = harness('nvidia', { failSwap: true });
    expect(() =>
      installForProfile('py', 'nvidia', h.runPip, 'win32', '/venv', h.marker, loadsNothing),
    ).toThrow();
    // one delete at entry, one on the failure path
    expect(h.calls.filter((c) => c === 'marker:delete')).toHaveLength(2);
    expect(h.calls).not.toContain('marker:write');
  });
});

/* #433 (plan 307, task 1): the AMD install and its CPU fallback, call by call.
   The last path segment is kept so the lists do not depend on the checkout. */
describe('installForProfile — AMD pip calls in order (#433)', () => {
  let stdoutSpy: MockInstance;
  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    stdoutSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  const shown = (calls: string[][]) => calls.map((c) => c.join(' ').replace(/-r \S+[\\/]/, '-r '));
  const ROCM =
    'install torch==2.11.0+rocm7.2 torchaudio==2.11.0+rocm7.2 --index-url https://download.pytorch.org/whl/rocm7.2';
  const UNINSTALL = 'uninstall -y torch torchaudio triton-rocm';
  const CPU_INDEX =
    'install torch==2.14.1 ; sys_platform != "darwin" torchaudio==2.11.1 ; sys_platform != "darwin" ' +
    'torch==2.11.0 ; sys_platform == "darwin" torchaudio==2.11.0 ; sys_platform == "darwin" ' +
    '--index-url https://download.pytorch.org/whl/cpu';

  it('in a container: the ROCm index first, then the amd overlay', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const pip = fakePip();
    expect(installForProfile('/py', 'amd', pip.run, 'linux', null)).toBe('amd');
    expect(shown(pip.calls)).toEqual([ROCM, 'install -r amd-rocm.txt']);
  });

  it('fallback: uninstall the ROCm torch, then the CPU index, then the CPU overlay', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const pip = fakePip(['amd-rocm.txt']);
    expect(installForProfile('/py', 'amd', pip.run, 'linux', null)).toBe('cpu');
    expect(shown(pip.calls)).toEqual([
      ROCM,
      'install -r amd-rocm.txt',
      UNINSTALL,
      CPU_INDEX,
      'install -r cpu.txt',
    ]);
  });

  it('win32 fallback has no CPU pre-install: uninstall, then the CPU overlay', () => {
    const pip = fakePip(['torch-2.8.0a0']);
    expect(installForProfile('/py', 'amd', pip.run, 'win32', null)).toBe('cpu');
    expect(shown(pip.calls).slice(1)).toEqual([UNINSTALL, 'install -r cpu.txt']);
  });

  it('a failed uninstall is fatal: the ROCm torch would otherwise stay under a cpu stamp', () => {
    const pip = fakePip(['torch-2.8.0a0', 'uninstall']);
    expect(() => installForProfile('/py', 'amd', pip.run, 'win32', null)).toThrow(/CPU fallback/);
    expect(shown(pip.calls)).not.toContain('install -r cpu.txt');
  });

  it('cpu on linux: the CPU index, then the CPU overlay', () => {
    const pip = fakePip();
    expect(installForProfile('/py', 'cpu', pip.run, 'linux', null)).toBe('cpu');
    expect(shown(pip.calls)).toEqual([CPU_INDEX, 'install -r cpu.txt']);
  });
});

describe('installForProfile: Kokoro falls back to the CPU (#6170)', () => {
  let stdoutSpy: MockInstance;
  const venvs: string[] = [];
  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    stdoutSpy.mockRestore();
    vi.unstubAllEnvs();
    for (const d of venvs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const printed = () => stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
  const venv = (opts?: Parameters<typeof fakeOrtVenv>[0]) => {
    const d = fakeOrtVenv(opts);
    venvs.push(d);
    return d;
  };
  const marker = () => ({ del: vi.fn(), write: vi.fn() });

  /** Fails swap step number `failStep` (0-based, counted after the overlay). */
  function swapPip(failStep: number) {
    const calls: string[][] = [];
    let n = -3; // torch pre-install and overlay come first
    const run = (args: string[]) => {
      calls.push(args);
      n += 1;
      return n !== failStep;
    };
    return { calls, run };
  }

  it('step 1 fails and it loads: no further pip call, nvidia, no marker', () => {
    const pip = swapPip(0);
    const m = marker();
    const d = venv({ owner: 'plain' });
    expect(installForProfile('/py', 'nvidia', pip.run, 'win32', d, m, loads)).toBe('nvidia');
    expect(pip.calls).toHaveLength(3);
    expect(m.write).not.toHaveBeenCalled();
    expect(printed()).toContain('ONNX runtime swap failed');
    expect(printed()).toContain(CPU_SENTENCE);
  });

  it('step 3 fails and it does not load: exactly one more pip call, ORT_CPU_STEP', () => {
    const pip = swapPip(2);
    const m = marker();
    const ortLoads = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(installForProfile('/py', 'nvidia', pip.run, 'win32', null, m, ortLoads)).toBe('nvidia');
    expect(pip.calls).toHaveLength(6); // torch, overlay, 3 swap steps, CPU step
    expect(pip.calls[5]).toEqual(ORT_CPU_STEP);
    expect(pip.calls.slice(5).some((c) => c[0] === 'uninstall')).toBe(false);
  });

  it('the NVIDIA library step fails and it loads: no further pip call', () => {
    const pip = swapPip(3);
    expect(installForProfile('/py', 'nvidia', pip.run, 'win32', null, marker(), loads)).toBe(
      'nvidia',
    );
    expect(pip.calls).toHaveLength(6); // torch, overlay, 4 swap steps
    expect(printed()).toContain('cuDNN/cublas runtime install failed');
  });

  it('the marker write throws on a complete GPU runtime: nvidia, without the CPU sentence', () => {
    const m = marker();
    m.write.mockImplementation(() => {
      throw new Error('disk full');
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(installForProfile('/py', 'nvidia', () => true, 'win32', venv(), m, loads)).toBe(
        'nvidia',
      );
    } finally {
      stderrSpy.mockRestore();
    }
    expect(m.del).toHaveBeenCalledTimes(2);
    expect(printed()).toContain('ONNX runtime marker write failed');
    expect(printed()).not.toContain(CPU_SENTENCE);
  });

  it('the CPU step fails: throws the original error', () => {
    const run = (a: string[]) => a[0] !== 'uninstall' && a.join(' ') !== ORT_CPU_STEP.join(' ');
    expect(() =>
      installForProfile('/py', 'nvidia', run, 'win32', null, marker(), loadsNothing),
    ).toThrow(/ONNX runtime swap failed \(pip uninstall -y onnxruntime\)/);
  });

  it('it still does not load after the CPU step: throws the original error', () => {
    const pip = fakePip(['uninstall']);
    expect(() =>
      installForProfile('/py', 'nvidia', pip.run, 'win32', null, marker(), loadsNothing),
    ).toThrow(/ONNX runtime swap failed \(pip uninstall -y onnxruntime\)/);
    expect(pip.calls[pip.calls.length - 1]).toEqual(ORT_CPU_STEP);
  });

  it('the default load check is refused under vitest and never spawns', () => {
    const pip = fakePip(['uninstall']);
    expect(() => installForProfile('/py', 'nvidia', pip.run, 'win32', null)).toThrow(
      /ONNX runtime swap failed/,
    );
    expect(ORT_LOAD_CHECK[0]).toBe('-c');
  });

  /* A gutted package still imports, as an empty namespace package (plan 311). */
  it('the load check asks for more than a plain import', () => {
    expect(ORT_LOAD_CHECK[1]).toContain('o.InferenceSession');
    expect(ORT_LOAD_CHECK[1]).toContain('assert o.get_version_string() == o.__version__');
  });

  it('main() writes the stamp with profile nvidia after a fallback', () => {
    const d = venv({ owner: 'plain' });
    const py = venvPythonPath(d, process.platform);
    mkdirSync(dirname(py), { recursive: true });
    writeFileSync(py, '');
    const { pythonTag, reqHash } = resolveRequired(SIDECAR_DIR, 'nvidia');
    writeStamp(d, { pythonTag, profile: 'nvidia', reqHash: 'old' });
    vi.stubEnv('SIDECAR_VENV_DIR', d);
    vi.stubEnv('ACCELERATOR', 'nvidia');
    vi.stubEnv('PIP_CONSTRAINT', '');
    const pip = fakePip(['onnxruntime-gpu']);
    main({ runPip: pip.run, ortLoads: loads });
    expect(readStamp(d)).toMatchObject({ profile: 'nvidia', reqHash });
  });
});

describe('installForProfile: the NVIDIA pre-install is one pip call (#6319)', () => {
  const dirs: string[] = [];
  const realArgv = process.argv;
  beforeEach(() => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });
  afterEach(() => {
    process.argv = realArgv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Run main() on an NVIDIA box, over no venv at all or over an outdated one. */
  function setUp(kind: 'fresh' | 'in-place', pip: ReturnType<typeof fakePip>) {
    const d = mkdtempSync(join(tmpdir(), 'venv-'));
    dirs.push(d);
    if (kind === 'in-place') {
      const py = venvPythonPath(d, process.platform);
      mkdirSync(dirname(py), { recursive: true });
      writeFileSync(py, '');
      const { pythonTag } = resolveRequired(SIDECAR_DIR, 'nvidia');
      writeStamp(d, { pythonTag, profile: 'nvidia', reqHash: 'old' });
    }
    vi.stubEnv('SIDECAR_VENV_DIR', d);
    vi.stubEnv('ACCELERATOR', 'nvidia');
    vi.stubEnv('PIP_CONSTRAINT', '');
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', 'python'];
    main({ runPip: pip.run, ortLoads: loads });
  }

  it.each(['fresh', 'in-place'] as const)('%s: the first pip call is the whole set', (kind) => {
    const pip = fakePip();
    setUp(kind, pip);
    expect(pip.calls[0]).toEqual(NVIDIA_PREINSTALL);
    expect(pip.calls.filter((c) => c.includes('--index-url'))).toHaveLength(1);
  });

  it.each(['fresh', 'in-place'] as const)('%s: when it fails, no other pip call runs', (kind) => {
    const pip = fakePip(['--index-url']);
    expect(() => setUp(kind, pip)).toThrow('exit 1');
    expect(pip.calls).toEqual([NVIDIA_PREINSTALL]);
  });

  it('the error names the step, not the whole pip command', () => {
    const pip = fakePip(['--index-url']);
    let message = '';
    try {
      installForProfile('/py', 'nvidia', pip.run, 'win32', null);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe('torch pre-install failed for the nvidia overlay');
  });
});
