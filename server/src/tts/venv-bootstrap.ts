/* In-app venv bootstrap (fs-21 decision Z). Spawns
 * server/tts-sidecar/scripts/bootstrap-venv.mjs and surfaces its
 * `[bootstrap-venv]` step lines so a deployer can bootstrap the Python venv
 * from Admin → Model Manager without a terminal. When Python 3.12 is not found,
 * the job immediately fails with per-OS manual instructions (no spawn).
 *
 * State machine:
 *   idle → bootstrapping → installed
 *               └─ error ↗
 *
 * `rebuild` mode (#433) removes a finished runtime and builds it again, inside
 * the supervisor's hold unless the engine is parked. Every refusal comes before
 * the removal; the busy-job refusal is the route's.
 *
 * `update` mode (#433) runs the bootstrap over a finished runtime, which pips
 * the new requirements in place. Boot runs it with the engine parked and starts
 * the engine itself, so this mode never unparks. The Retry passes `hold`.
 *
 * The API state is BINARY: `present` (runtimeState() is 'complete') or `absent`.
 * An 'unfinished' folder counts as absent and is removed before the bootstrap
 * runs (#433). Detection is two-pronged: that rule + Python 3.12 reachability.
 * No Python → immediate `error` with manual instructions; no spawn attempted.
 *
 * Phase 1 pins the sidecar to Python 3.12 (python-tag.txt = cp312). The finder
 * accepts ONLY 3.12, so a fresh install builds a cp312 venv whose stamp matches
 * — the next detect/classify returns noop, not the needs-reinstall loop a 3.11
 * venv would cause.
 *
 * Dependency-injectable (`spawnFn`, `detectVenvFn`, `findPythonFn`) so the
 * vitest harness runs the whole machine offline with no real Python spawn.
 * The spawn and Python-lookup defaults refuse under vitest (#3712), so a test
 * must inject `spawnFn` and `findPythonFn`.
 */

import { RAM_LIMIT_ADVICE } from './restart-breadcrumb.js';
import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  removeRuntimeDir,
  venvCorePackageInstalled,
  resolveSidecarVenvDir,
  runtimeState,
  type RuntimeState,
} from '../diagnostics/venv.js';
import {
  getActiveSupervisor,
  PARKED_RUNTIME_MISSING,
  type SidecarSupervisor,
} from './sidecar-supervisor.js';
import { findPython312 } from './python-discovery.js';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import { resolvedAcceleratorEnv, updateAcceleratorEnv } from './runtime-rebuild.js';
import { getResolvedAutoStartSidecar } from '../workspace/user-settings.js';

export type VenvBootstrapState = 'present' | 'absent';

export type VenvBootstrapJobStatus = 'detecting' | 'bootstrapping' | 'installed' | 'error';

export type VenvBootstrapMode = 'install' | 'rebuild' | 'update';

/** An update that is running, or the last one having failed (#433). */
export type RuntimeUpdateState = { state: 'updating'; step: string | null } | { state: 'failed' };

