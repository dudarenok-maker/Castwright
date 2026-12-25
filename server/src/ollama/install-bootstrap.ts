/* Plan 61 — in-app Ollama install bootstrap.
 *
 * Background:
 *   `feat(frontend,server,sidecar,scripts): in-app multi-model management UX`
 *   adds an "Install Ollama" affordance to the Admin → Model Manager pane so a
 *   fresh deployer who shipped via the plan-49 release zip can go from
 *   Kokoro-only → local-Ollama analyzer without touching a terminal.
 *
 * This module owns the asynchronous job state machine for the install:
 *
 *   idle → detecting → downloading → installing → installed
 *                                      └─ error  ↗
 *
 *   detecting   — probe `ollama -v` on PATH; if found, jump straight to
 *                 `installed`.
 *   downloading — pull the vendor installer for the host platform from
 *                 https://ollama.com/download/<asset>. Tracks bytes seen.
 *   installing  — spawn the installer in non-interactive mode (or guide
 *                 the user to run it). On macOS we unzip the app; on
 *                 Windows it's an .exe that requires a GUI click — we
 *                 surface a "downloaded, please double-click" state in
 *                 that case (see WINDOWS_NOTE).
 *   installed   — re-probe `ollama -v`; on success, terminal state.
 *   error       — surface .error for the UI; the job is removed on the
 *                 next POST /install kick.
 *
 * Linux is not installed from here (#6138): Ollama's own command needs an
 * administrator password, so detect() answers `canInstall: false` and the
 * install route refuses. There detect() counts only an answering server.
 *
 * Dependency-injectable. `httpFn` and `spawnFn` are constructor params so
 * the route's vitest harness can run the full state machine offline. The
 * default exports use real `fetch` + `child_process.spawn`, but those
 * defaults refuse to run under vitest (#3712): a test that forgets to inject
 * `httpFn` / `spawnFn` fails loudly instead of downloading or spawning.
 *
 * IMPORTANT: we never auto-pull a model after install. That's a separate
 * user click. See plan 61's "Out of scope" — auto-pull would silently
 * burn GB of disk on first-run UX. Always explicit.
 */

import { createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import { getResolvedOllamaUrl } from '../config/ollama-resolved.js';

export type InstallJobStatus =
  | 'idle'
  | 'detecting'
  | 'downloading'
  | 'installing'
  | 'installed'
  | 'error';

export interface InstallJob {
  id: string;
  status: InstallJobStatus;
  platform: NodeJS.Platform;
  arch: string;
  bytesReceived: number;
  bytesTotal: number | null;
  /* When platform === 'win32', the installer is a GUI .exe that we
     can't drive headlessly. After download we set
     `manualInstallerPath` so the UI can render "double-click this file
     to finish the install." */
  manualInstallerPath: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  contentLength: number | null;
  body: NodeJS.ReadableStream | null;
}

export type HttpFn = (url: string) => Promise<HttpResponse>;

export type SpawnFn = (
  cmd: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv; windowsHide?: boolean },
) => ChildProcess;

export interface InstallBootstrapOptions {
  /* Override the asset URL builder. Tests stub this to point at a local
     mock so no real download happens. */
  resolveAssetUrl?: (platform: NodeJS.Platform) => string;
  httpFn?: HttpFn;
  spawnFn?: SpawnFn;
  /* Stubbable platform/arch lookup so tests can simulate macOS from a
     Windows CI runner and vice versa. Defaults to process.platform /
     process.arch. */
  getPlatform?: () => NodeJS.Platform;
  getArch?: () => string;
  /* Stubbable Ollama detection. Returns the version string if found ('' when
     found but no version can be read), or null if `ollama -v` is not on PATH. */
  detectOllama?: () => Promise<string | null>;
  /* Asks the configured Ollama server for its version. detect() uses it when
     the local check finds nothing (#433: Ollama in its own container or on
     another machine), and on Linux as the only check (#6138). Returns null when
     there is no valid answer. */
  probeOllama?: () => Promise<string | null>;
  /* Directory the installer downloads to. Defaults to OS temp.
     Tests pass an isolated dir. */
  downloadDir?: string;
}

