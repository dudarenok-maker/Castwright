/* Local development backend for Castwright.
   Implements the upload + analysis + voice-match slice of the OpenAPI spec.
   Frontend (Vite, :5173) proxies /api/* to this server (:8080) — see vite.config.ts. */

/* #4443 — refuse a Node release with the Windows loopback-connect crash before anything else loads. */
import './node-runtime-guard-boot.js';

/* MUST be the first import after the node-runtime guard boot above: it runs `process.loadEnvFile('.env')` as a
   top-level side effect, populating `process.env` before any downstream
   module in the graph evaluates. Without this, ESM hoisting means imports
   like `./workspace/paths.js` capture an empty `process.env.WORKSPACE_DIR`
   even though `.env` sets it — yielding the silent "stale workspace root"
   bug that recreates `audiobook-workspace/` inside the repo. */
import './load-env.js';

/* Patch console.* to prefix every line with a YYYY-MM-DD HH:mm:ss.SSS
   stamp. Runtime logging (route handlers, app.listen callback, …) all
   fires after this call, so every line in logs/server.log is stamped. */
import { installTimestamps } from './logger.js';
import { resolveRunDir, resolveLanCertPaths, resolveLogDir } from './app-dirs.js';
import { releasesDirToPrune } from './upgrade/paths.js';
installTimestamps();

/* Install crash handlers ASAP — right after console is timestamp-patched — so a
   startup OR runtime crash is captured in logs/server.err.log instead of the
   server vanishing silently (it died twice on 2026-05-30 with no trace). Also
   makes a stray unhandled rejection survivable so a transient async error can't
   take down an unattended generation run. See crash-logging.ts. */
import {
  enableFatalErrorReports,
  installCrashHandlers,
  installExitLogging,
  installShutdownSignals,
  listenWithAutoRebind,
} from './crash-logging.js';
import { describeCertlessHttpBind, selectBindHost } from './bind-host.js';
installCrashHandlers();
installExitLogging();

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from './app.js';
import { createLanHttpsServer } from './proxy-protocol.js';
import { createAppHttpServer } from './app-http-server.js';
import { lanExposureWarning } from './lan-safety.js';
import { ensureLanAuthToken } from './lan-auth.js';
import { setLanRuntime } from './lan-runtime.js';
import { enumerateLanUrls, isLanHttpsEnabled } from './routes/export-lan.js';
import { allowSleep } from './system/prevent-sleep.js';
import { runCatalogAudit } from './tts/coqui-catalog-audit.js';
import { auditEngineCatalog } from './tts/voice-mapping.js';
import {
  WORKSPACE_ROOT,
  WORKSPACE_OVERRIDE_COLLISION,
  BOOKS_ROOT,
  ensureWorkspace,
} from './workspace/paths.js';
import { migrateLegacyChangeLogs } from './workspace/changelog-migrate.js';
import { runAutolinkAtBoot } from './workspace/clone-copy-autolink.js';
import { runUpgradeCoordinator } from './workspace/upgrade-coordinator.js';
import { getAppVersion } from './app-version.js';
import { atMostEvery, ensureCoverFonts } from './cover/font-install.js';
import { setFontsPendingHandler } from './cover/fonts.js';
import { fsckAllBooks } from './workspace/fsck-orphan-audio.js';
import { replayAllRestructureEditsJournals } from './workspace/restructure-edits-journal.js';
import { sweepStaleStaging } from './workspace/portable-staging.js';
import { sweepOrphanVariantFiles, sweepStaleDesignStaging } from './routes/qwen-voice.js';
import { repairDuplicateBookIds } from './workspace/duplicate-bookid-sweep.js';
import { pickUpAnalysisCache } from './workspace/analysis-cache-pickup.js';
import { loadRepairedBookGate } from './workspace/repaired-book-gate.js';
import { resetOrphanedQueueEntries } from './workspace/queue-boot.js';
import { initDeviceTotalVram, getDeviceTotalVramMb } from './gpu/device-total.js';
import { rotateStatsIfDeviceChanged } from './gpu/telemetry-fingerprint.js';
import { initVramStats } from './analyzer/model-vram-stats.js';
import { startBackupScheduler, stopBackupScheduler } from './workspace/auto-backup.js';
import { startRenderLease } from './gpu/render-lease.js';
import {
  readUserSettings,
  writeUpgradeMeta,
  USER_SETTINGS_PATH,
  getResolvedSidecarUrl,
  getResolvedAutoStartSidecar,
  getResolvedTtsModelKey,
  setLastKnownQwenInstallState,
  setLastKnownCoquiInstallState,
} from './workspace/user-settings.js';
import {
  createSidecarSupervisor,
  registerActiveSupervisor,
  type SidecarSupervisor,
  PARKED_RUNTIME_MISSING,
} from './tts/sidecar-supervisor.js';
import { runtimeState } from './diagnostics/venv.js';
import {
  mayNeedRuntimeUpdate,
  needsRuntimeUpdate,
  needsPythonRebuild,
} from './tts/runtime-rebuild.js';
import { bootParkWithoutRuntime, bootParkForPythonRebuild } from './tts/runtime-park.js';
import { venvCorePackageInstalled } from './tts/venv-core-package.js';
import { getVenvBootstrap } from './routes/venv-bootstrap.js';
import {
  getRunningVenvBootstrapJob,
  PARKED_RUNTIME_UPDATING,
  withBootInRuntime,
  type VenvBootstrap,
} from './tts/venv-bootstrap.js';
import { enforceSingleSidecarOwner, releaseSidecarOwnership } from './tts/sidecar-owner.js';
import { killLiveInstallChildren } from './tts/install-bootstrap-shared.js';
import { ensureCoquiTextSplitPackages } from './tts/coqui-extras-autoinstall.js';
import { ensureWhisperGpuLibraryAfterBoot } from './tts/whisper-gpu-notice.js';
import { runAutoRevert } from './gpu/auto-revert.js';
import { detectQwenInstallStateOnDisk } from './tts/qwen-install-detect.js';
import { detectCoquiInstallStateOnDisk } from './tts/coqui-install-detect.js';
import {
  shouldSpawnMdnsResponder,
  spawnMdnsResponder,
  type MdnsResponderHandle,
} from './mdns-owner.js';
import {
  shouldSpawnPortForwarder,
  startPortForwarder,
  type PortForwarderHandle,
} from './lan-port-forwarder.js';
import { resolveSidecarVenvDir } from './diagnostics/venv.js';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import { ensureOrtMarker } from '../tts-sidecar/scripts/install-ort.mjs';
// @ts-expect-error — standalone script ships no .d.ts.
import { removeStaleQwenDist } from '../tts-sidecar/scripts/qwen-dist-cleanup.mjs';
// @ts-expect-error — shared helper ships no .d.ts; see its own header (#2291).
import { isDirectlyInvoked } from '../../scripts/lib/is-main-module.mjs';
import {
  pruneDeadServerOwners,
  releaseServerOwner,
  writeServerOwner,
} from '../../scripts/lib/server-owner.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 8080);
const LAN_HTTPS_PORT = Number(process.env.LAN_HTTPS_PORT ?? 8443);