export interface VenvBootstrapJob {
  id: string;
  status: VenvBootstrapJobStatus;
  /** Latest `[bootstrap-venv]` step line, surfaced to the UI as status text. */
  step: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

export type VenvSpawnFn = (
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
) => ChildProcess;

export interface VenvBootstrapOptions {
  /** Repo root — used to locate bootstrap-venv.mjs and probe the venv. */
  repoRoot: string;
  spawnFn?: VenvSpawnFn;
  /** Stubbable runtime probe (offline tests). Defaults to runtimeState. */
  detectVenvFn?: (repoRoot: string) => RuntimeState;
  /** Stubbable Python 3.12 finder (offline tests). Defaults to findPython312. */
  findPythonFn?: () => { cmd: string; args: string[] } | null;
  /** The supervisor to unpark once the runtime is installed, and to hold while
      it is rebuilt (#433). Defaults to the registered one. */
  getSupervisorFn?: () => BootstrapSupervisor | null;
}

/* The instance behind the routes, so the polled models-status payload can name
   a running job to a page that did not start it (#433). */
let registered: VenvBootstrap | null = null;

/* #6319 — what runs after a runtime job has installed. index.ts sets it: the
   Whisper files import this module, so it must not import them. */
let afterRuntimeInstalled: (() => void) | null = null;

export function setAfterRuntimeInstalled(fn: (() => void) | null): void {
  afterRuntimeInstalled = fn;
}

export function registerVenvBootstrap(b: VenvBootstrap): void {
  registered = b;
}

export function getRunningVenvBootstrapJob(): VenvBootstrapJob | null {
  return registered?.getRunningJob() ?? null;
}

/* #6264 — true while boot itself runs pip in the runtime (the Coqui extras),
   which is not a job of this class. A runtime job would remove or reinstall
   the files under it, so the route refuses one. */
let bootInRuntime = false;

/** What a route answers (409) while boot or a runtime job works in the runtime. */
export const RUNTIME_BUSY_MESSAGE = 'The voice engine runtime is being updated. Try again in a few minutes.';

export async function withBootInRuntime<T>(fn: () => Promise<T>): Promise<T> {
  bootInRuntime = true;
  try {
    return await fn();
  } finally {
    bootInRuntime = false;
  }
}

export function isBootInRuntime(): boolean {
  return bootInRuntime;
}

/** The parked reason while boot updates the runtime to a new image. */
export const PARKED_RUNTIME_UPDATING = 'The voice engine runtime is being updated.';

/** What readiness reports about the update. Boot keeps the engine parked past
    the job itself, while the Coqui extras go in: still "updating" then, not
    "not set up". */
export function getRuntimeUpdate(parkedReason: string | null): RuntimeUpdateState | null {
  return (
    registered?.runtimeUpdate() ??
    (parkedReason === PARKED_RUNTIME_UPDATING ? { state: 'updating', step: null } : null)
  );
}

type BootstrapSupervisor = Pick<
  SidecarSupervisor,
  | 'parked'
  | 'park'
  | 'unparkAndStart'
  | 'withSidecarHeld'
  | 'tripEvent'
  | 'exhaustedEvent'
  | 'resetAndRespawn'
>;

/** The sentence bootstrap-venv.mjs prints when it refuses this machine, or null:
    an NVIDIA driver that is too old (nvidia-driver.mjs, #6319), an
    unsupported Mac (mac-support.mjs, #6562), or a runtime folder whose path is
    too long for AMD's files (accelerator-profile.mjs, #6340). A job shows it alone.
    `\x27` is the apostrophe: spawn-windows-hide.test.ts rejects a bare one in a regex. */
function driverRefusal(stderr: string): string | null {
  const m = stderr.match(
    /^\[bootstrap-venv\] ((?:Your NVIDIA driver is version|This Mac\x27s macOS is older than version|This is an Intel Mac\.|The folder of the voice engine runtime has a path of) .*)$/m,
  );
  return m ? m[1].trim() : null;
}

const MISSING_AFTER_EXIT =
  'bootstrap-venv.mjs exited successfully but the venv is still missing — the install may have been interrupted. Retry.';

/** Canonical degrade instructions for missing Python (decision Z). Phase 1
    requires EXACTLY Python 3.12. Installing it and pressing Try again is enough:
    the app then sets the runtime up itself. A by-hand command is named only
    where the app reads the .venv it would build: not with SIDECAR_VENV_DIR set
    (a releases/ install), as in venv-hint.mjs. */
function noPythonInstructions(env: NodeJS.ProcessEnv = process.env): string {
  const first =
    'No Python 3.12 found (the sidecar requires exactly 3.12).\n' +
    'Install Python 3.12 from https://www.python.org/downloads/, then press Try again\n' +
    '(Rebuild the runtime, if that is the button shown). If Python is still not found,\n' +
    'restart Castwright.\n';
  if (env.SIDECAR_VENV_DIR) {
    return (
      first +
      'This install keeps its voice-engine runtime at SIDECAR_VENV_DIR, so do not set it\n' +
      'up by hand. Set it up in the app: Admin, then Open Model Manager, then\n' +
      'Set up the voice engine runtime (Rebuild the runtime, if that is the button shown).'
    );
  }
  return (
    first +
    'To install Python from a terminal (winget on Windows, else it prints how):\n' +
    '  node server/tts-sidecar/scripts/ensure-python312.mjs\n' +
    'To run the setup by hand instead, from the Castwright folder:\n' +
    '  node server/tts-sidecar/scripts/bootstrap-venv.mjs py -3.12   (Windows)\n' +
    '  node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12   (macOS/Linux)\n' +
    'NVIDIA card but no lspci, or WSL: put ACCELERATOR=nvidia in front of the command.\n' +
    'To use the CPU, set the environment variable ACCELERATOR to cpu first.\n' +
    'If server/tts-sidecar/.venv already exists, delete it first.'
  );
}

export class VenvBootstrap {
  private jobs = new Map<string, VenvBootstrapJob>();
  private active: string | null = null;
  private nextId = 1;
  /* Rebuild jobs that have removed nothing yet. The old runtime still reads as
     complete, so recheck() must not call them done. */
  private untouched = new Set<string>();
  /* Update jobs. The runtime reads as complete all through one, so recheck()
     learns nothing from it. */
  private updates = new Set<string>();
  private updateFailed = false;
  private finished = new Map<string, Promise<void>>();

