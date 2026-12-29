import { describe, it, expect, vi, beforeEach } from 'vitest';

/* runtimeState, getActiveSupervisor, probeSidecarHealth, and
   findPython312 are vi.fn() spies (not plain returns) so call-count and
   per-test overrides are assertable — see the "single probe" and
   "venv-gated probe" invariants pinned below, mirroring
   setup-readiness.orchestration.test.ts's pattern for the same class of
   regression on the sibling route. */
const runtimeState = vi.fn();
const getActiveSupervisor = vi.fn();
const probeSidecarHealth = vi.fn();
const findPython312 = vi.fn();
/* #1963 — a controllable spy (not the plain `() => false` the other two
   disk probes below use) so the coqui-import-honesty regression test can
   flip the disk probe to true for the one case that needs packageOnDisk
   true to observe packageBroken flip. */
const coquiPackageInstalledDisk = vi.fn(() => false);

/* #433 — the rebuild facts and the running job have their own tests
   (tts/runtime-rebuild.test.ts, tts/venv-bootstrap.test.ts). */
const rebuildInfo = {
  profile: 'cpu',
  wantedProfile: 'nvidia',
  needsRebuild: 'card',
  fallback: null,
};
const readRuntimeRebuildInfo = vi.fn(() => rebuildInfo);
const getRunningVenvBootstrapJob = vi.fn((): unknown => null);

/* The reader has its own test (tts/kokoro-cpu-reason.test.ts). */
const readKokoroCpuReason = vi.fn((_repoRoot: string, _live?: object): string | null => null);

// Mock the I/O seams so the route is deterministic.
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
const kokoroFiles = vi.fn(() => true);
const runtimeProfile = vi.fn(() => 'nvidia');
vi.mock('../tts/spawn-sidecar.js', () => ({ resolveVenvRuntimeProfile: () => runtimeProfile() }));
vi.mock('../tts/runtime-rebuild.js', () => ({
  readRuntimeRebuildInfo: () => readRuntimeRebuildInfo(),
}));
vi.mock('../tts/venv-bootstrap.js', () => ({
  getRunningVenvBootstrapJob: () => getRunningVenvBootstrapJob(),
}));
vi.mock('../diagnostics/venv.js', () => ({
  runtimeState: () => runtimeState(),
  resolveSidecarVenvDir: () => '/repo/venv',
}));
vi.mock('../tts/sidecar-supervisor.js', () => ({ getActiveSupervisor: () => getActiveSupervisor() }));
vi.mock('../gpu/device-total.js', () => ({ getDeviceTotalVramMb: () => 8192 }));
vi.mock('./sidecar-health.js', () => ({ probeSidecarHealth: () => probeSidecarHealth() }));
/* Mocked so the venv-absent path (which falls through to
   probePython312Cached() -> findPython312()) doesn't spawn a real
   interpreter-hunt subprocess in a unit test. */
vi.mock('../tts/python-discovery.js', () => ({ findPython312: () => findPython312() }));
vi.mock('../tts/kokoro-install-detect.js', () => ({
  kokoroPackageInstalled: () => true, detectKokoroInstalledOnDisk: () => kokoroFiles(),
}));
vi.mock('../tts/qwen-install-detect.js', () => ({
  qwenPackageInstalled: () => false, qwenWeightsPresent: () => false,
}));
vi.mock('../tts/coqui-install-detect.js', () => ({
  coquiPackageInstalled: () => coquiPackageInstalledDisk(), coquiWeightsPresent: () => false,
}));

import { computeModelsStatus } from './models-status.js';
import { _resetPythonProbeCacheForTests } from './setup-diagnosis.js';

