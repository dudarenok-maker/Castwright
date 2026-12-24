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

import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  removeRuntimeDir,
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
import { resolvedAcceleratorEnv } from './runtime-rebuild.js';
import { getResolvedAutoStartSidecar } from '../workspace/user-settings.js';

export type VenvBootstrapState = 'present' | 'absent';

export type VenvBootstrapJobStatus = 'detecting' | 'bootstrapping' | 'installed' | 'error';

export type VenvBootstrapMode = 'install' | 'rebuild';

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

export function registerVenvBootstrap(b: VenvBootstrap): void {
  registered = b;
}

export function getRunningVenvBootstrapJob(): VenvBootstrapJob | null {
  return registered?.getRunningJob() ?? null;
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

const MISSING_AFTER_EXIT =
  'bootstrap-venv.mjs exited successfully but the venv is still missing — the install may have been interrupted. Retry.';

/** Canonical degrade instructions for missing Python (decision Z). Phase 1
    requires EXACTLY Python 3.12 — `node server/tts-sidecar/scripts/ensure-python312.mjs`
    auto-installs it (winget on Windows) or prints package-manager guidance. */
const NO_PYTHON_INSTRUCTIONS =
  'No Python 3.12 found (the sidecar requires exactly 3.12). The quickest path is:\n' +
  '  node server/tts-sidecar/scripts/ensure-python312.mjs\n' +
  '  (auto-installs 3.12 via winget on Windows, or prints package-manager guidance)\n' +
  'Or install Python 3.12 from https://www.python.org/downloads/ and bootstrap manually:\n' +
  '  cd server/tts-sidecar\n' +
  '  py -3.12 -m venv .venv   (Windows)  /  python3.12 -m venv .venv   (macOS/Linux)\n' +
  '  .venv/Scripts/python -m pip install -r requirements.txt   (Windows)  /  ' +
  '.venv/bin/python -m pip install -r requirements.txt   (macOS/Linux)';

export class VenvBootstrap {
  private jobs = new Map<string, VenvBootstrapJob>();
  private active: string | null = null;
  private nextId = 1;
  /* Rebuild jobs that have removed nothing yet. The old runtime still reads as
     complete, so recheck() must not call them done. */
  private untouched = new Set<string>();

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

  /** Kick off (or return the in-flight) bootstrap job. Returns synchronously;
      the spawn runs in the background and the caller polls GET /bootstrap/:id. */
  start({ mode = 'install' }: { mode?: VenvBootstrapMode } = {}): VenvBootstrapJob {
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
    const done = mode === 'rebuild' ? this.rebuild(job) : this.run(job);
    void done.catch((err) => {
      this.transition(job, 'error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return job;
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
      this.transition(job, 'error', { error: NO_PYTHON_INSTRUCTIONS });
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

  private async rebuild(job: VenvBootstrapJob): Promise<void> {
    /* Before anything stops: never remove a runtime that cannot be rebuilt. */
    const python = this.findPythonFn();
    if (python === null) {
      this.transition(job, 'error', { error: NO_PYTHON_INSTRUCTIONS });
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

    /* Every other state goes through the hold without reading the state first:
       reading then choosing would race. A refusal rejects before `replace`. */
    await supervisor.withSidecarHeld(replace, { fenceIfDown: true });

    if (supervisor.tripEvent()) {
      /* resetAndRespawn() would clear the trip, which is kept on purpose. */
      await this.finishInstalled(
        job,
        'Done. Venv ready. The voice engine stays held down after repeated crash-loop exits — ' +
          'fix the device assignment and restart the server.',
      );
      return;
    }
    if (supervisor.exhaustedEvent()) {
      try {
        await supervisor.resetAndRespawn();
      } catch (err) {
        console.warn('[venv-bootstrap] the voice engine did not start after the rebuild', err);
      }
    }
    await this.finishInstalled(job, 'Done. Venv ready.');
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
    if (this.untouched.has(id)) return job;
    if (this.detectVenvFn(this.repoRoot) === 'complete' && job.status !== 'installed') {
      await this.finishInstalled(job, 'Done. Venv ready.');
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

  private spawnBootstrap(job: VenvBootstrapJob, python: { cmd: string; args: string[] }): Promise<void> {
    const script = join(
      this.repoRoot,
      'server',
      'tts-sidecar',
      'scripts',
      'bootstrap-venv.mjs',
    );
    return new Promise((resolve, reject) => {
      let proc: ChildProcess;
      try {
        const accel = resolvedAcceleratorEnv();
        proc = this.spawnFn('node', [script, python.cmd, ...python.args], {
          cwd: this.repoRoot,
          windowsHide: true,
          // AMD phase 2 — pass the chosen profile so bootstrap-venv installs the
          // matching overlay; omitted for 'auto' so detection runs.
          env: accel ? { ...process.env, ACCELERATOR: accel } : process.env,
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      let stderrTail = '';
      const onStdout = (b: Buffer): void => {
        for (const line of b.toString('utf8').split('\n')) {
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
  }
}
