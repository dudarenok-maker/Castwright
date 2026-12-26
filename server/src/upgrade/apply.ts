/* fs-1 — apply a validated, staged release zip in the versioned-dir layout.

   The swap NEVER touches the running release. It extracts into a FRESH
   releases/v<candidate>/ sibling, installs deps, conditionally reinstalls the
   shared venv, then flips the .current-version pointer (the atomic commit) and
   spawns the detached restarter. Failure BEFORE the flip leaves the pointer
   untouched, so the next launch still runs the old release — and the
   half-written candidate dir is removed. The destructive steps are injected so
   the orchestration + rollback are unit-tested with fakes; createApplySteps()
   wires the real fs/child_process implementations. */

import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { dirname, join } from 'node:path';
import yauzl from 'yauzl';
import { refuseUnderVitest } from '../system/refuse-under-vitest.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { REQ_HASH_FILE } from '../diagnostics/venv.js';
import { SidecarHoldRefusedError, getActiveSupervisor } from '../tts/sidecar-supervisor.js';
import { fallBackToCpuOrtAsync, ORT_LOAD_CHECK_ARGS } from '../tts/ort-restore.js';
import { assertPlansUnderstood, assertTorchPinsPresent, loadCandidatePlanner, readTorchPinSpecs, type CandidatePlanner } from './candidate-planner.js';
import {
  classifyVenvState,
  readStamp,
  resolveRequired,
  overlayFileForProfile,
  type VenvStamp,
} from '../../tts-sidecar/scripts/venv-migration.mjs';

export interface ApplyContext {
  installRoot: string;
  releasesDir: string;
  stagedZipPath: string;
  topDir: string; // castwright-vX.Y.Z (zip prefix to strip)
  candidateVersion: string;
  /** The running release's version — a candidate equal to it would target the running release's own dir. */
  runningVersion: string;
  oldPid: number | null;
}

export interface ApplySteps {
  /** Remove a directory tree (used to clear a partial candidate on rollback). */
  rmDir: (dir: string) => Promise<void>;
  exists: (p: string) => boolean;
  /** Extract the zip into releaseDir, stripping the topDir prefix. */
  extract: (zipPath: string, releaseDir: string, topDir: string) => Promise<void>;
  /** npm ci in the release root + server/. */
  npmCi: (releaseDir: string) => Promise<void>;
  /** Load the candidate release's install planner from its extracted tree; throws if it cannot. */
  loadPlanner: (releaseDir: string) => Promise<void>;
  /** Install the engine deps (the profile's requirements overlay) into the shared venv. */
  pipInstall: (releaseDir: string) => Promise<void>;
  /** The shared venv's recorded requirements hash (null if never installed). */
  readReqHash: () => string | null;
  writeReqHash: (hash: string) => void;
  /** The shared venv's stamp (null on a missing/corrupt/old-v1.7.0 stamp). */
  readStamp: () => VenvStamp | null;
  /** What the CANDIDATE release requires, read from its extracted sidecar dir. */
  resolveRequired: (sidecarDir: string) => VenvStamp;
  /** Atomic .current-version pointer flip — the commit point. */
  flipPointer: (installRoot: string, version: string) => Promise<void>;
  /** Spawn the detached restarter (waits for oldPid, then runs launch.mjs). */
  spawnRestarter: (opts: { installRoot: string; releaseDir: string; oldPid: number | null }) => void;
  log?: (msg: string) => void;
}

export type ApplyPhase =
  | 'extract'
  | 'npm-ci'
  | 'load-planner'
  | 'needs-reinstall'
  | 'pip-install'
  | 'flip'
  | 'restart'
  | 'done';

export interface ApplyResult {
  ok: boolean;
  version: string;
  releaseDir: string;
  phase: ApplyPhase;
  error?: string;
  /** Curated twin of `error`, safe for non-loopback (LAN) clients: fs errors are
   *  reduced to a fixed path-free sentence, computed from the original Error
   *  (#4322). `error` stays raw for loopback. */
  errorLan?: string;
  pipRan?: boolean;
}

