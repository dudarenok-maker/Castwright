/* restoreOrtRuntime (#2192 / #3039) — the post-install ONNX-runtime restore
   the in-app Qwen installer runs. Real install-ort.mjs helpers against a
   throwaway fake site-packages; only `runPip` is a fake. Pins the three-part
   marker invariant (delete first / delete-on-failure / write last), the
   healthy-venv skip, the CPU fallback after a failed swap (#6170), and that
   pip is awaited (async), never assumed. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { restoreOrtRuntime } from './ort-restore.js';
// @ts-expect-error — plain-JS install script, no .d.ts.
import { writeOrtMarker, isOurMarker, applyOrtMarkerWrite, ORT_CPU_STEP } from '../../tts-sidecar/scripts/install-ort.mjs';
import { fakeOrtVenv, addTorch, NVIDIA_DISTS } from './test-support/fake-ort-venv.js';

// The real helpers, with the marker write wrapped so one test can make it throw.
vi.mock('../../tts-sidecar/scripts/install-ort.mjs', async (importOriginal) => {
  const actual = await importOriginal<{ applyOrtMarkerWrite: (...a: unknown[]) => void }>();
  return { ...actual, applyOrtMarkerWrite: vi.fn(actual.applyOrtMarkerWrite) };
});

const loads = async () => true;
const loadsNothing = async () => false;
/** False on the first ask, true after: the plain build had to be installed. */
function loadsAfterCpuStep() {
  let asked = 0;
  return async () => ++asked > 1;
}

/** A GPU wheel without its NVIDIA libraries, and a pip whose last step lands them. */
function gpuWithoutLibraries() {
  const venvDir = fakeOrtVenv({ nvidia: [] });
  roots.push(venvDir);
  const sp = join(venvDir, 'Lib', 'site-packages');
  const pip: string[][] = [];
  const runPip = async (a: readonly string[]) => {
    pip.push([...a]);
    if (a.some((x) => x.includes('cudnn'))) {
      for (const name of NVIDIA_DISTS) mkdirSync(join(sp, `${name}-1.0.0.dist-info`), { recursive: true });
    }
  };
  return { venvDir, sp, pip, runPip };
}

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A venv whose site-packages is owned by `owner`: 'swap' = onnxruntime-gpu's
    files + dist-info, 'plain' = the CPU build's files + dist-info. */
function fakeVenv(owner: 'swap' | 'plain' | 'none'): { venvDir: string; sp: string } {
  const venvDir = mkdtempSync(join(tmpdir(), 'ort-restore-'));
  roots.push(venvDir);
  const sp = join(venvDir, 'Lib', 'site-packages');
  mkdirSync(sp, { recursive: true });
  if (owner === 'none') return { venvDir, sp };
  const capi = join(sp, 'onnxruntime', 'capi');
  mkdirSync(capi, { recursive: true });
  const pkg = owner === 'swap' ? 'onnxruntime-gpu' : 'onnxruntime';
  writeFileSync(join(capi, 'build_and_package_info.py'), `package_name = '${pkg}'\n`);
  // The importable core detectOrtOwner requires (#5771 pass-2).
  writeFileSync(join(sp, 'onnxruntime', '__init__.py'), '');
  writeFileSync(join(capi, 'onnxruntime_pybind11_state.pyd'), 'x');
  const distInfo = owner === 'swap' ? 'onnxruntime_gpu-1.32.0.dist-info' : 'onnxruntime-1.29.0.dist-info';
  mkdirSync(join(sp, distInfo));
  writeFileSync(join(sp, distInfo, 'METADATA'), `Name: ${pkg}\nVersion: ${owner === 'swap' ? '1.32.0' : '1.29.0'}\n`);
  writeFileSync(join(sp, distInfo, 'INSTALLER'), 'pip\n');
  writeFileSync(join(sp, distInfo, 'RECORD'), 'x\n');
  if (owner === 'swap') for (const name of NVIDIA_DISTS) mkdirSync(join(sp, `${name}-1.0.0.dist-info`));
  return { venvDir, sp };
}

