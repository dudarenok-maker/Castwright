/* In-app Kokoro install bootstrap (fs-21). Spawns
 * server/tts-sidecar/scripts/install-kokoro.mjs and surfaces its
 * `[install-kokoro]` step lines so a deployer can install the Kokoro weights
 * from Admin → Model Manager without a terminal. Progress is STEP-based (no single
 * byte total for the ONNX download).
 *
 * #2192 / #3039: the install runs with the sidecar HELD DOWN. pip cannot
 * replace a DLL a live process has memory-mapped (WinError 5), and the sidecar
 * imports onnxruntime at boot. After the installer lands, the venv's ONNX
 * runtime is restored (ort-restore.ts), still inside the hold, because that
 * swap replaces the same DLLs.
 *
 * State machine:
 *   idle → detecting → installing → installed
 *                          └─ error ↗
 *
 * Unlike Coqui/Whisper, Kokoro state is BINARY: either the weight files are
 * present on disk (`installed`) or they are not (`not-installed`). There is no
 * intermediate `weights-missing` / `model-missing` state because Kokoro has no
 * venv-package prerequisite separate from its weights — the check is purely
 * file presence.
 *
 * #6170: "Try the GPU again" is this same job. It runs past "Already installed."
 * while the CPU-reason reader says the GPU support is `not-installed`. On a
 * runtime older than the app such a retry ends at once: nothing is stopped or
 * run (#6319).
 *
 * Dependency-injectable (`spawnFn`, `detectFn`, `holdSidecarFn`, `restoreOrtFn`)
 * so the route's vitest harness runs the whole machine offline with no real download.
 */

import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import { detectKokoroInstalledOnDisk } from './kokoro-install-detect.js';
import { resolveVenvRuntimeProfile } from './spawn-sidecar.js';
import { readKokoroCpuReason, type KokoroCpuReason } from './kokoro-cpu-reason.js';
import { restoreOrtRuntime, ORT_LOAD_CHECK_ARGS, type OrtRestoreOutcome } from './ort-restore.js';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { ortSwapFitsRuntime } from '../../tts-sidecar/scripts/install-ort.mjs';
import { resolveSidecarVenvDir } from '../diagnostics/venv.js';
import { isAnyGenerationActive } from '../gpu/active-generation-gate.js';
import {
  defaultHoldSidecar,
  runChild,
  DEFAULT_CHILD_IDLE_TIMEOUT_MS,
} from './install-bootstrap-shared.js';

export type KokoroInstallState = 'installed' | 'not-installed';

export type KokoroInstallJobStatus = 'detecting' | 'installing' | 'installed' | 'error';

export interface KokoroInstallJob {
  id: string;
  status: KokoroInstallJobStatus;
  /** Latest `[install-kokoro]` step line, surfaced to the UI as status text
      (there's no byte total to drive a percentage bar). */
  step: string | null;
  error: string | null;
  /** What the ONNX runtime restore did; null until it has run (#6170). A job
      can end `installed` with `cpu-fallback`: Kokoro works, on the CPU. */
  ortOutcome: OrtRestoreOutcome | null;
  /** "Try the GPU again": the voice files were installed and the GPU support was
      `not-installed` when the job started (#6170). */
  gpuRetry: boolean;
  /** Whether Kokoro still works, on a gpuRetry job that ended `error`; null
      when unknown, and on every other job. */
  kokoroUsable: boolean | null;
  startedAt: number;
  updatedAt: number;
}

export type KokoroSpawnFn = (
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; windowsHide?: boolean },
) => ChildProcess;