/* Sidecar supervisor (srv-15): owns the sidecar child handle and respawns it
   on unexpected exit (crash / OOM-kill / poison self-exit). Module-scoped so
   the SIGINT/SIGTERM handlers below can stop it (which reaps the child without
   triggering a respawn). Null until the boot block constructs it. */
let sidecarSupervisor: SidecarSupervisor | null = null;
/* ops (castwright-local-hostnames) — mirrors sidecarSupervisor above: only
   ever set for start:lan (see shouldSpawnMdnsResponder), reaped in
   shutdown() alongside the sidecar. */
let mdnsResponderHandle: MdnsResponderHandle | null = null;
/* castwright-local-port-cert — mirrors mdnsResponderHandle above: only ever
   set for start:lan (see shouldSpawnPortForwarder), closed in shutdown()
   alongside the sidecar and the mDNS responder. */
let portForwarderHandle: PortForwarderHandle | null = null;
/* #3264 — the port our owner marker names, for shutdown() to release. Null until
   the server is listening. */
let ownerMarkerPort: number | null = null;

/* repoRoot/runDir are pure path resolution (no I/O) off __dirname, so they're
   safe to compute unconditionally at module scope — shutdown() (below) needs
   runDir regardless of whether this process ever reaches the boot sequence. */
const repoRoot = resolve(__dirname, '..', '..');
/* .run/ honours APP_RUN_DIR so a versioned-dir install (fs-1) shares one cert
   store across releases instead of regenerating per release. */
const runDir = resolveRunDir(repoRoot);

/* #1366 — the actual startup orchestration (workspace I/O, sidecar spawn,
   real port bind) lives in this function instead of running unconditionally
   at module scope, so `index.test.ts` can import this module for its
   `runShutdownSequence` export without booting a real server. See the
   isMainModule guard at the bottom of the file (mirrors the same pattern
   already used in scripts/bump-version.mjs). */
/** #3174 (G4) — the boot-time `readUserSettings()` warm-up is detached
    (`void bootWarmUserSettings()`). Since #3175, `readUserSettings()` never
    rejects for a MALFORMED file: it recovers from the newest parseable
    `.bak.N`, or falls back to in-memory defaults with the corruption flag
    set (a missing file was always fine — it reads as defaults), and since
    #3625 a locked/unreadable file (an antivirus or OneDrive hold at boot)
    doesn't reject either: it serves uncached defaults, logs its own warning
    and refuses writes until a read succeeds. What can still reject is the
    legacy-settings migration's `copyFile` failing; nothing on that path
    catches it.
    Before this wrapper existed such a throw escaped as a process-level
    unhandledRejection. This only makes the failure loud and contained.
    Extracted into its own exported function (mirroring `runShutdownSequence`
    above) so the containment is unit-testable without running the real
    boot sequence, since `main()` itself only runs when this module is the
    directly invoked entry point (see the `isDirectlyInvoked` guard at the
    bottom of this file). */
export async function bootWarmUserSettings(): Promise<void> {
  try {
    await readUserSettings();
  } catch (err) {
    console.error(
      '[server] user-settings.json could not be read at boot (a malformed file recovers from its .bak.N backups, and a locked/unreadable one serves defaults on its own, so this is a failed legacy-settings migration)',
      err,
    );
  }
}

/** #3264 — publish our owner marker for the port actually bound (post
    auto-rebind), reaping dead servers' markers first. A failure is logged and
    swallowed: the marker must never stop the server from serving. */
export function publishServerOwnerMarker(marker: {
  runDir: string;
  port: number;
  https: boolean;
}): void {
  try {
    pruneDeadServerOwners(marker.runDir);
    writeServerOwner(marker);
  } catch (err) {
    console.warn(
      `[server] could not write the owner marker for port ${marker.port}: ${(err as Error).message}`,
    );
  }
}

/** #3174 (G4) — same containment shape as {@link bootWarmUserSettings}, for
    the detached `void sidecarSupervisor.start()` call: `start()` →
    `spawnOnce()` → `buildOpts()` → `readUserSettings()` can reject the same
    way, and nothing on that direct path catches it (contrast
    `scheduleRespawnAttempt`'s own IIFE inside sidecar-supervisor.ts, which
    already wraps its `spawnOnce()` call). Uncaught, the supervisor never
    starts and TTS stays permanently unavailable. Before this wrapper that
    failure was still fully logged -- the generic FATAL unhandledRejection
    line carries the whole error -- but nothing named the sidecar
    supervisor as the source, and no automatic retry engages because
    `start()` itself never completed. */
export async function bootStartSidecarSupervisor(
  supervisor: Pick<SidecarSupervisor, 'start'>,
): Promise<void> {
  try {
    await supervisor.start();
  } catch (err) {
    console.error('[sidecar] supervisor failed to start', err);
  }
}

export { bootParkWithoutRuntime, bootParkForPythonRebuild };