const NEEDS_REINSTALL_MESSAGE =
  'The installed Python environment is incompatible with this release. ' +
  'A fresh reinstall is required (your books and voices are preserved).';

/* The child-process steps (npm ci, pip, the ORT marker write) fail with plain
   Errors whose message is a full command line or a path (`run()`'s
   `<abs python> -m pip install -r <abs requirements> exited 1`, a spawn ENOENT
   on the absolute interpreter, the ORT marker's venv dir). requestFailureMessageFs
   passes plain Errors through, so for those phases the LAN reason is a fixed
   path-free sentence naming the step; an fs error inside them still gets the
   shared fs curation. */
const STEP_FAILURE_LAN: Partial<Record<ApplyPhase, string>> = {
  'npm-ci': 'The dependency install step (npm) failed. See the server log for details.',
  'pip-install': 'The dependency install step (pip) failed. See the server log for details.',
  // A dynamic-import failure embeds the absolute candidate path / file:// URL.
  'load-planner': "The new version's install recipe could not be loaded. See the server log for details.",
};

/* Fail closed: a phase with no entry above (a step added later) gets this fixed
   sentence rather than its raw message. extract is the one deliberate
   pass-through — its plain Errors are yauzl/zlib parse messages that name no
   host path (an fs error there is still curated by requestFailureMessageFs). */
const UNMAPPED_STEP_LAN = 'The upgrade failed. See the server log for details.';

function curateFailureForLan(err: unknown, phase: ApplyPhase): string {
  // A refused sidecar hold (#5770) is a fixed, path-free sentence that tells the
  // user what to do; pip never ran, so "the pip step failed" would mislead.
  if (err instanceof SidecarHoldRefusedError) return err.message;
  const fallback = phase === 'extract' ? (err as Error).message : (STEP_FAILURE_LAN[phase] ?? UNMAPPED_STEP_LAN);
  return requestFailureMessageFs(err, fallback);
}

/** Fixed and path-free: it is served to /apply callers and recorded in the LAN-visible state. */
export const SAME_VERSION_MESSAGE =
  'This package is the same version as the one already running. Applying it would replace the running release, so it was not applied.';