export interface KokoroInstallOptions {
  /** Repo root — used to locate install-kokoro.mjs and to probe the weight files. */
  repoRoot: string;
  spawnFn?: KokoroSpawnFn;
  /** Stubbable install-state probe (offline tests). Defaults to the on-disk
      detector against repoRoot. Returns true if installed, false otherwise. */
  detectFn?: () => boolean | Promise<boolean>;
  /** "Does the live sidecar report the installed package failing to import"
      (kokoroImportOk === false). The on-disk probe only checks the weight
      files, so an install that landed but fails to load reads installed; when
      this says broken, the installer runs anyway so Repair actually repairs
      (#6044). Defaults to never broken (no live signal). An unanswering
      sidecar counts as broken, for run() — an explicit install/repair click —
      and for recheck(), which promotes a job only once the sidecar answers
      and does not report the import broken (a `null`, the usual value after a
      respawn, counts as not broken). */
  importBrokenFn?: () => boolean | Promise<boolean>;
  /** "Is the package KNOWN to be missing or failing to import" — unlike
      importBrokenFn, no answer from the sidecar is not one. Read for a GPU
      retry, for kokoroUsable when it is refused. Defaults to never. */
  importKnownBrokenFn?: () => boolean | Promise<boolean>;
  /** Why Kokoro runs on the CPU. `not-installed` means a retry can help, so the
      installer runs although the weights are on disk (#6170). Defaults to
      kokoro-cpu-reason.ts against repoRoot. */
  kokoroCpuReasonFn?: () => KokoroCpuReason | null;
  /** False when the installed PyTorch is older than the app's, so a GPU retry
      can do nothing (#6319). Defaults to ortSwapFitsRuntime on the sidecar venv. */
  runtimeFitsFn?: () => boolean;
  /** Proves `from kokoro_onnx import Kokoro` works in the sidecar venv, run
      inside the hold after the installer and the ORT restore; rejects with
      the import's own error when it does not. install-kokoro.mjs only
      fetches the weights and never touches the package, so without this a
      Repair of a broken import would end "Done. Kokoro installed." (#6044).
      Defaults to the venv python, through spawnFn. */
  verifyImportFn?: () => Promise<void>;
  /** Install flags forwarded to install-kokoro.mjs. */
  installArgs?: readonly string[];
  /** Runs `fn` with the sidecar held down. Defaults to the active
      supervisor's withSidecarHeld (a plain pass-through when no supervisor
      is registered). */
  holdSidecarFn?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Restores the venv's ONNX runtime after the installer. Defaults to
      ort-restore.ts against the sidecar venv, running pip through spawnFn. */
  restoreOrtFn?: () => Promise<OrtRestoreOutcome>;
  /** "Is a render in flight" — holding the sidecar would kill it. Defaults
      to the gpu leaf gate, which fails CLOSED when routes/generation.ts has
      not registered its accessor (always registered in the real server). */
  generationActiveFn?: () => boolean;
  /** How long a child (the installer, or a pip step) may produce NO output at
      all before it is killed and reported as stalled. Idle time, not wall
      clock: the download runs for minutes but never goes quiet, whereas a
      stalled download never settles (#3043 M2). */
  childIdleTimeoutMs?: number;
}

export class KokoroInstallBootstrap {
  private jobs = new Map<string, KokoroInstallJob>();
  private active: string | null = null;
  private nextId = 1;

  private readonly repoRoot: string;
  private readonly spawnFn: KokoroSpawnFn;
  private readonly detectFn: () => boolean | Promise<boolean>;
  private readonly importBrokenFn: () => boolean | Promise<boolean>;
  private readonly importKnownBrokenFn: () => boolean | Promise<boolean>;
  private readonly kokoroCpuReasonFn: () => KokoroCpuReason | null;
  private readonly runtimeFitsFn: () => boolean;
  private readonly verifyImportFn: () => Promise<void>;
  private readonly installArgs: readonly string[];
  private readonly holdSidecarFn: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly restoreOrtFn: () => Promise<OrtRestoreOutcome>;
  private readonly generationActiveFn: () => boolean;
  private readonly childIdleTimeoutMs: number;

  constructor(opts: KokoroInstallOptions) {
    this.repoRoot = opts.repoRoot;
    this.spawnFn =
      opts.spawnFn ??
      refuseUnderVitest(
        realSpawn as unknown as KokoroSpawnFn,
        'KokoroInstallBootstrap: real spawn refused under vitest (#3712); inject spawnFn',
      );
    this.detectFn = opts.detectFn ?? (() => detectKokoroInstalledOnDisk(this.repoRoot));
    this.importBrokenFn = opts.importBrokenFn ?? (() => false);
    this.importKnownBrokenFn = opts.importKnownBrokenFn ?? (() => false);
    this.kokoroCpuReasonFn = opts.kokoroCpuReasonFn ?? (() => readKokoroCpuReason(this.repoRoot));
    this.runtimeFitsFn =
      opts.runtimeFitsFn ??
      (() => ortSwapFitsRuntime(resolveSidecarVenvDir(this.repoRoot)) as boolean);
    this.verifyImportFn = opts.verifyImportFn ?? (() => this.verifyImportInSidecarVenv());
    this.installArgs = opts.installArgs ?? [];
    this.holdSidecarFn = opts.holdSidecarFn ?? defaultHoldSidecar;
    this.restoreOrtFn = opts.restoreOrtFn ?? (() => this.restoreOrtInSidecarVenv());
    this.generationActiveFn = opts.generationActiveFn ?? isAnyGenerationActive;
    this.childIdleTimeoutMs = opts.childIdleTimeoutMs ?? DEFAULT_CHILD_IDLE_TIMEOUT_MS;
  }