/** #4961 — run the Coqui text-splitting auto-install, THEN start the sidecar
    supervisor. `ensure` is contained here too (it never rejects by contract), so
    nothing it does can keep the sidecar from starting: a failed install still
    starts Coqui exactly as before. Once shutdown has begun (the reaper kills the
    install, so `ensure` returns), the supervisor is NOT started: `stop()` has
    already run, and `start()` would clear its stopped flag and spawn a sidecar
    that nothing is left to stop (#4961 N6).
    #6319 — Whisper's graphics card library follows, however this ends, and then
    every later runtime job; the start never waits for it. */
export async function bootStartSidecarAfterCoquiExtras(
  supervisor: Pick<SidecarSupervisor, 'start'> &
    Partial<Pick<SidecarSupervisor, 'parked' | 'unparkAndStart'>>,
  ensure: BootExtras,
  isShuttingDown: () => boolean = () => false,
): Promise<void> {
  await ensureWhisperGpuLibraryAfterBoot(
    () => startSidecarAfterExtras(supervisor, ensure, isShuttingDown),
    isShuttingDown,
  );
}

async function startSidecarAfterExtras(
  supervisor: Parameters<typeof bootStartSidecarAfterCoquiExtras>[0],
  ensure: BootExtras,
  isShuttingDown: () => boolean,
): Promise<void> {
  /* #433 — called before anything is awaited, so its park is in place by the
     time this function first yields. */
  const update = ensure.runtimeUpdate ? await ensure.runtimeUpdate() : 'none';
  /* Another runtime job has the engine; its own end starts it. */
  if (update === 'left-to-job') return;
  /* An update that lost the core package leaves nothing to install into or start. */
  if (update === 'broken' && supervisor.parked?.() != null) return;
  const updated = update === 'updated' || update === 'usable';
  if (isShuttingDown()) return;
  try {
    /* #433 — a parked engine has no runtime for the check to install into,
       except the one boot has just updated. */
    if (updated || supervisor.parked?.() == null) await withBootInRuntime(ensure);
  } catch (err) {
    console.warn('[coqui-extras] auto-install check failed; starting the sidecar anyway', err);
  }
  if (isShuttingDown()) return;
  if (updated && supervisor.parked?.() != null) {
    try {
      await supervisor.unparkAndStart?.();
    } catch (err) {
      console.error('[sidecar] supervisor failed to start after the runtime update', err);
    }
    return;
  }
  await bootStartSidecarSupervisor(supervisor);
}

export type RuntimeUpdateOutcome = 'none' | 'updated' | 'usable' | 'broken' | 'left-to-job';

export type BootExtras = (() => Promise<unknown>) & {
  runtimeUpdate?: () => Promise<RuntimeUpdateOutcome>;
};

/** #433 — the boot work that precedes the first start: the runtime update, then
    the Coqui extras. */
export function afterRuntimeUpdate(
  runtimeUpdate: () => Promise<RuntimeUpdateOutcome>,
  ensure: () => Promise<unknown>,
): BootExtras {
  return Object.assign(() => ensure(), { runtimeUpdate });
}

/** #433 — after a container image update, bring the runtime up to its new
    requirements with the engine parked. `usable`: the update failed, or the card
    turned out to want a rebuild instead, and the old runtime can still start;
    `broken`: it cannot, and the engine stays parked. `left-to-job`: a runtime
    job asked for during the card check took over, so boot does nothing more.
    Never rejects. */
export async function bootUpdateRuntime(
  supervisor: Pick<SidecarSupervisor, 'park' | 'parked'>,
  bootstrap: Pick<VenvBootstrap, 'start' | 'waitFor'>,
  repoRoot: string,
  log: (message: string) => void = console.log,
): Promise<RuntimeUpdateOutcome> {
  try {
    /* Parked already: the runtime is missing or needs a rebuild. */
    if (supervisor.parked() != null || !mayNeedRuntimeUpdate(repoRoot)) return 'none';
    /* As at boot without a runtime: with auto-start off nothing is parked. */
    const parkedHere = getResolvedAutoStartSidecar();
    if (parkedHere) supervisor.park(PARKED_RUNTIME_UPDATING);
    /* Parked first: the card probe takes a while. A Rebuild or install asked for
       meanwhile may be replacing the runtime, or have started the engine. */
    const takenOver = () =>
      getRunningVenvBootstrapJob() !== null ||
      (parkedHere && supervisor.parked() !== PARKED_RUNTIME_UPDATING);
    const needed = await needsRuntimeUpdate(repoRoot).catch((err: unknown) => {
      if (takenOver()) return false;
      throw err;
    });
    if (takenOver()) {
      log('[sidecar] another job has the voice engine; a pending runtime update waits for the next start.');
      return 'left-to-job';
    }
    if (!needed) return supervisor.parked() != null ? 'usable' : 'none';
    log('[sidecar] the voice engine runtime has other requirements; updating it.');
    const job = await bootstrap.waitFor(bootstrap.start({ mode: 'update' }).id);
    if (job.status === 'installed') {
      /* #1228 — the update pip just ran, later in this start than main()'s own call. */
      removeStaleQwenDist(resolveSidecarVenvDir(repoRoot), log);
      return 'updated';
    }
    console.warn(`[sidecar] the voice engine runtime update failed: ${job.error}`);
  } catch (err) {
    console.warn('[sidecar] the voice engine runtime update failed', err);
  }
  if (venvCorePackageInstalled(repoRoot)) return 'usable';
  /* Nothing is updating any more, and restart and installs repeat the reason. */
  if (supervisor.parked() != null) supervisor.park(PARKED_RUNTIME_MISSING);
  return 'broken';
}

/** #3713 — startup repair of duplicate bookIds. repairDuplicateBookIds() already
    never throws; this wrapper is the belt-and-braces containment (same shape as
    {@link bootWarmUserSettings}) so a surprise rejection can never abort boot. */
export async function bootRepairDuplicateBookIds(
  repair: () => Promise<readonly unknown[]> = repairDuplicateBookIds,
): Promise<void> {
  try {
    /* Pass 3: the gate on ids repaired by an EARLIER boot (no expiry: it lasts until the book is deleted) is re-read first. */
    await loadRepairedBookGate();
    const repaired = await repair();
    if (repaired.length > 0) {
      console.log(
        `[duplicate-bookid] gave ${repaired.length} book(s) a fresh id on startup (see the lines above).`,
      );
    }
  } catch (err) {
    console.warn('[duplicate-bookid] startup repair failed', err);
  }
}