describe('computeModelsStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    /* probePython312Cached() TTL-caches its result for 10s in module-level
       state (setup-diagnosis.ts) — reset so the venv-absent test's
       findPython312 override can't leak into (or be poisoned by) another
       test in the same wall-clock window. */
    _resetPythonProbeCacheForTests();
    runtimeState.mockReturnValue('complete');
    getActiveSupervisor.mockReturnValue({ tripEvent: () => null, exhaustedEvent: () => false });
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable', kokoroLoaded: false, kokoroPackageInstalled: true,
      qwenPackageInstalled: false, coquiPackageInstalled: false, modelLoaded: false,
    });
    findPython312.mockReturnValue(null);
    coquiPackageInstalledDisk.mockReturnValue(false);
    getRunningVenvBootstrapJob.mockReturnValue(null);
  });

  it('reports kokoro ready, qwen not-installed, and runtime installed + reachable', async () => {
    const s = await computeModelsStatus('/repo');
    expect(s.engines.kokoro.state).toBe('ready');
    expect(s.engines.qwen.state).toBe('not-installed');
    expect(s.runtime.installedOnDisk).toBe(true);
    expect(s.runtime.process).toBe('ready');
    expect(s.info.vramTotalMb).toBe(8192);
  });

  it.each([
    ['an NVIDIA card', { kokoro: 'cuda', coqui: 'cuda', qwen: 'cuda' }, 'cuda'],
    ['a sidecar with no devices map', null, 'cuda'],
    ['an AMD card (#6340)', { kokoro: 'cpu', coqui: 'rocm', qwen: 'rocm' }, 'rocm'],
    ['an AMD card with Coqui on cpu (#6340)', { kokoro: 'cpu', coqui: 'cpu', qwen: 'rocm' }, 'rocm'],
  ])('names the GPU line for %s', async (_name, devices, label) => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      device: null,
      vramReservedMb: 0,
      vramTotalMb: 38633,
      devices,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.info.gpu).toBe(`${label} · 0.0 / 37.7 GB reserved`);
  });

  it('reports the installed and wanted profile, the rebuild reason and the running job (#433)', async () => {
    const job = { id: '1', status: 'bootstrapping', step: 'Installing', error: null };
    getRunningVenvBootstrapJob.mockReturnValue(job);

    const s = await computeModelsStatus('/repo');

    expect(s.runtime).toMatchObject({ ...rebuildInfo, job });
  });

  it('reports why Kokoro is on the CPU (#6170)', async () => {
    readKokoroCpuReason.mockReturnValueOnce('not-installed');

    const s = await computeModelsStatus('/repo');

    expect(s.runtime.kokoroCpuReason).toBe('not-installed');
    expect(readKokoroCpuReason).toHaveBeenCalledWith('/repo', expect.anything());
  });

  it.each([
    [{ kokoroPackageInstalled: false }, { packageInstalled: false }],
    [{ kokoroImportOk: false }, { importOk: false }],
  ])('hands the Kokoro CPU reader the health signal %j (#6170)', async (body, live) => {
    probeSidecarHealth.mockResolvedValue({ status: 'reachable', ...body });
    await computeModelsStatus('/repo');
    expect(readKokoroCpuReason).toHaveBeenLastCalledWith('/repo', expect.objectContaining(live));
  });

  it('sends no Kokoro CPU reason while a runtime job runs (#6170)', async () => {
    readKokoroCpuReason.mockReturnValue('not-installed');
    getRunningVenvBootstrapJob.mockReturnValueOnce({ id: '1', status: 'bootstrapping' });

    const s = await computeModelsStatus('/repo');

    expect(s.runtime.kokoroCpuReason).toBeNull();
    readKokoroCpuReason.mockReturnValue(null);
  });

  it('sends no Kokoro CPU reason when the voice engine verified CUDA (#6170)', async () => {
    readKokoroCpuReason.mockReturnValue('not-installed');
    probeSidecarHealth.mockResolvedValue({ status: 'reachable', cudaVerified: true });

    const s = await computeModelsStatus('/repo');

    expect(s.runtime.kokoroCpuReason).toBeNull();
    readKokoroCpuReason.mockReturnValue(null);
  });

  it.each([
    ['every condition holds', {}, 'not-working'],
    ['CUDA verified', { health: { cudaVerified: true } }, null],
    ['CUDA not tried yet', { health: { cudaVerified: null } }, null],
    ['the voice files are missing', { files: false }, null],
    ['the package is missing', { health: { cudaVerified: false, kokoroPackageInstalled: false } }, null],
    ['the import failed', { health: { cudaVerified: false, kokoroImportOk: false } }, null],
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
    if (c.job) getRunningVenvBootstrapJob.mockReturnValue({ id: '1', status: 'bootstrapping' });
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      ...(c.health ?? { cudaVerified: false }),
    });

    const s = await computeModelsStatus('/repo');

    expect(s.runtime.kokoroCpuReason).toBe(expected);
    vi.unstubAllEnvs();
    kokoroFiles.mockReturnValue(true);
    runtimeProfile.mockReturnValue('nvidia');
  });

  it('does not mark Qwen unavailable for a card the probe has not named (#433)', async () => {
    runtimeState.mockReturnValue('absent');
    const guess = { ...rebuildInfo, profile: null, wantedProfile: 'cpu', needsRebuild: null };
    readRuntimeRebuildInfo.mockReturnValueOnce({ ...guess, cardGuessed: true } as never);
    const guessed = await computeModelsStatus('/repo');
    expect(guessed.recommendation.expressiveOrMultilingual.engine).toBe('qwen');
    expect(guessed.runtime).not.toHaveProperty('cardGuessed');
    expect(guessed.runtime.cardUnknown).toBe(true);

    readRuntimeRebuildInfo.mockReturnValueOnce(guess as never);
    const known = await computeModelsStatus('/repo');
    expect(known.recommendation.expressiveOrMultilingual.engine).toBe('coqui');
  });

  it('calls probeSidecarHealth exactly once per computeModelsStatus call', async () => {
    await computeModelsStatus('/repo');

    expect(probeSidecarHealth).toHaveBeenCalledTimes(1);
  });

  it('skips probeSidecarHealth entirely when the venv is absent, deriving runtime.process from supervisor state instead', async () => {
    /* Regression this catches: computeModelsStatus must make exactly ONE
       probeSidecarHealth() call total (see the "no second probe" invariant
       documented above gpuDetail() in models-status.ts) — venv-absent means
       there's no sidecar to probe at all, so the call must be skipped, not
       just deduplicated. Supervisor active but not tripped/exhausted drives
       deriveProcess() down the 'starting' branch. */
    runtimeState.mockReturnValue('absent');
    getActiveSupervisor.mockReturnValue({ tripEvent: () => null, exhaustedEvent: () => false });

    const s = await computeModelsStatus('/repo');

    expect(probeSidecarHealth).not.toHaveBeenCalled();
    expect(s.runtime.process).toBe('starting');
  });
});

