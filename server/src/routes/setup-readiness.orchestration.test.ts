/* fs-21 / fs-75 Part A — GET /api/setup/readiness route-handler orchestration.
   setup-readiness.test.ts only covers the pure buildSetupReadiness() mapper
   (field passthrough); setup-readiness.route.test.ts is a "live probe"
   integration smoke test that never mocks the individual probes. Neither
   exercises the ACTUAL orchestration wiring inside the route handler: the
   call order (diagnoseSidecar's result must feed into diagnoseTts) and how
   the route derives its diagnoseSidecar/diagnoseTts inputs from
   computeModelsStatus's output. A reorder or a mis-derived input would pass
   every existing test undetected.

   The sidecar/tts derivation itself moved to computeModelsStatus
   (models-status.ts, covered by models-status.route.test.ts's own "single
   probe" / "venv-gated probe" invariants) — this file mocks that function
   wholesale and asserts the route's OWN wiring on top of it: diagnoseSidecar
   feeding diagnoseTts, and the sidecarReachable / noEngineAtAll /
   anyEngineUsable / weightsMissingEngine / packageBroken derivations off a
   controlled ModelsStatus. The four pure diagnose*() decision functions are
   left genuine, so a wiring regression — not just a probe-shape regression —
   is what's under test. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PackageFault } from '../tts/models-status.js';

const computeModelsStatus = vi.fn();
const venvCorePackageInstalled = vi.fn();
const getActiveSupervisor = vi.fn();
const probeFfmpeg = vi.fn();
const probeOllamaHealth = vi.fn();
const getResolvedAnalysisEngine = vi.fn();
const getResolvedGeminiApiKey = vi.fn();
const getResolvedSetupCompletedAt = vi.fn();
const getResolvedOllamaModel = vi.fn();
const writeSetupCompletedAt = vi.fn();
const whisperGpuLibrary = vi.fn();

vi.mock('./models-status.js', () => ({ computeModelsStatus: (root: string) => computeModelsStatus(root) }));
vi.mock('../tts/venv-core-package.js', () => ({
  venvCorePackageInstalled: () => venvCorePackageInstalled(),
}));
vi.mock('../tts/sidecar-supervisor.js', () => ({ getActiveSupervisor: () => getActiveSupervisor() }));
vi.mock('../diagnostics/ffmpeg.js', () => ({ probeFfmpeg: () => probeFfmpeg() }));
vi.mock('./ollama-health.js', () => ({ probeOllamaHealth: () => probeOllamaHealth() }));
vi.mock('../tts/whisper-gpu-library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tts/whisper-gpu-library.js')>();
  return { ...actual, whisperGpuLibrary: () => whisperGpuLibrary() };
});
vi.mock('../workspace/user-settings.js', () => ({
  getResolvedAnalysisEngine: () => getResolvedAnalysisEngine(),
  getResolvedGeminiApiKey: () => getResolvedGeminiApiKey(),
  getResolvedSetupCompletedAt: () => getResolvedSetupCompletedAt(),
  writeSetupCompletedAt: (ts: string) => writeSetupCompletedAt(ts),
  readConfigOverrides: () => ({}),
}));
vi.mock('../config/ollama-resolved.js', () => ({
  getResolvedOllamaModel: () => getResolvedOllamaModel(),
}));

import { setupReadinessRouter } from './setup-readiness.js';

function makeApp() {
  const app = express();
  app.use('/api/setup', setupReadinessRouter);
  return app;
}

type EngineState = 'not-installed' | 'package-missing' | 'weights-missing' | 'ready' | 'loaded';

function engineStatus(state: EngineState, packageBroken = false, packageFault: PackageFault = 'ok') {
  return { state, packageBroken, packageFault };
}

/* Builds a controlled computeModelsStatus() return value. Defaults to an
   all-healthy system (venv present, sidecar reachable, kokoro ready and not
   broken, qwen/coqui not installed) — individual tests override just the
   axis they care about, mirroring diagnostics.test.ts's convention. */
