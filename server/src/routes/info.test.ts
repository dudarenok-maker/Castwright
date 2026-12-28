/* fs-1 — pin GET /api/info + POST /api/info/dismiss-whats-new. Uses the real
   user-settings (test-setup redirects USER_SETTINGS_FILE to a temp file) and a
   stubbed fetch for the best-effort sidecar version probe. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { rmSync } from 'node:fs';

import { infoRouter } from './info.js';
import { getAppVersion } from '../app-version.js';
import { USER_SETTINGS_PATH, writeUpgradeMeta, _resetUserSettingsCache, readUserSettings } from '../workspace/user-settings.js';
import {
  __resetDuplicateBookIdRepairsForTest,
  __setDuplicateBookIdRepairsForTest,
} from '../workspace/duplicate-bookid-sweep.js';
import {
  getCachedUpdateStatus,
  refreshUpdateStatusInBackground,
  __resetUpdateCacheForTests,
} from './updates.js';
import { currentRepairEpoch } from '../workspace/repaired-book-gate.js';

/* #3713 -- the epoch is the gate's to compute (and registering a repair writes the workspace, which this
   file does not isolate), so the route is pinned against a stub of it. */
vi.mock('../workspace/repaired-book-gate.js', () => ({
  currentRepairEpoch: vi.fn(() => null),
  __resetRepairedBookGateForTest: vi.fn(),
  registerRepairedBook: vi.fn(async () => {}),
  scopeManuscriptToBook: vi.fn(async () => {}),
}));

/* The reader and the runtime job have their own tests (tts/kokoro-cpu-reason.test.ts,
   tts/venv-bootstrap.test.ts). */
const readKokoroCpuReason = vi.fn((_repoRoot: string, _live?: object): string | null => null);
const getRunningVenvBootstrapJob = vi.fn((): unknown => null);
/* The route's helper is the real one, over the stubbed file reader. */
vi.mock('../tts/kokoro-cpu-reason.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/kokoro-cpu-reason.js')>();
  return {
    ...actual,
    readShownKokoroCpuReason: (
      repoRoot: string,
      state: Parameters<typeof actual.readShownKokoroCpuReason>[1],
    ) =>
      actual.readShownKokoroCpuReason(
        repoRoot,
        state,
        (root, live) => readKokoroCpuReason(root, live) as 'no-build' | 'not-installed' | null,
      ),
  };
});
const kokoroFiles = vi.fn(() => false);
vi.mock('../tts/kokoro-install-detect.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  detectKokoroInstalledOnDisk: () => kokoroFiles(),
}));
const runtimeProfile = vi.fn(() => 'cpu');
vi.mock('../tts/spawn-sidecar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveVenvRuntimeProfile: () => runtimeProfile(),
}));
vi.mock('../tts/venv-bootstrap.js', () => ({
  getRunningVenvBootstrapJob: () => getRunningVenvBootstrapJob(),
}));

/* Path resolution has its own test (upgrade/paths.test.ts). */
const isVersioned = vi.fn(() => true);
vi.mock('../upgrade/paths.js', () => ({
  resolveUpgradePaths: () => ({ isVersioned: isVersioned() }),
}));

let app: Express;