describe('computeModelsStatus — unfinished runtime (#433)', () => {
  it('a parked voice engine never reads as crashed or starting', async () => {
    vi.clearAllMocks();
    _resetPythonProbeCacheForTests();
    runtimeState.mockReturnValue('absent');
    getActiveSupervisor.mockReturnValue({
      tripEvent: () => null,
      exhaustedEvent: () => true,
      parked: () => 'The voice engine runtime is not installed yet.',
    });
    findPython312.mockReturnValue(null);

    const s = await computeModelsStatus('/repo');

    expect(s.runtime.process).toBe('down');
  });

  it('an unfinished runtime reads as not installed and is not probed', async () => {
    vi.clearAllMocks();
    _resetPythonProbeCacheForTests();
    runtimeState.mockReturnValue('unfinished');
    getActiveSupervisor.mockReturnValue(null);
    findPython312.mockReturnValue(null);

    const s = await computeModelsStatus('/repo');

    expect(s.runtime.installedOnDisk).toBe(false);
    expect(probeSidecarHealth).not.toHaveBeenCalled();
  });
});

describe('computeModelsStatus — coqui import honesty (#1963)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPythonProbeCacheForTests();
    runtimeState.mockReturnValue('complete');
    getActiveSupervisor.mockReturnValue({ tripEvent: () => null, exhaustedEvent: () => false });
    findPython312.mockReturnValue(null);
    // Package present on disk so packageBroken's `p.packageOnDisk && …` half
    // can actually flip true — this is the producer half of the regression:
    // without it, packageBroken would read false regardless of importable.
    coquiPackageInstalledDisk.mockReturnValue(true);
  });

  it('coqui_import_ok: false flags coqui packageBroken even though find_spec (coquiPackageInstalled) says true', async () => {
    /* THE DEFECT (#1963): before the fix, coqui's livePackageImportable read
       straight off coquiPackageInstalled (find_spec), so a package that
       cannot actually import — the #1944 speechbrain lazy-proxy collision —
       reported packageBroken: false and the engine looked usable. */
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      modelLoaded: false,
      coquiPackageInstalled: true,
      coquiImportOk: false,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.coqui.packageBroken).toBe(true);
  });

  it('coqui_import_ok: null falls back to coquiPackageInstalled — packageBroken stays false, unchanged from today', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      modelLoaded: false,
      coquiPackageInstalled: true,
      coquiImportOk: null,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.coqui.packageBroken).toBe(false);
  });

  it('coqui_import_ok: true reports packageBroken false', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      modelLoaded: false,
      coquiPackageInstalled: true,
      coquiImportOk: true,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.coqui.packageBroken).toBe(false);
  });
});