function modelsStatus(overrides: {
  runtime?: Partial<{ installedOnDisk: boolean; pythonFound: boolean; process: string }>;
  engines?: Partial<Record<'kokoro' | 'qwen' | 'coqui', ReturnType<typeof engineStatus>>>;
  info?: Partial<{ gpu: string; vramTotalMb: number | null }>;
} = {}) {
  return {
    runtime: { installedOnDisk: true, pythonFound: true, process: 'ready', ...overrides.runtime },
    engines: {
      kokoro: engineStatus('ready'),
      qwen: engineStatus('not-installed'),
      coqui: engineStatus('not-installed'),
      ...overrides.engines,
    },
    info: { gpu: 'cuda', vramTotalMb: 8192, ...overrides.info },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  computeModelsStatus.mockResolvedValue(modelsStatus());
  venvCorePackageInstalled.mockReturnValue(true);
  getActiveSupervisor.mockReturnValue({
    tripEvent: () => null,
    exhaustedEvent: () => false,
  });
  probeFfmpeg.mockReturnValue({
    ffmpeg: true,
    ffprobe: true,
    version: '8.1',
    belowFloor: false,
    minimum: '6.0',
  });
  probeOllamaHealth.mockResolvedValue({
    status: 'reachable',
    modelPulled: true,
    pullable: [],
  });
  getResolvedAnalysisEngine.mockReturnValue('local');
  getResolvedGeminiApiKey.mockReturnValue(null);
  getResolvedSetupCompletedAt.mockReturnValue(null);
  getResolvedOllamaModel.mockReturnValue('qwen3.5:4b');
  whisperGpuLibrary.mockReturnValue('not-needed');
});

