/* Boot-time auto-install of the Coqui text-splitting packages (spacy, SudachiPy,
 * sudachidict-core) on a pre-1.15 Coqui install that lacks them (#4961).
 *
 * Without them the sidecar falls back to `enable_text_splitting=False`
 * (server/tts-sidecar/main.py `_infer_from_latents`), which risks truncated audio
 * or the upstream 400-token assert on long lines — worst for Japanese. A working
 * Coqui shows only "Re-check" in Models, so there is no in-app way to add them.
 *
 * Owner decision (2026-11-28, option C): install them HERE, at server start,
 * BEFORE the sidecar is spawned. The sidecar is not running, so no DLL is mapped
 * and nothing needs the hold the Repair/install flow takes (coqui-install-
 * bootstrap.ts) — no restart, no live pip into a running process. Boot is delayed
 * by one install (about a minute) once; afterwards the boot probe is a presence
 * check (`find_spec`, a fraction of a second), not a full `import spacy` (~14 s).
 *
 * Reuses the Repair/install flow's installer: `install-coqui.mjs --extras-only`
 * runs the SAME third pip step the full installer runs (one source in that
 * script). Detection is `text_split_deps.py`, run with the venv python: a
 * presence check at boot, a real import once after the install (#4961 S2). A
 * failed post-install check leaves a marker file in the venv; while it exists the
 * boot gate is the real import probe too, so a present-but-broken install is
 * retried on the next start (#4961 N2).
 *
 * Never runs when the server will not spawn the sidecar (autoStartSidecar off:
 * nothing retries until the preference is on and the server restarts) or when
 * something already listens on the sidecar port (an adopted sidecar holds the
 * venv's DLLs; the next server start with no sidecar up retries). The listening
 * check sees only the ONE configured port, so a sidecar another worktree runs on
 * its own port against a shared (junctioned) venv is invisible to it — stop those
 * first. A failure is logged, the sidecar is started anyway (Coqui keeps working
 * exactly as today) and a notice is surfaced via GET /api/sidecar/health
 * (`coquiExtras`).
 */

import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import { COQUI_EXTRAS_MARKER, resolveSidecarVenvDir } from '../diagnostics/venv.js';
import { coquiPackageInstalled } from './coqui-install-detect.js';
import { runChild } from './install-bootstrap-shared.js';
import { probeListening } from './spawn-sidecar.js';
import { resolveSidecarPort } from './sidecar-owner.js';

export type CoquiExtrasNoticeStatus = 'installing' | 'installed' | 'failed';

export interface CoquiExtrasNotice {
  status: CoquiExtrasNoticeStatus;
  message: string;
}

let notice: CoquiExtrasNotice | null = null;

/** Current notice for GET /api/sidecar/health, or null when nothing ran. */
export function getCoquiExtrasNotice(): CoquiExtrasNotice | null {
  return notice;
}
export function _resetCoquiExtrasNotice(): void {
  notice = null;
}

type SpawnFn = (
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; windowsHide?: boolean },
) => ChildProcess;

/** Upper bound on the probe: importing spacy cold can take several seconds. */
export const PROBE_IDLE_TIMEOUT_MS = 60_000;
/** Silence budget for the install (pip prints continuously while it works). */
export const INSTALL_IDLE_TIMEOUT_MS = 10 * 60_000;

/** A probe verdict plus the reason (the missing modules and the error), for the log. */
export interface ProbeResult {
  ok: boolean;
  detail?: string;
}