/** #2347 — log the worktree-only warning that a folder saved in Settings is
    displacing WORKSPACE_DIR. Extracted from main() so a test can pin the
    wiring (main() itself binds a port and cannot run under vitest). */
export function bootWarnWorkspaceOverride(
  collision: string | null = WORKSPACE_OVERRIDE_COLLISION,
  warn: (message: string) => void = console.warn,
): void {
  if (collision) warn(`[server] ${collision}`);
}

async function main(): Promise<void> {
  /* #4054 — leave a node diagnostic report if V8 dies of a fatal error. In main(),
     not at module scope, so importing this module (index.test.ts) creates no folder. */
  enableFatalErrorReports(resolve(resolveLogDir(repoRoot), 'node-reports'));
  ensureWorkspace();

  /* #6599 — copy the analysis cache of an older install into the library.
     AWAITED, and first: before anything reads the cache, and before the upgrade
     coordinator below prunes the old releases it is copied from. Never throws. */
  await pickUpAnalysisCache(repoRoot, {
    readLastRunVersion: async () => (await readUserSettings()).lastSeenAppVersion,
  });

  /* #3711 — drop portable-bundle staging left behind by a crashed import. AWAITED,
     and before either listenWithAutoRebind() call below, so it finishes before the
     server can accept an import (an entry under an hour old is kept anyway, since
     it may belong to a live one). One readdir when there is nothing to do; never
     throws. */
  const sweptStaging = await sweepStaleStaging();
  if (sweptStaging.length > 0) {
    console.log(`[staging] removed ${sweptStaging.length} stale portable-import staging dir(s).`);
  }
  /* PR #4007 pass 11, Y2 — staged voice-design files a sidecar wrote after its
     design was aborted or the server stopped (before listen: no design in flight). */
  const sweptDesignStaging = await sweepStaleDesignStaging();
  if (sweptDesignStaging > 0) {
    console.log(`[staging] removed ${sweptDesignStaging} stale voice-design staging file(s).`);
  }
  /* #4026 — emotion-variant files no cast row names (a variant DELETE or a
     promote drops only the slot; before listen, so no request is adding a holder). */
  const sweptVariants = await sweepOrphanVariantFiles();
  if (sweptVariants > 0) {
    console.log(`[variant-sweep] removed ${sweptVariants} emotion-variant file(s) no character uses.`);
  }

  /* #2192 — heal venvs bootstrapped before the ORT marker existed: record that
     onnxruntime-gpu (or another swap package) provides `onnxruntime`, so a
     later `pip install` for some other package can't silently clobber the GPU
     runtime back to the CPU build. Placed here, synchronously and early in
     main() — well before either listenWithAutoRebind() call below — so it can
     never land downstream of listenerCallback's enforceSingleSidecarOwner,
     which can process.exit(). Pure fs (site-packages I/O: reads dist-info,
     writes and deletes ORT marker), never throws — see install-ort.mjs's ensureOrtMarker for the guarantee. */
  ensureOrtMarker(resolveSidecarVenvDir(repoRoot), (m: string) => console.log(m));
  /* #1228 — an in-app update leaves the old `qwen-tts` package record behind. */
  removeStaleQwenDist(resolveSidecarVenvDir(repoRoot), (m: string) => console.log(m));

  /* Warm the user-settings cache so sync resolvers (getResolvedSidecarUrl)
     see real values from disk before the first request lands.
     Fire-and-forget: a MISSING file falls through to defaults inside
     readUserSettings(), and since #3175 so does a MALFORMED one (via its
     `.bak.N` backups, else defaults + the corruption flag); a
     locked/unreadable one serves uncached defaults (#3625). Only a failed
     legacy migration still rejects -- bootWarmUserSettings (#3174) is what
     makes that failure loud and contained. See its own doc comment. */
  void bootWarmUserSettings();

  /* One-shot wipe-and-fresh for change-logs written before the
     generation_run_complete rollup landed. The pre-collapse middleware wrote
     one event per chapter_complete tick, and books that ran a few times
     accumulated 200+ near-identical rows. Migration renames the legacy
     file to `.legacy.json` (kept for recovery) and replaces the live file
     with `[]`. Fire-and-forget: never blocks listen, never crashes on a
     malformed file. */
  void migrateLegacyChangeLogs()
    .then((r) => {
      if (r.migrated.length > 0) {
        console.log(
          `[changelog] migrated ${r.migrated.length} book(s) to a fresh log ` +
            `(originals saved alongside as change-log.legacy.json).`,
        );
      }
    })
    .catch((err) => console.warn('[changelog] migration skipped:', err));

  /* #4952 — auto-link of consent-free copies of a cloned voice (made by "Save to
     my voices" before #4954) to their source clone, so the clone's consent and
     revoke cover them. Runs on every start but is cheap once done: a linked copy
     carries `clonedFrom`, an ordinary saved designed voice costs one small
     manifest read, and a linked-but-unpurged revoked copy is retried. A copy of
     an already-revoked clone is linked revoked and its voice files erased; no
     library entry is ever removed. Fire-and-forget like the migration above, except that `/promote`
     waits for it to settle (a Save pressed mid-pass could mint a copy it never sees). */
  void runAutolinkAtBoot()
    .then((r) => {
      if (r.unmatched > 0) {
        console.log(
          `[clone-copy-autolink] ${r.unmatched} saved voice(s) look like copies of a cloned voice ` +
            'but could not be matched to one with certainty; left unchanged.',
        );
      }
    })
    .catch((err) => console.warn('[clone-copy-autolink] migration skipped:', err));

  /* Plan 81 mobile + tablet support — when LAN_HTTPS=1 is set, or unset in
     production, flip the listener from HTTP on :8080 to HTTPS on :8443 using
     mkcert-generated certs from .run/certs/. iOS Safari / Android Chrome won't
     show the "Not Secure" warning AND clipboard / file-picker / mic / camera /
     service-worker APIs become available on mobile.

     When LAN_HTTPS is unset in dev or test, behaviour is plain HTTP on :8080,
     every existing workflow unchanged — EXCEPT the bind host: since srv-19 the
     default HTTP listener binds loopback (127.0.0.1) only, so the
     unauthenticated API + /workspace static mount aren't reachable from other
     LAN machines. Set BIND_HOST=0.0.0.0 (or HOST=…) to restore all-interface
     HTTP. The HTTPS path (LAN_HTTPS=1, or unset in production) keeps binding all
     interfaces — it's the deliberately-reachable mobile flow. */
  /* "Requested" vs "effective" LAN HTTPS. isLanHttpsEnabled() is the REQUESTED
     flag (default-on in production since the LAN-default change), but we can only
     actually bind HTTPS when the mkcert certs exist. A cert-less production box —
     a fresh install before mkcert provisioning, or a native installer without
     certs — must still BOOT: it degrades to plain HTTP (loopback by default) with
     a loud warning rather than exiting (the pre-2026-07 behaviour was
     process.exit(1), which bricked any box where LAN was on but certs were
     missing). */
  const { certFile: LAN_CERT_FILE, keyFile: LAN_KEY_FILE } = resolveLanCertPaths(repoRoot);
  const lanRequested = isLanHttpsEnabled();
  const certsPresent = existsSync(LAN_CERT_FILE) && existsSync(LAN_KEY_FILE);
  const lanHttps = lanRequested && certsPresent;
  const bindHost = selectBindHost(lanHttps);
  if (lanRequested && !certsPresent) {
    console.warn(
      `[server] LAN HTTPS is enabled but mkcert certs are missing — serving plain HTTP ` +
        `${describeCertlessHttpBind(bindHost, PORT)}\n` +
        `[server] Expected: ${LAN_CERT_FILE}\n[server]           ${LAN_KEY_FILE}\n` +
        `[server] Run 'npm run install:cert-mobile' (or reinstall) to enable LAN HTTPS.`,
    );
  }
  /* Close the unauthenticated-LAN-API hole: whenever LAN is requested, ensure a
     LAN_AUTH_TOKEN exists (mint + persist to server/.env on first boot). Without a
     token requireLanToken is a no-op and the whole /api is open on the LAN. Minting
     it here keeps loopback (desktop) bypassing, device pairings working, and the
     pairing QR carrying the token. No-op when LAN is off or a token already exists. */
  // Persist the token to the SHARED run dir (resolveRunDir honours APP_RUN_DIR), NOT
  // the per-release server/.env — a versioned upgrade must keep the same token so
  // paired devices stay paired.
  ensureLanAuthToken(resolve(resolveRunDir(repoRoot), 'lan-auth.token'));

  const listenerCallback = (listenPort: number) => {
    const protocol: 'http' | 'https' = lanHttps ? 'https' : 'http';

    // Record what we ACTUALLY bound (post-rebind) so GET /lan + pairing + CSRF
    // advertise the real protocol/port, not the requested constant.
    setLanRuntime({ httpsActive: lanHttps, port: listenPort });

    console.log(`[server] listening on ${protocol}://localhost:${listenPort}`);

    console.log(`[server] workspace root: ${WORKSPACE_ROOT}`);
    bootWarnWorkspaceOverride();

    /* Log the LAN URLs so the user can spot which IP to point their phone's
       browser at for the audiobook export sideload flow. Node's listen
       binds all interfaces, so every URL here genuinely reaches us. */
    const lan = enumerateLanUrls(listenPort, protocol);
    for (const url of lan.urls) {
      console.log(`[server] LAN URL: ${url}`);
    }

    /* Static catalog self-consistency check (instant, no I/O). Catches
       "wrong voices used for wrong models" at its source — the per-engine
       PROFILE_VOICES table and VOICE_DESCRIPTIONS table can drift apart
       (a picker chooses a voice with no description, or a described voice
       is never routable). This runs synchronously at boot so any drift
       prints before the first request lands. */
    for (const engine of ['gemini', 'coqui'] as const) {
      const audit = auditEngineCatalog(engine);
      if (audit.missingDescriptions.length > 0) {
        console.warn(
          `[tts:catalog] ${engine}: ${audit.missingDescriptions.length} picker voice(s) ` +
            `have no description — cast view will show "Prebuilt voice" placeholder for: ` +
            audit.missingDescriptions.join(', '),
        );
      }
      if (audit.unrouted.length > 0) {
        console.info(
          `[tts:catalog] ${engine}: ${audit.unrouted.length} described voice(s) are ` +
            `never chosen by the picker (orphan entries): ${audit.unrouted.join(', ')}`,
        );
      }
      if (audit.missingDescriptions.length === 0 && audit.unrouted.length === 0) {
        console.log(`[tts:catalog] ${engine}: ${audit.routedCount} voices, tables in sync.`);
      }
    }

    /* Background model-manifest audit: poll the sidecar's /speakers endpoint
       until the XTTS v2 model has loaded, then diff our hardcoded
       COQUI_PROFILE_VOICES (server/src/tts/voice-mapping.ts) against the
       model's actual speaker manifest. When XTTS is loaded, logs a
       structured summary the moment it completes so any catalog drift
       is visible at boot instead of silently substituting voices
       mid-chapter. XTTS only loads on demand by default (PRELOAD_COQUI=0),
       so on a default boot the audit does not complete here and logs an
       info line instead. Result is cached and served by
       GET /api/sidecar/catalog-audit.

       Fire-and-forget — we don't block app.listen on the sidecar being
       up, and runCatalogAudit never throws (it logs a warning when the
       sidecar never answers within the window). */
    const sidecarUrl = getResolvedSidecarUrl();
    void runCatalogAudit({ sidecarUrl });

    /* Plan 43 — spawn the Python TTS sidecar per user preference. Fired
       after the listener is up so the server is already accepting requests
       while the sidecar warms in the background. The catalog audit above
       will pick up the same sidecar once it is up and, if XTTS is loaded,
       its speaker manifest (only the coqui list is read). */
    const bootRepoRoot = resolve(__dirname, '..', '..');
    /* Seed the Qwen install-state from a Node-side disk probe BEFORE resolving
       the default — the sidecar /health probe isn't available yet (we're about
       to spawn it). This lets a box with Qwen installed hot-preload Qwen at boot
       (PRELOAD_QWEN=1); a box without it spawns with Kokoro eager + Qwen off, and
       the conditional default falls back to Kokoro. The /health poll refreshes
       this continuously once the sidecar is up. */
    setLastKnownQwenInstallState(detectQwenInstallStateOnDisk(bootRepoRoot));
    /* fs-38 Wave 3c Task 19 — same seed for Coqui, into the same per-engine
       store (does not feed getResolvedTtsModelKey — Coqui is never the
       auto-selected default — it feeds the cloned-voice resolver's per-engine
       "is this engine unavailable this run" signal, Task 20). Also refreshed
       on every reachable /health poll (routes/sidecar-health.ts). */
    setLastKnownCoquiInstallState(detectCoquiInstallStateOnDisk(bootRepoRoot));
    /* #1030 — refuse to boot if another LIVE server already owns the
       sidecar (LOCAL_TTS_PORT, default :9000), so two stacks can't fight
       over it (the recycle storm). Only when
       THIS server will actually manage the sidecar (autoStart on); a no-autostart
       server never supervises and so never conflicts. Drops/clears an owner note
       in .run/; keyed on ppid so a `tsx watch` reload takes over rather than
       refusing. Mirrors the EADDRINUSE HTTP-port guard (crash-logging.ts). Runs
       before the supervisor starts AND before app.listen, so a conflict exits
       cleanly without spawning a rival sidecar or grabbing the HTTP port. */
    if (getResolvedAutoStartSidecar()) {
      enforceSingleSidecarOwner({ runDir });
    }
    /* #3264 — after enforceSingleSidecarOwner, which can process.exit(1): a marker
       published first would announce a server that is already exiting. Same
       synchronous tick as the listen callback's start, and still ahead of the slow
       boot work, so it exists as soon as the port answers. */
    publishServerOwnerMarker({ runDir, port: listenPort, https: lanHttps });
    ownerMarkerPort = listenPort;
    /* srv-15 — supervise the sidecar instead of a one-shot spawn, so a crash /
       OOM-kill / poison self-exit respawns instead of stalling generation
       forever. `buildOpts` re-reads settings on each respawn so a mid-session
       eager-load / model-key change is picked up by the next process. */
    sidecarSupervisor = createSidecarSupervisor({
      buildOpts: async () => {
        await readUserSettings();
        return {
          autoStart: getResolvedAutoStartSidecar(),
          /* Resolved (Qwen-when-installed) key — drives PRELOAD_COQUI. */
          modelKey: getResolvedTtsModelKey(),
          repoRoot: bootRepoRoot,
        };
      },
      /* Task 16/16.5 (#1230 item 2, #2974) — fire-and-forget: onTrip itself
         must stay synchronous (see sidecar-supervisor.ts's doc on the opt),
         and resetAndRespawn() below re-enters the supervisor object this
         closure is still constructing, which is fine — by the time onTrip
         can actually fire (a live code-43 streak), createSidecarSupervisor
         has long since returned and sidecarSupervisor is assigned. */
      onTrip: (trip) => {
        void runAutoRevert(
          {
            card: trip.card,
            residentEngines: trip.residentEngines,
            // Map the breadcrumb's raw snake_case device shape (main.py's
            // _sample_card) to runAutoRevert's own RevertDevice — undefined
            // stays undefined (an older breadcrumb), never coerced to [].
            devices: trip.devices?.map((d) => ({ idx: d.idx, uuid: d.uuid, freeMb: d.free_mb })),
            ramLimit: trip.ramLimit,
          },
          { resetAndRespawn: () => sidecarSupervisor!.resetAndRespawn() },
        );
      },
    });
    bootParkWithoutRuntime(sidecarSupervisor, runtimeState(bootRepoRoot));
    bootParkForPythonRebuild(
      sidecarSupervisor,
      needsPythonRebuild(bootRepoRoot) ? 'python' : null,
    );
    /* #4961 — a pre-1.15 Coqui install lacks the text-splitting packages; add them
       now, while NO sidecar is running (no hold, no restart), then start it. */
    /* #433 — in a container, a new image's requirements go in first. */
    void bootStartSidecarAfterCoquiExtras(sidecarSupervisor, afterRuntimeUpdate(
      () => bootUpdateRuntime(sidecarSupervisor!, getVenvBootstrap(), bootRepoRoot),
      () =>
        ensureCoquiTextSplitPackages({
          repoRoot: bootRepoRoot,
          autoStart: getResolvedAutoStartSidecar(),
          isShuttingDown: () => shuttingDown,
        })),
      () => shuttingDown,
    );
    registerActiveSupervisor(sidecarSupervisor);

    /* srv-2 — start the periodic per-book state.json backup sweep (no-op when
       disabled in user-settings). Timers are unref()'d so they never hold the
       process open on their own. */
    startBackupScheduler();

    /* #4079 — renew the sidecar render lease only while a Quality (1.7B) render is in flight, so
       its idle watchdog keeps the 1.7B-Base through ASR-QA gaps. Unref'd. */
    startRenderLease();

    /* ops (castwright-local-hostnames) — server-owned castwright.local mDNS
       responder, start:lan only. NODE_ENV, not lanHttps, is the discriminator:
       dev:lan's server leg ALSO sets LAN_HTTPS=1 (so its Vite half can serve
       castwright.dev.local), so gating on lanHttps alone would spin up an
       extra, unwanted castwright.local responder here during dev:lan — a
       process dev:lan's own concurrently neither advertises nor reaps (NOT a
       port-5353 collision: multicast-dns binds with reuseAddr:true, so two
       responders on one box coexist rather than erroring). See mdns-owner.ts
       + the design spec. */
    if (shouldSpawnMdnsResponder(lanHttps)) {
      mdnsResponderHandle = spawnMdnsResponder('castwright.local', repoRoot);
    }

    /* castwright-local-port-cert — server-owned :443 forwarder to LAN_HTTPS_PORT,
       start:lan only (same NODE_ENV-gated shape as the mDNS responder above —
       dev:lan's server leg also sets LAN_HTTPS=1 and must not also get this). */
    if (shouldSpawnPortForwarder(lanHttps)) {
      portForwarderHandle = startPortForwarder(listenPort);
    }

    /* castwright-local-pairing-link — expose the friendly-hostname liveness
       for the friendly-hostname pairing link (server/src/routes/devices.ts),
       via app.set()/app.get() — the same idiom this file already uses for
       'lanHttpsServer' just above (see that comment), avoiding a circular
       import: devices.ts is mounted by app.js, which this file imports, so
       devices.ts importing back from here would be circular. This runs on
       EVERY boot (LAN-HTTPS or not) since listenerCallback is shared by both
       app.listen() branches — in non-LAN-HTTPS mode both handles are null,
       so the getter is still set, just permanently false, not unset. */
    app.set('friendlyHostnameLiveness', () => ({
      mdns: mdnsResponderHandle?.isAlive() === true,
      forwarder: portForwarderHandle?.isBound() === true,
    }));

    /* #4013 - fetch any missing CJK cover fonts in the background: never
       awaited, never throws. A render refused for want of them asks again. */
    setFontsPendingHandler(atMostEvery(5 * 60_000, () => void ensureCoverFonts()));
    void ensureCoverFonts();
  };

  /* Plan: server-boot orphan sweep for the chapter-generation queue. A restart
     / crash / browser reload can strand entries `in_progress` on disk with no
     live stream behind them; the frontend dispatcher then neither re-runs them
     (FILL claims only `queued`) nor reconciles them (its in-memory inFlight map
     is empty on a fresh boot), so the chapter wedges and the GPU sits idle.
     Flipping them back to `queued` lets the dispatcher re-claim and finish them.
     Safe because a server restart kills all in-flight synthesis (the server owns
     the generation SSE). AWAITED before listen — not fire-and-forget — so no
     freshly-connecting frontend can /start a queued entry in the gap between the
     sweep's read and write and have it clobbered. The inner .catch keeps a queue
     read error from blocking startup. See workspace/queue-boot.ts. */
  await resetOrphanedQueueEntries()
    .then((r) => {
      if (r.reset > 0) {
        console.log(
          `[queue] reset ${r.reset} orphaned in_progress entr${r.reset === 1 ? 'y' : 'ies'} ` +
            `to queued on boot (workspace/queue-boot.ts).`,
        );
      }
    })
    .catch((err) => console.warn('[queue] orphan reset skipped:', err));

  // VRAM telemetry substrate (fs-45 v1, record-only — nothing consumes this yet).
  // Order: probe device total → rotate stale stats if GPU changed → prime cache.
  await initDeviceTotalVram();
  await rotateStatsIfDeviceChanged(getDeviceTotalVramMb());
  await initVramStats();

  /* fs-1 — boot upgrade coordinator. On a version increase since last boot it
     backs up every workspace JSON to <WORKSPACE_ROOT>/.upgrade-backups/ BEFORE
     running any schema migration, records the new version, and flags the
     what's-new banner. AWAITED before listen so no request hits half-migrated
     data; the inner .catch keeps a backup/IO error from blocking startup (the
     coordinator is idempotent and retries next boot). releasesDir is null
     outside a versioned-dir install, so prune deletes nothing there. */
  await runUpgradeCoordinator({
    appVersion: getAppVersion(),
    workspaceRoot: WORKSPACE_ROOT,
    booksRoot: BOOKS_ROOT,
    userSettingsPath: USER_SETTINGS_PATH,
    readLastSeenAppVersion: async () => (await readUserSettings()).lastSeenAppVersion,
    writeMeta: writeUpgradeMeta,
    releasesDir: releasesDirToPrune(repoRoot),
    log: (m) => console.log(m),
  })
    .then((r) => {
      if (r.action === 'upgrade') {
        console.log(
          `[upgrade] v${r.fromVersion} → v${r.toVersion}: ${r.backedUp?.length ?? 0} file(s) backed up, ` +
            `${r.migrated?.length ?? 0} migrated, ${r.prunedReleases?.length ?? 0} old release(s) pruned.`,
        );
      }
    })
    .catch((err) => console.warn('[upgrade] coordinator skipped:', err));

  /* #3713 — give each losing twin of a duplicated bookId a fresh id. AWAITED, and
     before either listenWithAutoRebind() call below, so no request can see a twin
     mid-repair. Placed AFTER the upgrade coordinator above: its contract is that
     nothing is migrated until a backup exists, and this rewrites state.json.
     Never throws (see bootRepairDuplicateBookIds). */
  await bootRepairDuplicateBookIds();

  /* Plan 20 — sibling fsck for the rollback-preservation set. `commitTake`
     (`workspace/chapter-take.ts`) moves the live audio and sidecars aside to
     `.previous.*` as journalled steps (#4320); a crash mid-commit leaves a
     half-preserved state. On startup we walk every book: replay (or, when they
     conflict, quarantine) its take journals, sweep leftovers into
     `audio/.orphaned/` (an orphan `.previous.segments.json` among them), then
     promote any `.previous.<ext>` back to live when the live counterpart is
     missing and no journal names the chapter. Fire-and-forget: never blocks
     listen, never throws. Started AFTER the #3713 duplicate-bookId sweep above, so
     the fsck never reads a state.json (withBookOpAtDir) while the sweep rewrites one. */
  void fsckAllBooks()
    .then((r) => {
      if (r.recovered.length > 0) {
        console.log(
          `[fsck] promoted ${r.recovered.length} previous take(s) to live on startup ` +
            `(see workspace/fsck-orphan-audio.ts).`,
        );
      }
    })
    .catch((err) => console.warn('[fsck] sweep skipped:', err));

  /* #4227 — redo the manuscript-edits.json rewrite of any restructure that died
     between its state.json and edits writes. Starts after the duplicate-bookId
     sweep for the same reason as the fsck: it reads and rewrites state-adjacent files. */
  void replayAllRestructureEditsJournals()
    .then((r) => {
      if (r.replayed.length > 0 || r.discarded.length > 0) {
        console.log(
          `[restructure-edits-journal] boot sweep: ${r.replayed.length} replayed, ` +
            `${r.discarded.length} discarded, ${r.skipped.length} skipped.`,
        );
      }
      for (const e of r.errors) {
        console.warn(`[restructure-edits-journal] replay failed for ${e.bookId}: ${e.message}`);
      }
    })
    .catch((err) => console.warn('[restructure-edits-journal] sweep skipped:', err));

  const warn = lanExposureWarning();
  if (warn) console.warn(warn);

  const autoRebind = process.env.NODE_ENV === 'production';

  if (lanHttps) {
    // lanHttps already implies certsPresent (see the effective-LAN check above),
    // so cert files are guaranteed here.
    const key = readFileSync(LAN_KEY_FILE);
    const cert = readFileSync(LAN_CERT_FILE);
    // #1309: reads the :443 forwarder's PROXY preamble, from 127.0.0.2 only.
    const server = createLanHttpsServer({ key, cert }, app);
    // Expose the live server so the cert-regen route (routes/lan-cert.ts) can
    // setSecureContext() on it without a circular import.
    app.set('lanHttpsServer', server);
    listenWithAutoRebind(server, {
      startPort: LAN_HTTPS_PORT,
      host: bindHost,
      onListening: listenerCallback,
      autoRebind,
    });
  } else {
    const server = createAppHttpServer(app);
    listenWithAutoRebind(server, {
      startPort: PORT,
      host: bindHost,
      onListening: listenerCallback,
      autoRebind,
    });
  }
}

