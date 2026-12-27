/* Task 8 — pin pipInstall's ORT marker wiring on the in-app upgrade path.
   pipInstall's real body has zero coverage elsewhere: apply.test.ts replaces
   the whole member with a stub. This is the only place its marker-delete/
   marker-write ordering is exercised. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// execSync is mocked: pipInstall -> effectiveProfile -> detectVendor probes the
// GPU through it, and the real one starts powershell/lspci (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

import { execSync } from 'node:child_process';
import { applyUpgrade, createApplySteps } from './apply.js';
import { installCandidatePlanner } from './test-support/candidate-fixture.js';
import { fakeOrtVenv } from '../tts/test-support/fake-ort-venv.js';

const ORIGINAL_ACCELERATOR = process.env.ACCELERATOR;

const rels: string[] = [];

afterEach(() => {
  for (const r of rels.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (ORIGINAL_ACCELERATOR === undefined) delete process.env.ACCELERATOR;
  else process.env.ACCELERATOR = ORIGINAL_ACCELERATOR;
});

function harness(profile: 'nvidia' | 'cpu') {
  const calls: string[] = [];
  process.env.ACCELERATOR = profile;
  const deps = {
    run: vi.fn(async (_py: string, args: string[]) => {
      calls.push(`pip ${args.join(' ')}`);
    }),
    markerDel: vi.fn(() => {
      calls.push('marker:delete');
    }),
    markerWrite: vi.fn(() => {
      calls.push('marker:write');
    }),
    ortLoads: vi.fn(async () => {
      calls.push('load-check');
      return true;
    }),
  };
  const steps = createApplySteps({ venvDir: '/venv', log: () => {} }, deps);
  // pipInstall reads the candidate release's overlay for the torch pins (#5771
  // review), so give it a real one.
  const rel = mkdtempSync(join(tmpdir(), 'apply-ort-'));
  rels.push(rel);
  installCandidatePlanner(rel);
  mkdirSync(join(rel, 'server', 'tts-sidecar', 'requirements'), { recursive: true });
  for (const f of ['nvidia-cuda.txt', 'cpu.txt']) {
    writeFileSync(join(rel, 'server', 'tts-sidecar', 'requirements', f), '-r base.txt\ntorch==2.11.0\ntorchaudio==2.11.0\nfoo>=1\n');
  }
  return { calls, steps, deps, rel };
}

describe('pipInstall ORT marker wiring', () => {
  // detectVendor short-circuits to 'apple' on darwin without probing (#4451),
  // so the probe is only expected off darwin.
  it('the GPU probe goes through the mocked execSync, never a real spawn', async () => {
    vi.mocked(execSync).mockClear();
    await (() => { const h = harness('cpu'); return h.steps.loadPlanner(h.rel).then(() => h.steps.pipInstall(h.rel)); })();
    if (process.platform === 'darwin') expect(execSync).not.toHaveBeenCalled();
    else expect(execSync).toHaveBeenCalled();
  });

  it('deletes before the first pip call', async () => {
    const h = harness('cpu');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: the delete actually ran, not just "nothing ran first".
    expect(h.deps.markerDel).toHaveBeenCalledOnce();
    expect(h.calls[0]).toBe('marker:delete');
  });

  it('writes after the swap on nvidia', async () => {
    const h = harness('nvidia');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: the write actually ran.
    expect(h.deps.markerWrite).toHaveBeenCalledOnce();
    expect(h.calls[h.calls.length - 1]).toBe('marker:write');
  });

  it('never writes on cpu', async () => {
    const h = harness('cpu');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: pipInstall did run pip work (calls isn't just empty),
    // so the absence of 'marker:write' below is a real assertion.
    expect(h.calls.length).toBeGreaterThan(0);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('marker:write');
  });

  /** pip fails on the Nth `--force-reinstall` of a swap step (never on the CPU step). */
  function failReinstall(h: ReturnType<typeof harness>, nth: number) {
    let n = 0;
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      if (args.includes('--force-reinstall') && args.join(' ') !== CPU_STEP && ++n === nth) {
        throw new Error('relay failed');
      }
    });
  }
  const CPU_STEP = '-m pip install --force-reinstall --no-deps onnxruntime';
  /** The calls after the failing swap step's delete. */
  const afterFailure = (calls: string[]) => calls.slice(calls.lastIndexOf('marker:delete'));

  /** applyUpgrade over the real pipInstall, everything else faked. */
  async function upgrade(h: ReturnType<typeof harness>) {
    await h.steps.loadPlanner(h.rel);
    const writeReqHash = vi.fn();
    const stamp = { pythonTag: 'cp312', profile: 'nvidia', reqHash: 'req-new' };
    const res = await applyUpgrade(
      {
        installRoot: '/install',
        releasesDir: '/install/releases',
        stagedZipPath: '/install/incoming.zip',
        topDir: 'castwright-v1.6.0',
        candidateVersion: '1.6.0',
        runningVersion: '1.5.0',
        oldPid: null,
      },
      {
        ...h.steps,
        rmDir: async () => {},
        exists: () => false,
        extract: async () => {},
        npmCi: async () => {},
        loadPlanner: async () => {},
        pipInstall: () => h.steps.pipInstall(h.rel),
        readReqHash: () => 'req-old',
        writeReqHash,
        readStamp: () => stamp,
        resolveRequired: () => stamp,
        flipPointer: async () => {},
        spawnRestarter: () => {},
      },
    );
    return { res, writeReqHash };
  }

  it('goes on when step 1 fails and ONNX Runtime loads: no further pip, no marker, hash recorded (#6170)', async () => {
    const h = harness('nvidia');
    failReinstall(h, 1);
    const { res, writeReqHash } = await upgrade(h);
    expect(res.ok).toBe(true);
    expect(writeReqHash).toHaveBeenCalledWith('req-new');
    expect(afterFailure(h.calls)).toEqual(['marker:delete', 'load-check']);
    expect(h.calls.filter((c) => c.includes('uninstall'))).toHaveLength(0);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
  });

  it('goes on when step 3 fails and nothing loads until the plain build is installed (#6170)', async () => {
    const h = harness('nvidia');
    failReinstall(h, 2);
    h.deps.ortLoads.mockImplementationOnce(async () => {
      h.calls.push('load-check');
      return false;
    });
    const { res, writeReqHash } = await upgrade(h);
    expect(res.ok).toBe(true);
    expect(writeReqHash).toHaveBeenCalledWith('req-new');
    // Exactly the CPU step: no repair of the GPU wheel.
    expect(afterFailure(h.calls)).toEqual(['marker:delete', 'load-check', `pip ${CPU_STEP}`, 'load-check']);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
  });

  it('rejects with the original error when nothing loads, and records no hash (#6170)', async () => {
    const h = harness('nvidia');
    failReinstall(h, 2);
    h.deps.ortLoads.mockResolvedValue(false);
    const { res, writeReqHash } = await upgrade(h);
    expect(res.ok).toBe(false);
    expect(res.error).toBe('relay failed');
    expect(writeReqHash).not.toHaveBeenCalled();
    expect(h.calls).toContain(`pip ${CPU_STEP}`);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
  });

  it('a failing CPU step does not mask the original error, and is logged (#6170)', async () => {
    const h = harness('nvidia');
    const logs: string[] = [];
    const steps = createApplySteps({ venvDir: '/venv', log: (m) => logs.push(m) }, h.deps);
    let n = 0;
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      if (args.join(' ') === CPU_STEP) throw new Error('cpu step failed');
      if (args.includes('--force-reinstall') && ++n === 2) throw new Error('relay failed');
    });
    h.deps.ortLoads.mockResolvedValue(false);
    await steps.loadPlanner(h.rel);
    await expect(steps.pipInstall(h.rel)).rejects.toThrow('relay failed');
    expect(logs.some((m) => m.includes('cpu step failed'))).toBe(true);
    expect(logs.some((m) => m.includes('swap failed') && m.includes('relay failed'))).toBe(true);
  });

  it('a marker write that throws deletes the marker and goes on while ONNX Runtime loads (#6170)', async () => {
    const h = harness('nvidia');
    h.deps.markerWrite.mockImplementation(() => {
      h.calls.push('marker:write');
      throw new Error('disk full');
    });
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    expect(h.calls.slice(-3)).toEqual(['marker:write', 'marker:delete', 'load-check']);
  });

  it('without an injected load check, runs it with the venv python through run (#6170)', async () => {
    const h = harness('nvidia');
    const steps = createApplySteps(
      { venvDir: '/venv', log: () => {} },
      { run: h.deps.run, markerDel: h.deps.markerDel, markerWrite: h.deps.markerWrite },
    );
    h.deps.run.mockImplementation(async (py: string, args: string[]) => {
      h.calls.push(`${py} ${args.join(' ')}`);
      if (args[0] === '-c' || args.includes('--force-reinstall')) throw new Error(args[0] === '-c' ? 'no load' : 'boom');
    });
    await steps.loadPlanner(h.rel);
    await expect(steps.pipInstall(h.rel)).rejects.toThrow('boom');
    const checks = h.calls.filter((c) => c.includes('import onnxruntime'));
    expect(checks.length).toBeGreaterThan(0);
    expect(checks[0]).toMatch(/python(\.exe)? -c import onnxruntime/);
  });

  const NVIDIA_PREINSTALL =
    'pip -m pip install --no-cache-dir torch==2.14.1+cu132 torchaudio==2.11.1+cu132 ' +
    'nvidia-cudnn-cu13==9.24.0.43 nvidia-cublas==13.4.1.3 nvidia-cufft==12.2.0.57 ' +
    'nvidia-cuda-runtime==13.2.86 nvidia-cuda-nvrtc==13.2.86 nvidia-nvjitlink==13.2.86 ' +
    '--index-url https://download.pytorch.org/whl/cu132';

  // loadPlanner runs assertPlansUnderstood, so this also shows the plan is accepted.
  it('on nvidia installs torch and the CUDA libraries in one call BEFORE the overlay -r (#6319)', async () => {
    const h = harness('nvidia');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    expect(h.calls.filter((c) => c.includes('--index-url'))).toEqual([NVIDIA_PREINSTALL]);
    const overlay = h.calls.findIndex((c) => c.includes('install -r '));
    expect(overlay).toBeGreaterThan(h.calls.indexOf(NVIDIA_PREINSTALL));
  });

  it('on nvidia, when the pre-install fails no other pip call runs (#6319)', async () => {
    const h = harness('nvidia');
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      throw new Error('no network');
    });
    await h.steps.loadPlanner(h.rel);
    await expect(h.steps.pipInstall(h.rel)).rejects.toThrow('no network');
    expect(h.calls.filter((c) => c.startsWith('pip '))).toEqual([NVIDIA_PREINSTALL]);
  });

  const SWAP = 'pip -m pip install --force-reinstall --no-deps onnxruntime-gpu>=1.32,<1.33';

  it('on nvidia swaps to the 1.32 wheel and installs the six libraries (#6319)', async () => {
    const h = harness('nvidia');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    const overlay = h.calls.findIndex((c) => c.includes('install -r '));
    expect(h.calls.slice(overlay + 1)).toEqual([
      SWAP,
      'pip -m pip uninstall -y onnxruntime',
      SWAP,
      'pip -m pip install nvidia-cudnn-cu13==9.24.0.43 nvidia-cublas==13.4.1.3 nvidia-cufft==12.2.0.57 ' +
        'nvidia-cuda-runtime==13.2.86 nvidia-cuda-nvrtc==13.2.86 nvidia-nvjitlink==13.2.86',
      'marker:write',
    ]);
  });

  it('completes the RECORD of the GPU wheel before the first pip call (#6319)', async () => {
    const h = harness('nvidia');
    const venvDir = fakeOrtVenv();
    rels.push(venvDir);
    const record = join(venvDir, 'Lib', 'site-packages', 'onnxruntime_gpu-1.32.0.dist-info', 'RECORD');
    writeFileSync(record, '');
    const seen: string[] = [];
    h.deps.run.mockImplementation(async () => {
      seen.push(readFileSync(record, 'utf8'));
    });
    const steps = createApplySteps(
      { venvDir, log: () => {} },
      { run: h.deps.run, markerWrite: h.deps.markerWrite, ortLoads: h.deps.ortLoads },
    );
    await steps.loadPlanner(h.rel);
    await steps.pipInstall(h.rel);
    expect(seen[0]).toBe('onnxruntime_gpu-1.32.0.dist-info/INSTALLER,,\n');
  });

  // The cpu recipe differs by platform (linux pre-installs from the cpu index),
  // so both are stubbed to run on every CI OS.
  describe.each([
    ['win32', []],
    [
      'linux',
      [
        'pip -m pip install torch==2.11.0 torchaudio==2.11.0 --index-url https://download.pytorch.org/whl/cpu',
      ],
    ],
  ])('on cpu on %s', (platform, expected) => {
    const realPlatform = process.platform;
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    });

    it(`runs ${expected.length} index pre-install(s)`, async () => {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const h = harness('cpu');
      await h.steps.loadPlanner(h.rel);
      await h.steps.pipInstall(h.rel);
      expect(h.calls.length).toBeGreaterThan(0);
      expect(h.calls.filter((c) => c.includes('--index-url'))).toEqual(expected);
    });
  });
});
