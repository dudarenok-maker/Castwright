/* KokoroInstallBootstrap state machine. Runs the whole install offline: stubbed
   detectFn drives the install-state (boolean), stubbed spawnFn emits fake
   `[install-kokoro]` progress + an exit code. No real download.

   Unlike Coqui/Whisper/Qwen, Kokoro's detect() is BINARY (installed: boolean),
   not a multi-state enum — see the module doc comment in
   kokoro-install-bootstrap.ts. detectSequence below queues booleans, not
   state strings. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KokoroInstallBootstrap, type KokoroInstallOptions } from './kokoro-install-bootstrap.js';
import { addTorch } from './test-support/fake-ort-venv.js';
// @ts-expect-error — plain-JS install script, no .d.ts.
import { ORT_LOAD_CHECK, writeOrtMarker } from '../../tts-sidecar/scripts/install-ort.mjs';

/* Every bootstrap under test gets the offline seams: no real supervisor hold,
   no real pip swap. */
const OFFLINE: Pick<
  KokoroInstallOptions,
  'holdSidecarFn' | 'restoreOrtFn' | 'generationActiveFn' | 'verifyImportFn'
> = {
  generationActiveFn: () => false,
  verifyImportFn: async () => {},
  holdSidecarFn: (fn) => fn(),
  restoreOrtFn: async () => 'not-needed',
};

/* The `-c` argument of the ONNX Runtime load check (install-ort.mjs). */
const LOAD_CHECK_CODE = ORT_LOAD_CHECK[1];

function makeFakeChild(exitCode: number, opts: { stdout?: string; stderr?: string } = {}) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  /* Emit after the caller has attached its listeners (run() awaits the close). */
  queueMicrotask(() => {
    if (opts.stdout) child.stdout.emit('data', Buffer.from(opts.stdout));
    if (opts.stderr) child.stderr.emit('data', Buffer.from(opts.stderr));
    child.emit('close', exitCode);
  });
  return child;
}

/** Wait for a predicate using vi.waitFor (event-driven retries, no clock budget). */
async function until(pred: () => boolean): Promise<void> {
  await vi.waitFor(() => {
    if (!pred()) throw new Error('condition not met yet');
  });
}

/* detectFn that returns each queued boolean in order (last one repeats). */
function detectSequence(states: boolean[]) {
  let i = 0;
  const calls = { count: 0 };
  const fn = (): boolean => {
    calls.count++;
    const s = states[Math.min(i, states.length - 1)];
    i++;
    return s;
  };
  return { fn, calls };
}

