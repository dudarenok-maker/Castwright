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
  AMD_CARD_CHECK,
  relayPip,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/bootstrap-venv.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { ROCM_PACKAGES } from '../../tts-sidecar/scripts/accelerator-profile.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { ORT_CPU_STEP, ORT_LOAD_CHECK, writeOrtMarker } from '../../tts-sidecar/scripts/install-ort.mjs';
import { readStamp, writeStamp, resolveRequired } from '../../tts-sidecar/scripts/venv-migration.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeOrtVenv } from './test-support/fake-ort-venv.js';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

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
/** The AMD card check (#6340) answering that the card can calculate. */
const cardWorks = () => ({ status: 0 });
/** The pause before a torch retry (#6340), without sleeping. */
const noWait = () => {};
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
    expect(joined[2]).toBe('install --force-reinstall --no-deps onnxruntime-gpu>=1.32,<1.33');
    // side-28: the install step now carries an explicit version constraint (see
    // install-ort.mjs's ONNXRUNTIME_GPU_CONSTRAINT) so the runtime isn't whatever
    // happened to be latest on PyPI on install date.
    expect(joined[3]).toBe('uninstall -y onnxruntime');
    expect(joined[4]).toBe('install --force-reinstall --no-deps onnxruntime-gpu>=1.32,<1.33');
    // #2600: a final, separate install of the libraries, without --no-deps, so the
    // CUDA execution provider can build a session. The same six exact pins as the
    // torch pre-install (#6319).
    expect(pip.calls[5]).toEqual([
      'install',
      'nvidia-cudnn-cu13==9.24.0.43',
      'nvidia-cublas==13.4.1.3',
      'nvidia-cufft==12.2.0.57',
      'nvidia-cuda-runtime==13.2.86',
      'nvidia-cuda-nvrtc==13.2.86',
      'nvidia-nvjitlink==13.2.86',
    ]);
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
    const pip = fakePip(['install nvidia-cudnn-cu13']); // only the cuDNN step fails
    expect(() =>
      installForProfile('/py', 'nvidia', pip.run, 'win32', null, undefined, loadsNothing),
    ).toThrow(/cuDNN\/cublas runtime install failed/);
  });

  it('amd success: pre-installs ROCm wheels + amd overlay, returns amd', () => {
    const pip = fakePip();
    expect(
      installForProfile('/py', 'amd', pip.run, 'win32', null, undefined, undefined, {
        runPython: cardWorks,
      }),
    ).toBe('amd');
    const joined = pip.calls.map((c) => c.join(' '));
    expect(joined[0]).toBe(
      'install --no-cache-dir --retries 2 torch[device-all]==2.11.0+rocm7.14.1 torchaudio==2.11.0+rocm7.14.1 ' +
        '--index-url https://repo.amd.com/rocm/whl-multi-arch --timeout 120',
    ); // ROCm torch
    expect(joined.some((c) => /install -r .*amd-rocm\.txt/.test(c))).toBe(true);
  });

  it('amd ROCm wheel failure → falls back to a CPU install (returns cpu + marker)', () => {
    const d = mkdtempSync(join(tmpdir(), 'venv-'));
    try {
      const pip = fakePip(['rocm7.14.1']); // the ROCm wheel install fails
      // Long paths "on", so the length of the temp folder does not matter.
      expect(
        installForProfile('/py', 'amd', pip.run, 'win32', d, undefined, undefined, {
          longPathProbe: () => '0x1',
          wait: noWait,
        }),
      ).toBe('cpu');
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
    expect(
      installForProfile('/py', 'amd', pip.run, 'win32', null, undefined, undefined, {
        runPython: cardWorks,
      }),
    ).toBe('cpu');
    expect(pip.calls.map((c) => c.join(' ')).some((c) => /cpu\.txt/.test(c))).toBe(true);
  });

  it('throws when even the CPU fallback install fails (genuinely fatal)', () => {
    const pip = fakePip(['rocm7.14.1', 'cpu.txt']); // ROCm + cpu both fail
    expect(() =>
      installForProfile('/py', 'amd', pip.run, 'win32', null, undefined, undefined, {
        wait: noWait,
      }),
    ).toThrow(/CPU fallback/);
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
    'install --no-cache-dir --retries 2 torch==2.14.1+rocm7.14 torchaudio==2.11.1+rocm7.14 ' +
    '--index-url https://download.pytorch.org/whl/rocm7.14 --timeout 120';
  const UNINSTALL = ['uninstall -y torch torchaudio', ...ROCM_PACKAGES].join(' ');
  const CPU_INDEX =
    'install torch==2.14.1 torchaudio==2.11.1 --index-url https://download.pytorch.org/whl/cpu';
  const installAmdOnLinux = (run: (a: string[]) => boolean) =>
    installForProfile('/py', 'amd', run, 'linux', null, undefined, undefined, {
      runPython: cardWorks,
    });

  it('in a container: the ROCm index first, then the amd overlay', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const pip = fakePip();
    expect(installAmdOnLinux(pip.run)).toBe('amd');
    expect(shown(pip.calls)).toEqual([ROCM, 'install -r amd-rocm.txt']);
  });

  it('fallback: uninstall the ROCm torch, then the CPU index, then the CPU overlay', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const pip = fakePip(['amd-rocm.txt']);
    expect(installAmdOnLinux(pip.run)).toBe('cpu');
    expect(shown(pip.calls)).toEqual([
      ROCM,
      'install -r amd-rocm.txt',
      UNINSTALL,
      CPU_INDEX,
      'install -r cpu.txt',
    ]);
  });

  it('win32 fallback has no CPU pre-install: uninstall, then the CPU overlay', () => {
    const pip = fakePip(['rocm7.14.1']);
    expect(
      installForProfile('/py', 'amd', pip.run, 'win32', null, undefined, undefined, {
        wait: noWait,
      }),
    ).toBe('cpu');
    // The first three calls are the torch step and its two retries.
    expect(shown(pip.calls).slice(3)).toEqual([UNINSTALL, 'install -r cpu.txt']);
  });

  it('a failed uninstall is fatal: the ROCm torch would otherwise stay under a cpu stamp', () => {
    const pip = fakePip(['rocm7.14.1', 'uninstall']);
    expect(() =>
      installForProfile('/py', 'amd', pip.run, 'win32', null, undefined, undefined, {
        wait: noWait,
      }),
    ).toThrow(/CPU fallback/);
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

describe('main(): the NVIDIA driver check (#6319)', () => {
  const dirs: string[] = [];
  const realArgv = process.argv;
  let stderr = '';
  let stdout = '';
  const OLD = () => '572.16\n';
  const SENTENCE =
    'Your NVIDIA driver is version 572.16. This release needs version 580 or newer. ' +
    'Update the driver, then try again. The voice engine was not changed.';
  const HINT =
    'If there is no such driver for your card, choose CPU only under GPU accelerator, or set the ' +
    'environment variable ACCELERATOR to cpu, and try again. Everything then runs on the CPU.';

  beforeEach(() => {
    stderr = '';
    stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      stdout += String(c);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      stderr += String(c);
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    vi.mocked(spawnSync).mockClear();
  });
  afterEach(() => {
    process.argv = realArgv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A venv folder that does not exist yet, or an outdated nvidia runtime with an ORT marker. */
  function runtime(kind: 'fresh' | 'in-place' | 'wrong-python') {
    const root = mkdtempSync(join(tmpdir(), 'venv-'));
    dirs.push(root);
    const d = join(root, '.venv');
    if (kind !== 'fresh') {
      mkdirSync(d, { recursive: true });
      const py = venvPythonPath(d, process.platform);
      mkdirSync(dirname(py), { recursive: true });
      writeFileSync(py, '');
      const { pythonTag, reqHash } = resolveRequired(SIDECAR_DIR, 'nvidia');
      writeStamp(d, {
        pythonTag: kind === 'wrong-python' ? 'cp311' : pythonTag,
        profile: 'nvidia',
        reqHash: kind === 'wrong-python' ? reqHash : 'old',
      });
    }
    vi.stubEnv('SIDECAR_VENV_DIR', d);
    vi.stubEnv('ACCELERATOR', 'nvidia');
    vi.stubEnv('PIP_CONSTRAINT', '');
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', 'python'];
    return d;
  }

  it('fresh setup: exit 1 with the sentence and the CPU hint; no venv, no pip', () => {
    const d = runtime('fresh');
    const pip = fakePip();
    expect(() => main({ runPip: pip.run, ortLoads: loads, driverProbe: OLD })).toThrow('exit 1');
    expect(stderr).toBe(`[bootstrap-venv] ${SENTENCE} ${HINT}\n`);
    expect(existsSync(d)).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(pip.calls).toEqual([]);
  });

  it('in-place update: exit 1 with the sentence alone; no pip, no marker deleted, stamp kept', () => {
    const d = runtime('in-place');
    const sitePackages = join(d, 'Lib', 'site-packages');
    mkdirSync(sitePackages, { recursive: true });
    writeOrtMarker(sitePackages, '1.26.0');
    const marker = join(sitePackages, 'onnxruntime-1.26.0.dist-info');
    expect(existsSync(marker)).toBe(true);
    const stamp = readStamp(d);
    const pip = fakePip();
    expect(() => main({ runPip: pip.run, ortLoads: loads, driverProbe: OLD })).toThrow('exit 1');
    expect(stderr).toBe(`[bootstrap-venv] ${SENTENCE}\n`);
    expect(pip.calls).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(true);
    expect(readStamp(d)).toEqual(stamp);
  });

  it('a runtime that needs a reinstall says that, and does not ask the driver', () => {
    runtime('wrong-python');
    const probe = vi.fn(OLD);
    expect(() => main({ driverProbe: probe })).toThrow('exit 1');
    expect(stderr).toMatch(/needs a fresh reinstall/);
    expect(probe).not.toHaveBeenCalled();
  });

  it('--check refuses an old driver and changes nothing, also for a runtime it could not update', () => {
    const d = runtime('wrong-python');
    const stamp = readStamp(d);
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', '--check'];
    const pip = fakePip();
    expect(() => main({ runPip: pip.run, driverProbe: OLD })).toThrow('exit 1');
    expect(stderr).toBe(`[bootstrap-venv] ${SENTENCE} ${HINT}\n`);
    expect(pip.calls).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(readStamp(d)).toEqual(stamp);
  });

  /* Rebuild removes the stamp with the runtime, so the profile is the one a fresh
     install would get: here detection finds no NVIDIA card (execSync answers ''). */
  it('--check ignores the stamp', () => {
    runtime('in-place');
    vi.stubEnv('ACCELERATOR', undefined);
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', '--check'];
    const probe = vi.fn(OLD);
    main({ driverProbe: probe });
    expect(probe).not.toHaveBeenCalled();
  });

  it('--check with a new driver returns without creating anything', () => {
    const d = runtime('fresh');
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', '--check'];
    const pip = fakePip();
    main({ runPip: pip.run, driverProbe: () => '621.47' });
    expect(existsSync(d)).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(pip.calls).toEqual([]);
  });

  it('--check logs an unreadable driver and goes on', () => {
    runtime('fresh');
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', '--check'];
    main({ driverProbe: () => '' });
    expect(stdout).toMatch(/\[bootstrap-venv\] .*could not be read/);
  });
});

describe('main(): the Mac check (#6562)', () => {
  const dirs: string[] = [];
  const realArgv = process.argv;
  let stderr = '';
  const OLD_MAC = { platform: 'darwin', release: '22.6.0', arch: 'arm64', cpu: 'Apple M1' };
  const INTEL_MAC = { platform: 'darwin', release: '24.1.0', arch: 'x64', cpu: 'Intel(R) Core(TM) i7' };
  const OLD_SENTENCE =
    "This Mac's macOS is older than version 14, which this release needs. " +
    'Update macOS, then try again. The voice engine was not changed.';
  const INTEL_SENTENCE =
    'This is an Intel Mac. This release needs a Mac with Apple Silicon (M1 or newer). ' +
    'The voice engine was not changed.';
  const HOSTS = [
    ['an old Mac', OLD_MAC, OLD_SENTENCE],
    ['an Intel Mac', INTEL_MAC, INTEL_SENTENCE],
  ] as const;
  const CASES = (['apple', 'cpu'] as const).flatMap((profile) =>
    HOSTS.map(([name, host, sentence]) => [profile, name, host, sentence] as const),
  );

  beforeEach(() => {
    stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      stderr += String(c);
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    vi.mocked(spawnSync).mockClear();
  });
  afterEach(() => {
    process.argv = realArgv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  type Kind = 'fresh' | 'in-place' | 'up-to-date' | 'wrong-python' | 'no-stamp';

  function runtime(profile: 'apple' | 'cpu', kind: Kind) {
    const root = mkdtempSync(join(tmpdir(), 'venv-'));
    dirs.push(root);
    const d = join(root, '.venv');
    if (kind !== 'fresh') {
      const py = venvPythonPath(d, process.platform);
      mkdirSync(dirname(py), { recursive: true });
      writeFileSync(py, '');
    }
    if (kind !== 'fresh' && kind !== 'no-stamp') {
      const { pythonTag, reqHash } = resolveRequired(SIDECAR_DIR, profile);
      writeStamp(d, {
        pythonTag: kind === 'wrong-python' ? 'cp311' : pythonTag,
        profile,
        reqHash: kind === 'in-place' ? 'old' : reqHash,
      });
    }
    vi.stubEnv('SIDECAR_VENV_DIR', d);
    vi.stubEnv('ACCELERATOR', profile);
    vi.stubEnv('PIP_CONSTRAINT', '');
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', 'python'];
    return d;
  }

  function expectRefused(macHost: typeof OLD_MAC, sentence: string) {
    const pip = fakePip();
    expect(() => main({ runPip: pip.run, ortLoads: loads, macHost })).toThrow('exit 1');
    expect(stderr).toBe(`[bootstrap-venv] ${sentence}\n`);
    expect(pip.calls).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
  }

  it.each(CASES)('%s, fresh setup on %s: the sentence, no folder', (profile, _n, host, sentence) => {
    const d = runtime(profile, 'fresh');
    expectRefused(host, sentence);
    expect(existsSync(d)).toBe(false);
  });

  it.each(CASES)('%s, update on %s: the sentence, marker and stamp kept', (profile, _n, host, sentence) => {
    const d = runtime(profile, 'in-place');
    const sitePackages = join(d, 'Lib', 'site-packages');
    mkdirSync(sitePackages, { recursive: true });
    writeOrtMarker(sitePackages, '1.26.0');
    const marker = join(sitePackages, 'onnxruntime-1.26.0.dist-info');
    const stamp = readStamp(d);
    expectRefused(host, sentence);
    expect(existsSync(marker)).toBe(true);
    expect(readStamp(d)).toEqual(stamp);
  });

  it.each(CASES)('%s, --check on %s: refuses and changes nothing', (profile, _n, host, sentence) => {
    const d = runtime(profile, 'wrong-python');
    const stamp = readStamp(d);
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', '--check'];
    expectRefused(host, sentence);
    expect(readStamp(d)).toEqual(stamp);
  });

  it.each(CASES)('%s, unusable runtime on %s: the Mac sentence, not the reinstall text', (profile, _n, host, sentence) => {
    for (const kind of ['no-stamp', 'wrong-python'] as const) {
      stderr = '';
      runtime(profile, kind);
      expectRefused(host, sentence);
    }
  });

  it('an nvidia profile is refused too, before the driver is asked', () => {
    runtime('cpu', 'fresh');
    vi.stubEnv('ACCELERATOR', 'nvidia');
    const driverProbe = vi.fn(() => '572.16\n');
    expect(() => main({ driverProbe, macHost: OLD_MAC })).toThrow('exit 1');
    expect(stderr).toBe(`[bootstrap-venv] ${OLD_SENTENCE}\n`);
    expect(driverProbe).not.toHaveBeenCalled();
  });

  it.each(CASES)('%s, up-to-date runtime on %s: not refused', (profile, _n, host) => {
    runtime(profile, 'up-to-date');
    const pip = fakePip();
    main({ runPip: pip.run, macHost: host });
    expect(stderr).toBe('');
    expect(pip.calls).toEqual([]);
  });
});

/* #6340 (plan 314, task 3): the path check, the retried download and the clean-up. */
describe('AMD installs: path check, retry and clean-up (#6340)', () => {
  const dirs: string[] = [];
  const realArgv = process.argv;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const LONG_PATHS_OFF = () => '    LongPathsEnabled    REG_DWORD    0x0';
  const ROCM_WHEELS = [
    'torch[device-all]==2.11.0+rocm7.14.1',
    'torchaudio==2.11.0+rocm7.14.1',
    '--index-url',
    'https://repo.amd.com/rocm/whl-multi-arch',
    '--timeout',
    '120',
  ];
  const TOO_LONG_LOG =
    "[bootstrap-venv] AMD's files do not fit in this folder, because its path is too long. " +
    'Installing for the CPU instead.';
  let stdout = '';
  let stderr = '';

  beforeEach(() => {
    stdout = '';
    stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      stdout += String(c);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      stderr += String(c);
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    process.argv = realArgv;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A runtime folder whose resolved path is exactly `length` characters. */
  function folder(length: number) {
    const root = mkdtempSync(join(tmpdir(), 'v-'));
    dirs.push(root);
    const d = join(root, 'x'.repeat(length - resolve(root).length - 1));
    mkdirSync(d);
    expect(resolve(d)).toHaveLength(length); // control: the folder is what the test says
    return d;
  }

  const install = (
    d: string,
    run: (a: string[]) => boolean,
    platform = 'win32',
    wait: (ms: number) => void = () => {},
  ) =>
    installForProfile('/py', 'amd', run, platform, d, undefined, loads, {
      longPathProbe: LONG_PATHS_OFF,
      runPython: cardWorks,
      wait,
    });
  const fallbackMarker = (d: string) =>
    JSON.parse(readFileSync(join(d, '.accelerator-fallback.json'), 'utf8'));

  /** A fake pip that writes the download cache like the real one, and fails the
      first `failures` torch calls. */
  function cachingPip(failures = 0) {
    const calls: string[][] = [];
    const cacheSeenLater: boolean[] = [];
    let cache = '';
    let failed = 0;
    const run = (args: string[]) => {
      calls.push(args);
      const at = args.indexOf('--cache-dir');
      if (at < 0) {
        if (cache) cacheSeenLater.push(existsSync(cache));
        return true;
      }
      cache = args[at + 1]!;
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, 'finished.whl'), '');
      if (failed >= failures) return true;
      failed += 1;
      return false;
    };
    return { run, calls, cacheSeenLater };
  }

  it('too long: the CPU, the reason path-too-long, and no ROCm package in any pip call', () => {
    const d = folder(77);
    vi.stubEnv('SIDECAR_VENV_DIR', d);
    const pip = fakePip();
    expect(install(d, pip.run)).toBe('cpu');
    expect(fallbackMarker(d)).toEqual({
      requested: 'amd',
      effective: 'cpu',
      reason: 'path-too-long',
    });
    expect(pip.calls.length).toBeGreaterThan(0); // control: the CPU install ran
    const words = pip.calls.flat();
    expect(words.filter((w) => ROCM_PACKAGES.includes(w) || /\+rocm|amd-rocm\.txt/.test(w))).toEqual(
      [],
    );
    expect(stdout).toContain(TOO_LONG_LOG);
    expect(stdout).not.toContain('characters');
  });

  it('fits: the torch step keeps a download cache in the runtime folder', () => {
    const d = folder(76);
    const pip = fakePip();
    expect(install(d, pip.run)).toBe('amd');
    expect(pip.calls[0]).toEqual([
      'install',
      '--cache-dir',
      join(d, '.pip-cache'),
      '--retries',
      '2',
      ...ROCM_WHEELS,
    ]);
    expect(stdout).toContain('pre-installing ROCm torch and torchaudio');
  });

  it('fits, in a Linux container: the same options around the index specs', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    const d = folder(100); // the path limit is Windows only
    const pip = fakePip();
    expect(install(d, pip.run, 'linux')).toBe('amd');
    expect(pip.calls[0]).toEqual([
      'install',
      '--cache-dir',
      join(d, '.pip-cache'),
      '--retries',
      '2',
      'torch==2.14.1+rocm7.14',
      'torchaudio==2.11.1+rocm7.14',
      '--index-url',
      'https://download.pytorch.org/whl/rocm7.14',
      '--timeout',
      '120',
    ]);
  });

  it('retry: two failures, then success → amd, three identical calls, no cache left', () => {
    const d = folder(70);
    const pip = cachingPip(2);
    const wait = vi.fn();
    expect(install(d, pip.run, 'win32', wait)).toBe('amd');
    expect(wait.mock.calls).toEqual([[15000], [60000]]);
    expect(stdout).toContain('the ROCm torch install failed; trying again in 15 seconds');
    expect(stdout).toContain('the ROCm torch install failed; trying again in 60 seconds');
    expect(pip.calls.slice(0, 3)).toEqual([pip.calls[0], pip.calls[0], pip.calls[0]]);
    expect(pip.calls.filter((c) => c.includes('--cache-dir'))).toHaveLength(3);
    expect(existsSync(join(d, '.pip-cache'))).toBe(false);
    expect(pip.cacheSeenLater.length).toBeGreaterThan(0); // control: later calls ran
    expect(pip.cacheSeenLater).not.toContain(true); // gone before the overlay
  });

  it('retry: three failures → cpu, rocm-install-failed, no cache left', () => {
    const d = folder(70);
    const pip = cachingPip(3);
    const wait = vi.fn();
    expect(install(d, pip.run, 'win32', wait)).toBe('cpu');
    expect(wait.mock.calls).toEqual([[15000], [60000]]); // none after the last failure
    expect(pip.calls.filter((c) => c.includes('--cache-dir'))).toHaveLength(3);
    expect(fallbackMarker(d).reason).toBe('rocm-install-failed');
    expect(existsSync(join(d, '.pip-cache'))).toBe(false);
  });

  it.each([
    ['the first try succeeds', 0, []],
    ['the second try succeeds', 1, [[15000]]],
  ])('retry: %s → waits %j', (_name, failures, waits) => {
    const wait = vi.fn();
    expect(install(folder(70), cachingPip(failures).run, 'win32', wait)).toBe('amd');
    expect(wait.mock.calls).toEqual(waits);
  });

  it('retry: the default wait is refused under vitest', () => {
    const run = fakePip(['rocm7.14.1']).run;
    expect(() => installForProfile('/py', 'amd', run, 'win32', null)).toThrow(
      'installForProfile: real wait refused under vitest (#3712); inject wait',
    );
  });

  it('retry: the default wait sleeps for the given time', () => {
    vi.stubEnv('VITEST', '');
    const sleep = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out'); // nothing sleeps
    installForProfile('/py', 'amd', cachingPip(2).run, 'win32', folder(70), undefined, loads, {
      longPathProbe: LONG_PATHS_OFF,
      runPython: cardWorks,
    });
    expect(sleep.mock.calls.map((c) => c.slice(1))).toEqual([
      [0, 0, 15000],
      [0, 0, 60000],
    ]);
  });

  it('retry: main() passes its wait on', () => {
    amdRuntimeWithTorch();
    const wait = vi.fn();
    expect(() =>
      main({
        runPip: fakePip(['rocm7.14.1']).run,
        ortLoads: loads,
        longPathProbe: LONG_PATHS_OFF,
        wait,
      }),
    ).toThrow('exit 1');
    expect(wait.mock.calls).toEqual([[15000], [60000]]);
  });

  it('retry: the cache is deleted even when pip throws', () => {
    const d = folder(70);
    let made = false;
    const run = (args: string[]) => {
      const at = args.indexOf('--cache-dir');
      if (at >= 0) {
        mkdirSync(args[at + 1]!, { recursive: true });
        made = existsSync(join(d, '.pip-cache'));
      }
      throw new Error('spawn failed');
    };
    expect(() => install(d, run)).toThrow('spawn failed');
    expect(made).toBe(true); // control: there was a cache to delete
    expect(existsSync(join(d, '.pip-cache'))).toBe(false);
  });

  it('clean-up: the fallback first uninstalls torch, torchaudio and every ROCm package', () => {
    const d = folder(70);
    const pip = fakePip(['amd-rocm.txt']);
    expect(install(d, pip.run)).toBe('cpu');
    const after = pip.calls.findIndex((c) => c.join(' ').includes('amd-rocm.txt')) + 1;
    expect(ROCM_PACKAGES.length).toBeGreaterThan(50); // control: the list is the long one
    expect(pip.calls[after]).toEqual([
      'uninstall',
      '-y',
      'torch',
      'torchaudio',
      ...ROCM_PACKAGES,
    ]);
  });

  /** main() over an existing amd runtime whose requirements changed, on Windows. */
  function amdRuntime(length: number) {
    const d = folder(length);
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
    const py = venvPythonPath(d, 'win32');
    mkdirSync(dirname(py), { recursive: true });
    writeFileSync(py, '');
    const { pythonTag } = resolveRequired(SIDECAR_DIR, 'amd');
    writeStamp(d, { pythonTag, profile: 'amd', reqHash: 'old' });
    vi.stubEnv('SIDECAR_VENV_DIR', d);
    vi.stubEnv('ACCELERATOR', 'amd');
    vi.stubEnv('PIP_CONSTRAINT', '');
    process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', 'python'];
    return d;
  }

  it('in place, too long: exit 1 with the sentence, no pip call, stamp unchanged', () => {
    const d = amdRuntime(77);
    const stamp = readStamp(d);
    const pip = fakePip();
    expect(() =>
      main({ runPip: pip.run, ortLoads: loads, longPathProbe: LONG_PATHS_OFF }),
    ).toThrow('exit 1');
    expect(stderr).toBe(
      '[bootstrap-venv] The folder of the voice engine runtime has a path of 77 characters. ' +
        "AMD's files need 76 or fewer. Move Castwright to a folder with a shorter path, or turn on " +
        'long paths in Windows, then try again. The voice engine was not changed.\n',
    );
    expect(pip.calls).toEqual([]);
    expect(readStamp(d)).toEqual(stamp);
    expect(existsSync(join(d, '.accelerator-fallback.json'))).toBe(false);
  });

  it('in place at 77 with long paths on: main() passes its probe on, and updates', () => {
    const d = amdRuntime(77);
    const pip = fakePip();
    main({
      runPip: pip.run,
      runPython: cardWorks,
      ortLoads: loads,
      longPathProbe: () => '0x1',
    });
    expect(pip.calls[0]!.slice(-ROCM_WHEELS.length)).toEqual(ROCM_WHEELS);
    expect(readStamp(d)).toMatchObject({ profile: 'amd' });
    expect(readStamp(d)!.reqHash).not.toBe('old');
  });

  /* Rebuild and Pinokio Reset run `--check` before they remove the runtime. */
  describe('--check before a runtime is removed', () => {
    const SENTENCE =
      'The folder of the voice engine runtime has a path of 77 characters. ' +
      "AMD's files need 76 or fewer. Move Castwright to a folder with a shorter path, or turn on " +
      'long paths in Windows, then try again. The voice engine was not changed.';

    function check(d: string, longPathProbe: () => string = LONG_PATHS_OFF) {
      process.argv = [realArgv[0]!, 'bootstrap-venv.mjs', '--check'];
      const pip = fakePip();
      const stamp = readStamp(d);
      let exit = 0;
      try {
        main({ runPip: pip.run, longPathProbe });
      } catch (err) {
        exit = Number(/^exit (\d+)$/.exec((err as Error).message)![1]);
      }
      expect(pip.calls).toEqual([]);
      expect(readStamp(d)).toEqual(stamp);
      return exit;
    }

    function restamp(d: string, profile: 'cpu' | 'nvidia') {
      writeStamp(d, { ...readStamp(d)!, profile });
    }

    it.each(['amd', 'nvidia'] as const)(
      'too long over a runtime stamped %s: exit 1 with the sentence',
      (profile) => {
        const d = amdRuntime(77);
        if (profile !== 'amd') restamp(d, profile);
        expect(check(d)).toBe(1);
        expect(stderr).toBe(`[bootstrap-venv] ${SENTENCE}\n`);
      },
    );

    it('control: 76 characters passes', () => {
      expect(check(amdRuntime(76))).toBe(0);
      expect(stderr).toBe('');
    });

    it('control: long paths on passes', () => {
      expect(check(amdRuntime(77), () => '0x1')).toBe(0);
      expect(stderr).toBe('');
    });

    it('control: a runtime stamped cpu passes', () => {
      const d = amdRuntime(77);
      restamp(d, 'cpu');
      expect(check(d)).toBe(0);
      expect(stderr).toBe('');
    });

    it('control: no runtime passes', () => {
      const d = amdRuntime(77);
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      expect(check(d)).toBe(0);
      expect(stderr).toBe('');
    });

    it('control: ACCELERATOR=cpu passes', () => {
      const d = amdRuntime(77);
      vi.stubEnv('ACCELERATOR', 'cpu');
      expect(check(d)).toBe(0);
      expect(stderr).toBe('');
    });
  });

  const OLD_TORCH = 'torch-2.8.0a0+gitfc14c65.dist-info';
  const NEW_TORCH = 'torch-2.11.0+rocm7.14.1.dist-info';
  const NOT_CHANGED =
    '[bootstrap-venv] FAIL: The new AMD files could not be installed. The voice engine runtime ' +
    'was not changed. Check your internet connection and free disk space, then try again.\n';

  /** An existing amd runtime with a torch installed. */
  function amdRuntimeWithTorch() {
    const d = amdRuntime(70);
    const site = join(d, 'Lib', 'site-packages');
    mkdirSync(join(site, OLD_TORCH), { recursive: true });
    return { d, site };
  }

  it.each([
    ['the torch step', 'rocm7.14.1', 3],
    ['the requirements step', 'amd-rocm.txt', 2],
  ])(
    'in place, %s fails and torch is unchanged: exit 1, the runtime is kept',
    (_name, failOn, pipCalls) => {
      const { d, site } = amdRuntimeWithTorch();
      const stamp = readStamp(d);
      const pip = fakePip([failOn]);
      expect(() =>
        main({ runPip: pip.run, ortLoads: loads, longPathProbe: LONG_PATHS_OFF, wait: noWait }),
      ).toThrow('exit 1');
      expect(stderr).toBe(NOT_CHANGED);
      expect(pip.calls).toHaveLength(pipCalls);
      expect(pip.calls.filter((c) => c[0] === 'uninstall')).toEqual([]);
      expect(readStamp(d)).toEqual(stamp);
      expect(existsSync(join(d, '.accelerator-fallback.json'))).toBe(false);
      expect(existsSync(join(site, OLD_TORCH))).toBe(true);
      expect(stdout).not.toContain('falling back');
    },
  );

  /** `run`, with the torch step replacing the installed torch. */
  const replacingTorch = (site: string, run: (a: string[]) => boolean) => (args: string[]) => {
    if (args.includes('--cache-dir') && existsSync(join(site, OLD_TORCH))) {
      rmSync(join(site, OLD_TORCH), { recursive: true, maxRetries: 5, retryDelay: 100 });
      mkdirSync(join(site, NEW_TORCH));
    }
    return run(args);
  };

  const PARTLY_UPDATED =
    '[bootstrap-venv] FAIL: The voice engine update could not be finished. The new PyTorch for ' +
    'your AMD card is installed, but the other packages are still the old ones. Check your ' +
    'internet connection and free disk space, then try again.\n';

  it('in place, the requirements step fails after torch changed: exit 1, nothing is removed', () => {
    const { d, site } = amdRuntimeWithTorch();
    const stamp = readStamp(d);
    const pip = fakePip(['amd-rocm.txt']);
    expect(() =>
      main({
        runPip: replacingTorch(site, pip.run),
        runPython: cardWorks,
        ortLoads: loads,
        longPathProbe: LONG_PATHS_OFF,
        wait: noWait,
      }),
    ).toThrow('exit 1');
    expect(stderr).toBe(PARTLY_UPDATED);
    expect(PARTLY_UPDATED).not.toMatch(/error:|errno /i);
    expect(pip.calls).toHaveLength(2); // the torch step and amd-rocm.txt: no uninstall, no CPU
    expect(pip.calls[1]!.join(' ')).toContain('amd-rocm.txt');
    expect(readStamp(d)).toEqual(stamp);
    expect(existsSync(join(d, '.accelerator-fallback.json'))).toBe(false);
    expect(existsSync(join(site, NEW_TORCH))).toBe(true);
    expect(stdout).not.toContain('falling back');
  });

  it('in place, the torch step fails and leaves torch changed: the CPU fallback runs', () => {
    const { d, site } = amdRuntimeWithTorch();
    const pip = fakePip(['rocm7.14.1']);
    main({
      runPip: replacingTorch(site, pip.run),
      ortLoads: loads,
      longPathProbe: LONG_PATHS_OFF,
      wait: noWait,
    });
    expect(pip.calls.filter((c) => c[0] === 'uninstall')).toHaveLength(1);
    expect(fallbackMarker(d).reason).toBe('rocm-install-failed');
    expect(readStamp(d)).toMatchObject({ profile: 'cpu' });
    expect(existsSync(join(d, OWED))).toBe(false);
  });

  it("in place, an amd runtime with no torch and AMD's index down: the CPU, exit 0", () => {
    const d = amdRuntime(70);
    mkdirSync(join(d, 'Lib', 'site-packages'), { recursive: true });
    const pip = fakePip(['rocm7.14.1']);
    main({ runPip: pip.run, ortLoads: loads, longPathProbe: LONG_PATHS_OFF, wait: noWait });
    expect(pip.calls.at(-1)!.join(' ')).toContain('cpu.txt');
    expect(fallbackMarker(d).reason).toBe('rocm-install-failed');
    expect(readStamp(d)).toMatchObject({ profile: 'cpu' });
  });

  /* #6340: a run that ends between the torch step and the card check's answer
     must not leave a runtime that never gets one. */
  const OWED = '.amd-card-check-owed';

  /** main() with a fake card check; returns what it was called with. */
  function update(runPip: (a: string[]) => boolean, runPython: () => CardResult) {
    main({ runPip, runPython, ortLoads: loads, longPathProbe: LONG_PATHS_OFF, wait: noWait });
  }

  it('owed check: recorded before the torch step, kept until the check has passed', () => {
    const { d, site } = amdRuntimeWithTorch();
    const seen: [string, boolean][] = [];
    const runPip = replacingTorch(site, (args) => {
      seen.push([args.includes('--cache-dir') ? 'torch' : 'other', existsSync(join(d, OWED))]);
      return true;
    });
    update(runPip, () => {
      seen.push(['card check', existsSync(join(d, OWED))]);
      return { status: 0 };
    });
    expect(seen).toEqual([
      ['torch', true],
      ['card check', true],
      ['other', false],
    ]);
  });

  it('owed check: a run that ended during the check gets one on the next run', () => {
    const { d, site } = amdRuntimeWithTorch();
    expect(() =>
      update(
        replacingTorch(site, () => true),
        () => {
          throw new Error('closed during the check');
        },
      ),
    ).toThrow();
    expect(existsSync(join(d, OWED))).toBe(true);
    // Torch is already the new one, and this card cannot calculate with it.
    const runPython = vi.fn(() => ({ status: 3 }));
    update(fakePip().run, runPython);
    expect(runPython).toHaveBeenCalledTimes(1);
    expect(fallbackMarker(d).reason).toBe('card-unsupported');
    expect(readStamp(d)).toMatchObject({ profile: 'cpu' });
    expect(existsSync(join(d, OWED))).toBe(false);
  });

  it('owed check: a passing check removes the record, though torch did not change', () => {
    const { d } = amdRuntimeWithTorch();
    writeFileSync(join(d, OWED), '');
    const runPython = vi.fn(() => ({ status: 0 }));
    update(fakePip().run, runPython);
    expect(runPython).toHaveBeenCalledTimes(1);
    expect(existsSync(join(d, OWED))).toBe(false);
    expect(readStamp(d)).toMatchObject({ profile: 'amd' });
  });

  it.each([
    ['one this run made is removed', false],
    ['an earlier one stays', true],
  ])('owed check: the torch step fails with torch unchanged: %s', (_name, earlier) => {
    const { d } = amdRuntimeWithTorch();
    if (earlier) writeFileSync(join(d, OWED), '');
    expect(() => update(fakePip(['rocm7.14.1']).run, cardWorks)).toThrow('exit 1');
    expect(existsSync(join(d, OWED))).toBe(earlier);
  });

  it('owed check: a CPU fallback that fails too keeps the record', () => {
    const { d } = amdRuntimeWithTorch();
    writeFileSync(join(d, OWED), '');
    expect(() => update(fakePip(['cpu.txt']).run, () => ({ status: 3 }))).toThrow('exit 1');
    expect(existsSync(join(d, OWED))).toBe(true);
  });

  it('marker: an install that ends as amd deletes the old fallback marker', () => {
    const d = folder(70);
    const marker = join(d, '.accelerator-fallback.json');
    writeFileSync(
      marker,
      '{"requested":"amd","effective":"cpu","reason":"rocm-install-failed"}\n',
    );
    expect(install(d, fakePip().run)).toBe('amd');
    expect(existsSync(marker)).toBe(false);
  });

  /* Task 4: after the torch step, a small calculation on the card. */
  type CardResult = { status: number | null; signal?: string; error?: { code: string } };

  const TESTING_LOG =
    '[bootstrap-venv] testing the AMD card. This can take up to 5 minutes; do not close the window.';

  /** Run the amd install with a card check that answers `result`. */
  function checkCard(result: CardResult) {
    const d = folder(70);
    const log: string[] = [];
    const pip = fakePip();
    const run = (args: string[]) => {
      log.push(args.join(' '));
      return pip.run(args);
    };
    let announced = false;
    const runPython = vi.fn(() => {
      announced = stdout.includes(TESTING_LOG);
      log.push('card check');
      return result;
    });
    const effective = installForProfile('/py', 'amd', run, 'win32', d, undefined, loads, {
      longPathProbe: LONG_PATHS_OFF,
      runPython,
    });
    return { d, log, pip, runPython, effective, announced };
  }

  it('card check: once, after torch and before the overlay, with a limit of 300 seconds', () => {
    const { d, log, runPython, effective, announced } = checkCard({ status: 0 });
    expect(effective).toBe('amd');
    expect(announced).toBe(true); // said before the check, not after it
    expect(TESTING_LOG).not.toMatch(/error:|errno /i);
    expect(runPython).toHaveBeenCalledTimes(1);
    expect(runPython).toHaveBeenCalledWith('/py', ['-c', AMD_CARD_CHECK], {
      timeout: 300000,
      collect: true,
    });
    expect(log[0]).toContain('rocm7.14.1');
    expect(log[1]).toBe('card check');
    expect(log[2]).toContain('amd-rocm.txt');
    expect(existsSync(join(d, '.accelerator-fallback.json'))).toBe(false);
  });

  it.each([
    ['exit code 3', { status: 3 }, 'card-unsupported'],
    ['a timeout', { status: null, error: { code: 'ETIMEDOUT' } }, 'card-unsupported'],
    ['exit code 4 (torch does not import)', { status: 4 }, 'rocm-install-failed'],
    ['any other exit code', { status: 1 }, 'card-unsupported'],
    ['a crash', { status: null, signal: 'SIGSEGV' }, 'card-unsupported'],
    ['a Windows access violation', { status: 3221225477 }, 'card-unsupported'],
    [
      'a process that could not be started',
      { status: null, error: { code: 'ENOENT' } },
      'rocm-install-failed',
    ],
    // Something Python started kept the pipe open past the limit: the exit code still counts.
    ['exit code 4 with the pipe held open', { status: 4, error: { code: 'ETIMEDOUT' } }, 'rocm-install-failed'],
  ])('card check: %s → the CPU, one try, no overlay', (_name, result, reason) => {
    const { d, pip, runPython, effective } = checkCard(result);
    expect(effective).toBe('cpu');
    expect(runPython).toHaveBeenCalledTimes(1);
    expect(fallbackMarker(d)).toEqual({ requested: 'amd', effective: 'cpu', reason });
    const joined = pip.calls.map((c) => c.join(' '));
    expect(joined.some((c) => c.includes('amd-rocm.txt'))).toBe(false);
    expect(joined[1]).toContain('uninstall -y torch torchaudio');
    expect(joined[2]).toContain('cpu.txt');
  });

  it('card check: the default run passes the time limit on to the process', () => {
    vi.stubEnv('VITEST', ''); // child_process is mocked in this file: nothing real runs
    vi.mocked(spawnSync).mockClear();
    installForProfile('/py', 'amd', fakePip().run, 'win32', null, undefined, loads);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    // The process is Python itself, so the limit ends it; its output is collected,
    // with no size limit that could end it first.
    expect(spawnSync).toHaveBeenCalledWith('/py', ['-c', AMD_CARD_CHECK], {
      encoding: 'utf8',
      maxBuffer: Infinity,
      env: expect.objectContaining({ PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }),
      timeout: 300000,
      windowsHide: true,
    });
  });

  /* #6340: Pinokio stops a script on `error:` or `errno `, and the CPU fallback follows. */
  it.each([
    ['exit code 3', { status: 3 }],
    ['exit code 4', { status: 4 }],
    ['a timeout', { status: null, error: { code: 'ETIMEDOUT' } }],
  ])('card check: %s prints no line that Pinokio stops on', (_name, result) => {
    vi.stubEnv('VITEST', ''); // child_process is mocked in this file: nothing real runs
    vi.mocked(spawnSync).mockClear();
    vi.mocked(spawnSync).mockReturnValueOnce({
      ...result,
      stdout: '[amd-card-check] RuntimeError: HIP error: invalid device function\n',
      stderr: 'UserWarning: hipGetDeviceCount failed\nOSError: [Errno 5] Errno 5\nerrno 12, ERROR: last',
    } as unknown as ReturnType<typeof spawnSync>);
    const out: string[] = [];
    const err: string[] = [];
    const into = (sink: string[]) => (text: unknown) => {
      sink.push(String(text));
      return true;
    };
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(into(out));
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(into(err));
    try {
      installForProfile('/py', 'amd', fakePip().run, 'win32', null, undefined, loads);
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
    expect(out.join('')).toContain('[amd-card-check] RuntimeError - HIP error');
    expect(err.join('')).toBe(
      'UserWarning: hipGetDeviceCount failed\nOSError - [Errno=5] Errno=5\nerrno=12, ERROR - last',
    );
    expect(out.join('') + err.join('')).not.toMatch(/error:|errno /i);
  });

  it('card check: the snippet turns the native JIT off before torch, and names its exit codes', () => {
    const jit = AMD_CARD_CHECK.indexOf("os.environ.setdefault('TORCH_DISABLE_NATIVE_JIT', '1')");
    expect(jit).toBeGreaterThanOrEqual(0);
    expect(AMD_CARD_CHECK.indexOf('import torch')).toBeGreaterThan(jit);
    expect(AMD_CARD_CHECK).toContain('sys.exit(4)');
    expect(AMD_CARD_CHECK).toContain('sys.exit(3)');
    expect(AMD_CARD_CHECK).toContain('torch.cuda.OutOfMemoryError');
    expect(AMD_CARD_CHECK).toContain('out of memory');
  });

  it('card check: the snippet says so when torch sees no card, and still exits 0', () => {
    const line = /if not torch\.cuda\.is_available\(\):\n {4}print\(\u0027(\[amd-card-check\] [^\u0027]*)\u0027, flush=True\)\n {4}sys\.exit\(0\)/.exec(
      AMD_CARD_CHECK,
    )?.[1];
    expect(line).toContain('the CPU is used');
    expect(line).not.toMatch(/error:|errno /i);
  });

  it('card check: the snippet prints the error of a failed import and of a failed card', () => {
    // The import's and a card's handler; out of memory stays silent.
    expect(AMD_CARD_CHECK.match(/^ +report\(err\)$/gm)).toHaveLength(2);
    expect(AMD_CARD_CHECK).toContain(
      "print(f'[amd-card-check] {type(err).__name__}: {line}', flush=True)",
    );
    expect(AMD_CARD_CHECK).toContain('str(err).splitlines()[:1]');
  });

  it('card check: main() runs it when the update changes torch', () => {
    const { site } = amdRuntimeWithTorch();
    const runPython = vi.fn(() => ({ status: 0 }));
    const run = (args: string[]) => {
      if (args.includes('--cache-dir')) {
        rmSync(join(site, OLD_TORCH), { recursive: true, maxRetries: 5, retryDelay: 100 });
        mkdirSync(join(site, NEW_TORCH));
      }
      return true;
    };
    main({ runPip: run, runPython, ortLoads: loads, longPathProbe: LONG_PATHS_OFF });
    expect(runPython).toHaveBeenCalledTimes(1);
  });

  it('card check: none when the update leaves torch as it was', () => {
    const { d } = amdRuntimeWithTorch();
    const runPython = vi.fn(() => ({ status: 3 }));
    const pip = fakePip();
    main({ runPip: pip.run, runPython, ortLoads: loads, longPathProbe: LONG_PATHS_OFF });
    expect(pip.calls.length).toBeGreaterThan(0); // control: the update ran
    expect(runPython).not.toHaveBeenCalled();
    expect(stdout).not.toContain('testing the AMD card');
    expect(readStamp(d)).toMatchObject({ profile: 'amd' });
    expect(existsSync(join(d, '.amd-card-check-owed'))).toBe(false);
  });

  it('card check: none where there is no torch step (Linux outside a container)', () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
    const runPython = vi.fn(() => ({ status: 3 }));
    const pip = fakePip();
    expect(
      installForProfile('/py', 'amd', pip.run, 'linux', null, undefined, loads, { runPython }),
    ).toBe('amd');
    expect(pip.calls.length).toBeGreaterThan(0); // control: the overlay was installed
    expect(runPython).not.toHaveBeenCalled();
  });
});

describe('AMD pip output must not stop Pinokio (#6340)', () => {
  // Pinokio stops a script on output that matches one of these.
  const PINOKIO_STOPS = /error:|errno /i;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** A pip process that the test drives by hand. */
  function fakeChild() {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const spawn = vi.fn(() => child);
    let out = '';
    let err = '';
    const done = relayPip('/py', ['-m', 'pip', 'install', 'x'], {
      spawn,
      out: (text: string) => {
        out += text;
      },
      err: (text: string) => {
        err += text;
      },
    });
    return { child, spawn, done, out: () => out, err: () => err };
  }

  it("writes pip's error lines so that Pinokio does not match them", async () => {
    const p = fakeChild();
    p.child.stderr.emit('data', Buffer.from('ERROR: Could not install\n[Errno 28] No space; errno 28\n'));
    p.child.stdout.emit('data', Buffer.from('error: subprocess-exited-with-error\n'));
    p.child.emit('close', 1);
    await expect(p.done).resolves.toBe(1);
    expect(p.err()).toBe('ERROR - Could not install\n[Errno=28] No space; errno=28\n');
    expect(p.out()).toBe('error - subprocess-exited-with-error\n');
    expect(p.out() + p.err()).not.toMatch(PINOKIO_STOPS);
  });

  it('rewrites a match split between two chunks or hidden by colour codes', async () => {
    const p = fakeChild();
    p.child.stderr.emit('data', Buffer.from('ERR'));
    p.child.stderr.emit('data', Buffer.from('OR: one\n\u001b[31mERROR\u001b[0m: two'));
    p.child.emit('close', 0);
    await p.done;
    expect(p.err()).toBe('ERROR - one\nERROR - two');
  });

  it('passes each finished line on while pip still runs, also a line ended by CR', () => {
    const p = fakeChild();
    p.child.stdout.emit('data', Buffer.from('Downloading torch\n 10%\r 20'));
    expect(p.out()).toBe('Downloading torch\n 10%\r');
  });

  it('runs pip hidden, unbuffered, with its output piped', () => {
    const p = fakeChild();
    expect(p.spawn).toHaveBeenCalledWith('/py', ['-m', 'pip', 'install', 'x'], {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: expect.objectContaining({ PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }),
      windowsHide: true,
    });
  });

  it('fails when pip cannot start or is killed', async () => {
    const a = fakeChild();
    a.child.emit('error', new Error('spawn ENOENT'));
    await expect(a.done).resolves.toBe(1);
    expect(a.err()).toContain('spawn ENOENT');
    const b = fakeChild();
    b.child.emit('close', null);
    await expect(b.done).resolves.toBe(1);
  });

  /** Which of the pip calls of one install are marked for the relay. */
  function marked(profile: string, failOn: string[] = []) {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const calls: { args: string; relay: boolean }[] = [];
    const runPip = (args: string[], options?: { relay?: boolean }) => {
      calls.push({ args: args.join(' '), relay: options?.relay === true });
      return !failOn.some((f) => args.join(' ').includes(f));
    };
    installForProfile('/py', profile, runPip, 'win32', null, undefined, loads, {
      runPython: () => ({ status: 0 }),
      wait: () => {},
    });
    return calls;
  }

  it('relays every AMD torch try and amd-rocm.txt, not the CPU fallback', () => {
    const torch = marked('amd', ['rocm7.14.1']);
    expect(torch.filter((c) => c.relay).map((c) => c.args.includes('rocm7.14.1'))).toEqual([
      true,
      true,
      true,
    ]);
    expect(torch.filter((c) => !c.relay).length).toBeGreaterThan(0);
    const overlay = marked('amd', ['amd-rocm.txt']);
    expect(overlay.find((c) => c.args.includes('amd-rocm.txt'))?.relay).toBe(true);
    expect(overlay.find((c) => c.args.includes('cpu.txt'))?.relay).toBe(false);
  });

  it.each(['nvidia', 'cpu', 'apple'])('leaves the %s pip calls as they are', (profile) => {
    const calls = marked(profile);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => !c.relay)).toBe(true);
  });

  it('the default runPip sends only the marked calls through the relay', () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    // spawnSync is mocked for this whole file, so nothing real runs.
    vi.stubEnv('VITEST', '');
    vi.mocked(spawnSync).mockClear();
    installForProfile('/py', 'amd', undefined, 'win32', null, undefined, loads, {
      runPython: () => ({ status: 0 }),
    });
    installForProfile('/py', 'cpu', undefined, 'win32', null, undefined, loads);
    const calls = vi.mocked(spawnSync).mock.calls as unknown as [string, string[], object][];
    const relayed = calls.filter(([, args]) => args.includes('--pip-relay'));
    expect(relayed.length).toBe(2);
    expect(relayed[0][0]).toBe(process.execPath);
    expect(relayed[0][1].slice(0, 5)).toEqual([
      expect.stringContaining('bootstrap-venv.mjs'),
      '--pip-relay',
      '/py',
      '-m',
      'pip',
    ]);
    expect(relayed[0][2]).toEqual({ stdio: 'inherit', windowsHide: true });
    const direct = calls.filter(([, args]) => !args.includes('--pip-relay'));
    expect(direct.length).toBeGreaterThan(0);
    expect(direct.every(([command]) => command === '/py')).toBe(true);
  });
});