export async function applyUpgrade(ctx: ApplyContext, steps: ApplySteps): Promise<ApplyResult> {
  const log = steps.log ?? (() => {});
  const releaseDir = join(ctx.releasesDir, `v${ctx.candidateVersion}`);
  // Defence in depth behind /apply's 409: the extract step below clears releaseDir first,
  // and for an equal version that dir IS the running release (plan 171 never removes it).
  if (ctx.candidateVersion === ctx.runningVersion) {
    return {
      ok: false,
      version: ctx.candidateVersion,
      releaseDir,
      phase: 'extract',
      error: SAME_VERSION_MESSAGE,
      errorLan: SAME_VERSION_MESSAGE,
      pipRan: false,
    };
  }
  let phase: ApplyPhase = 'extract';
  let pipRan = false;

  try {
    // A leftover partial candidate dir from a prior aborted apply — clear it so
    // extraction starts clean. (We never clear the RUNNING release.)
    if (steps.exists(releaseDir)) await steps.rmDir(releaseDir);

    log(`[upgrade] extracting v${ctx.candidateVersion} → ${releaseDir}`);
    await steps.extract(ctx.stagedZipPath, releaseDir, ctx.topDir);

    phase = 'npm-ci';
    log('[upgrade] npm ci (root + server)');
    await steps.npmCi(releaseDir);

    // The install recipe (profile, and in later steps the torch/ORT planners) comes from
    // the CANDIDATE release, so its index URLs and constants match its pins. Fail loudly
    // here; never fall back to the running release's recipe.
    phase = 'load-planner';
    log("[upgrade] loading the candidate's install planner");
    await steps.loadPlanner(releaseDir);
    phase = 'npm-ci';

    // Detect-and-reinstall guard (R2): compare the SHARED venv's stamp against
    // the CANDIDATE release's declared requirements (read from the extracted
    // release's sidecar dir — not this running old code). A Python/profile
    // mismatch (e.g. an alpha box's 3.11 venv vs a 3.12 release) classifies as
    // 'needs-reinstall' — we must NOT pip the new deps into the old interpreter.
    // Bail before pip-install/flip so the OLD release stays current (fail-safe).
    const required = steps.resolveRequired(join(releaseDir, 'server', 'tts-sidecar'));
    const { action } = classifyVenvState({
      venvExists: true,
      stamp: steps.readStamp(),
      required,
    });
    if (action === 'needs-reinstall') {
      phase = 'needs-reinstall';
      log('[upgrade] shared venv is incompatible with the candidate release — reinstall required');
      // Drop the extracted candidate; the old release (pointer untouched) stays current.
      try {
        if (steps.exists(releaseDir)) await steps.rmDir(releaseDir);
      } catch {
        /* best-effort cleanup */
      }
      return {
        ok: false,
        version: ctx.candidateVersion,
        releaseDir,
        phase,
        error: NEEDS_REINSTALL_MESSAGE,
        errorLan: NEEDS_REINSTALL_MESSAGE,
        pipRan,
      };
    }

    phase = 'pip-install';
    /* Compare required.reqHash: it is computed now, from the extracted candidate, with
       this box's EFFECTIVE profile (same overlay choice as the venv stamp), so it is
       what the stamp / .req-hash actually record. */
    if (required.reqHash && required.reqHash !== steps.readReqHash()) {
      log('[upgrade] requirements.txt changed — pip install into shared venv');
      await steps.pipInstall(releaseDir);
      steps.writeReqHash(required.reqHash);
      pipRan = true;
    }
  } catch (err) {
    // Pre-flip failure: pointer untouched (old release still current); drop the
    // half-written candidate so the next attempt starts clean.
    try {
      if (steps.exists(releaseDir)) await steps.rmDir(releaseDir);
    } catch {
      /* best-effort cleanup */
    }
    return {
      ok: false,
      version: ctx.candidateVersion,
      releaseDir,
      phase,
      error: (err as Error).message,
      errorLan: curateFailureForLan(err, phase),
      pipRan,
    };
  }

  // COMMIT POINT — flip the pointer, then hand off to the detached restarter.
  phase = 'flip';
  await steps.flipPointer(ctx.installRoot, ctx.candidateVersion);
  phase = 'restart';
  steps.spawnRestarter({ installRoot: ctx.installRoot, releaseDir, oldPid: ctx.oldPid });
  log(`[upgrade] pointer flipped to v${ctx.candidateVersion}; restarter spawned.`);
  return { ok: true, version: ctx.candidateVersion, releaseDir, phase: 'done', pipRan };
}

/* ── Real step implementations ─────────────────────────────────────────── */

function isWin(): boolean {
  return process.platform === 'win32';
}

function streamEntryToFile(zip: yauzl.ZipFile, entry: yauzl.Entry, destFile: string): Promise<void> {
  return new Promise((res, rej) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) return rej(err ?? new Error('read stream failed'));
      // Synchronous throw inside a yauzl callback would escape as an
      // uncaughtException (server exit) instead of rejecting (#4322).
      try {
        mkdirSync(dirname(destFile), { recursive: true });
      } catch (e) {
        // yauzl's RefUnrefFilter holds its own ref on the zip until the entry's
        // read stream is destroyed; zip.close() alone would not release it.
        stream.destroy();
        return rej(e);
      }
      // pipeline destroys BOTH streams on either side's error (pipe() would
      // leave the write fd open when the source fails).
      pipeline(stream, createWriteStream(destFile)).then(() => res(), rej);
    });
  });
}