beforeEach(async () => {
  rmSync(USER_SETTINGS_PATH, { force: true });
  _resetUserSettingsCache();
  await readUserSettings();
  // Default: sidecar unreachable → version probe resolves null.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('sidecar down'); }));
  app = express();
  app.use(express.json());
  app.use('/api/info', infoRouter);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GET /api/info', () => {
  it('reports the server version, the schema map, and a clean what\'s-new state', async () => {
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.appVersion).toBe(getAppVersion());
    expect(res.body.sidecarVersion).toBeNull(); // probe threw
    expect(res.body.schemas).toMatchObject({
      state: 1,
      cast: 1,
      manuscriptEdits: 1,
      revisions: 1,
      listenProgress: 1,
      voices: 1,
      syncManifest: 1, // srv-32 — companion compat-gates off this
    });
    expect(res.body.showWhatsNew).toBe(false);
  });

  it('carries duplicateBookIdRepairs: [] when nothing was repaired (#3713)', async () => {
    __resetDuplicateBookIdRepairsForTest();
    const res = await request(app).get('/api/info');
    expect(res.body.duplicateBookIdRepairs).toEqual([]);
  });

  it('carries the seeded duplicateBookIdRepairs record (#3713)', async () => {
    const record = {
      previousBookId: 'a__s__t',
      newBookId: 'a__s__t-2',
      keptFolder: 'A/S/T2',
      reassignedFolder: 'A/S/T',
      reassignedManuscriptId: null,
    };
    __setDuplicateBookIdRepairsForTest([record]);
    try {
      const res = await request(app).get('/api/info');
      expect(res.body.duplicateBookIdRepairs).toEqual([record]);
    } finally {
      __resetDuplicateBookIdRepairsForTest();
    }
  });

  it('carries repairEpoch: null when no repaired id is gated (#3713)', async () => {
    const res = await request(app).get('/api/info');
    expect(res.body).toHaveProperty('repairEpoch', null);
  });

  it('carries the gate\'s current repairEpoch, read per request (#3713)', async () => {
    vi.mocked(currentRepairEpoch).mockReturnValueOnce('epoch-1');
    const res = await request(app).get('/api/info');
    expect(res.body.repairEpoch).toBe('epoch-1');
  });

  it('reports why Kokoro is on the CPU (#6170)', async () => {
    readKokoroCpuReason.mockReturnValueOnce('no-build');
    const res = await request(app).get('/api/info');
    expect(res.body.kokoroCpuReason).toBe('no-build');
  });

  it('sends no Kokoro CPU reason while a runtime job runs (#6170)', async () => {
    readKokoroCpuReason.mockReturnValue('not-installed');
    getRunningVenvBootstrapJob.mockReturnValueOnce({ id: '1', status: 'bootstrapping' });
    const res = await request(app).get('/api/info');
    expect(res.body).toHaveProperty('kokoroCpuReason', null);
    readKokoroCpuReason.mockReturnValue(null);
  });

  it.each([
    [true, null],
    [false, 'not-installed'],
  ])('with cudaVerified %s the Kokoro CPU reason is %s (#6170)', async (verified, expected) => {
    readKokoroCpuReason.mockReturnValue('not-installed');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ cuda_verified: verified }) })),
    );
    const res = await request(app).get('/api/info');
    expect(res.body.kokoroCpuReason).toBe(expected);
    readKokoroCpuReason.mockReturnValue(null);
  });

  /* The reader applies the rule; the route has to hand it what /health says. */
  it.each([
    [{ kokoro_package_installed: false }, { packageInstalled: false }],
    [{ kokoro_import_ok: false }, { importOk: false }],
  ])('hands the Kokoro CPU reader the health signal %j (#6170)', async (body, live) => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })));
    await request(app).get('/api/info');
    expect(readKokoroCpuReason).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining(live));
  });

  it.each([
    ['every condition holds', {}, 'not-working'],
    ['CUDA verified', { health: { cuda_verified: true } }, null],
    ['CUDA not tried yet', { health: { cuda_verified: null } }, null],
    ['the voice files are missing', { files: false }, null],
    ['the package is missing', { health: { cuda_verified: false, kokoro_package_installed: false } }, null],
    ['the import failed', { health: { cuda_verified: false, kokoro_import_ok: false } }, null],
    ['the profile is cpu', { profile: 'cpu' }, null],
    ['the profile is amd', { profile: 'amd' }, null],
    ['the device setting is cpu', { device: 'cpu' }, null],
    ['a runtime job runs', { job: true }, null],
  ] as const)("'not-working' when %s (#6319)", async (_name, over, expected) => {
    const c: {
      health?: object;
      files?: boolean;
      profile?: string;
      device?: string;
      job?: boolean;
    } = over;
    vi.stubEnv('KOKORO_DEVICE', c.device);
    kokoroFiles.mockReturnValue(c.files ?? true);
    runtimeProfile.mockReturnValue(c.profile ?? 'nvidia');
    if (c.job) getRunningVenvBootstrapJob.mockReturnValueOnce({ id: '1', status: 'bootstrapping' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => c.health ?? { cuda_verified: false } })),
    );
    const res = await request(app).get('/api/info');
    expect(res.body.kokoroCpuReason).toBe(expected);
    kokoroFiles.mockReturnValue(false);
    runtimeProfile.mockReturnValue('cpu');
  });

  it.each([
    ['1', true],
    ['0', false],
    [undefined, false],
  ])('reports container when CASTWRIGHT_CONTAINER is %s (#433)', async (value, expected) => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', value);
    const res = await request(app).get('/api/info');
    expect(res.body.container).toBe(expected);
  });

  it.each([
    [true, false],
    [false, true],
  ])('reports plainFolder for a versioned install = %s (#6595)', async (versioned, expected) => {
    isVersioned.mockReturnValueOnce(versioned);
    const res = await request(app).get('/api/info');
    expect(res.body.plainFolder).toBe(expected);
  });

  it('reports host hardware for the device panel (fs-43)', async () => {
    const res = await request(app).get('/api/info');
    expect(res.body.hardware).toMatchObject({
      platform: expect.any(String),
      arch: expect.any(String),
      appleSilicon: expect.any(Boolean),
      label: expect.any(String),
    });
    expect(res.body.hardware.label.length).toBeGreaterThan(0);
    // appleSilicon is true iff darwin + arm64 — derived, never guessed.
    const { platform, arch, appleSilicon } = res.body.hardware;
    expect(appleSilicon).toBe(platform === 'darwin' && arch === 'arm64');
  });

  it('surfaces the sidecar __version__ when the probe succeeds', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ __version__: '1.6.0' }) })),
    );
    const res = await request(app).get('/api/info');
    expect(res.body.sidecarVersion).toBe('1.6.0');
  });

  it('carries sidecar devices + devicesState + the resolved activeEngine', async () => {
    /* side-14 — /api/info must lift the per-engine device map and devicesState
       off the single sidecar /health probe, and add the Node-resolved
       activeEngine. With a fresh settings cache (no Qwen known-installed),
       getResolvedTtsModelKey() returns 'kokoro-v1', so engineForModelKey maps it
       to 'kokoro'. */
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          __version__: '1.6.0',
          devices: { kokoro: 'cuda', coqui: 'cuda', qwen: 'cuda' },
          devices_state: 'ready',
        }),
      })),
    );
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.devices).toEqual({ kokoro: 'cuda', coqui: 'cuda', qwen: 'cuda' });
    expect(res.body.devicesState).toBe('ready');
    expect(res.body.activeEngine).toBe('kokoro');
  });

  it('reports null devices and a null devicesState when the sidecar is down', async () => {
    /* Default fetch stub throws → devices: null, devicesState: null. activeEngine
       is resolved Node-side so it's always present regardless of sidecar state. */
    // Default beforeEach stub already throws 'sidecar down'.
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.devices).toBeNull();
    expect(res.body.devicesState).toBeNull();
    expect(res.body.activeEngine).toBeDefined();
  });

  it('carries sidecar cudaVerified + cudaVerificationDetail off the same probe (Castwright#2710)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          __version__: '1.6.0',
          devices: { kokoro: 'cuda', coqui: 'cuda', qwen: 'cuda' },
          devices_state: 'ready',
          cuda_verified: false,
          cuda_verification_detail: 'CUDA self-test failed: device-side assert triggered',
        }),
      })),
    );
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.cudaVerified).toBe(false);
    expect(res.body.cudaVerificationDetail).toBe(
      'CUDA self-test failed: device-side assert triggered',
    );
  });

  it('reports null cudaVerified/cudaVerificationDetail when the sidecar is down', async () => {
    // Default beforeEach stub already throws 'sidecar down'.
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.cudaVerified).toBeNull();
    expect(res.body.cudaVerificationDetail).toBeNull();
  });

  it('normalises malformed cudaVerified/cudaVerificationDetail from sidecar to null', async () => {
    /* A malformed sidecar response with cuda_verified: "yes" (string instead of
       boolean) and cuda_verification_detail: 123 (number instead of string)
       must be coerced to null rather than blindly forwarded. */
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          __version__: '1.6.0',
          devices: { kokoro: 'cuda', coqui: 'cuda', qwen: 'cuda' },
          devices_state: 'ready',
          cuda_verified: 'yes',
          cuda_verification_detail: 123,
        }),
      })),
    );
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.cudaVerified).toBeNull();
    expect(res.body.cudaVerificationDetail).toBeNull();
  });

  it('reflects a post-upgrade banner + lastSeenAppVersion, then clears on dismiss', async () => {
    await writeUpgradeMeta({ lastSeenAppVersion: '1.5.1', showWhatsNew: true });
    let res = await request(app).get('/api/info');
    expect(res.body.showWhatsNew).toBe(true);
    expect(res.body.lastSeenAppVersion).toBe('1.5.1');

    const dismiss = await request(app).post('/api/info/dismiss-whats-new');
    expect(dismiss.status).toBe(200);
    expect(dismiss.body.ok).toBe(true);

    res = await request(app).get('/api/info');
    expect(res.body.showWhatsNew).toBe(false);
  });
});

describe('GET /api/info — update fields (fe-27)', () => {
  afterEach(() => __resetUpdateCacheForTests());

  it('returns null update fields on a cold cache without blocking', async () => {
    __resetUpdateCacheForTests();
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body.updateAvailable).toBeNull();
    expect(res.body.latestVersion).toBeNull();
  });

  it('reflects a populated cache', async () => {
    __resetUpdateCacheForTests();
    // Stub fetch to answer GitHub (tag) but still fail the sidecar /health probe.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (typeof url === 'string' && url.includes('api.github.com')) {
          return { ok: true, json: async () => ({ tag_name: 'v999.0.0', html_url: 'https://example/r' }) };
        }
        throw new Error('sidecar down');
      }),
    );
    refreshUpdateStatusInBackground();
    await vi.waitFor(() => expect(getCachedUpdateStatus()).not.toBeNull());
    const res = await request(app).get('/api/info');
    expect(res.body.latestVersion).toBe('999.0.0');
    expect(res.body.updateAvailable).toBe(true);
  });
});