describe('GET /api/setup/readiness — orchestration wiring', () => {
  it('passes a RAM-limit trip on to the voice engine blocker (#6775)', async () => {
    getActiveSupervisor.mockReturnValue({
      tripEvent: () => ({ card: null, residentEngines: [], ramLimit: true }),
      exhaustedEvent: () => false,
    });
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(JSON.stringify(res.body.blockers.sidecar)).toMatch(/RAM limit/);
  });

  it('a parked voice engine reads as "runtime not set up", not as gave up (#433)', async () => {
    getActiveSupervisor.mockReturnValue({
      tripEvent: () => null,
      exhaustedEvent: () => true,
      parked: () => 'The voice engine runtime is not installed yet.',
    });
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(res.body.blockers.sidecar.cause).toBe('venv-missing');
  });

  it('an engine parked for a runtime update reads as updating, not "not set up" (#433)', async () => {
    getActiveSupervisor.mockReturnValue({
      tripEvent: () => null,
      exhaustedEvent: () => false,
      parked: () => 'The voice engine runtime is being updated.',
    });
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(res.body.blockers.sidecar.cause).toBe('venv-updating');
    expect(res.body.ready).toBe(false);
  });

  it('sanity: an all-healthy system reports ready:true', async () => {
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(res.status).toBe(200);
    expect(res.body.ready).toBe(true);
    expect(res.body.blockers.sidecar.cause).toBe('pass');
    expect(res.body.blockers.tts.cause).toBe('pass');
    expect(res.body.info.vramTotalMb).toBe(8192);
  });

  /* ops-35 (#1877) invariant 4 — THE load-bearing promise of the ffmpeg floor:
     a below-floor ffmpeg warns and does not block. This has to run through the
     real route, because `ready` is computed in setup-readiness.ts:96 and a unit
     test that re-implements `every(pass || warn)` locally proves nothing —
     flipping that line to `every(pass)` must fail HERE. */
  it('a below-floor ffmpeg warns WITHOUT blocking readiness — ready stays true', async () => {
    probeFfmpeg.mockReturnValue({
      ffmpeg: true,
      ffprobe: true,
      version: '4.4',
      belowFloor: true,
      minimum: '6.0',
    });
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(res.status).toBe(200);
    expect(res.body.blockers.ffmpeg.status).toBe('warn');
    expect(res.body.blockers.ffmpeg.cause).toBe('ffmpeg-too-old');
    expect(res.body.blockers.ffmpeg.message).toContain('4.4');
    // The whole point: untested is not broken.
    expect(res.body.ready).toBe(true);
  });

  it('in a container a missing ffmpeg keeps the app locked and offers the install (#433)', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    probeFfmpeg.mockReturnValue({
      ffmpeg: false,
      ffprobe: false,
      version: null,
      belowFloor: false,
      minimum: '6.0',
    });
    try {
      const res = await request(makeApp()).get('/api/setup/readiness');
      expect(res.body.ready).toBe(false);
      expect(res.body.blockers.ffmpeg).toMatchObject({
        status: 'fail',
        action: { kind: 'ffmpeg-install' },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a MISSING ffmpeg still blocks readiness — absence outranks staleness', async () => {
    probeFfmpeg.mockReturnValue({
      ffmpeg: false,
      ffprobe: true,
      version: null,
      belowFloor: false,
      minimum: '6.0',
    });
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(res.body.blockers.ffmpeg.status).toBe('fail');
    expect(res.body.ready).toBe(false);
  });

  it("feeds diagnoseSidecar()'s result into diagnoseTts() — a venv-missing sidecar diagnosis surfaces as tts:sidecar-blocked, not an independently-computed tts verdict", async () => {
    /* Regression this catches: if the route stopped threading `sidecar` into
       diagnoseTts(sidecar, ...) — e.g. computed tts from raw engine states
       independently, or reordered the calls so tts ran first without the
       sidecar result available — the tts blocker would NOT come back as
       'sidecar-blocked' even though the sidecar itself is broken; it would
       fall through to whatever the (irrelevant, in this scenario) engine
       states say instead (here: 'pass', since Kokoro is 'ready' per the
       beforeEach default). */
    computeModelsStatus.mockResolvedValue(modelsStatus({
      runtime: { installedOnDisk: false, pythonFound: true, process: 'down' },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.sidecar.status).toBe('fail');
    expect(res.body.blockers.sidecar.cause).toBe('venv-missing');
    expect(res.body.blockers.tts.status).toBe('fail');
    expect(res.body.blockers.tts.cause).toBe('sidecar-blocked');
    expect(res.body.ready).toBe(false);
  });

  it('derives sidecarReachable from runtime.process === "ready" — a reachable-but-package-broken sidecar reads as sidecar:pass (NOT unreachable-transient), with the broken engine surfacing via tts:package-broken', async () => {
    /* Deliberate behavior change vs. the pre-fs-75 code (Finding 2): the old
       route derived sidecarReachable from a DiagnosticsCheck that reported
       warn/fail (so "not ok") whenever a package was live-broken, which made
       an actually-running sidecar read as 'unreachable-transient' ("starting
       up") — wrong. models.runtime.process === 'ready' is true here because
       the sidecar genuinely IS up; the broken engine is surfaced through
       models.engines.kokoro.packageBroken -> tts's package-broken cause
       instead, which is the more accurate signal. */
    computeModelsStatus.mockResolvedValue(modelsStatus({
      runtime: { installedOnDisk: true, pythonFound: true, process: 'ready' },
      engines: {
        kokoro: engineStatus('ready', true, 'broken'), // disk-ready but live-confirmed broken
        qwen: engineStatus('not-installed'),
        coqui: engineStatus('not-installed'),
      },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.sidecar.status).toBe('pass');
    expect(res.body.blockers.sidecar.cause).not.toBe('unreachable-transient');
    expect(res.body.blockers.tts.status).toBe('fail');
    expect(res.body.blockers.tts.cause).toBe('package-broken');
  });

  /* #1999 review — a state this route COULD reach before this PR but silently
     mis-reported: packageBroken is gated on packageOnDisk (state === 'ready'),
     so an engine in 'package-missing' state (disk says package absent, weights
     present) always had packageBroken === false, no matter what the LIVE
     signals said — the boolean literally cannot fire outside 'ready'.
     packageFault has no such gate: it reads importOk/specPresent directly, so
     a live-confirmed import failure on a disk-absent package now surfaces
     here too. Before this PR, this exact input (no engine not-installed, no
     engine weights-missing, nothing usable, nothing live-CONFIRMED-broken by
     the old boolean) fell through every branch to the generic 'pass' —
     claiming a voice engine was ready when none was. This is a genuine,
     deliberate widening: the two package-missing-with-a-real-import-failure
     surfaces (this one and the Admin console's diagnostics row, which never
     gated on disk at all) can no longer disagree. */
  it('a package-missing engine that is ALSO live-confirmed broken now fails tts, instead of silently passing', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      engines: {
        kokoro: engineStatus('package-missing', false, 'broken'), // packageBroken false (disk-gated); packageFault broken (live-confirmed)
        qwen: engineStatus('not-installed'),
        coqui: engineStatus('not-installed'),
      },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.tts.status).toBe('fail');
    expect(res.body.blockers.tts.cause).toBe('package-broken');
    expect(res.body.blockers.tts.message).toMatch(/Kokoro/i);
  });

  /* #2010 (Major 3) — the paired "missing" case for the "broken" one two tests
     above. The PR that introduced the widening (commit 299659b6) pinned only
     the `importOk === false` shape; independent review found the widening
     actually flips FOUR of eighteen input cells, and the one this PR's own
     tests missed is the DOMINANT real-world shape: `importOk === undefined`
     (nothing has attempted the import — the documented common value) with
     `specPresent === false` (the package is absent). That is the everyday
     "kokoro package gone" state, not an edge case. Mitigating: anyEngineUsable
     is already false here too, so this introduces no new false positive —
     only the correct fail replaces a wrong-and-silent pass. */
  it('a package-missing engine that the live probe ALSO confirms missing (the common shape — nothing attempted, spec absent) now fails tts too', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      engines: {
        kokoro: engineStatus('package-missing', false, 'missing'), // packageBroken false (disk-gated); packageFault missing (live-confirmed)
        qwen: engineStatus('not-installed'),
        coqui: engineStatus('not-installed'),
      },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.tts.status).toBe('fail');
    expect(res.body.blockers.tts.cause).toBe('package-broken');
    expect(res.body.blockers.tts.message).toMatch(/Kokoro package is missing/i);
  });

  it('derives weightsMissingEngine from models.engines — a weights-missing kokoro with nothing else usable surfaces as tts:weights-missing', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      engines: {
        kokoro: engineStatus('weights-missing'),
        qwen: engineStatus('not-installed'),
        coqui: engineStatus('not-installed'),
      },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.tts.status).toBe('fail');
    expect(res.body.blockers.tts.cause).toBe('weights-missing');
  });

  it('anyEngineUsable off a DIFFERENT engine masks a broken/missing one — a usable qwen alongside a weights-missing kokoro surfaces tts:pass', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      engines: {
        kokoro: engineStatus('weights-missing'),
        qwen: engineStatus('ready'),
        coqui: engineStatus('not-installed'),
      },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.tts.status).toBe('pass');
  });

  it('noEngineAtAll — every engine not-installed surfaces tts:no-engine-installed', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      engines: {
        kokoro: engineStatus('not-installed'),
        qwen: engineStatus('not-installed'),
        coqui: engineStatus('not-installed'),
      },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.blockers.tts.status).toBe('fail');
    expect(res.body.blockers.tts.cause).toBe('no-engine-installed');
  });

  it('surfaces info.gpu and info.vramTotalMb straight from computeModelsStatus', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      info: { gpu: 'cuda · 1.2/8.0 GB', vramTotalMb: 8192 },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.info.gpu).toBe('cuda · 1.2/8.0 GB');
    expect(res.body.info.vramTotalMb).toBe(8192);
  });

  it('surfaces a null vramTotalMb when there is no GPU', async () => {
    computeModelsStatus.mockResolvedValue(modelsStatus({
      info: { gpu: 'CPU — no GPU detected', vramTotalMb: null },
    }));

    const res = await request(makeApp()).get('/api/setup/readiness');

    expect(res.body.info.vramTotalMb).toBeNull();
  });

  it('calls computeModelsStatus exactly once per request', async () => {
    await request(makeApp()).get('/api/setup/readiness');

    expect(computeModelsStatus).toHaveBeenCalledTimes(1);
  });
});