/* On Ctrl+C or kill, reap the sidecar tree before exit so the sidecar port
   (LOCAL_TTS_PORT, default 9000) is free for the next boot and
   stop-app.bat's port sweep has nothing left to find. On Windows the child
   is powershell.exe → uvicorn → python,
   and the handle's kill() runs `taskkill /T /F /PID <pid>` to cascade
   through the tree. */

/** Dependencies for {@link runShutdownSequence} — every teardown call
    shutdown() makes, injected instead of closed over from module scope
    (mirrors resolveUpgradePaths in upgrade/paths.ts) so the sequence is
    unit-testable without a real sidecar/mDNS/port-forwarder handle. */
export interface ShutdownDeps {
  releaseServerOwner: (runDir: string, port: number) => void;
  /** The port the owner marker names; null if the server never listened. */
  boundPort: number | null;
  releaseSidecarOwnership: (runDir: string) => void;
  allowSleep: () => void;
  runDir: string;
  sidecarSupervisor: Pick<SidecarSupervisor, 'stop'> | null;
  mdnsResponderHandle: Pick<MdnsResponderHandle, 'kill'> | null;
  portForwarderHandle: Pick<PortForwarderHandle, 'close'> | null;
  /** Kills the install/probe children `runChild` still has running (#4961 N1):
      on POSIX they lead their own process group, so no signal aimed at the
      server's group reaches them. */
  killInstallChildren: () => Promise<void>;
}