/** Default vendor URL builder. Mirrors https://ollama.com/download. */
export function defaultResolveAssetUrl(platform: NodeJS.Platform): string {
  /* Vendor naming convention as of 2026-05.
     - macOS: Ollama-darwin.zip (universal arm64+x64 in the same archive).
     - Windows: OllamaSetup.exe (GUI installer; user must click).
  */
  if (platform === 'darwin') return 'https://ollama.com/download/Ollama-darwin.zip';
  if (platform === 'win32') return 'https://ollama.com/download/OllamaSetup.exe';
  throw new Error(`Ollama installer is not available for platform '${platform}'.`);
}

/** The version in `ollama -v` output, or '' when none can be read. While no
    server answers, the client prints only warnings, one of which names its own
    version; a warning line is never the version (#6138). */
function versionFromCliOutput(output: string): string {
  const lines = output.split('\n').map((line) => line.trim());
  const first = lines.find((line) => line !== '' && !line.startsWith('Warning:'));
  return first ?? /client version is (\S+)/.exec(output)?.[1] ?? '';
}

/** Default detector: spawn `ollama -v` and read the version it prints. */
async function defaultDetectOllama(spawnFn: SpawnFn): Promise<string | null> {
  return new Promise((resolve) => {
    let proc: ChildProcess;
    try {
      proc = spawnFn('ollama', ['-v'], { windowsHide: true });
    } catch (err) {
      /* A refuseUnderVitest refusal (#3712) must surface, not read as "not
         installed"; any other sync spawn throw still means not installed. */
      if (err instanceof Error && /refused under vitest/.test(err.message)) throw err;
      resolve(null);
      return;
    }
    let stdout = '';
    proc.stdout?.on('data', (b: Buffer) => {
      stdout += b.toString('utf8');
    });
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => {
      if (code === 0 && stdout.trim().length > 0) {
        resolve(versionFromCliOutput(stdout));
      } else {
        resolve(null);
      }
    });
  });
}

/** Default server probe: GET /api/version on the configured Ollama URL, with a
    2-second limit. Only a 200 with a string `version` counts. */
export async function probeOllamaServer(fetchFn: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetchFn(`${getResolvedOllamaUrl()}/api/version`, {
      signal: AbortSignal.timeout(2000),
    });
    if (res.status !== 200) return null;
    const body = (await res.json()) as { version?: unknown } | null;
    return typeof body?.version === 'string' ? body.version : null;
  } catch {
    return null;
  }
}

/** Default HTTP fetcher — adapts global fetch to our HttpResponse shape. */
async function defaultHttpFn(url: string): Promise<HttpResponse> {
  const res = await fetch(url, { method: 'GET', redirect: 'follow' });
  const cl = res.headers.get('content-length');
  const total = cl ? Number(cl) : null;
  return {
    ok: res.ok,
    status: res.status,
    contentLength: Number.isFinite(total) ? total : null,
    body: res.body ? (Readable.fromWeb(res.body as unknown as ReadableStream) as Readable) : null,
  };
}

/**
 * In-memory job registry. We keep at most one active install job; the
 * registry is keyed by job id so the UI can re-fetch status by id.
 *
 * Singleton pattern matches the existing `runCatalogAudit` cache (one
 * cache key per kind of operation) — install is rare enough that
 * supporting concurrent installs would be a YAGNI win for the user.
 */
export class InstallBootstrap {
  private jobs = new Map<string, InstallJob>();
  private active: string | null = null;
  private nextId = 1;

  private readonly resolveAssetUrl: (platform: NodeJS.Platform) => string;
  private readonly httpFn: HttpFn;
  private readonly spawnFn: SpawnFn;
  private readonly getPlatform: () => NodeJS.Platform;
  private readonly getArch: () => string;
  private readonly detectOllamaFn: () => Promise<string | null>;
  private readonly probeOllamaFn: () => Promise<string | null>;
  private readonly downloadDir: string;