  private readonly repoRoot: string;
  private readonly spawnFn: VenvSpawnFn;
  private readonly detectVenvFn: (repoRoot: string) => RuntimeState;
  private readonly findPythonFn: () => { cmd: string; args: string[] } | null;
  private readonly getSupervisorFn: NonNullable<VenvBootstrapOptions['getSupervisorFn']>;

  constructor(opts: VenvBootstrapOptions) {
    this.repoRoot = opts.repoRoot;
    this.spawnFn =
      opts.spawnFn ??
      refuseUnderVitest(
        realSpawn as unknown as VenvSpawnFn,
        'VenvBootstrap: real spawn refused under vitest (#3712); inject spawnFn',
      );
    this.detectVenvFn = opts.detectVenvFn ?? runtimeState;
    this.findPythonFn =
      opts.findPythonFn ??
      refuseUnderVitest(
        () => findPython312(),
        'VenvBootstrap: real Python lookup refused under vitest (#3712); inject findPythonFn',
      );
    this.getSupervisorFn = opts.getSupervisorFn ?? getActiveSupervisor;
  }

  /** Probe state without kicking off a job. Used by GET /detect. */
  detect(): { state: VenvBootstrapState; venvPresent: boolean; pythonFound: boolean; installed: boolean } {
    const venvPresent = this.detectVenvFn(this.repoRoot) === 'complete';
    const pythonFound = this.findPythonFn() !== null;
    const installed = venvPresent;
    const state: VenvBootstrapState = installed ? 'present' : 'absent';
    return { state, venvPresent, pythonFound, installed };
  }

  getJob(id: string): VenvBootstrapJob | null {
    return this.jobs.get(id) ?? null;
  }

  getActiveJob(): VenvBootstrapJob | null {
    return this.active ? this.jobs.get(this.active) ?? null : null;
  }

  /** The job still detecting or bootstrapping, or null. */
  getRunningJob(): VenvBootstrapJob | null {
    const job = this.getActiveJob();
    return job && job.status !== 'installed' && job.status !== 'error' ? job : null;
  }

  runtimeUpdate(): RuntimeUpdateState | null {
    const job = this.getRunningJob();
    if (job && this.updates.has(job.id)) return { state: 'updating', step: job.step };
    return this.updateFailed ? { state: 'failed' } : null;
  }

  /** Resolves with the job once it has ended, however it ended. */
  async waitFor(id: string): Promise<VenvBootstrapJob> {
    await this.finished.get(id);
    return this.jobs.get(id)!;
  }