/* #1366 — pure teardown sequence, extracted out of shutdown() so it can be
   exercised by a test without binding a real port. Order matches the
   original inline shutdown() body, after the #3264 owner-marker release:
   release the sidecar-port ownership note, drop the sleep-prevention wake
   lock, then reap the sidecar / mDNS responder / port forwarder in parallel
   (each a no-op Promise.resolve() when its handle is null). */
export async function runShutdownSequence(deps: ShutdownDeps): Promise<void> {
  /* #3264 — remove our owner marker first, so nothing confirms a server that is
     going away. */
  if (deps.boundPort !== null) deps.releaseServerOwner(deps.runDir, deps.boundPort);
  /* #1030 — release our sidecar-port ownership note (LOCAL_TTS_PORT,
     default :9000) so the next boot (or another stack) sees the port as
     free. No-op if we never claimed it (autoStart off) or a same-lineage
     reload already took it over. */
  deps.releaseSidecarOwnership(deps.runDir);
  /* Release the sleep-prevention wake lock too — on Windows a child spawned
     without job-object semantics is NOT killed when its parent exits (the
     same reason the sidecar reap below needs an explicit taskkill /T /F
     rather than relying on parent-exit), so without this an active
     generation's ES_SYSTEM_REQUIRED-holding powershell.exe would survive
     Ctrl+C/kill as an orphan, keeping the machine awake indefinitely. */
  deps.allowSleep();
  /* stop() sets the supervisor's stopped flag BEFORE reaping the child, so the
     child's exit can't trigger a respawn race during shutdown. */
  const reap = deps.sidecarSupervisor?.stop() ?? Promise.resolve();
  const mdnsKilled = deps.mdnsResponderHandle?.kill() ?? Promise.resolve();
  const forwarderClosed = deps.portForwarderHandle?.close() ?? Promise.resolve();
  const installKilled = deps.killInstallChildren();
  await Promise.all([reap, mdnsKilled, forwarderClosed, installKilled]);
}

let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  stopBackupScheduler();
  console.log(`[server] ${signal} received, tearing down sidecar...`);
  void runShutdownSequence({
    releaseServerOwner,
    boundPort: ownerMarkerPort,
    releaseSidecarOwnership,
    allowSleep,
    runDir,
    sidecarSupervisor,
    mdnsResponderHandle,
    portForwarderHandle,
    killInstallChildren: () => killLiveInstallChildren(),
  }).finally(() => process.exit(0));
}

/* Guarded so a test can import this module (e.g. for `runShutdownSequence`)
   without executing the real boot sequence. Routed through the shared
   scripts/lib/is-main-module.mjs helper (#2291) rather than a hand-rolled
   realpath compare — see that file's header for why BOTH sides (not just
   the raw invoked-path argument) must be realpathed, or the guard silently
   misses across a symlink/junction and the server exits 0 having never
   booted. */
if (isDirectlyInvoked(import.meta.url)) {
  await main();
  installShutdownSignals(shutdown);
}
