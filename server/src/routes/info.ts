/* fs-1 — GET /api/info: the app's version + schema + what's-new state, the
   single source the top-bar version pill, the useAppInfo() hook, and the
   what's-new banner read from. POST /api/info/dismiss-whats-new clears the
   post-upgrade banner.

   appVersion is server-authoritative (a stale cached bundle's __APP_VERSION__
   can lie). sidecarVersion is a best-effort probe — null when the sidecar is
   down. releaseNotes is the bundled RELEASE_NOTES.md (empty when absent). */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { readFileSync } from 'node:fs';
import { platform as osPlatform, arch as osArch } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAppVersion } from '../app-version.js';
import { isContainer } from '../container.js';
import { resolveUpgradePaths } from '../upgrade/paths.js';
import { CURRENT_STATE_SCHEMA } from '../workspace/state-migrate.js';
import { SCHEMA_SEAMS } from '../workspace/schema-migrate.js';
import { SYNC_MANIFEST_SCHEMA } from '../workspace/sync-manifest.js';
import { readUserSettings, writeUpgradeMeta, getResolvedSidecarUrl, getResolvedTtsModelKey, isUserSettingsFileCorrupt } from '../workspace/user-settings.js';
import { engineForModelKey } from '../tts/model-keys.js';
import type { SidecarDeviceMap, SidecarDevicesState } from './sidecar-health.js';
import {
  normaliseDevices,
  normaliseDevicesState,
  normaliseCudaVerified,
  normaliseCudaVerificationDetail,
} from './sidecar-health.js';
import { getDuplicateBookIdRepairs } from '../workspace/duplicate-bookid-sweep.js';
import { currentRepairEpoch } from '../workspace/repaired-book-gate.js';
import { getCachedUpdateStatus, refreshUpdateStatusInBackground } from './updates.js';
import { getRunningVenvBootstrapJob } from '../tts/venv-bootstrap.js';
import { readShownKokoroCpuReason, type KokoroLive } from '../tts/kokoro-cpu-reason.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
/* server/{src,dist}/routes → repoRoot is three levels up. RELEASE_NOTES.md ships
   at the release root (see build-release-zip MANIFEST). */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const RELEASE_NOTES_PATH = join(REPO_ROOT, 'RELEASE_NOTES.md');

export const infoRouter = Router();

function schemaMap(): Record<string, number> {
  const out: Record<string, number> = { state: CURRENT_STATE_SCHEMA };
  for (const seam of SCHEMA_SEAMS) {
    // 'cast.json' → 'cast', 'manuscript-edits.json' → 'manuscriptEdits'.
    const key = seam.label.replace(/\.json$/, '').replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    out[key] = seam.current;
  }
  // srv-32 — the companion compat-gates the sync-manifest contract off this.
  out.syncManifest = SYNC_MANIFEST_SCHEMA;
  return out;
}

/* fs-43 — host hardware, for the in-app "Will it run on my machine?" panel.
   Server-sourced on purpose: the SERVER runs the models, while the browser may
   be a paired LAN phone, so client-side (navigator) detection would describe
   the wrong machine. This is the SENSIBLE slice — host platform/arch (incl.
   Apple Silicon, reliably detectable). The deeper "which torch device is the
   active engine actually on, incl. mps" ground-truth is side-14. */
export interface HardwareInfo {
  platform: string;
  arch: string;
  appleSilicon: boolean;
  label: string;
}

function detectHardware(): HardwareInfo {
  const platform = osPlatform(); // 'win32' | 'darwin' | 'linux' | …
  const arch = osArch(); // 'x64' | 'arm64' | …
  const appleSilicon = platform === 'darwin' && arch === 'arm64';
  const label = appleSilicon
    ? 'Apple Silicon Mac'
    : platform === 'darwin'
      ? 'Intel Mac'
      : platform === 'win32'
        ? `Windows (${arch})`
        : platform === 'linux'
          ? `Linux (${arch})`
          : `${platform} (${arch})`;
  return { platform, arch, appleSilicon, label };
}

function readReleaseNotes(): string {
  try {
    return readFileSync(RELEASE_NOTES_PATH, 'utf8');
  } catch {
    return '';
  }
}

interface SidecarInfoProbe {
  version: string | null;
  /* side-14 — per-engine device ground-truth, lifted off the SAME single
     /health fetch as the version (no second probe). Null when the sidecar is
     down or predates the field. */
  devices: SidecarDeviceMap | null;
  devicesState: SidecarDevicesState | null;
  /* Castwright#2709/#2710 — real-session CUDA self-test result, lifted off
     the SAME single /health fetch as devices/devicesState above. KOKORO-ONLY:
     measures whether Kokoro's ORT session landed on CUDA, not other engines.
     Null when the sidecar is down, predates the field, or hasn't run the
     self-test yet. A caller verifying overall box GPU health should NOT treat
     cudaVerified: true as proof every engine is on GPU. */
  cudaVerified: boolean | null;
  cudaVerificationDetail: string | null;
  /* #6170 — what /health says about the Kokoro package, for the CPU reason. */
  kokoroLive?: KokoroLive;
}