/* #6319 — how the speech check is set, and what the machine has for it. */
describe('GET /api/setup/readiness — speechCheck', () => {
  const LIBRARIES = ['not-needed', 'present', 'missing', 'unsupported'] as const;
  const MODES = [
    { mode: 'off', enabled: 'false', device: 'cuda' },
    { mode: 'cpu', enabled: 'true', device: 'cpu' },
    { mode: 'gpu', enabled: 'true', device: 'cuda:1' },
  ] as const;

  let venvDir: string;
  beforeEach(() => {
    venvDir = mkdtempSync(join(tmpdir(), 'readiness-speech-'));
    vi.stubEnv('SIDECAR_VENV_DIR', venvDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(venvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe.each(MODES)('mode $mode', ({ mode: set, enabled, device }) => {
    it.each(LIBRARIES)('reports the library as %s', async (library) => {
      /* No build for this processor: Whisper runs on the CPU whatever is set. */
      const mode = set === 'gpu' && library === 'unsupported' ? 'cpu' : set;
      vi.stubEnv('SEG_ASR_ENABLED', enabled);
      vi.stubEnv('ASR_DEVICE', device);
      whisperGpuLibrary.mockReturnValue(library);
      const res = await request(makeApp()).get('/api/setup/readiness');
      expect(res.body.speechCheck).toEqual({ mode, library });
    });
  });

  /* A runtime without a stamp was built by hand and may have its own CUDA 12
     libraries, so the setting is all there is to say about it. */
  it.each([
    ['cpu', 'cpu'],
    ['amd', 'cpu'],
    ['apple', 'cpu'],
    ['nvidia', 'gpu'],
    [null, 'gpu'],
  ] as const)('the card chosen on a runtime stamped %s reads mode %s', async (profile, mode) => {
    if (profile) writeFileSync(join(venvDir, '.venv-stamp.json'), JSON.stringify({ profile }));
    vi.stubEnv('SEG_ASR_ENABLED', 'true');
    vi.stubEnv('ASR_DEVICE', 'cuda');
    whisperGpuLibrary.mockReturnValue('not-needed');
    const res = await request(makeApp()).get('/api/setup/readiness');
    expect(res.body.speechCheck).toEqual({ mode, library: 'not-needed' });
  });

  it('a missing library does not change ready', async () => {
    vi.stubEnv('SEG_ASR_ENABLED', 'true');
    vi.stubEnv('ASR_DEVICE', 'cuda');
    whisperGpuLibrary.mockReturnValue('present');
    const withLibrary = await request(makeApp()).get('/api/setup/readiness');
    whisperGpuLibrary.mockReturnValue('missing');
    const without = await request(makeApp()).get('/api/setup/readiness');
    expect(withLibrary.body.ready).toBe(true);
    expect(without.body.ready).toBe(true);
    expect(without.body.speechCheck.library).toBe('missing');
  });
});