  /** Probe install-state without kicking off a job. Used by GET /detect. */
  async detect(): Promise<{ state: KokoroInstallState; installed: boolean }> {
    const installed = await this.detectFn();
    const state: KokoroInstallState = installed ? 'installed' : 'not-installed';
    return { state, installed };
  }

  getJob(id: string): KokoroInstallJob | null {
    return this.jobs.get(id) ?? null;
  }

  getActiveJob(): KokoroInstallJob | null {
    return this.active ? this.jobs.get(this.active) ?? null : null;
  }

  /** Kick off (or return the in-flight) install job. Returns synchronously;
      the spawn runs in the background and the caller polls GET /install/:id. */
  start(): KokoroInstallJob {
    const existing = this.getActiveJob();
    if (existing && existing.status !== 'installed' && existing.status !== 'error') {
      return existing;
    }
    const id = String(this.nextId++);
    const job: KokoroInstallJob = {
      id,
      status: 'detecting',
      step: null,
      error: null,
      ortOutcome: null,
      gpuRetry: false,
      kokoroUsable: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(id, job);
    this.active = id;
    void this.run(job).catch((err) => {
      this.transition(job, 'error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return job;
  }

  private async run(job: KokoroInstallJob): Promise<void> {
    /* Already installed? short-circuit (idempotent — the install script is also
       idempotent, but skipping the multi-minute spawn is the common path on a
       box where Kokoro weights were already pre-fetched) — unless the live
       sidecar says the package does not import: the disk probe only checks the
       weight files, and short-circuiting would report a broken install as
       repaired (#6044) — or unless the GPU support is missing, which the
       restore below can try again (#6170). */
    const before = await this.detectFn();
    /* Marked whether or not the sidecar answers: an unanswered probe must not
       turn a retry into a job recheck() may promote. */
    job.gpuRetry = before && this.kokoroCpuReasonFn() === 'not-installed';
    if (before && !job.gpuRetry && !(await this.importBrokenFn())) {
      this.transition(job, 'installed', { step: 'Already installed.' });
      return;
    }
    /* Asked before the generation check and the hold: on a runtime older than
       the app a retry changes nothing, so nothing may be stopped for it
       (#6319). A missing or broken install still runs. */
    if (job.gpuRetry && !this.runtimeFitsFn() && !(await this.importBrokenFn())) {
      this.transition(job, 'installed', {
        step: 'Already installed.',
        ortOutcome: 'runtime-outdated',
      });
      return;
    }
    const knownBroken = job.gpuRetry && (await this.importKnownBrokenFn());
    /* A job refused before the installer starts has changed nothing. */
    let changed = false;
    const refuse = (err: unknown): never => {
      if (job.gpuRetry && !changed) job.kokoroUsable = !knownBroken;
      throw err;
    };

    /* Holding the sidecar kills whatever it is rendering. Refuse up front
       rather than let the hold silently abort a chapter. */
    if (this.generationActiveFn()) {
      refuse(
        new Error(
          'Cannot install while a chapter is being generated. Wait for the generation to finish, then try again.',
        ),
      );
    }

    this.transition(job, 'installing', { step: 'Stopping the voice engine so the installer can update its files…' });
    /* Two INDEPENDENT facts come back out of the hold, and neither may be
       reported as the other (#3043 S1):

       - whether the installer script succeeded, and
       - what the ORT restore did.

       The restore must run whenever the pip step has executed — which is what
       clobbers the runtime — REGARDLESS of whether the rest of the installer
       goes on to succeed or fail, and it runs inside the hold because that is
       where the sidecar is down and the DLLs are replaceable. So neither
       outcome can be thrown past the other: both are RETURNED, and the
       reporting below picks the message for the pair. */
    const ort = await this.holdSidecarFn<{
      installerError?: Error;
      restoreError?: Error;
      restoreOutcome?: OrtRestoreOutcome;
      importError?: Error;
    }>(async () => {
      changed = true;
      this.update(job, { step: 'Starting installer…' });
      let installerError: Error | null = null;
      try {
        await this.spawnInstaller(job);
      } catch (err) {
        installerError = err instanceof Error ? err : new Error(String(err));
      }
      /* Still inside the hold: the swap replaces the DLLs the sidecar maps.
         Run the restore even if the installer failed, as the pip step may have
         already clobbered the runtime. */
      this.update(job, { step: 'Checking the ONNX runtime the voice engine needs…' });
      let restoreOutcome: OrtRestoreOutcome | undefined;
      let restoreError: Error | undefined;
      try {
        restoreOutcome = await this.restoreOrtFn();
        this.update(job, { ortOutcome: restoreOutcome });
      } catch (err) {
        restoreError = err instanceof Error ? err : new Error(String(err));
      }
      /* The installer never installs the package, so an exit 0 proves nothing
         about the import: ask the venv directly, after the restore (a swapped
         ONNX runtime is what the import loads). Skipped when the installer
         itself failed, whose error is the one to report. */
      let importError: Error | undefined;
      if (!installerError && !restoreError) {
        this.update(job, { step: 'Checking that the Kokoro package loads…' });
        try {
          await this.verifyImportFn();
        } catch (err) {
          importError = err instanceof Error ? err : new Error(String(err));
        }
      }
      return { installerError: installerError ?? undefined, restoreOutcome, restoreError, importError };
    }).catch(refuse);
    /* The hold has released here and the supervisor has already attempted
       its respawn (a failed respawn is the supervisor's to report — it is
       not an install outcome).

       Log what the restore did on EVERY path, including the installer-failure
       one — that path is the only reason the restore runs there at all, so a
       silent record of it would be no record (#3043 N2). */
    if (ort.restoreError) {
      console.warn(`[kokoro-install] onnxruntime after install: restore FAILED — ${ort.restoreError.message}`);
    } else {
      console.log(`[kokoro-install] onnxruntime after install: ${ort.restoreOutcome}`);
    }

    /* On a GPU retry, any failure here means Kokoro does not work. The installer
       skips files that pass their checksum, so it fails only when a voice file is
       missing or damaged. */
    if (job.gpuRetry && (ort.installerError || ort.restoreError || ort.importError)) {
      job.kokoroUsable = false;
    }

    /* The installer's own failure is the job's error, verbatim — the restore's
       outcome is context appended to it, never a substitute for it. Reporting
       an installer failure through the restore-failed sentence told the
       operator the install had landed when it had not, blamed a step that had
       often SUCCEEDED, and named the wrong repair (#3043 S1). */
    if (ort.installerError) {
      this.transition(job, 'error', {
        error: (
          `${ort.installerError.message} ` +
          (ort.restoreError
            ? `Restoring the GPU ONNX runtime afterwards also failed: ${ort.restoreError.message} ` +
              'Kokoro cannot load until it is repaired — with the app closed, run ' +
              'server/tts-sidecar/scripts/install-ort.mjs against the sidecar venv python. ' +
              'Then retry the install.'
            : ort.restoreOutcome === 'cpu-fallback'
              ? `${job.gpuRetry ? '' : 'Kokoro will run on the CPU, because its GPU support could not be installed. '}Retry the install.`
              : ort.restoreOutcome === 'runtime-outdated'
                ? ''
                : 'The GPU ONNX runtime was checked and is intact. Retry the install.')
        ).trimEnd(),
      });
      return;
    }
    if (ort.restoreError) {
      /* The install DID land; only the runtime restore after it failed. Saying
         so is the whole point of keeping the two facts apart. */
      this.transition(job, 'error', {
        error:
          `Kokoro installed, but restoring the GPU ONNX runtime afterwards failed: ${ort.restoreError.message} ` +
          'Kokoro cannot load until it is repaired — with the app closed, run ' +
          'server/tts-sidecar/scripts/install-ort.mjs against the sidecar venv python.',
      });
      return;
    }

    if (ort.importError) {
      this.transition(job, 'error', {
        error:
          'The Kokoro files are in place, but the kokoro_onnx package still fails to import, so Kokoro will not load: ' +
          `${ort.importError.message} Reinstall it in the sidecar venv (pip install kokoro-onnx), then press Try again.`,
      });
      return;
    }

    /* Re-probe: the script exited 0, confirm the weight files actually landed. A
       0-exit with weights still missing is surfaced as an error so the UI
       doesn't claim success on a partial download. */
    const after = await this.detectFn();
    if (after) {
      this.transition(job, 'installed', { step: 'Done. Kokoro installed.' });
    } else {
      if (job.gpuRetry) job.kokoroUsable = false;
      this.transition(job, 'error', {
        error:
          'Installer finished but the Kokoro weight files are still missing — the download may have been interrupted. Retry.',
      });
    }
  }

  /** Re-probe install-state; promote a stuck installing/error job to installed
      if the weight files are now present. A GPU retry (job.gpuRetry) is never
      promoted: its weight files were there before it started (#6170). */
  async recheck(id: string): Promise<KokoroInstallJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const installed = await this.detectFn();
    /* Weight files on disk cannot show the package failing to load (#6044), so
       a job is not promoted while the live sidecar reports the import broken
       or does not answer. */
    if (
      installed &&
      job.status !== 'installed' &&
      !job.gpuRetry &&
      !(await this.importBrokenFn())
    ) {
      this.transition(job, 'installed', { step: 'Done. Kokoro installed.' });
    }
    return this.jobs.get(id) ?? null;
  }

  private spawnInstaller(job: KokoroInstallJob): Promise<void> {
    const script = join(
      this.repoRoot,
      'server',
      'tts-sidecar',
      'scripts',
      'install-kokoro.mjs',
    );
    return runChild(
      this.spawnFn,
      this.repoRoot,
      'node',
      [script, ...this.installArgs],
      {
        onStdoutLine: (line) => {
          const m = line.match(/\[install-kokoro\]\s*(.+)/);
          if (m) this.update(job, { step: m[1].trim() });
        },
        failure: (code, detail) => `install-kokoro.mjs exited with code ${code}.${detail ? ` ${detail}` : ''}`,
      },
      { engineLabel: 'install-kokoro', childIdleTimeoutMs: this.childIdleTimeoutMs },
    );
  }

  private transition(
    job: KokoroInstallJob,
    status: KokoroInstallJobStatus,
    extra: Partial<KokoroInstallJob> = {},
  ): void {
    job.status = status;
    Object.assign(job, extra);
    job.updatedAt = Date.now();
  }

  private update(job: KokoroInstallJob, patch: Partial<KokoroInstallJob>): void {
    Object.assign(job, patch);
    job.updatedAt = Date.now();
  }

  /** Default restoreOrtFn: the sidecar venv, the profile the sidecar will
      run with, pip through the same async spawn seam as the installer. */
  private restoreOrtInSidecarVenv(): Promise<OrtRestoreOutcome> {
    const venvDir = resolveSidecarVenvDir(this.repoRoot);
    const python =
      process.platform === 'win32'
        ? join(venvDir, 'Scripts', 'python.exe')
        : join(venvDir, 'bin', 'python');
    return restoreOrtRuntime({
      venvDir,
      profile: resolveVenvRuntimeProfile(venvDir),
      platform: process.platform,
      runPip: (args) =>
        runChild(
          this.spawnFn,
          this.repoRoot,
          python,
          ['-m', 'pip', ...args],
          {
            failure: (code, detail) => `pip ${args.join(' ')} exited with code ${code}.${detail ? ` ${detail}` : ''}`,
          },
          { engineLabel: 'pip-restore', childIdleTimeoutMs: this.childIdleTimeoutMs },
        ),
      ortLoads: () =>
        runChild(
          this.spawnFn,
          this.repoRoot,
          python,
          ORT_LOAD_CHECK_ARGS,
          {
            failure: (code, detail) => `The ONNX Runtime load check exited with code ${code}.${detail ? ` ${detail}` : ''}`,
          },
          { engineLabel: 'ort-load-check', childIdleTimeoutMs: this.childIdleTimeoutMs },
        ).then(
          () => true,
          () => false,
        ),
      log: (m) => console.log(`[kokoro-install] ${m}`),
    });
  }

  /** Default verifyImportFn: the venv python imports the package, through the
      same async spawn seam as the installer. */
  private verifyImportInSidecarVenv(): Promise<void> {
    const venvDir = resolveSidecarVenvDir(this.repoRoot);
    const python =
      process.platform === 'win32'
        ? join(venvDir, 'Scripts', 'python.exe')
        : join(venvDir, 'bin', 'python');
    return runChild(
      this.spawnFn,
      this.repoRoot,
      python,
      ['-c', 'from kokoro_onnx import Kokoro'],
      {
        failure: (code, detail) => `The import exited with code ${code}.${detail ? ` ${detail}` : ''}`,
      },
      { engineLabel: 'kokoro-verify', childIdleTimeoutMs: this.childIdleTimeoutMs },
    );
  }

  /** Reset for tests — drops all jobs. */
  _reset(): void {
    this.jobs.clear();
    this.active = null;
    this.nextId = 1;
  }
}