export interface CoquiExtrasDeps {
  repoRoot: string;
  /** The server will spawn the sidecar itself (autoStartSidecar resolved on). */
  autoStart: boolean;
  /** True when the `TTS` package is in the venv (Coqui installed at all). */
  coquiInstalledFn?: () => boolean;
  /** True when something already listens on the sidecar port. */
  sidecarListeningFn?: () => Promise<boolean>;
  /** Probe in the venv: resolves true iff nothing is missing. Default is a cheap
      presence check (it gates every boot); `verifyImport` asks for a real import,
      which the post-install re-check uses (#4961 S2). */
  probeFn?: (verifyImport?: boolean) => Promise<boolean | ProbeResult>;
  /** Marker left by a failed post-install check (#4961 N2). While it exists the
      boot gate is the real `--import` probe instead of the cheap one, so a
      broken-but-present install is retried. Default: inside the sidecar venv. */
  markerFile?: string;
  /** Runs `install-coqui.mjs --extras-only` (plus `--force-reinstall` when
      `forceReinstall`: the retry after a failed post-install check, #4961 N2. That
      script flag never reaches pip: the installer reinstalls only the three
      text-split packages in place, `--ignore-installed --no-deps`, #4961 N5);
      rejects on failure. */
  installFn?: (opts: { forceReinstall: boolean }) => Promise<void>;
  /** True once the server's shutdown has begun. The shutdown reaper kills a running
      install, which would otherwise read as an "install failed" (log line, failed
      notice); a kill by shutdown is neither, so it is reported quietly (#4961 N6). */
  isShuttingDown?: () => boolean;
  /** Spawn used by the DEFAULT probe/install only — injectable so a test can pin
      the command lines (`--extras-only`, the probe argv) without a real venv. */
  spawnFn?: SpawnFn;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

function venvPython(repoRoot: string): string {
  const venvDir = resolveSidecarVenvDir(repoRoot);
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');
}

const defaultSpawn: SpawnFn = refuseUnderVitest(
  realSpawn as unknown as SpawnFn,
  'coqui-extras-autoinstall: real spawn refused under vitest (#3712); inject probeFn/installFn',
);

function defaultProbe(repoRoot: string, spawnFn: SpawnFn, verifyImport = false): Promise<ProbeResult> {
  const script = join(repoRoot, 'server', 'tts-sidecar', 'text_split_deps.py');
  const names: string[] = [];
  return runChild(
    spawnFn,
    repoRoot,
    venvPython(repoRoot),
    verifyImport ? [script, '--import'] : [script],
    {
      onStdoutLine: (line) => {
        if (line.trim()) names.push(line.trim());
      },
      failure: (code, detail) => `text_split_deps.py exited with code ${code}.${detail ? ` ${detail}` : ''}`,
    },
    { engineLabel: 'text_split_deps', childIdleTimeoutMs: PROBE_IDLE_TIMEOUT_MS },
  ).then(
    () => ({ ok: true }),
    (err: unknown) => ({
      ok: false,
      detail: `${names.length ? `missing or unimportable: ${names.join(', ')}. ` : ''}${err instanceof Error ? err.message : String(err)}`,
    }),
  );
}

function defaultMarkerFile(repoRoot: string): string {
  return join(resolveSidecarVenvDir(repoRoot), COQUI_EXTRAS_MARKER);
}

function normaliseProbe(r: boolean | ProbeResult): ProbeResult {
  return typeof r === 'boolean' ? { ok: r } : r;
}

function defaultInstall(repoRoot: string, spawnFn: SpawnFn, forceReinstall: boolean): Promise<void> {
  const script = join(repoRoot, 'server', 'tts-sidecar', 'scripts', 'install-coqui.mjs');
  return runChild(
    spawnFn,
    repoRoot,
    'node',
    forceReinstall ? [script, '--extras-only', '--force-reinstall'] : [script, '--extras-only'],
    { failure: (code, detail) => `install-coqui.mjs --extras-only exited with code ${code}.${detail ? ` ${detail}` : ''}` },
    { engineLabel: 'install-coqui --extras-only', childIdleTimeoutMs: INSTALL_IDLE_TIMEOUT_MS },
  );
}

/**
 * Install the Coqui text-splitting packages if Coqui is installed, they are
 * missing, and it is safe to (no sidecar running, server owns the sidecar).
 * Resolves once decided/finished; NEVER rejects — the caller starts the sidecar
 * right after regardless. Returns what happened, for tests and the boot log.
 */
export async function ensureCoquiTextSplitPackages(
  deps: CoquiExtrasDeps,
): Promise<
  'skipped-no-autostart' | 'skipped-no-coqui' | 'skipped-sidecar-running' | 'skipped-shutdown' | 'present' | 'installed' | 'failed'
> {
  const log = deps.log ?? ((m) => console.log(m));
  const warn = deps.warn ?? ((m) => console.warn(m));
  try {
    if (!deps.autoStart) return 'skipped-no-autostart';
    if (!(deps.coquiInstalledFn ?? (() => coquiPackageInstalled(deps.repoRoot)))()) {
      return 'skipped-no-coqui';
    }
    const listening =
      deps.sidecarListeningFn ?? (() => probeListening('127.0.0.1', resolveSidecarPort()));
    if (await listening()) {
      log('[coqui-extras] a sidecar is already listening; not touching its venv (the next start with no sidecar up retries).');
      return 'skipped-sidecar-running';
    }
    const probe = async (verifyImport?: boolean): Promise<ProbeResult> =>
      normaliseProbe(
        await (deps.probeFn ?? ((v) => defaultProbe(deps.repoRoot, deps.spawnFn ?? defaultSpawn, v)))(verifyImport),
      );
    const markerFile = deps.markerFile ?? defaultMarkerFile(deps.repoRoot);
    /* A previous boot's post-install check failed (#4961 N2): the packages may be
       on disk yet broken, which the cheap presence gate cannot see. Use the real
       import probe until one succeeds, so the retry the notice promises happens. */
    const checkFailedBefore = existsSync(markerFile);
    const clearMarker = (): void => {
      try {
        rmSync(markerFile, { force: true });
      } catch {
        /* best-effort: a stale marker only costs one real-import probe at boot */
      }
    };
    if ((await probe(checkFailedBefore || undefined)).ok) {
      if (checkFailedBefore) {
        log('[coqui-extras] the packages now import cleanly; clearing the earlier failed-check marker.');
        clearMarker();
      }
      return 'present';
    }

    log('[coqui-extras] Coqui is installed but its text-splitting packages (spacy, SudachiPy) are missing; installing before the sidecar starts.');
    notice = {
      status: 'installing',
      message:
        'Adding the Coqui text-splitting packages (spacy, SudachiPy) before the voice engine starts. This takes about a minute, once.',
    };
    try {
      /* pip says "already satisfied" for a package that is present but broken, so a
         retry after a failed check must reinstall in place or it repairs nothing. */
      const forceReinstall = checkFailedBefore;
      await (deps.installFn ?? ((o) => defaultInstall(deps.repoRoot, deps.spawnFn ?? defaultSpawn, o.forceReinstall)))({
        forceReinstall,
      });
    } catch (err) {
      if (deps.isShuttingDown?.()) return 'skipped-shutdown';
      const reason = err instanceof Error ? err.message : String(err);
      warn(`[coqui-extras] install failed: ${reason}`);
      notice = {
        status: 'failed',
        message:
          'Could not add the Coqui text-splitting packages (spacy, SudachiPy). Coqui still works; very long lines may be cut short. It retries on the next server start — see the server log for details.',
      };
      return 'failed';
    }
    /* pip exits 0 for a package that is present but unimportable ("Requirement
       already satisfied"), and a probe that times out reads as false too — so
       "installed" is only claimed once a real import succeeds (#4961 S2). */
    const verified: ProbeResult = await probe(true).catch((err: unknown) => ({
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    }));
    if (!verified.ok) {
      warn(
        `[coqui-extras] install finished but the text-splitting packages still cannot be imported: ${verified.detail || 'no detail from the probe'}`,
      );
      try {
        writeFileSync(markerFile, JSON.stringify({ at: new Date().toISOString(), detail: verified.detail ?? null }));
      } catch {
        /* best-effort: without the marker the next boot's cheap gate decides */
      }
      notice = {
        status: 'failed',
        message:
          'The Coqui text-splitting packages (spacy, SudachiPy) did not install cleanly. Coqui still works; very long lines may be cut short. It retries on the next server start — see the server log for details.',
      };
      return 'failed';
    }
    clearMarker();
    log('[coqui-extras] text-splitting packages installed.');
    notice = {
      status: 'installed',
      message: 'Coqui text-splitting packages (spacy, SudachiPy) installed.',
    };
    return 'installed';
  } catch (err) {
    /* A probe/detect surprise must never keep the sidecar from starting. */
    warn(`[coqui-extras] skipped: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}