/** Best-effort sidecar probe — short timeout, all-null on any failure so a
    down sidecar never blocks /api/info. */
async function fetchSidecarInfo(): Promise<SidecarInfoProbe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`${getResolvedSidecarUrl()}/health`, { signal: ctrl.signal });
    if (!res.ok)
      return { version: null, devices: null, devicesState: null, cudaVerified: null, cudaVerificationDetail: null };
    const body = (await res.json()) as {
      __version__?: string;
      devices?: unknown;
      devices_state?: unknown;
      cuda_verified?: boolean | null;
      cuda_verification_detail?: string | null;
      kokoro_import_ok?: unknown;
      kokoro_package_installed?: unknown;
    };
    return {
      version: typeof body.__version__ === 'string' ? body.__version__ : null,
      devices: normaliseDevices(body.devices),
      devicesState: normaliseDevicesState(body.devices_state),
      cudaVerified: normaliseCudaVerified(body.cuda_verified),
      cudaVerificationDetail: normaliseCudaVerificationDetail(body.cuda_verification_detail),
      kokoroLive: {
        importOk: typeof body.kokoro_import_ok === 'boolean' ? body.kokoro_import_ok : undefined,
        packageInstalled:
          typeof body.kokoro_package_installed === 'boolean'
            ? body.kokoro_package_installed
            : undefined,
      },
    };
  } catch {
    return { version: null, devices: null, devicesState: null, cudaVerified: null, cudaVerificationDetail: null };
  } finally {
    clearTimeout(timer);
  }
}

infoRouter.get('/', async (_req: Request, res: Response) => {
  const settings = await readUserSettings();
  const appVersion = getAppVersion();
  const sidecar = await fetchSidecarInfo();
  const upd = getCachedUpdateStatus();
  // fire-and-forget; never awaited. Gated off under vitest so /api/info tests
  // (and the full-app server suites that mount this route) make no real GitHub call.
  if (!process.env.VITEST) refreshUpdateStatusInBackground();
  res.json({
    appVersion,
    sidecarVersion: sidecar.version,
    schemas: schemaMap(),
    lastSeenAppVersion: settings.lastSeenAppVersion ?? null,
    showWhatsNew: settings.showWhatsNew === true,
    releaseNotes: readReleaseNotes(),
    hardware: detectHardware(),
    /* #433 -- the in-app updater is off in a container. */
    container: isContainer(),
    /* #6595 -- and on an install with no releases/ layout. */
    plainFolder: !resolveUpgradePaths(REPO_ROOT).isVersioned,
    /* side-14 — which device each engine runs on (sidecar ground truth) and
       which engine the server currently resolves as the default. activeEngine
       can be 'gemini'/'piper' for exotic defaults — the panel only headlines
       engines present in the devices map. */
    devices: sidecar.devices,
    devicesState: sidecar.devicesState,
    cudaVerified: sidecar.cudaVerified,
    cudaVerificationDetail: sidecar.cudaVerificationDetail,
    /* #6170 — why Kokoro runs on the CPU. Null while a runtime job runs (the plain
       build is in place for a while), when the CUDA session verified, and when the
       package is known not to load. */
    kokoroCpuReason: readShownKokoroCpuReason(REPO_ROOT, {
      live: sidecar.kokoroLive,
      cudaVerified: sidecar.cudaVerified,
      jobRunning: getRunningVenvBootstrapJob() !== null,
    }),
    activeEngine: engineForModelKey(getResolvedTtsModelKey()),
    /* fe-27 — in-app update notifier. Cached GitHub-Releases check, read
       non-blocking (null while cold/unreachable → notifier stays dark). */
    updateAvailable: upd ? upd.updateAvailable : null,
    latestVersion: upd ? upd.latestVersion : null,
    /* #3713 — books given a fresh bookId at startup because two folders shared
       one. Folders are relative to the books root, never absolute (the app is
       served over LAN HTTPS). The list lasts for the life of the process. */
    duplicateBookIdRepairs: getDuplicateBookIdRepairs(),
    /* #3713 — the value a page loaded NOW sends as X-Repair-Epoch on its writes; null when no
       repaired id is gated. A page reads it once, at load, so one loaded before a repair can't hold it. */
    repairEpoch: currentRepairEpoch(),
  });
});

infoRouter.post('/dismiss-whats-new', async (_req: Request, res: Response) => {
  await writeUpgradeMeta({ showWhatsNew: false });
  res.json({ ok: true, corruptSettingsFile: isUserSettingsFileCorrupt() });
});
