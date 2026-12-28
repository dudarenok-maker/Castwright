/* In-app Coqui XTTS v2 install bootstrap. Mirrors qwen-install-bootstrap.ts so
 * a deployer can pre-fetch the XTTS v2 weights from Admin → Model Manager without a
 * terminal. Differences from the Qwen flow:
 *
 *   - `coqui-tts` is opt-in (not in base.txt); `install-coqui.mjs` pip-installs
 *     it first, then triggers the TTS lib's auto-downloader for XTTS v2, and
 *     streams `[install-coqui]` step lines. Progress is STEP-based (the
 *     multi-GB download has no single content-length).
 *   - `detect()` is the on-disk install-state probe (TTS package in the venv +
 *     XTTS v2 weights in the lib's user-data dir).
 *   - #2192 / #3039: the install runs with the sidecar HELD DOWN. pip cannot
 *     replace a DLL a live process has memory-mapped (WinError 5), and the sidecar
 *     imports onnxruntime at boot. After the installer lands, the venv's ONNX
 *     runtime is restored (ort-restore.ts), still inside the hold, because that
 *     swap replaces the same DLLs.
 *
 * State machine:
 *   idle → detecting → installing → installed
 *                          └─ error ↗
 *
 * Dependency-injectable (`spawnFn`, `detectFn`, `holdSidecarFn`, `restoreOrtFn`)
 * so the route's vitest harness runs the whole machine offline with no real download.
 */

import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import {
  detectCoquiInstallStateOnDisk,
  type CoquiInstallState,
} from './coqui-install-detect.js';
import { resolveVenvRuntimeProfile } from './spawn-sidecar.js';
import { restoreOrtRuntime, ORT_LOAD_CHECK_ARGS, type OrtRestoreOutcome } from './ort-restore.js';
import { resolveSidecarVenvDir } from '../diagnostics/venv.js';
import { isAnyGenerationActive } from '../gpu/active-generation-gate.js';
import {
  defaultHoldSidecar,
  runChild,
  DEFAULT_CHILD_IDLE_TIMEOUT_MS,
} from './install-bootstrap-shared.js';

export type CoquiInstallJobStatus = 'detecting' | 'installing' | 'installed' | 'error';

export interface CoquiInstallJob {
  id: string;
  status: CoquiInstallJobStatus;
  /** Latest `[install-coqui]` step line, surfaced to the UI as status text
      (there's no byte total to drive a percentage bar). */
  step: string | null;
  error: string | null;
  /** The on-disk state an `installed` job ended in (`ready`, or
      `weights-missing` when the optional pre-fetch did not land, #6045), so
      the route's resolver cache records what the disk holds. */
  finalState?: CoquiInstallState;
  startedAt: number;
  updatedAt: number;
}

export type CoquiSpawnFn = (
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; windowsHide?: boolean },
) => ChildProcess;

export interface CoquiInstallOptions {
  /** Repo root — used to locate install-coqui.mjs and to probe the venv. */
  repoRoot: string;
  spawnFn?: CoquiSpawnFn;
  /** Stubbable install-state probe (offline tests). Defaults to the on-disk
      detector against repoRoot. */
  detectFn?: () => CoquiInstallState | Promise<CoquiInstallState>;
  /** "Does the live sidecar report the installed package failing to import"
      (coquiImportOk === false). The on-disk probe only checks that a TTS dir
      and the weights exist, so a venv whose pip install landed without a
      dependency (#6044: `six`) reads 'ready'; when this says broken, the
      installer runs anyway so Repair actually repairs. Defaults to never
      broken (no live signal). An unanswering sidecar (restarting after a
      failed Repair) counts as broken, for run() — an explicit install/repair
      click — and for recheck(), which promotes a job only once the sidecar
      answers and does not report the import broken. */
  importBrokenFn?: () => boolean | Promise<boolean>;
  /** Install flags forwarded to install-coqui.mjs. */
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

export class CoquiInstallBootstrap {
  private jobs = new Map<string, CoquiInstallJob>();
  private active: string | null = null;
  private nextId = 1;