describe('computeModelsStatus — kokoro/qwen import honesty (#1965)', () => {
  /* End-to-end through the route composition: a /health body carrying
     kokoro_import_ok: false must reach packageBroken. Before #1965 the
     registry's single accessor read kokoroPackageInstalled (find_spec) alone,
     so kokoro and qwen could not produce this signal AT ALL — a package present
     on disk that genuinely will not import (#1944) looked perfectly usable and
     Model Manager never offered Repair.

     Kokoro is the engine under test here because its disk probe is mocked true
     above, which is what lets packageBroken's `packageOnDisk && …` half flip.
     The qwen half of the same regression is pinned on the pure predicate in
     tts/models-status.test.ts and on the accessor in
     tts/voice-engine-registry.test.ts. */
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPythonProbeCacheForTests();
    runtimeState.mockReturnValue('complete');
    getActiveSupervisor.mockReturnValue({ tripEvent: () => null, exhaustedEvent: () => false });
    findPython312.mockReturnValue(null);
    coquiPackageInstalledDisk.mockReturnValue(false);
  });

  it('kokoro_import_ok: false flags kokoro packageBroken even though find_spec says true', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      kokoroLoaded: false,
      kokoroPackageInstalled: true,
      kokoroImportOk: false,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.kokoro.packageBroken).toBe(true);
  });

  it('kokoroImportOk: null (the common value — nothing has loaded kokoro yet) falls back to find_spec', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      kokoroLoaded: false,
      kokoroPackageInstalled: true,
      kokoroImportOk: null,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.kokoro.packageBroken).toBe(false);
  });

  it('kokoroImportOk: null + find_spec false → packageBroken, exactly as before the split', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      kokoroLoaded: false,
      kokoroPackageInstalled: false,
      kokoroImportOk: null,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.kokoro.packageBroken).toBe(true);
  });

  it('kokoroImportOk: true outranks a find_spec false — a real import beats the probe', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      kokoroLoaded: false,
      kokoroPackageInstalled: false,
      kokoroImportOk: true,
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.kokoro.packageBroken).toBe(false);
  });

  it('sidecar unreachable → both signals unknown, never broken-confirmed', async () => {
    probeSidecarHealth.mockResolvedValue({ status: 'unreachable' });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.kokoro.packageBroken).toBe(false);
  });

  /* #2533 — qwenPackageInstalled forwards undefined (not a coerced false) when
     the wire omits qwen_package_installed and qwen isn't loaded (see the
     sidecar-health.ts fix and its own regression test in
     sidecar-health.test.ts's "qwenPackageInstalled (#2533)" describe block).
     This proves the fix reaches all the way through this route's composition
     into voice-engine-registry.ts's liveSpecPresent and classifyPackageFault's
     fail-open rule: an old sidecar that has never sent this field must not
     read as a confirmed-missing qwen package. */
  it('qwen_package_installed omitted from the wire, qwen not loaded → stays unfaulted (fail-open, not a false "missing")', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      kokoroLoaded: false,
      kokoroPackageInstalled: true,
      qwenLoaded: false,
      // qwenPackageInstalled deliberately omitted — the pre-#1965 sidecar shape.
    });

    const s = await computeModelsStatus('/repo');

    expect(s.engines.qwen.packageFault).toBe('ok');
    expect(s.engines.qwen.packageBroken).toBe(false);
  });
});