describe('KokoroInstallBootstrap', () => {
  it('detect() reports installed=true only when detectFn returns true', async () => {
    const bInstalled = new KokoroInstallBootstrap({ repoRoot: '/repo', detectFn: () => true, ...OFFLINE });
    const bMissing = new KokoroInstallBootstrap({ repoRoot: '/repo', detectFn: () => false, ...OFFLINE });
    expect((await bInstalled.detect()).installed).toBe(true);
    expect((await bInstalled.detect()).state).toBe('installed');
    expect((await bMissing.detect()).installed).toBe(false);
    expect((await bMissing.detect()).state).toBe('not-installed');
  });

  it('installs: detect not-installed → installing → installed on exit 0', async () => {
    let spawned = 0;
    const { fn: detectFn } = detectSequence([false, true]);
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn,
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0, { stdout: '[install-kokoro] downloading\n' }) as never;
      },
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'installed');
    expect(spawned).toBe(1);
    expect(b.getJob(job.id)?.step).toContain('installed');
  });

  it('short-circuits to installed WITHOUT spawning when detectFn already returns true', async () => {
    let spawned = 0;
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => true,
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0) as never;
      },
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'installed');
    expect(spawned).toBe(0);
  });

  it('runs the installer instead of "Already installed." when weights are on disk but importBrokenFn says broken (#6044)', async () => {
    let spawned = 0;
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => true,
      importBrokenFn: async () => true,
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0) as never;
      },
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'installed');
    expect(spawned).toBe(1);
    expect(b.getJob(job.id)?.step).not.toBe('Already installed.');
  });

  it('ends as an error, not "installed", when the installer succeeds but kokoro_onnx still fails to import (#6044)', async () => {
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => true,
      importBrokenFn: async () => true,
      spawnFn: () => makeFakeChild(0) as never,
      ...OFFLINE,
      verifyImportFn: async () => {
        throw new Error("No module named 'kokoro_onnx' [import-marker-6044]");
      },
    });
    const job = b.start();
    await until(() => ['installed', 'error'].includes(b.getJob(job.id)?.status ?? ''));
    expect(b.getJob(job.id)?.status).toBe('error');
    expect(b.getJob(job.id)?.error).toContain('import-marker-6044');
    expect(b.getJob(job.id)?.error).toContain('press Try again');
    expect(b.getJob(job.id)?.step).not.toBe('Done. Kokoro installed.');
  });

  it('still short-circuits when the weights are on disk and importBrokenFn says fine (#6044)', async () => {
    let spawned = 0;
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => true,
      importBrokenFn: async () => false,
      spawnFn: () => {
        spawned++;
        return makeFakeChild(0) as never;
      },
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'installed');
    expect(spawned).toBe(0);
    expect(b.getJob(job.id)?.step).toBe('Already installed.');
  });

  it('consults importBrokenFn from both run() and recheck() (#6044)', async () => {
    let asked = 0;
    let installed = false;
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => installed,
      importBrokenFn: async () => {
        asked += 1;
        return false;
      },
      spawnFn: () => makeFakeChild(0) as never,
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    installed = true;
    await b.recheck(job.id);
    expect(asked).toBe(1);
    const run2 = b.start();
    await until(() => b.getJob(run2.id)?.status === 'installed');
    expect(asked).toBe(2);
  });

  it('recheck does not promote a job while the sidecar is unreachable, even with the weights on disk (#6044)', async () => {
    let installed = false;
    let unreachable = true;
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => installed,
      /* Mirrors the route's probe: an unreachable sidecar reads as broken. */
      importBrokenFn: async () => unreachable,
      spawnFn: () => makeFakeChild(0) as never,
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    installed = true;
    expect((await b.recheck(job.id))?.status).toBe('error');
    unreachable = false;
    expect((await b.recheck(job.id))?.status).toBe('installed');
  });

  it('errors with the stderr tail when the installer exits non-zero', async () => {
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => false,
      spawnFn: () => makeFakeChild(1, { stderr: 'ERROR: Kokoro download failed\n' }) as never,
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(b.getJob(job.id)?.error).toMatch(/exited with code 1/);
    expect(b.getJob(job.id)?.error).toMatch(/download failed/);
  });

  it('errors when the installer exits 0 but the weight files are still missing', async () => {
    const { fn: detectFn } = detectSequence([false, false]);
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn,
      spawnFn: () => makeFakeChild(0) as never,
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(b.getJob(job.id)?.error).toMatch(/weight files are still missing/i);
  });

  it('recheck promotes a job to installed once the weight files are present', async () => {
    let installed = false;
    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => installed,
      spawnFn: () => makeFakeChild(0) as never,
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    installed = true;
    const rechecked = await b.recheck(job.id);
    expect(rechecked?.status).toBe('installed');
  });

  /* #6170 — "Try the GPU again" is this same install job, run on a box whose
     weights are already on disk but whose GPU support is missing. */
  describe('trying the GPU again (#6170)', () => {
    async function finish(b: KokoroInstallBootstrap) {
      const job = b.start();
      await until(() => ['installed', 'error'].includes(b.getJob(job.id)?.status ?? ''));
      return b.getJob(job.id)!;
    }

    it('runs the installer past "Already installed." for not-installed only', async () => {
      const spawnedFor: Record<string, number> = {};
      for (const reason of ['not-installed', 'no-build', null] as const) {
        let spawned = 0;
        const b = new KokoroInstallBootstrap({
          repoRoot: '/repo',
          detectFn: () => true,
          kokoroCpuReasonFn: () => reason,
          spawnFn: () => {
            spawned++;
            return makeFakeChild(0) as never;
          },
          ...OFFLINE,
        });
        await finish(b);
        spawnedFor[String(reason)] = spawned;
      }
      expect(spawnedFor).toEqual({ 'not-installed': 1, 'no-build': 0, null: 0 });
    });

    it.each(['swapped', 'cpu-fallback'] as const)(
      'a retry whose restore ends %s ends installed and carries it as ortOutcome',
      async (outcome) => {
        const b = new KokoroInstallBootstrap({
          repoRoot: '/repo',
          detectFn: () => true,
          kokoroCpuReasonFn: () => 'not-installed',
          spawnFn: () => makeFakeChild(0) as never,
          ...OFFLINE,
          restoreOrtFn: async () => outcome,
        });
        const job = await finish(b);
        expect(job.status).toBe('installed');
        expect(job.error).toBeNull();
        expect(job.ortOutcome).toBe(outcome);
      },
    );

    it('ortOutcome is null on a job that stopped at "Already installed."', async () => {
      const b = new KokoroInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => true,
        kokoroCpuReasonFn: () => null,
        ...OFFLINE,
      });
      const job = await finish(b);
      expect(job.step).toBe('Already installed.');
      expect(job.ortOutcome).toBeNull();
    });

    /* The weights were on disk before the retry, so finding them proves nothing. */
    it.each([
      ['refused', { generationActiveFn: () => true }],
      ['failed', { spawnFn: () => makeFakeChild(1) as never }],
    ] as const)('recheck keeps a %s retry an error', async (_name, seam) => {
      const b = new KokoroInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => true,
        kokoroCpuReasonFn: () => 'not-installed',
        spawnFn: () => makeFakeChild(0) as never,
        ...OFFLINE,
        ...seam,
      });
      const job = await finish(b);
      expect(job.status).toBe('error');
      const rechecked = await b.recheck(job.id);
      expect(rechecked?.status).toBe('error');
      expect(rechecked?.step).not.toBe('Done. Kokoro installed.');
    });

    /* The job says whether it was a retry and whether Kokoro still works, so no
       screen has to guess from the CPU reason. */
    const retry = (seam: Partial<KokoroInstallOptions> = {}) =>
      new KokoroInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => true,
        kokoroCpuReasonFn: () => 'not-installed',
        spawnFn: () => makeFakeChild(0) as never,
        ...OFFLINE,
        ...seam,
      });
    const refused = { generationActiveFn: () => true };
    const heldElsewhere = {
      holdSidecarFn: async () => {
        throw new Error('The voice engine is already held.');
      },
    };
    const restoreFails = {
      restoreOrtFn: async () => {
        throw new Error('nothing loads');
      },
    };
    const installerFails = { spawnFn: () => makeFakeChild(1) as never };
    const importFails = {
      verifyImportFn: async () => {
        throw new Error('DLL load failed');
      },
    };

    it('keeps the retry mark while the voice engine does not answer, and never promotes it', async () => {
      let unreachable = true;
      const b = retry({ ...heldElsewhere, importBrokenFn: () => unreachable });
      const job = await finish(b);
      expect(job.gpuRetry).toBe(true);
      expect(job.kokoroUsable).toBe(true);
      unreachable = false;
      expect((await b.recheck(job.id))?.status).toBe('error');
    });

    it.each([
      ['refused by a render', refused, true],
      ['refused by the hold', heldElsewhere, true],
      ['refused while Kokoro was known broken', { ...refused, importKnownBrokenFn: () => true }, false],
      /* The installer skips files that pass their checksum, so it fails only when
         a voice file is missing or damaged. */
      ['the installer failed', installerFails, false],
      ['the installer and the restore failed', { ...installerFails, ...restoreFails }, false],
      ['the restore failed', restoreFails, false],
      ['the import failed', importFails, false],
    ] as const)('a failed retry (%s) says whether Kokoro still works', async (_name, seam, usable) => {
      const job = await finish(retry(seam));
      expect(job.status).toBe('error');
      expect(job.gpuRetry).toBe(true);
      expect(job.kokoroUsable).toBe(usable);
    });

    it('a retry whose installer failed does not say Kokoro will run on the CPU', async () => {
      const verifyImportFn = vi.fn(async () => {});
      const job = await finish(
        retry({ ...installerFails, verifyImportFn, restoreOrtFn: async () => 'cpu-fallback' }),
      );
      expect(job.kokoroUsable).toBe(false);
      expect(job.error).not.toMatch(/will run on the CPU/);
      expect(job.error).not.toMatch(/is intact/);
      expect(job.error).toContain('Retry the install.');
      expect(verifyImportFn).not.toHaveBeenCalled();
    });

    it('a retry that leaves no weight files says Kokoro does not work', async () => {
      const job = await finish(retry({ detectFn: detectSequence([true, false]).fn }));
      expect(job.status).toBe('error');
      expect(job.kokoroUsable).toBe(false);
    });

    it('a retry that fails in an unforeseen way after the work says neither', async () => {
      const job = await finish(
        retry({
          holdSidecarFn: async (fn) => {
            await fn();
            throw new Error('respawn blew up');
          },
        }),
      );
      expect(job.status).toBe('error');
      expect(job.kokoroUsable).toBeNull();
    });

    it('kokoroUsable is null on a retry that succeeds and on any job that is not a retry', async () => {
      const worked = await finish(retry());
      expect(worked.gpuRetry).toBe(true);
      expect(worked.kokoroUsable).toBeNull();
      const firstInstall = await finish(retry({ detectFn: () => false, ...installerFails }));
      expect(firstInstall.gpuRetry).toBe(false);
      expect(firstInstall.kokoroUsable).toBeNull();
      const repair = await finish(
        retry({ kokoroCpuReasonFn: () => null, importBrokenFn: () => true, ...refused }),
      );
      expect(repair.gpuRetry).toBe(false);
      expect(repair.kokoroUsable).toBeNull();
    });
  });

  /* #2192 / #3039 — the install runs INSIDE the supervisor's maintenance hold
     (the sidecar maps the onnxruntime DLL pip has to replace), and the ONNX
     runtime restore runs inside that same hold. The hold is the supervisor's
     own scoped primitive; here it is a recording pass-through. */
  describe('install runs inside the sidecar hold (#2192 / #3039)', () => {
    function recordingHold(calls: string[]): KokoroInstallOptions['holdSidecarFn'] {
      return async (fn) => {
        calls.push('hold');
        try {
          return await fn();
        } finally {
          calls.push('release');
        }
      };
    }

    it('[HEADLINE] hold → installer → ORT restore → release, then the job is installed', async () => {
      const calls: string[] = [];
      const { fn: detectFn } = detectSequence([false, true]);
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn,
        spawnFn: () => {
          calls.push('spawn');
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: recordingHold(calls),
        restoreOrtFn: async () => {
          calls.push('ort');
          return 'swapped';
        },
        verifyImportFn: async () => {},
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'installed');
      expect(calls).toEqual(['hold', 'spawn', 'ort', 'release']);
    });

    it("an installer failure still releases the hold, still runs the ORT restore, and is the job's error", async () => {
      const calls: string[] = [];
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => {
          calls.push('spawn');
          return makeFakeChild(1, { stderr: 'ERROR: pip failed\n' }) as never;
        },
        holdSidecarFn: recordingHold(calls),
        restoreOrtFn: async () => {
          calls.push('ort');
          return 'swapped';
        },
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      expect(calls).toEqual(['hold', 'spawn', 'ort', 'release']);
      /* The restore succeeded, so the installer's own failure is reported
         verbatim — not through the restore-failed template (#3043 S1). */
      expect(b.getJob(job.id)?.error).toMatch(/exited with code 1.*pip failed/);
      expect(b.getJob(job.id)?.error).not.toMatch(/^Kokoro installed, but restoring the GPU ONNX runtime afterwards failed/);
      expect(b.getJob(job.id)?.error).toMatch(/runtime was checked and is intact/);
    });

    it('already installed: never enters the hold, never spawns', async () => {
      const calls: string[] = [];
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => true,
        spawnFn: () => {
          calls.push('spawn');
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: recordingHold(calls),
        restoreOrtFn: async () => 'not-needed',
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'installed');
      expect(calls).toEqual([]);
    });

    it("a refused hold (adopted sidecar, mid-respawn, …) is the job's error, and the installer never runs", async () => {
      let spawned = 0;
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => {
          spawned++;
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: async () => {
          throw new Error('The voice engine on this port was started outside Castwright, so it cannot be stopped for the install.');
        },
        restoreOrtFn: async () => 'not-needed',
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      expect(b.getJob(job.id)?.error).toMatch(/started outside Castwright/);
      expect(spawned).toBe(0);
    });

    it('an ORT-restore failure AFTER a successful install is an error that says Kokoro landed and what to run — not a failed Kokoro install', async () => {
      const calls: string[] = [];
      const { fn: detectFn } = detectSequence([false, true]);
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn,
        spawnFn: () => {
          calls.push('spawn');
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: recordingHold(calls),
        restoreOrtFn: async () => {
          calls.push('ort');
          throw new Error('pip install --force-reinstall --no-deps onnxruntime-gpu>=1.32,<1.33 exited with code 1. network down');
        },
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      expect(calls).toEqual(['hold', 'spawn', 'ort', 'release']); // the hold still released
      const error = b.getJob(job.id)?.error ?? '';
      expect(error).toMatch(/^Kokoro installed, but restoring the GPU ONNX runtime/);
      expect(error).toMatch(/network down/);
      expect(error).toMatch(/install-ort\.mjs/);
      expect(error).not.toMatch(/install-kokoro\.mjs exited/);
    });
  });

  /* The DEFAULT wiring — real resolveVenvRuntimeProfile + real
     restoreOrtRuntime against a temp venv; only the subprocess is a fake,
     and it is the SAME spawnFn seam the installer uses, awaited — never a
     spawnSync. */
  describe('default ORT restore wiring', () => {
    const roots: string[] = [];
    afterEach(() => {
      vi.unstubAllEnvs();
      for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    function tempRepo(profile: string): { repoRoot: string; sp: string } {
      const repoRoot = mkdtempSync(join(tmpdir(), 'kokoro-install-repo-'));
      roots.push(repoRoot);
      const venvDir = join(repoRoot, 'server', 'tts-sidecar', '.venv');
      const sp = join(venvDir, 'Lib', 'site-packages');
      mkdirSync(join(sp, 'onnxruntime', 'capi'), { recursive: true });
      // The venv was built for `profile` — the stamp is what the sidecar reads.
      writeFileSync(join(venvDir, '.venv-stamp.json'), JSON.stringify({ pythonTag: 'cp312', profile, reqHash: 'x' }));
      // …but pip just clobbered it with the plain CPU build.
      writeFileSync(join(sp, 'onnxruntime', 'capi', 'build_and_package_info.py'), "package_name = 'onnxruntime'\n");
      // The importable core detectOrtOwner requires, so this reads 'plain' (#5771).
      writeFileSync(join(sp, 'onnxruntime', '__init__.py'), '');
      writeFileSync(join(sp, 'onnxruntime', 'capi', 'onnxruntime_pybind11_state.pyd'), 'x');
      mkdirSync(join(sp, 'onnxruntime-1.29.0.dist-info'));
      writeFileSync(join(sp, 'onnxruntime-1.29.0.dist-info', 'INSTALLER'), 'pip\n');
      writeFileSync(join(sp, 'onnxruntime-1.29.0.dist-info', 'RECORD'), 'x\n');
      return { repoRoot, sp };
    }

    it('nvidia-stamped venv: after the installer, pip swaps the GPU runtime back through spawnFn (async), profile from the STAMP not an env var', async () => {
      vi.stubEnv('ACCELERATOR', undefined);
      vi.stubEnv('SIDECAR_VENV_DIR', undefined);
      vi.stubEnv('CASTWRIGHT_ACCELERATOR_PROFILE', 'cpu'); // the sidecar-child-only var: must be IGNORED
      const { repoRoot, sp } = tempRepo('nvidia');
      const spawned: { cmd: string; args: string[] }[] = [];
      const { fn: detectFn } = detectSequence([false, true]);
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot,
        detectFn,
        spawnFn: (cmd, args) => {
          spawned.push({ cmd, args: [...args] });
          if (args.includes('--force-reinstall')) {
            // The GPU wheel landing, as the real pip step would.
            mkdirSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info'), { recursive: true });
            writeFileSync(join(sp, 'onnxruntime_gpu-1.32.0.dist-info', 'METADATA'), 'Version: 1.32.0\n');
          }
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: (fn) => fn(),
        verifyImportFn: async () => {},
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'installed');
      const venvPython = process.platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python');
      expect(spawned[0].cmd).toBe('node');
      expect(spawned[0].args[0]).toMatch(/install-kokoro\.mjs$/);
      expect(spawned.slice(1).map((s) => s.cmd.endsWith(venvPython))).toEqual([true, true, true, true]);
      expect(spawned.slice(1).map((s) => s.args.slice(0, 3))).toEqual([
        ['-m', 'pip', 'install'],
        ['-m', 'pip', 'uninstall'],
        ['-m', 'pip', 'install'],
        ['-m', 'pip', 'install'],
      ]);
      expect(spawned[1].args).toContain('--force-reinstall');
      expect(existsSync(join(sp, 'onnxruntime-1.32.0.dist-info', 'INSTALLER'))).toBe(true); // marker written last
    });

    it.each(['2.11.0+cu128', '2.11.0'])(
      'a runtime with torch %s: no swap step, the marker stays, and a failed installer adds no runtime sentence (#6319)',
      async (torch) => {
        vi.stubEnv('ACCELERATOR', undefined);
        vi.stubEnv('SIDECAR_VENV_DIR', undefined);
        const { repoRoot, sp } = tempRepo('nvidia');
        addTorch(sp, torch);
        writeOrtMarker(sp, '1.26.0');
        const spawned: string[][] = [];
        const { fn: detectFn } = detectSequence([false, true]);
        const b = new KokoroInstallBootstrap({
          generationActiveFn: () => false,
          repoRoot,
          detectFn,
          spawnFn: (_cmd, args) => {
            spawned.push([...args]);
            return makeFakeChild(args[0].endsWith('install-kokoro.mjs') ? 1 : 0) as never;
          },
          holdSidecarFn: (fn) => fn(),
        });
        const job = b.start();
        await until(() => b.getJob(job.id)?.status === 'error');
        expect(spawned.filter((a) => a.includes('pip'))).toEqual([]);
        expect(spawned.some((a) => a.includes(LOAD_CHECK_CODE))).toBe(true);
        expect(existsSync(join(sp, 'onnxruntime-1.26.0.dist-info', 'INSTALLER'))).toBe(true);
        expect(b.getJob(job.id)?.error).toBe('install-kokoro.mjs exited with code 1.');
      },
    );

    /* "Try the GPU again" on such a runtime, with the default runtime check. */
    function retryOn(torch: string | null, seam: Partial<KokoroInstallOptions> = {}) {
      vi.stubEnv('ACCELERATOR', undefined);
      vi.stubEnv('SIDECAR_VENV_DIR', undefined);
      const { repoRoot, sp } = tempRepo('nvidia');
      if (torch !== null) addTorch(sp, torch);
      const spawned: string[][] = [];
      const hold = vi.fn();
      const b = new KokoroInstallBootstrap({
        repoRoot,
        detectFn: () => true,
        kokoroCpuReasonFn: () => 'not-installed',
        generationActiveFn: () => false,
        verifyImportFn: async () => {},
        spawnFn: (_cmd, args) => {
          spawned.push([...args]);
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: (fn) => {
          hold();
          return fn();
        },
        ...seam,
      });
      const run = async () => {
        const job = b.start();
        await until(() => ['installed', 'error'].includes(b.getJob(job.id)?.status ?? ''));
        return b.getJob(job.id)!;
      };
      return { run, spawned, hold };
    }
    const installers = (spawned: string[][]) => spawned.filter((a) => a[0].endsWith('install-kokoro.mjs'));

    it.each(['2.11.0+cu128', '2.11.0'])(
      'Try the GPU again with torch %s: ends installed, stops and runs nothing, even during a generation (#6319)',
      async (torch) => {
        for (const generating of [false, true]) {
          const { run, spawned, hold } = retryOn(torch, { generationActiveFn: () => generating });
          const job = await run();
          expect(job.status).toBe('installed');
          expect(job.ortOutcome).toBe('runtime-outdated');
          expect(job.gpuRetry).toBe(true);
          expect(hold).not.toHaveBeenCalled();
          expect(spawned).toEqual([]);
        }
      },
    );

    it.each([
      ['missing weights', () => ({ detectFn: detectSequence([false, true]).fn })],
      ['a broken import', () => ({ importBrokenFn: () => true })],
    ] as const)('an install with %s still runs on such a runtime (#6319)', async (_name, seam) => {
      const { run, spawned, hold } = retryOn('2.11.0+cu128', seam());
      const job = await run();
      expect(job.status).toBe('installed');
      expect(hold).toHaveBeenCalled();
      expect(installers(spawned)).toHaveLength(1);
      expect(spawned.filter((a) => a.includes('pip'))).toEqual([]);
    });

    it.each(['2.14.1+cu132', '2.14.1', null])('Try the GPU again with torch %s runs the swap (#6319)', async (torch) => {
      const { run, spawned } = retryOn(torch);
      await run();
      expect(installers(spawned)).toHaveLength(1);
      expect(spawned.some((a) => a.includes('uninstall'))).toBe(true);
    });

    it('cpu-stamped venv: no pip after the installer (plain onnxruntime is correct there)', async () => {
      vi.stubEnv('ACCELERATOR', undefined);
      vi.stubEnv('SIDECAR_VENV_DIR', undefined);
      const { repoRoot } = tempRepo('cpu');
      const spawned: { cmd: string; args: string[] }[] = [];
      const { fn: detectFn } = detectSequence([false, true]);
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot,
        detectFn,
        spawnFn: (cmd, args) => {
          spawned.push({ cmd, args: [...args] });
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: (fn) => fn(),
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'installed');
      /* The installer, then the default import check in the venv python; no pip. */
      expect(spawned.map((s) => s.args[0] === '-c' ? 'import' : s.cmd)).toEqual(['node', 'import']);
      expect(spawned[1].args).toEqual(['-c', 'from kokoro_onnx import Kokoro']);
    });

    it('a failing pip step whose load check also fails surfaces its stderr in the job error (async close path, not spawnSync)', async () => {
      vi.stubEnv('ACCELERATOR', undefined);
      vi.stubEnv('SIDECAR_VENV_DIR', undefined);
      const { repoRoot } = tempRepo('nvidia');
      const { fn: detectFn } = detectSequence([false, true]);
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot,
        detectFn,
        spawnFn: (_cmd, args) =>
          (args.includes('uninstall')
            ? makeFakeChild(1, { stderr: 'ERROR: pip uninstall blew up\n[notice] A new release of pip is available\n' })
            : makeFakeChild(args.includes(LOAD_CHECK_CODE) ? 1 : 0)) as never,
        holdSidecarFn: (fn) => fn(),
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      expect(b.getJob(job.id)?.error).toMatch(/Kokoro installed, but restoring/);
      expect(b.getJob(job.id)?.error).toMatch(/Kokoro cannot load until it is repaired/);
      expect(b.getJob(job.id)?.error).toMatch(/pip uninstall blew up/);
      expect(b.getJob(job.id)?.error).not.toMatch(/A new release/);
    });

    it('a failing pip step while ONNX Runtime still loads: the job ends installed, checked with the venv python (#6170)', async () => {
      vi.stubEnv('ACCELERATOR', undefined);
      vi.stubEnv('SIDECAR_VENV_DIR', undefined);
      const { repoRoot } = tempRepo('nvidia');
      const { fn: detectFn } = detectSequence([false, true]);
      const spawned: { cmd: string; args: string[] }[] = [];
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot,
        detectFn,
        spawnFn: (cmd, args) => {
          spawned.push({ cmd, args: [...args] });
          return (args.includes('uninstall') ? makeFakeChild(1) : makeFakeChild(0)) as never;
        },
        holdSidecarFn: (fn) => fn(),
      });
      const job = b.start();
      await until(() => ['installed', 'error'].includes(b.getJob(job.id)?.status ?? ''));
      expect(b.getJob(job.id)?.error).toBeNull();
      expect(b.getJob(job.id)?.status).toBe('installed');
      const check = spawned.find((c) => c.args.includes(LOAD_CHECK_CODE));
      const venvPython = process.platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python');
      expect(check?.cmd.endsWith(venvPython)).toBe(true);
    });
  });

  /* #3039 — a pip failure dump often ends with pip's own routine "new release
     available" notice printed AFTER the real error; the job's error field
     must still surface the actual failure, not just that trailing notice.
     The old slice(-3) logic would miss the WinError 5 when the error is
     buried in a longer traceback. This fixture reproduces the real captured
     shape: CRLF-terminated lines with the traceback, error message several
     lines up, followed by blank lines and notice lines.
     The OLD code filtered NOTHING: it split the raw CRLF text and took the
     last 3 lines, which on this shape are a blank line and pip's two
     [notice] lines — so the real error never reached the operator at all.
     NEW extractInstallErrorDetail filters notices FIRST, then keeps the last
     5 remaining lines, so it captures the full error context including
     WinError 5.
     This test MUST fail if slice(-3) is used (verifies the fix works). */
  it('surfaces the real error even when pip prints its update notice after it', async () => {
    const stderrFixture =
      'Traceback (most recent call last):\r\n' +
      '  File "C:\\\\Python\\\\lib\\\\site-packages\\\\pip.py", line 123\r\n' +
      '    from onnxruntime import capi\r\n' +
      'OSError: [WinError 5] Access is denied: ' +
      "'onnxruntime\\\\capi\\\\onnxruntime_providers_shared.dll'\r\n" +
      'Check the permissions. The DLL is in use.\r\n' +
      'See the sidecar logs for more details.\r\n' +
      '\r\n' +
      '[notice] A new release of pip is available: 24.0 -> 24.1\r\n' +
      '[notice] To update, run: python.exe -m pip install --upgrade pip\r\n';

    const b = new KokoroInstallBootstrap({
      repoRoot: '/repo',
      detectFn: () => false,
      spawnFn: () => makeFakeChild(1, { stderr: stderrFixture }) as never,
      ...OFFLINE,
    });
    const job = b.start();
    await until(() => b.getJob(job.id)?.status === 'error');
    expect(b.getJob(job.id)?.error).toMatch(/WinError 5/);
    /* Also verify that the notice lines are filtered out and the error message
       carries the real error, not the notice. */
    expect(b.getJob(job.id)?.error).not.toMatch(/A new release/);
  });

  /* Mirrors QwenInstallBootstrap (#3043 S1): an installer failure and a
     restore failure are two INDEPENDENT facts, and neither is reported as
     the other. The installer's own message is verbatim and first; a restore
     failure is appended as context, never a substitute; and a restore
     failure occurring alone still lands through its own "installed, but
     restoring… failed" template. */
  describe('the installer outcome and the restore outcome are reported separately', () => {
    const failingInstaller = (): unknown =>
      makeFakeChild(1, { stderr: 'ERROR: Kokoro weights download failed: connection timeout\n' });

    /* No download here resumes, so no message may say one does (#1228). */
    it.each([
      ['restore succeeds', {}],
      ['restore falls back to CPU', { restoreOrtFn: async () => 'cpu-fallback' as const }],
      [
        'restore fails too',
        {
          restoreOrtFn: async () => {
            throw new Error('nothing loads');
          },
        },
      ],
      ['installer exits 0 without weights', { spawnFn: () => makeFakeChild(0) as never }],
    ])('a failed install (%s) makes no resume claim', async (_name, seam) => {
      const b = new KokoroInstallBootstrap({
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => failingInstaller() as never,
        ...OFFLINE,
        ...seam,
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      const error = b.getJob(job.id)?.error ?? '';
      expect(error).toMatch(/retry/i);
      expect(error).not.toMatch(/resum/i);
    });

    it('installer FAILS + restore SUCCEEDS: reports the installer failure, says the runtime is intact, points at a retry', async () => {
      let restoreCalled = false;
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => failingInstaller() as never,
        holdSidecarFn: (fn) => fn(),
        restoreOrtFn: async () => {
          restoreCalled = true;
          return 'swapped';
        },
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      const error = b.getJob(job.id)?.error ?? '';

      // The restore still runs on the installer-failure path (that is the fix
      // this path exists for) — but it SUCCEEDED here...
      expect(restoreCalled).toBe(true);
      // ...so the message must not blame it, must not claim Kokoro landed, and
      // must not send the operator to install-ort.mjs.
      expect(error).toMatch(/Kokoro weights download failed/);
      expect(error).not.toMatch(/^Kokoro installed/);
      expect(error).not.toMatch(/restoring the GPU ONNX runtime afterwards failed/);
      expect(error).not.toMatch(/install-ort\.mjs/);
      expect(error).toMatch(/runtime was checked and is intact/);
      expect(error).toMatch(/Retry the install/);
    });

    it('installer FAILS + cpu-fallback: says Kokoro will run on the CPU, not that the GPU runtime is intact (#6170)', async () => {
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => failingInstaller() as never,
        holdSidecarFn: (fn) => fn(),
        restoreOrtFn: async () => 'cpu-fallback',
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      const error = b.getJob(job.id)?.error ?? '';
      expect(error).toMatch(/Kokoro weights download failed/);
      expect(error).toContain('Kokoro will run on the CPU, because its GPU support could not be installed. Retry the install.');
      expect(error).not.toMatch(/is intact/);
    });

    it('installer FAILS + restore FAILS: reports the installer failure AND names the runtime repair', async () => {
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => failingInstaller() as never,
        holdSidecarFn: (fn) => fn(),
        restoreOrtFn: async () => {
          throw new Error('pip uninstall onnxruntime exited with code 1.');
        },
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      const error = b.getJob(job.id)?.error ?? '';

      expect(error).toMatch(/Kokoro weights download failed/);
      expect(error).not.toMatch(/^Kokoro installed/);
      // Both facts present, in that order — the installer's first.
      expect(error).toMatch(/pip uninstall onnxruntime exited with code 1/);
      expect(error).toMatch(/install-ort\.mjs/);
      expect(error.indexOf('Kokoro weights download')).toBeLessThan(error.indexOf('pip uninstall'));
      expect(error).toContain('Kokoro cannot load until it is repaired');
    });

    it('installer SUCCEEDS + restore FAILS: reports that Kokoro DID land and only the runtime needs repair', async () => {
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => false,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => makeFakeChild(0) as never,
        holdSidecarFn: (fn) => fn(),
        restoreOrtFn: async () => {
          throw new Error('pip uninstall onnxruntime exited with code 1.');
        },
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      const error = b.getJob(job.id)?.error ?? '';

      expect(error).toMatch(/Kokoro installed, but restoring the GPU ONNX runtime afterwards failed/);
      expect(error).toMatch(/install-ort\.mjs/);
      // Nothing from an installer failure — there wasn't one.
      expect(error).not.toMatch(/Kokoro weights download failed/);
      expect(error).toContain('Kokoro cannot load until it is repaired');
    });

    it('when a chapter is being generated, the installer refuses immediately without holding the sidecar', async () => {
      const calls: string[] = [];
      const b = new KokoroInstallBootstrap({
        generationActiveFn: () => true,
        repoRoot: '/repo',
        detectFn: () => false,
        spawnFn: () => {
          calls.push('spawn');
          return makeFakeChild(0) as never;
        },
        holdSidecarFn: async (fn) => {
          calls.push('hold');
          try {
            return await fn();
          } finally {
            calls.push('release');
          }
        },
        restoreOrtFn: async () => {
          calls.push('ort');
          return 'not-needed';
        },
      });
      const job = b.start();
      await until(() => b.getJob(job.id)?.status === 'error');
      expect(b.getJob(job.id)?.error).toMatch(/while a chapter is being generated/);
      expect(calls).toEqual([]);
    });

    it('a child that goes completely silent is killed and reported as stalled, releasing the hold', async () => {
      vi.useFakeTimers();
      try {
        const calls: string[] = [];
        let killed = false;
        const b = new KokoroInstallBootstrap({
          repoRoot: '/repo',
          detectFn: () => false,
          spawnFn: () => {
            calls.push('spawn');
            /* A child that emits nothing and never closes — the stalled-download
               shape. makeFakeChild always settles, so this one is hand-built. */
            const proc = new EventEmitter() as EventEmitter & {
              stdout: EventEmitter;
              stderr: EventEmitter;
              kill: () => boolean;
            };
            proc.stdout = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.kill = () => {
              killed = true;
              return true;
            };
            return proc as never;
          },
          holdSidecarFn: async (fn) => {
            calls.push('hold');
            try {
              return await fn();
            } finally {
              calls.push('release');
            }
          },
          restoreOrtFn: async () => {
            calls.push('ort');
            return 'not-needed';
          },
          generationActiveFn: () => false,
          childIdleTimeoutMs: 20,
        });
        const job = b.start();
        await vi.advanceTimersByTimeAsync(100);

        expect(killed).toBe(true);
        // The hold released — without that the sidecar never comes back.
        expect(calls).toEqual(['hold', 'spawn', 'ort', 'release']);
        expect(b.getJob(job.id)?.error).toMatch(/no output for .* minutes/);
        expect(b.getJob(job.id)?.error).toMatch(/stalled/);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