  /** Kick off (or return the in-flight) bootstrap job. Returns synchronously;
      the spawn runs in the background and the caller polls GET /bootstrap/:id. */
  start({
    mode = 'install',
    hold = false,
    busyRefusal,
  }: {
    mode?: VenvBootstrapMode;
    hold?: boolean;
    /** Why a rebuild must not stop the voice engine now, or null. Asked again
        after the driver check, which takes long enough for work to start. */
    busyRefusal?: () => string | null;
  } = {}): VenvBootstrapJob {
    const existing = this.getRunningJob();
    if (existing) return existing;
    const id = String(this.nextId++);
    const job: VenvBootstrapJob = {
      id,
      status: 'detecting',
      step: null,
      error: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(id, job);
    this.active = id;
    if (mode === 'rebuild') this.untouched.add(id);
    if (mode === 'update') this.updates.add(id);
    const done =
      mode === 'rebuild'
        ? this.rebuild(job, busyRefusal)
        : mode === 'update'
          ? this.runUpdate(job, hold)
          : this.run(job);
    this.finished.set(
      id,
      done
        .catch((err) => {
          this.transition(job, 'error', {
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .then(() => this.releaseAfterFailure(job))
        .then(() => this.callAfterInstalled(job)),
    );
    return job;
  }

  /** A failed job does not unpark, with two exceptions. With auto-start off the
      person runs their own engine, so a parked one would hold the queue for
      good: release it, as turning auto-start off does. And an install or rebuild
      asked for while boot still held the "updating" park has taken the engine
      over from boot, so it releases that park, by boot's own rule. Every way a
      job fails ends here. */
  private async releaseAfterFailure(job: VenvBootstrapJob): Promise<void> {
    if (job.status !== 'error') return;
    try {
      const supervisor = this.getSupervisorFn();
      /* Optional call: route tests register partial supervisor stubs. */
      const parked = supervisor?.parked?.() ?? null;
      if (!supervisor || parked === null) return;
      if (getResolvedAutoStartSidecar()) {
        /* An update leaves the park to boot, which asked for it. */
        if (parked !== PARKED_RUNTIME_UPDATING || this.updates.has(job.id)) return;
        if (!venvCorePackageInstalled(this.repoRoot)) {
          supervisor.park(PARKED_RUNTIME_MISSING);
          return;
        }
      }
      await supervisor.unparkAndStart();
    } catch (err) {
      console.warn('[venv-bootstrap] could not release the voice engine after the failed runtime job', err);
    }
  }

  /** Once per job that ended as `installed`. A failure here is not the job's. */
  private callAfterInstalled(job: VenvBootstrapJob): void {
    if (job.status !== 'installed') return;
    try {
      afterRuntimeInstalled?.();
    } catch (err) {
      console.warn('[venv-bootstrap] the step after the runtime job failed', err);
    }
  }

  private async run(job: VenvBootstrapJob): Promise<void> {
    /* Venv already present? Short-circuit (idempotent). */
    const found = this.detectVenvFn(this.repoRoot);
    if (found === 'complete') {
      await this.finishInstalled(job, 'Already installed.');
      return;
    }

    /* Python not found? Immediate degrade — no spawn. */
    const python = this.findPythonFn();
    if (python === null) {
      this.transition(job, 'error', { error: noPythonInstructions() });
      return;
    }

    /* A cut-off install: bootstrap-venv.mjs refuses to build over it. Removed
       only now that there is a Python to rebuild it with. */
    if (found === 'unfinished') {
      this.transition(job, 'bootstrapping', {
        step: 'Removing the unfinished voice engine runtime…',
      });
      await removeRuntimeDir(this.repoRoot, resolveSidecarVenvDir(this.repoRoot));
    } else {
      this.transition(job, 'bootstrapping', { step: 'Starting venv bootstrap…' });
    }
    await this.spawnBootstrap(job, python);

    /* Re-probe: confirm venv landed. */
    if (this.detectVenvFn(this.repoRoot) === 'complete') {
      await this.finishInstalled(job, 'Done. Venv ready.');
    } else {
      this.transition(job, 'error', { error: MISSING_AFTER_EXIT });
    }
  }

  private async rebuild(
    job: VenvBootstrapJob,
    busyRefusal?: () => string | null,
  ): Promise<void> {
    /* Before anything stops: never remove a runtime that cannot be rebuilt. */
    const python = this.findPythonFn();
    if (python === null) {
      this.transition(job, 'error', { error: noPythonInstructions() });
      return;
    }
    /* The same for a driver (#6319) or a Mac (#6562) the new runtime would refuse. */
    await this.checkDriver(job);
    /* Nothing may be awaited between this and the hold. */
    const refusal = busyRefusal?.();
    if (refusal) {
      this.transition(job, 'error', { error: refusal });
      return;
    }
    const supervisor = this.getSupervisorFn();
    this.transition(job, 'bootstrapping', { step: 'Stopping the voice engine…' });
    const replace = () => this.replaceRuntime(job, python, supervisor);

    /* Parked: nothing to stop, and a hold would be refused. finishInstalled
       unparks. Optional call: route tests register partial supervisor stubs. */
    if (!supervisor || supervisor.parked?.() != null) {
      await replace();
      await this.finishInstalled(job, 'Done. Venv ready.');
      return;
    }

    await this.finishInstalled(job, await this.runHeld(supervisor, replace));
  }

  /** Run `fn` with the voice engine stopped, and leave it as a restart needs.
      Returns the finished job's step text. */
  private async runHeld(supervisor: BootstrapSupervisor, fn: () => Promise<void>): Promise<string> {
    /* Every state goes through the hold without reading the state first:
       reading then choosing would race. A refusal rejects before `fn`. */
    await supervisor.withSidecarHeld(fn, { fenceIfDown: true });

    const trip = supervisor.tripEvent();
    if (trip) {
      /* resetAndRespawn() would clear the trip, which is kept on purpose. */
      return (
        'Done. Venv ready. The voice engine stays held down after repeated crash-loop exits — ' +
        (trip.ramLimit
          ? `the last one was the RAM limit. ${RAM_LIMIT_ADVICE}`
          : 'fix the device assignment and restart the server.')
      );
    }
    if (supervisor.exhaustedEvent()) {
      try {
        await supervisor.resetAndRespawn();
      } catch (err) {
        console.warn('[venv-bootstrap] the voice engine did not start after the runtime work', err);
      }
    }
    return 'Done. Venv ready.';
  }

  /** bootstrap-venv.mjs over the finished runtime: pip-in-place. Nothing is
      removed and nothing is unparked. */
  private async runUpdate(job: VenvBootstrapJob, hold: boolean): Promise<void> {
    const python = this.findPythonFn();
    if (python === null) {
      this.updateFailed = true;
      this.transition(job, 'error', { error: noPythonInstructions() });
      return;
    }
    this.transition(job, 'bootstrapping', { step: 'Updating the voice engine runtime…' });
    const supervisor = hold ? this.getSupervisorFn() : null;
    const update = async (): Promise<void> => {
      try {
        await this.spawnBootstrap(job, python);
        this.updateFailed = false;
      } catch (err) {
        this.updateFailed = true;
        /* Parked inside the hold, because releasing the hold spawns. Boot's
           update is parked already. */
        if (hold && !venvCorePackageInstalled(this.repoRoot) && getResolvedAutoStartSidecar()) {
          supervisor?.park?.(PARKED_RUNTIME_MISSING);
        }
        throw err;
      }
    };
    let step = 'Done. Venv ready.';
    if (supervisor) step = await this.runHeld(supervisor, update);
    else await update();
    this.transition(job, 'installed', { step });
  }

  /** Remove the runtime and build it again. Runs with the engine stopped. A
      failure that leaves no complete runtime parks the engine here, inside the
      hold, because releasing the hold spawns. With auto-start off a release
      spawns nothing, and a park would only hold the queue. */
  private async replaceRuntime(
    job: VenvBootstrapJob,
    python: { cmd: string; args: string[] },
    supervisor: BootstrapSupervisor | null,
  ): Promise<void> {
    try {
      if (this.detectVenvFn(this.repoRoot) !== 'absent') {
        this.update(job, { step: 'Removing the voice engine runtime…' });
        await removeRuntimeDir(this.repoRoot, resolveSidecarVenvDir(this.repoRoot));
      }
      this.untouched.delete(job.id);
      /* The runtime an update failed on is gone. */
      this.updateFailed = false;
      this.update(job, { step: 'Starting venv bootstrap…' });
      await this.spawnBootstrap(job, python);
      if (this.detectVenvFn(this.repoRoot) !== 'complete') throw new Error(MISSING_AFTER_EXIT);
    } catch (err) {
      if (this.detectVenvFn(this.repoRoot) !== 'complete' && getResolvedAutoStartSidecar()) {
        supervisor?.park?.(PARKED_RUNTIME_MISSING);
      }
      throw err;
    }
  }

  /** Re-probe venv state; promote a stuck bootstrapping/error job to installed
      if the venv is now present. */
  async recheck(id: string): Promise<VenvBootstrapJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (this.untouched.has(id) || this.updates.has(id)) return job;
    if (this.detectVenvFn(this.repoRoot) === 'complete' && job.status !== 'installed') {
      /* A job still running calls this itself, when it ends. */
      const ended = job.status === 'error';
      await this.finishInstalled(job, 'Done. Venv ready.');
      if (ended) this.callAfterInstalled(job);
    }
    return this.jobs.get(id) ?? null;
  }

  /** The only way a job becomes `installed`: a parked voice engine is started
      first, so an engine install asked for next finds it running (#433). Called
      directly, not through /api/sidecar/restart, which refuses while parked. A
      failed start is logged and does not undo the install. */
  private async finishInstalled(job: VenvBootstrapJob, step: string): Promise<void> {
    const supervisor = this.getSupervisorFn();
    /* Optional call: route tests register partial supervisor stubs. */
    if (supervisor?.parked?.() != null) {
      try {
        await supervisor.unparkAndStart();
      } catch (err) {
        console.warn('[venv-bootstrap] the voice engine did not start after the install', err);
      }
    }
    this.transition(job, 'installed', { step });
  }

  private spawnScript(job: VenvBootstrapJob, args: readonly string[]): ChildProcess {
    const script = join(
      this.repoRoot,
      'server',
      'tts-sidecar',
      'scripts',
      'bootstrap-venv.mjs',
    );
    const accel = this.updates.has(job.id)
      ? updateAcceleratorEnv(this.repoRoot)
      : resolvedAcceleratorEnv();
    return this.spawnFn('node', [script, ...args], {
      cwd: this.repoRoot,
      windowsHide: true,
      // AMD phase 2 — pass the chosen profile so bootstrap-venv installs the
      // matching overlay; omitted for 'auto' so detection runs.
      env: accel ? { ...process.env, ACCELERATOR: accel } : process.env,
    });
  }

  /** `bootstrap-venv.mjs --check`: rejects only when it refuses the NVIDIA driver
      (#6319), the Mac (#6562) or the path length for AMD (#6340). Any other
      failure to run the check is logged and the job goes on. */
  private checkDriver(job: VenvBootstrapJob): Promise<void> {
    return new Promise((resolve, reject) => {
      const goOn = (why: string): void => {
        console.warn(`[venv-bootstrap] the driver check did not run: ${why}`);
        resolve();
      };
      let proc: ChildProcess;
      try {
        proc = this.spawnScript(job, ['--check']);
      } catch (err) {
        goOn(err instanceof Error ? err.message : String(err));
        return;
      }
      let stderrTail = '';
      /* The check's own lines, such as "the version could not be read". */
      proc.stdout?.on('data', (b: Buffer) => console.log(b.toString('utf8').trimEnd()));
      proc.stderr?.on('data', (b: Buffer) => {
        stderrTail = (stderrTail + b.toString('utf8')).slice(-2000);
      });
      proc.on('error', (err) => goOn(err.message));
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
          return;
        }
        const refusal = code === 1 ? driverRefusal(stderrTail) : null;
        if (refusal) reject(new Error(refusal));
        else goOn(`exit code ${code}. ${stderrTail.trim()}`);
      });
    });
  }

  private spawnBootstrap(job: VenvBootstrapJob, python: { cmd: string; args: string[] }): Promise<void> {
    return new Promise((resolve, reject) => {
      let proc: ChildProcess;
      try {
        proc = this.spawnScript(job, [python.cmd, ...python.args]);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      let stderrTail = '';
      const onStdout = (b: Buffer): void => {
        for (const line of b.toString('utf8').split('\n')) {
          /* For the log only (#6340): the error can hold an absolute path, and
             the job is served over the LAN. */
          if (line.includes('[amd-card-check]')) {
            console.warn(`[venv-bootstrap] ${line.trim()}`);
            continue;
          }
          const m = line.match(/\[bootstrap-venv\]\s*(.+)/);
          if (m) this.update(job, { step: m[1].trim() });
        }
      };
      const onStderr = (b: Buffer): void => {
        stderrTail = (stderrTail + b.toString('utf8')).slice(-2000);
      };
      proc.stdout?.on('data', onStdout);
      proc.stderr?.on('data', onStderr);
      proc.on('error', (err) => reject(err));
      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          const refusal = driverRefusal(stderrTail);
          if (refusal) {
            reject(new Error(refusal));
            return;
          }
          reject(
            new Error(
              `bootstrap-venv.mjs exited with code ${code}.` +
                (stderrTail.trim() ? ` ${stderrTail.trim().split('\n').slice(-3).join(' ')}` : ''),
            ),
          );
        }
      });
    });
  }

  private transition(
    job: VenvBootstrapJob,
    status: VenvBootstrapJobStatus,
    extra: Partial<VenvBootstrapJob> = {},
  ): void {
    job.status = status;
    Object.assign(job, extra);
    job.updatedAt = Date.now();
  }

  private update(job: VenvBootstrapJob, patch: Partial<VenvBootstrapJob>): void {
    Object.assign(job, patch);
    job.updatedAt = Date.now();
  }

  /** Reset for tests — drops all jobs. */
  _reset(): void {
    this.jobs.clear();
    this.active = null;
    this.nextId = 1;
    this.untouched.clear();
    this.updates.clear();
    this.finished.clear();
    this.updateFailed = false;
  }
}