function markerDirs(sp: string): string[] {
  return readdirSync(sp).filter((d) => /^onnxruntime-\d.*\.dist-info$/.test(d) && isOurMarker(join(sp, d)));
}

describe('restoreOrtRuntime', () => {
  it('cpu profile: no pip, removes any marker of ours, reports not-needed', async () => {
    const { venvDir, sp } = fakeVenv('plain');
    writeOrtMarker(sp, '1.32.0'); // a stale marker from an earlier life
    expect(markerDirs(sp)).toHaveLength(1);
    const pip: string[][] = [];
    const outcome = await restoreOrtRuntime({
      venvDir, profile: 'cpu', platform: 'win32', ortLoads: loads,
      runPip: async (a) => { pip.push([...a]); },
    });
    expect(outcome).toBe('not-needed');
    expect(pip).toEqual([]);
    expect(markerDirs(sp)).toHaveLength(0);
  });

  it('nvidia profile, GPU build already owns the namespace: no pip, marker re-certified, already-in-place', async () => {
    const { venvDir, sp } = fakeVenv('swap');
    const pip: string[][] = [];
    const outcome = await restoreOrtRuntime({
      venvDir, profile: 'nvidia', platform: 'win32', ortLoads: loads,
      runPip: async (a) => { pip.push([...a]); },
    });
    expect(outcome).toBe('already-in-place');
    expect(pip).toEqual([]);
    // ensureOrtMarker wrote the marker for the installed GPU version.
    expect(markerDirs(sp)).toEqual(['onnxruntime-1.32.0.dist-info']);
  });

  it('nvidia profile, plain build clobbered the namespace: marker deleted BEFORE the first pip step, steps awaited in order, marker written LAST', async () => {
    const { venvDir, sp } = fakeVenv('plain');
    writeOrtMarker(sp, '1.32.0'); // certifies a swap that pip just undid
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const runPip = async (a: readonly string[]) => {
      seen.push(`pip ${a[0]} marker=${markerDirs(sp).length}`);
      if (seen.length === 1) await gate; // hold the FIRST step open
      if (a[0] === 'install' && a.includes('--force-reinstall')) {
        // Simulate the GPU wheel landing: the namespace flips to the swap build.
        rmSync(join(sp, 'onnxruntime-1.29.0.dist-info'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        writeFileSync(join(sp, 'onnxruntime', 'capi', 'build_and_package_info.py'), "package_name = 'onnxruntime-gpu'\n");
        mkdirSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info'), { recursive: true });
        writeFileSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info', 'METADATA'), 'Name: onnxruntime-gpu\nVersion: 1.32.0\n');
      }
    };
    const pending = restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loads });
    // While the first pip step is still running, nothing further has happened:
    // the restore is genuinely awaiting the subprocess, not racing past it.
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(['pip install marker=0']);
    let settled = false;
    void pending.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    release();
    expect(await pending).toBe('swapped');
    expect(seen).toEqual(['pip install marker=0', 'pip uninstall marker=0', 'pip install marker=0', 'pip install marker=0']);
    expect(markerDirs(sp)).toEqual(['onnxruntime-1.32.0.dist-info']);
  });

  it('a failing pip step with nothing loading rethrows the ORIGINAL error and leaves NO marker behind', async () => {
    const { venvDir, sp } = fakeVenv('plain');
    writeOrtMarker(sp, '1.32.0');
    const runPip = async (a: readonly string[]) => {
      if (a[0] === 'install') throw new Error('pip install exited with code 1. network down');
    };
    await expect(
      restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loadsNothing }),
    ).rejects.toThrow(/network down/);
    expect(markerDirs(sp)).toHaveLength(0);
  });

  it('a failing first step while ONNX Runtime still loads: cpu-fallback, no further pip, the failure logged', async () => {
    const { venvDir, sp } = fakeVenv('plain');
    writeOrtMarker(sp, '1.32.0');
    const pip: string[][] = [];
    const logs: string[] = [];
    const runPip = async (a: readonly string[]) => {
      pip.push([...a]);
      throw new Error('network down');
    };
    expect(
      await restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loads, log: (m) => logs.push(m) }),
    ).toBe('cpu-fallback');
    expect(pip).toHaveLength(1);
    expect(pip.some((a) => a[0] === 'uninstall')).toBe(false);
    expect(markerDirs(sp)).toHaveLength(0);
    expect(logs.some((m) => /swap failed/i.test(m) && /network down/.test(m))).toBe(true);
  });

  it('a failing third step with nothing loading: installs the plain build, never uninstalls again, cpu-fallback', async () => {
    const { venvDir } = fakeVenv('plain');
    const pip: string[][] = [];
    const runPip = async (a: readonly string[]) => {
      pip.push([...a]);
      if (pip.length === 3) throw new Error('relay install failed');
    };
    expect(
      await restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loadsAfterCpuStep() }),
    ).toBe('cpu-fallback');
    expect(pip.map((a) => a[0])).toEqual(['install', 'uninstall', 'install', 'install']);
    expect(pip[3]).toEqual(ORT_CPU_STEP);
  });

  it('a later run that succeeds returns swapped and writes the marker', async () => {
    const { venvDir, sp, runPip } = gpuWithoutLibraries();
    const offline = async () => {
      throw new Error('network down');
    };
    const deps = { venvDir, profile: 'nvidia', platform: 'win32' as const, ortLoads: loads };
    expect(await restoreOrtRuntime({ ...deps, runPip: offline })).toBe('cpu-fallback');
    expect(markerDirs(sp)).toHaveLength(0);
    expect(await restoreOrtRuntime({ ...deps, runPip })).toBe('swapped');
    expect(markerDirs(sp)).toEqual(['onnxruntime-1.32.0.dist-info']);
  });

  it('a GPU wheel without cuDNN is not already-in-place: the swap runs', async () => {
    const { venvDir, pip, runPip } = gpuWithoutLibraries();
    expect(
      await restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loads }),
    ).toBe('swapped');
    expect(pip).toHaveLength(4);
  });

  it('a marker write that throws on a complete runtime returns swapped, not cpu-fallback', async () => {
    const { venvDir, runPip } = gpuWithoutLibraries();
    vi.mocked(applyOrtMarkerWrite).mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(
      await restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loads }),
    ).toBe('swapped');
  });

  it('nvidia profile, no onnxruntime at all: swaps (the healthy skip needs the GPU build to own the namespace)', async () => {
    const { venvDir, sp } = fakeVenv('none');
    const pip: string[][] = [];
    const runPip = async (a: readonly string[]) => {
      pip.push([...a]);
      if (a.includes('--force-reinstall')) {
        mkdirSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info'), { recursive: true });
        writeFileSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info', 'METADATA'), 'Version: 1.32.0\n');
      }
    };
    expect(
      await restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loads }),
    ).toBe('swapped');
    expect(pip.map((a) => a[0])).toEqual(['install', 'uninstall', 'install', 'install']);
    expect(existsSync(join(sp, 'onnxruntime-1.32.0.dist-info'))).toBe(true);
  });

  it('a failing CPU step does not mask the original error, and is logged (#5771 pass-2)', async () => {
    const { venvDir } = fakeVenv('plain');
    let installs = 0;
    const logs: string[] = [];
    const runPip = async (a: readonly string[]) => {
      if (a[0] !== 'install') return;
      installs += 1;
      if (installs === 2) throw new Error('relay install failed');
      if (installs === 3) throw new Error('cpu install failed');
    };
    await expect(
      restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loadsNothing, log: (m) => logs.push(m) }),
    ).rejects.toThrow(/relay install failed/);
    expect(installs).toBe(3); // the CPU step really ran and threw
    expect(logs.some((m) => /CPU fallback failed/i.test(m) && /cpu install failed/.test(m))).toBe(true);
  });

  it('a post-uninstall venv (GPU-only DLL + dist-info, no importable core) is NOT already-in-place: the swap re-runs (#5771 pass-2)', async () => {
    const { venvDir, sp } = fakeVenv('none');
    const capi = join(sp, 'onnxruntime', 'capi');
    mkdirSync(capi, { recursive: true });
    writeFileSync(join(capi, 'onnxruntime_providers_cuda.dll'), 'x');
    mkdirSync(join(sp, 'onnxruntime_gpu-1.32.5.dist-info'), { recursive: true });
    writeFileSync(join(sp, 'onnxruntime_gpu-1.32.5.dist-info', 'METADATA'), 'Name: onnxruntime-gpu\nVersion: 1.32.5\n');
    const pip: string[][] = [];
    const outcome = await restoreOrtRuntime({
      venvDir, profile: 'nvidia', platform: 'win32', ortLoads: loads,
      runPip: async (a) => { pip.push([...a]); },
    });
    expect(outcome).not.toBe('already-in-place');
    expect(pip.length).toBeGreaterThan(0);
  });

  it('owner reads swap (importable core) but the GPU dist-info is gone (a kill mid-write): NOT already-in-place, the swap re-runs', async () => {
    const { venvDir, sp } = fakeVenv('swap');
    rmSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const pip: string[][] = [];
    const outcome = await restoreOrtRuntime({
      venvDir, profile: 'nvidia', platform: 'win32', ortLoads: loads,
      runPip: async (a) => {
        pip.push([...a]);
        if (a.includes('--force-reinstall')) {
          mkdirSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info'), { recursive: true });
          writeFileSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info', 'METADATA'), 'Version: 1.32.0\n');
        }
      },
    });
    expect(outcome).toBe('swapped');
    expect(pip.length).toBeGreaterThan(0);
  });
});