/** Extract a release zip into releaseDir, stripping the `topDir/` prefix. */
export function extractRelease(zipPath: string, releaseDir: string, topDir: string): Promise<void> {
  return new Promise((resolve2, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('failed to open zip'));
      // autoClose only fires on 'end' / yauzl's own error path, so every other
      // reject must release the fd itself (a held handle blocks renaming any
      // directory containing the zip on Windows).
      const fail = (e: unknown) => {
        zip.close();
        reject(e);
      };
      const prefix = `${topDir}/`;
      zip.on('entry', (entry: yauzl.Entry) => {
        const name = entry.fileName.replace(/\\/g, '/');
        if (!name.startsWith(prefix)) return zip.readEntry();
        const rel = name.slice(prefix.length);
        if (!rel) return zip.readEntry();
        const dest = join(releaseDir, rel);
        if (/\/$/.test(name)) {
          try {
            mkdirSync(dest, { recursive: true });
          } catch (e) {
            return fail(e);
          }
          zip.readEntry();
        } else {
          streamEntryToFile(zip, entry, dest)
            .then(() => zip.readEntry())
            .catch(fail);
        }
      });
      zip.on('end', () => resolve2());
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

/** Only `.cmd`/`.bat` launchers (npm.cmd) need a shell on Windows; Node refuses
 *  to spawn them without one. A real exe (venv python.exe) must NOT get one:
 *  cmd.exe would read the `>`/`<` in `onnxruntime-gpu>=1.26,<1.27` as
 *  redirection (#5771). */
export function needsShell(cmd: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
}

export function run(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit', shell: needsShell(cmd), windowsHide: true });
    child.on('error', rej);
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(' ')} exited ${code}`))));
  });
}

/** Injectable seam for `pipInstall`'s destructive calls, so its body — otherwise
 *  a real `pip`/marker fs write — can be unit-tested with fakes. Defaults to the
 *  real `run`/`applyOrtMarkerDelete`/`applyOrtMarkerWrite` when omitted. */
export interface ApplyStepDeps {
  run?: (py: string, args: string[], cwd: string) => Promise<void>;
  markerDel?: (venvDir: string, plan: unknown) => void;
  markerWrite?: (venvDir: string, plan: unknown) => void;
  /** True when ONNX Runtime loads in the venv. Defaults to ORT_LOAD_CHECK_ARGS through `run`. */
  ortLoads?: () => Promise<boolean>;
  /** Runs `fn` with the TTS sidecar held down. Defaults to `holdForPipDefault`. */
  holdSidecar?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** Default hold for pip: the registered supervisor's hold, as a FENCE when no
 *  sidecar is up (code-43 trip / respawn exhausted, port empty) so a restart
 *  during pip cannot spawn into the half-installed venv; pass-through when no
 *  supervisor is registered. Any other refusal propagates. */
function holdForPipDefault<T>(fn: () => Promise<T>): Promise<T> {
  const supervisor = getActiveSupervisor();
  return supervisor ? supervisor.withSidecarHeld(fn, { fenceIfDown: true }) : fn();
}

/** Wire the real destructive steps. `venvDir` is the shared SIDECAR_VENV_DIR. */
export function createApplySteps(
  opts: { venvDir: string; log?: (m: string) => void },
  deps: ApplyStepDeps = {},
): ApplySteps {
  const runFn =
    deps.run ??
    refuseUnderVitest(run, 'createApplySteps: real spawn refused under vitest (#3712); inject deps.run');
  const npm = isWin() ? 'npm.cmd' : 'npm';
  const reqHashFile = join(opts.venvDir, REQ_HASH_FILE);
  const venvPython = isWin()
    ? join(opts.venvDir, 'Scripts', 'python.exe')
    : join(opts.venvDir, 'bin', 'python');

  // Effective profile for THIS box, memoised so the GPU probe runs once across
  // the resolveRequired + pipInstall steps. Carry-forward (the shared venv's
  // stamped profile) beats detection so an existing install is never force-
  // migrated; an explicit ACCELERATOR override switches it (→ needs-reinstall).
  let planner: CandidatePlanner | undefined;
  let cachedProfile: string | undefined;
  const loaded = (): CandidatePlanner => {
    if (!planner) throw new Error('install planner not loaded');
    return planner;
  };
  const effectiveProfile = (): string => {
    if (cachedProfile === undefined) {
      const resolved: string = loaded().resolveInstallProfile({
        envOverride: process.env.ACCELERATOR ?? null,
        stampProfile: readStamp(opts.venvDir)?.profile ?? null,
        platform: process.platform,
      });
      cachedProfile = resolved;
    }
    return cachedProfile;
  };

  return {
    rmDir: async (dir) => rmSync(dir, { recursive: true, force: true }),
    exists: existsSync,
    extract: extractRelease,
    npmCi: async (releaseDir) => {
      await runFn(npm, ['ci', '--include=dev'], releaseDir);
      await runFn(npm, ['ci', '--include=dev'], join(releaseDir, 'server'));
    },
    loadPlanner: async (releaseDir) => {
      planner = await loadCandidatePlanner(releaseDir);
      cachedProfile = undefined; // a retry with another candidate must not reuse the old memo
      try {
        // This (older) release acts on the candidate's plans, so refuse an action it cannot
        // act on HERE, before any pip call, instead of silently skipping the step in pipInstall.
        const profile = effectiveProfile();
        assertPlansUnderstood(planner, profile, process.platform);
        assertTorchPinsPresent(
          planner,
          profile,
          process.platform,
          join(releaseDir, 'server', 'tts-sidecar', 'requirements', overlayFileForProfile(profile)),
        );
      } catch (err) {
        planner = undefined;
        cachedProfile = undefined;
        throw err;
      }
    },
    // Install the engine deps for the effective profile into the shared venv,
    // reading the CANDIDATE release's requirements overlay (the planners and ORT/torch
    // constants - index URLs, wheel URLs, ORT markers - are the CANDIDATE release's,
    // loaded by loadPlanner after its npm ci; #5809): torch pre-install
    // (amd: ROCm wheels; nvidia: torch and the CUDA libraries from the cu132 index
    // in one call; cpu on linux: the overlay's torch pins from the cpu index —
    // mirroring bootstrap-venv.mjs) → the profile's requirements overlay →
    // onnxruntime swap (nvidia / amd-win). cpu/apple is just the overlay.
    pipInstall: async (releaseDir) => {
      // The running sidecar maps onnxruntime_providers_shared.dll, so on Windows pip
      // dies with WinError 5 on ANY step that rewrites the onnxruntime files: the
      // overlay `-r` install (which lays plain onnxruntime over the GPU build) as
      // much as the swap. Hold the sidecar down for the WHOLE body — never narrow it
      // to the swap loop — like the kokoro/coqui/qwen install bootstraps do (#5770).
      // Pass-through when no supervisor is registered. When one is but no sidecar is up
      // (code-43 trip / respawn exhausted, nothing answering on the port) the hold is
      // a fence: nothing is killed, but no spawn path can start a sidecar into the
      // venv while pip rewrites it, and the give-up state is restored on release. A
      // live sidecar on the port, or any other refusal, fails the upgrade with its own
      // sentence. The hold is released on success and failure.
      return (deps.holdSidecar ?? holdForPipDefault)(async () => {
        const profile = effectiveProfile();
        const { planOrtSwap, planTorchPreinstall } = loaded();
        // Resolved at call time: createApplySteps runs before loadPlanner, so the
        // defaults cannot name a function at construction. Injected seams still win.
        const markerDel = deps.markerDel ?? loaded().applyOrtMarkerDelete;
        const markerWrite = deps.markerWrite ?? loaded().applyOrtMarkerWrite;
        const sidecar = join(releaseDir, 'server', 'tts-sidecar');
        const plan = planOrtSwap(profile, process.platform);
        // Delete FIRST, before the first pip call: a stale marker present when the
        // overlay lands plain onnxruntime would make a later re-check see it as
        // already-swapped. Safe to call unconditionally — it's a no-op off ours.
        markerDel(opts.venvDir, plan);

        const torch = planTorchPreinstall(profile, process.platform);
        if (torch.action === 'install') {
          await runFn(venvPython, ['-m', 'pip', 'install', '--no-cache-dir', ...(torch.wheels as string[])], releaseDir);
        }
        if (torch.action === 'install-index') {
          // PyPI's default torch is the wrong build for some profiles (cpu on
          // linux: CUDA); pre-install the overlay's torch/torchaudio pins from the
          // plan's index so the overlay's `torch==X` is already satisfied (same as
          // bootstrap-venv.mjs).
          // loadPlanner already refused an overlay with no top-level pins (assertTorchPinsPresent).
          const specs = readTorchPinSpecs(join(sidecar, 'requirements', overlayFileForProfile(profile)));
          await runFn(venvPython, ['-m', 'pip', 'install', ...specs, '--index-url', torch.url as string], releaseDir);
        }
        await runFn(
          venvPython,
          ['-m', 'pip', 'install', '-r', join(sidecar, 'requirements', overlayFileForProfile(profile))],
          releaseDir,
        );
        if (plan.action === 'swap') {
          const pip = (args: readonly string[]) => runFn(venvPython, ['-m', 'pip', ...args], releaseDir);
          try {
            for (const step of plan.steps as string[][]) await pip(step);
            // Write LAST, only after every swap step succeeded.
            markerWrite(opts.venvDir, plan);
          } catch (err) {
            markerDel(opts.venvDir, plan);
            opts.log?.(`[upgrade] ORT swap failed: ${err instanceof Error ? err.message : String(err)}`);
            // #6170: the update goes on while ONNX Runtime loads (installing the plain
            // build first if it does not). Only "nothing loads" fails it.
            const ortLoads =
              deps.ortLoads ??
              (() =>
                runFn(venvPython, [...ORT_LOAD_CHECK_ARGS], releaseDir).then(
                  () => true,
                  () => false,
                ));
            if (!(await fallBackToCpuOrtAsync({ runPip: pip, ortLoads, log: opts.log }))) throw err;
          }
        }
      });
    },
    readReqHash: () => {
      try {
        return readFileSync(reqHashFile, 'utf8').trim();
      } catch {
        /* #5773 — a bootstrap-built venv has no .req-hash; its hash lives in the stamp. */
        return readStamp(opts.venvDir)?.reqHash ?? null;
      }
    },
    writeReqHash: (hash) => {
      mkdirSync(dirname(reqHashFile), { recursive: true });
      writeFileSync(reqHashFile, hash, 'utf8');
    },
    // Read the shared venv's stamp + the candidate release's required descriptor
    // via the pure venv-migration core (the same functions bootstrap-venv.mjs
    // uses), so the two install paths can never disagree (S3).
    readStamp: () => readStamp(opts.venvDir),
    resolveRequired: (sidecarDir) => resolveRequired(sidecarDir, effectiveProfile()),
    flipPointer: async (installRoot, version) => {
      const pointer = join(installRoot, '.current-version');
      const tmp = `${pointer}.tmp`;
      writeFileSync(tmp, version, 'utf8');
      // rename is atomic on the same volume, and replaces an existing pointer.
      // On Windows it fails with EPERM/EACCES/EBUSY while the pointer is
      // read-only or held open by another process, so clear the read-only bit
      // and retry for about a second. The pointer is never deleted first.
      const { renameSync, chmodSync } = await import('node:fs');
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tmp, pointer);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (attempt >= 4 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
          try {
            chmodSync(pointer, 0o666);
          } catch {
            /* retry regardless */
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    },
    spawnRestarter: refuseUnderVitest(({ installRoot, releaseDir, oldPid }) => {
      // The restarter ships inside the just-extracted release; it runs the
      // STABLE installRoot/launch.mjs once the old server exits.
      const inRelease = join(releaseDir, 'scripts', 'restart-after-upgrade.mjs');
      const restarterScript = existsSync(inRelease)
        ? inRelease
        : join(installRoot, 'scripts', 'restart-after-upgrade.mjs');
      const child = spawn(process.execPath, [restarterScript], {
        cwd: installRoot,
        env: {
          ...process.env,
          UPGRADE_OLD_PID: oldPid != null ? String(oldPid) : '',
          UPGRADE_INSTALL_ROOT: installRoot,
        },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    }, 'createApplySteps: real spawn refused under vitest (#3712); the restarter is never run in tests'),
    log: opts.log,
  };
}