  private readonly repoRoot: string;
  private readonly spawnFn: CoquiSpawnFn;
  private readonly detectFn: () => CoquiInstallState | Promise<CoquiInstallState>;
  private readonly importBrokenFn: () => boolean | Promise<boolean>;
  private readonly installArgs: readonly string[];
  private readonly holdSidecarFn: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly restoreOrtFn: () => Promise<OrtRestoreOutcome>;
  private readonly generationActiveFn: () => boolean;
  private readonly childIdleTimeoutMs: number;

  constructor(opts: CoquiInstallOptions) {
    this.repoRoot = opts.repoRoot;
    this.spawnFn =
      opts.spawnFn ??
      refuseUnderVitest(
        realSpawn as unknown as CoquiSpawnFn,
        'CoquiInstallBootstrap: real spawn refused under vitest (#3712); inject spawnFn',
      );
    this.detectFn = opts.detectFn ?? (() => detectCoquiInstallStateOnDisk(this.repoRoot));
    this.importBrokenFn = opts.importBrokenFn ?? (() => false);
    this.installArgs = opts.installArgs ?? [];
    this.holdSidecarFn = opts.holdSidecarFn ?? defaultHoldSidecar;
    this.restoreOrtFn = opts.restoreOrtFn ?? (() => this.restoreOrtInSidecarVenv());
    this.generationActiveFn = opts.generationActiveFn ?? isAnyGenerationActive;
    this.childIdleTimeoutMs = opts.childIdleTimeoutMs ?? DEFAULT_CHILD_IDLE_TIMEOUT_MS;
  }

  /** Probe install-state without kicking off a job. Used by GET /detect. */
  async detect(): Promise<{ state: CoquiInstallState; installed: boolean }> {
    const state = await this.detectFn();
    return { state, installed: state === 'ready' || state === 'loaded' };
  }

  getJob(id: string): CoquiInstallJob | null {
    return this.jobs.get(id) ?? null;
  }

  getActiveJob(): CoquiInstallJob | null {
    return this.active ? this.jobs.get(this.active) ?? null : null;
  }