describe('restoreOrtRuntime on a runtime older than the app (#6319)', () => {
  function outdated(torch: string) {
    const { venvDir, sp } = fakeVenv('plain');
    addTorch(sp, torch);
    writeOrtMarker(sp, '1.26.0');
    const pip: string[][] = [];
    const runPip = async (a: readonly string[]) => {
      pip.push([...a]);
    };
    return { sp, pip, deps: { venvDir, profile: 'nvidia', platform: 'win32' as const, runPip } };
  }

  it.each(['2.11.0+cu128', '2.11.0'])(
    'torch %s: no swap step, the marker stays, runtime-outdated is logged',
    async (torch) => {
      const { sp, pip, deps } = outdated(torch);
      const logs: string[] = [];
      expect(await restoreOrtRuntime({ ...deps, ortLoads: loads, log: (m) => logs.push(m) })).toBe('runtime-outdated');
      expect(pip).toEqual([]);
      expect(markerDirs(sp)).toEqual(['onnxruntime-1.26.0.dist-info']);
      expect(logs.some((m) => /older than the app/.test(m))).toBe(true);
    },
  );

  it('nothing loads: only the CPU build is installed', async () => {
    const { sp, pip, deps } = outdated('2.11.0+cu128');
    expect(await restoreOrtRuntime({ ...deps, ortLoads: loadsAfterCpuStep() })).toBe('runtime-outdated');
    expect(pip).toEqual([ORT_CPU_STEP]);
    expect(markerDirs(sp)).toHaveLength(1);
  });

  it('nothing loads even with the CPU build: rejects', async () => {
    const { deps } = outdated('2.11.0+cu128');
    await expect(restoreOrtRuntime({ ...deps, ortLoads: loadsNothing })).rejects.toThrow(/does not load/);
  });

  it.each(['2.14.1+cu132', '2.14.1', null])('torch %s: the swap runs', async (torch) => {
    const { venvDir, sp, pip, runPip } = gpuWithoutLibraries();
    if (torch !== null) addTorch(sp, torch);
    expect(
      await restoreOrtRuntime({ venvDir, profile: 'nvidia', platform: 'win32', runPip, ortLoads: loads }),
    ).toBe('swapped');
    expect(pip).toHaveLength(4);
  });
});