  constructor(opts: InstallBootstrapOptions = {}) {
    this.resolveAssetUrl = opts.resolveAssetUrl ?? defaultResolveAssetUrl;
    this.httpFn =
      opts.httpFn ??
      refuseUnderVitest(defaultHttpFn, 'InstallBootstrap: real download refused under vitest (#3712); inject httpFn');
    this.spawnFn =
      opts.spawnFn ??
      refuseUnderVitest(
        realSpawn as unknown as SpawnFn,
        'InstallBootstrap: real spawn refused under vitest (#3712); inject spawnFn',
      );
    this.getPlatform = opts.getPlatform ?? (() => process.platform);
    this.getArch = opts.getArch ?? (() => process.arch);
    this.detectOllamaFn = opts.detectOllama ?? (() => defaultDetectOllama(this.spawnFn));
    this.probeOllamaFn =
      opts.probeOllama ??
      refuseUnderVitest(
        () => probeOllamaServer(),
        'InstallBootstrap: real server probe refused under vitest (#3712); inject probeOllama',
      );
    this.downloadDir = opts.downloadDir ?? tmpdir();
  }

  /** False on Linux, where the app installs nothing (#6138). */
  canInstall(): boolean {
    return this.getPlatform() !== 'linux';
  }

  /** Detect Ollama without kicking off a job. Used by GET /detect. A local
      `ollama` wins; otherwise a reachable configured server counts as installed.
      On Linux only the server counts: `ollama -v` exits 0 with a warning while
      it is stopped, and the card has to tell the user to start it (#6138). */
  async detect(): Promise<{ installed: boolean; version: string | null; canInstall: boolean }> {
    const local = this.getPlatform() === 'linux' ? null : await this.detectOllamaFn();
    const version = local ?? (await this.probeOllamaFn());
    return { installed: version !== null, version: version || null, canInstall: this.canInstall() };
  }

  /** Get the current job snapshot (or null if no install kicked yet). */
  getJob(id: string): InstallJob | null {
    return this.jobs.get(id) ?? null;
  }

  /** Get the most-recent / active job, or null. */
  getActiveJob(): InstallJob | null {
    return this.active ? this.jobs.get(this.active) ?? null : null;
  }