  /** Kick off (or return the in-flight) install job. Returns synchronously;
      the spawn runs in the background and the caller polls GET /install/:id. */
  start(): CoquiInstallJob {
    const existing = this.getActiveJob();
    if (existing && existing.status !== 'installed' && existing.status !== 'error') {
      return existing;
    }
    const id = String(this.nextId++);
    const job: CoquiInstallJob = {
      id,
      status: 'detecting',
      step: null,
      error: null,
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

  private async run(job: CoquiInstallJob): Promise<void> {
    /* Already installed? short-circuit (idempotent — the install script is also
       idempotent, but skipping the multi-minute spawn is the common path on a
       box where XTTS was already pre-fetched or auto-downloaded) — unless the
       live sidecar says the package does not import: the disk probe cannot see
       a missing dependency, and short-circuiting would report a broken install
       as repaired (#6044). */
    const before = await this.detectFn();
    /* weights-missing is a Download-weights click UNLESS the import is broken
       or the sidecar does not answer (owner ruling B): that is #6044's Repair,
       whose reinstall is the point, so a failed pre-fetch must not fail it. */
    const downloadOnly = before === 'weights-missing' && !(await this.importBrokenFn());
    if ((before === 'ready' || before === 'loaded') && !(await this.importBrokenFn())) {
      this.transition(job, 'installed', { step: 'Already installed.' });
      return;
    }

    /* Holding the sidecar kills whatever it is rendering. Refuse up front
       rather than let the hold silently abort a chapter. */
    if (this.generationActiveFn()) {
      throw new Error(
        'Cannot install while a chapter is being generated. Wait for the generation to finish, then try again.',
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
    }>(async () => {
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
      try {
        const outcome = await this.restoreOrtFn();
        return { installerError: installerError ?? undefined, restoreOutcome: outcome };
      } catch (err) {
        const restoreError = err instanceof Error ? err : new Error(String(err));
        return { installerError: installerError ?? undefined, restoreError };
      }
    });
    /* The hold has released here and the supervisor has already attempted
       its respawn (a failed respawn is the supervisor's to report — it is
       not an install outcome).

       Log what the restore did on EVERY path, including the installer-failure
       one — that path is the only reason the restore runs there at all, so a
       silent record of it would be no record (#3043 N2). */
    if (ort.restoreError) {
      console.warn(`[coqui-install] onnxruntime after install: restore FAILED — ${ort.restoreError.message}`);
    } else {
      console.log(`[coqui-install] onnxruntime after install: ${ort.restoreOutcome}`);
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
              ? 'Kokoro will run on the CPU, because its GPU support could not be installed. Retry the install.'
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
          `Coqui XTTS v2 installed, but restoring the GPU ONNX runtime afterwards failed: ${ort.restoreError.message} ` +
          'Kokoro cannot load until it is repaired — with the app closed, run ' +
          'server/tts-sidecar/scripts/install-ort.mjs against the sidecar venv python.',
      });
      return;
    }

    /* Re-probe: the script exited 0, confirm the weights actually landed. A
       0-exit with weights still missing means the optional pre-fetch failed
       (#6045): on a fresh install the package is installed, so the job finishes
       as installed and the UI's weights-missing card offers the download; a job
       that started from weights-missing is the download itself and errors. Any
       other state is still an error. */
    const after = await this.detectFn();
    if (after === 'ready' || after === 'loaded') {
      this.transition(job, 'installed', { step: 'Done. Coqui XTTS v2 installed.', finalState: after });
    } else if (after === 'weights-missing' && downloadOnly) {
      /* A Download-weights click: the download is the only thing the user asked
         for, so finishing "installed" would look identical to a click that
         never ran. */
      this.transition(job, 'error', {
        error:
          'The voice weights download did not complete. Check your connection and disk space, then retry; the download starts from the beginning.',
      });
    } else if (after === 'weights-missing') {
      this.transition(job, 'installed', {
        step: 'Coqui XTTS v2 installed. The voice weights were not downloaded; they will download on first load.',
        finalState: 'weights-missing',
      });
    } else {
      this.transition(job, 'error', {
        error:
          'Installer finished but the coqui-tts (TTS) package is still not importable. Retry the install, or repair the sidecar venv.',
      });
    }
  }

  /** Re-probe install-state; promote a stuck installing/error job to installed
      if the weights are now present. */
  async recheck(id: string): Promise<CoquiInstallJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const state = await this.detectFn();
    /* A ready disk state cannot see a missing dependency (#6044), so a job is
       not promoted while the live sidecar reports the import broken or does not answer. */
    if (
      (state === 'ready' || state === 'loaded') &&
      job.status !== 'installed' &&
      !(await this.importBrokenFn())
    ) {
      this.transition(job, 'installed', { step: 'Done. Coqui XTTS v2 installed.' });
    }
    return this.jobs.get(id) ?? null;
  }

  private spawnInstaller(job: CoquiInstallJob): Promise<void> {
    const script = join(this.repoRoot, 'server', 'tts-sidecar', 'scripts', 'install-coqui.mjs');
    return runChild(
      this.spawnFn,
      this.repoRoot,
      'node',
      [script, ...this.installArgs],
      {
        onStdoutLine: (line) => {
          const m = line.match(/\[install-coqui\]\s*(.+)/);
          if (m) this.update(job, { step: m[1].trim() });
        },
        failure: (code, detail) => `install-coqui.mjs exited with code ${code}.${detail ? ` ${detail}` : ''}`,
      },
      { engineLabel: 'install-coqui', childIdleTimeoutMs: this.childIdleTimeoutMs },
    );
  }

  private transition(
    job: CoquiInstallJob,
    status: CoquiInstallJobStatus,
    extra: Partial<CoquiInstallJob> = {},
  ): void {
    job.status = status;
    Object.assign(job, extra);
    job.updatedAt = Date.now();
  }

  private update(job: CoquiInstallJob, patch: Partial<CoquiInstallJob>): void {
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
      log: (m) => console.log(`[coqui-install] ${m}`),
    });
  }

  /** Reset for tests — drops all jobs. */
  _reset(): void {
    this.jobs.clear();
    this.active = null;
    this.nextId = 1;
  }
}