  /**
   * Kick off (or resume) an install job. Returns the job snapshot
   * synchronously — the actual work runs in the background and the
   * caller polls GET /install/:id for status.
   */
  start(): InstallJob {
    /* If a job is already active (not terminal), return it as-is rather
       than spawning a parallel install. Last writer wins on terminal
       states; the UI is expected to remove a finished job before
       starting a new one. */
    const existing = this.getActiveJob();
    if (existing && existing.status !== 'installed' && existing.status !== 'error') {
      return existing;
    }
    const id = String(this.nextId++);
    const platform = this.getPlatform();
    const arch = this.getArch();
    const job: InstallJob = {
      id,
      status: 'detecting',
      platform,
      arch,
      bytesReceived: 0,
      bytesTotal: null,
      manualInstallerPath: null,
      error: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(id, job);
    this.active = id;
    /* Fire-and-forget the state machine. The catch is the safety net —
       any throw inside `run` lands in the job's error state. */
    void this.run(job).catch((err) => {
      this.transition(job, 'error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return job;
  }

  /** Drive the job through its states. Pure side-effect; mutates the
      job in the registry as it progresses. */
  private async run(job: InstallJob): Promise<void> {
    /* Step 1: detect. If Ollama is already on PATH, short-circuit
       straight to installed without touching the network. This is the
       common case for upgrade-flow users who already have Ollama from
       a prior install. */
    const existing = await this.detectOllamaFn();
    if (existing !== null) {
      this.transition(job, 'installed');
      return;
    }

    /* Step 2: resolve + download. We refuse to spawn before the bytes
       are on disk so a half-download doesn't leave a corrupt
       installer in the temp dir. */
    const url = this.resolveAssetUrl(job.platform);
    this.transition(job, 'downloading');
    const destPath = await this.download(job, url);

    /* Step 3: install. Windows uses a GUI .exe — we surface the path
       and stop, letting the user double-click. macOS uses a zip, which
       we can unpack directly. */
    if (job.platform === 'win32') {
      this.transition(job, 'installing', { manualInstallerPath: destPath });
      /* Mark installed only after the user finishes; the UI re-probes
         via POST /install/:id/recheck. */
      return;
    }

    this.transition(job, 'installing');
    await this.runInstaller(destPath, job.platform);

    /* Step 4: re-probe. The installer succeeded — confirm Ollama is
       now on PATH. */
    const post = await this.detectOllamaFn();
    if (post === null) {
      this.transition(job, 'error', {
        error: 'Installer ran but `ollama -v` still failed. Restart your shell or check the install logs.',
      });
      return;
    }
    this.transition(job, 'installed');
  }

  /** Manually re-probe Ollama (used for the Windows GUI install path
      and any "Refresh" affordance). Promotes the job to installed if
      the probe succeeds, leaves it in installing otherwise. */
  async recheck(id: string): Promise<InstallJob | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const v = await this.detectOllamaFn();
    if (v !== null && (job.status === 'installing' || job.status === 'error')) {
      this.transition(job, 'installed');
    }
    return this.jobs.get(id) ?? null;
  }

  private async download(job: InstallJob, url: string): Promise<string> {
    const res = await this.httpFn(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch installer from ${url} (HTTP ${res.status})`);
    }
    if (!res.body) {
      throw new Error(`Installer response from ${url} had no body.`);
    }
    if (res.contentLength) {
      this.update(job, { bytesTotal: res.contentLength });
    }
    await mkdir(this.downloadDir, { recursive: true });
    const filename = url.split('/').pop() ?? 'ollama-installer.bin';
    const destPath = join(this.downloadDir, filename);
    const out = createWriteStream(destPath);
    let received = 0;
    const stream = res.body;
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => {
        received += chunk.length;
        /* Throttle update writes — every 256 KB is enough for a smooth
           progress bar without thrashing the job-poll layer. */
        if (received - job.bytesReceived >= 256 * 1024) {
          this.update(job, { bytesReceived: received });
        }
      });
      stream.on('end', () => {
        this.update(job, { bytesReceived: received });
        out.end(resolve);
      });
      stream.on('error', reject);
      stream.pipe(out);
    });
    /* Sanity check: a < 1 KB "download" is almost certainly an error
       page, not the real binary. */
    const s = await stat(destPath);
    if (s.size < 1024) {
      throw new Error(
        `Downloaded installer from ${url} is only ${s.size} bytes — likely an error page, not the real binary.`,
      );
    }
    return destPath;
  }

  private async runInstaller(path: string, platform: NodeJS.Platform): Promise<void> {
    if (platform === 'darwin') {
      /* macOS: the zip drops Ollama.app — we extract via `unzip` (BSD
         system tool) into /Applications/. We don't auto-launch the
         app — the user kicks it manually after the install completes,
         keeping the GUI-app contract honest. */
      await this.spawnAndWait('unzip', ['-o', path, '-d', '/Applications/']);
      return;
    }
    throw new Error(`runInstaller does not support platform '${platform}'.`);
  }

  private spawnAndWait(cmd: string, args: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = this.spawnFn(cmd, args, { windowsHide: true });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${cmd} exited with code ${code}`));
      });
    });
  }

  /** Atomically transition + update job state. Mutates in place +
      bumps updatedAt so the UI can sense progress. */
  private transition(
    job: InstallJob,
    status: InstallJobStatus,
    extra: Partial<InstallJob> = {},
  ): void {
    job.status = status;
    Object.assign(job, extra);
    job.updatedAt = Date.now();
  }

  private update(job: InstallJob, patch: Partial<InstallJob>): void {
    Object.assign(job, patch);
    job.updatedAt = Date.now();
  }

  /** Reset for tests — drops all jobs. */
  _reset(): void {
    this.jobs.clear();
    this.active = null;
    this.nextId = 1;
  }
}

/** Module-level singleton. The route layer imports this; tests
    construct their own InstallBootstrap with stubs. */
export const installBootstrap = new InstallBootstrap();
