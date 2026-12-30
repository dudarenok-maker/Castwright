/* fs-18 — GET /api/diagnostics aggregator. Each underlying probe is mocked so
   the per-check status derivation, the engine-aware analyzer/gemini rows, the
   one-probe-throws isolation, and the overall = worst-severity rule can be
   exercised in isolation. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const probeSidecarHealth = vi.fn();
const probeOllamaHealth = vi.fn();
const readGpuQueueState = vi.fn();
const probeFfmpeg = vi.fn();
const probeDiskSpace = vi.fn();
const getResolvedAnalysisEngine = vi.fn();
const getResolvedGeminiApiKey = vi.fn();

vi.mock('./sidecar-health.js', () => ({ probeSidecarHealth: () => probeSidecarHealth() }));
vi.mock('./ollama-health.js', () => ({ probeOllamaHealth: () => probeOllamaHealth() }));
vi.mock('./gpu-queue.js', () => ({ readGpuQueueState: () => readGpuQueueState() }));
vi.mock('../diagnostics/ffmpeg.js', () => ({ probeFfmpeg: () => probeFfmpeg() }));
vi.mock('../diagnostics/disk.js', () => ({
  probeDiskSpace: () => probeDiskSpace(),
  DISK_WARN_GB: 10,
  DISK_FAIL_GB: 2,
}));
vi.mock('../workspace/user-settings.js', () => ({
  getResolvedAnalysisEngine: () => getResolvedAnalysisEngine(),
  getResolvedGeminiApiKey: () => getResolvedGeminiApiKey(),
  readConfigOverrides: () => ({}),
}));
vi.mock('../workspace/paths.js', () => ({ WORKSPACE_ROOT: '/workspace' }));

import { diagnosticsRouter } from './diagnostics.js';

function makeApp() {
  const app = express();
  app.use('/api/diagnostics', diagnosticsRouter);
  return app;
}

/* Healthy defaults — individual tests override the one probe they care about. */
beforeEach(() => {
  vi.clearAllMocks();
  probeSidecarHealth.mockResolvedValue({
    status: 'reachable',
    url: 'http://localhost:9000',
    proxy: 'sidecar',
    device: 'cuda',
    vramReservedMb: 1024,
    vramTotalMb: 8192,
    qwenLoaded: true,
  });
  probeOllamaHealth.mockResolvedValue({
    status: 'reachable',
    url: 'http://localhost:11434',
    expectedModel: 'qwen3.5:4b',
    modelPulled: true,
    modelResident: true,
  });
  readGpuQueueState.mockResolvedValue({ queueDepth: 0, devices: [] });
  probeFfmpeg.mockReturnValue({ ffmpeg: true, ffprobe: true, version: '8.1', belowFloor: false, minimum: '6.0' });
  probeDiskSpace.mockResolvedValue({ status: 'ok', freeGb: 142, path: '/workspace' });
  getResolvedAnalysisEngine.mockReturnValue('local');
  getResolvedGeminiApiKey.mockReturnValue(null);
});

type Check = { id: string; status: string; detail: string };
const byId = (checks: Check[], id: string) => checks.find((c) => c.id === id)!;

describe('GET /api/diagnostics', () => {
  it('returns an all-ok board when every probe is healthy', async () => {
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(res.status).toBe(200);
    expect(res.body.overall).toBe('ok');
    expect(res.body.checks.map((c: Check) => c.id)).toEqual([
      'gpu',
      'sidecar',
      'asr',
      'analyzer',
      'gemini',
      'ffmpeg',
      'disk',
    ]);
    expect(byId(res.body.checks, 'sidecar').detail).toContain('qwen');
    /* The sidecar row is labelled "Voice engine" for users (not "TTS sidecar"). */
    expect(
      (res.body.checks as Array<{ id: string; label: string }>).find((c) => c.id === 'sidecar')!
        .label,
    ).toBe('Voice engine');
  });

  it('fails the gpu + sidecar rows when the sidecar is unreachable', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'unreachable',
      url: 'http://localhost:9000',
      proxy: 'sidecar',
      error: 'connection refused',
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'gpu').status).toBe('fail');
    expect(byId(res.body.checks, 'sidecar').status).toBe('fail');
    expect(res.body.overall).toBe('fail');
  });

  it('warns on tight VRAM headroom', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '',
      proxy: 'sidecar',
      device: 'cuda',
      vramReservedMb: 7800,
      vramTotalMb: 8192,
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'gpu').status).toBe('warn');
  });

  it('treats a CPU-only sidecar as ok (no GPU is not a failure)', async () => {
    /* CPU-only = device null AND no VRAM figures (torch.cuda.is_available() is
       false, so the sidecar reports no vramTotalMb). */
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '',
      proxy: 'sidecar',
      device: null,
      vramTotalMb: null,
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'gpu').status).toBe('ok');
    expect(byId(res.body.checks, 'gpu').detail).toMatch(/CPU/i);
  });

  it('reports cuda for a Qwen-on-GPU sidecar even when device is null (Coqui idle)', async () => {
    /* Regression: the GPU row used to key off the Coqui-only `device` field, so a
       Qwen run (Coqui not loaded → device null) showed "CPU — no GPU detected"
       despite VRAM figures proving CUDA is present. */
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '',
      proxy: 'sidecar',
      device: null,
      vramReservedMb: 3072,
      vramTotalMb: 8192,
      qwenLoaded: true,
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    const gpu = byId(res.body.checks, 'gpu');
    expect(gpu.status).toBe('ok');
    expect(gpu.detail).toMatch(/^cuda · /);
    expect(gpu.detail).toMatch(/8\.0 GB/);
    expect(gpu.detail).not.toMatch(/CPU/i);
  });

  it('names an AMD card rocm, not cuda (#6340)', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '',
      proxy: 'sidecar',
      device: null,
      vramReservedMb: 0,
      vramTotalMb: 38633,
      devices: { kokoro: 'cpu', coqui: 'rocm', qwen: 'rocm' },
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'gpu').detail).toBe('rocm · 0.0 / 37.7 GB reserved');
  });

  it('names an AMD card rocm with only Qwen on it (#6340)', async () => {
    probeSidecarHealth.mockResolvedValue({
      status: 'reachable',
      url: '',
      proxy: 'sidecar',
      device: 'cpu',
      vramReservedMb: 0,
      vramTotalMb: 38633,
      qwenLoaded: true,
      devices: { kokoro: 'cpu', coqui: 'cpu', qwen: 'rocm' },
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'gpu').detail).toBe('rocm · 0.0 / 37.7 GB reserved');
  });

  it('skips the Ollama analyzer check when the engine is Gemini', async () => {
    getResolvedAnalysisEngine.mockReturnValue('gemini');
    getResolvedGeminiApiKey.mockReturnValue('sk-key');
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'analyzer').status).toBe('ok');
    expect(byId(res.body.checks, 'analyzer').detail).toMatch(/not in use/i);
    expect(probeOllamaHealth).not.toHaveBeenCalled();
    expect(byId(res.body.checks, 'gemini').status).toBe('ok');
  });

  it('fails the gemini row when Gemini is selected but no key is set', async () => {
    getResolvedAnalysisEngine.mockReturnValue('gemini');
    getResolvedGeminiApiKey.mockReturnValue(null);
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'gemini').status).toBe('fail');
    expect(byId(res.body.checks, 'gemini').detail).toMatch(/GEMINI_API_KEY/);
    expect(res.body.overall).toBe('fail');
  });

  it('fails the analyzer row when local Ollama is unreachable', async () => {
    probeOllamaHealth.mockResolvedValue({ status: 'unreachable', url: '', error: 'down' });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'analyzer').status).toBe('fail');
  });

  it('warns the analyzer row when the expected model is not pulled', async () => {
    probeOllamaHealth.mockResolvedValue({
      status: 'reachable',
      url: '',
      expectedModel: 'qwen3.5:4b',
      modelPulled: false,
    });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'analyzer').status).toBe('warn');
  });

  /* ops-35 (#1877) — the board reports the version, and warns rather than
     fails below the support floor. */
  it('shows the ffmpeg version in the detail when both binaries are present', async () => {
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'ffmpeg').status).toBe('ok');
    expect(byId(res.body.checks, 'ffmpeg').detail).toBe('both present · ffmpeg 8.1');
  });

  it('WARNS (not fails) the ffmpeg row when the version is below the floor', async () => {
    probeFfmpeg.mockReturnValue({ ffmpeg: true, ffprobe: true, version: '4.4', belowFloor: true, minimum: '6.0' });
    const res = await request(makeApp()).get('/api/diagnostics');
    const row = byId(res.body.checks, 'ffmpeg');
    expect(row.status).toBe('warn');
    expect(row.detail).toContain('4.4');
    expect(row.detail).toContain('6.0');
  });

  it('omits the version from the detail when the banner is unparseable', async () => {
    probeFfmpeg.mockReturnValue({ ffmpeg: true, ffprobe: true, version: null, belowFloor: false, minimum: '6.0' });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'ffmpeg').detail).toBe('both present');
    expect(byId(res.body.checks, 'ffmpeg').status).toBe('ok');
  });

  it('fails the ffmpeg row when a binary is missing', async () => {
    probeFfmpeg.mockReturnValue({ ffmpeg: true, ffprobe: false, version: '8.1', belowFloor: false, minimum: '6.0' });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'ffmpeg').status).toBe('fail');
    expect(byId(res.body.checks, 'ffmpeg').detail).toMatch(/ffprobe/);
  });

  it('reflects the disk probe status', async () => {
    probeDiskSpace.mockResolvedValue({ status: 'warn', freeGb: 5, path: '/workspace' });
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(byId(res.body.checks, 'disk').status).toBe('warn');
    expect(byId(res.body.checks, 'disk').detail).toContain('5 GB');
  });

  it('degrades a single throwing probe to a fail row and still returns 200', async () => {
    probeDiskSpace.mockRejectedValue(new Error('statfs blew up'));
    const res = await request(makeApp()).get('/api/diagnostics');
    expect(res.status).toBe(200);
    expect(byId(res.body.checks, 'disk').status).toBe('fail');
    expect(byId(res.body.checks, 'disk').detail).toContain('statfs blew up');
    // The other checks are unaffected.
    expect(byId(res.body.checks, 'sidecar').status).toBe('ok');
  });

  describe('sidecar package-presence checks (engine-retier)', () => {
    it('fails the sidecar row when a standard engine package is missing (sidecar-confirmed)', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: 'http://localhost:9000',
        proxy: 'sidecar',
        device: 'cuda',
        vramReservedMb: 1024,
        vramTotalMb: 8192,
        qwenLoaded: false,
        qwenPackageInstalled: false,
        kokoroPackageInstalled: true,
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const sidecar = byId(res.body.checks, 'sidecar');
      expect(sidecar.status).toBe('fail');
      expect(sidecar.detail).toMatch(/qwen/i);
      // #1999 — a MISSING package points at installing it, not repairing it.
      expect(sidecar.detail).toMatch(/install/i);
      expect(res.body.overall).toBe('fail');
    });

    it('keeps the sidecar row ok when all standard package booleans are true', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: 'http://localhost:9000',
        proxy: 'sidecar',
        device: 'cuda',
        vramReservedMb: 1024,
        vramTotalMb: 8192,
        qwenLoaded: true,
        qwenPackageInstalled: true,
        kokoroPackageInstalled: true,
        coquiPackageInstalled: true,
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const sidecar = byId(res.body.checks, 'sidecar');
      expect(sidecar.status).toBe('ok');
    });

    it('does NOT fail the sidecar row when only the secondary (coqui) package is missing', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: 'http://localhost:9000',
        proxy: 'sidecar',
        device: 'cuda',
        vramReservedMb: 1024,
        vramTotalMb: 8192,
        qwenPackageInstalled: true,
        kokoroPackageInstalled: true,
        coquiPackageInstalled: false,
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const sidecar = byId(res.body.checks, 'sidecar');
      expect(sidecar.status).toBe('ok');
    });

    it('old-sidecar compat: kokoroPackageInstalled=undefined (old sidecar omitted it) → sidecar row ok, NOT fail', async () => {
      /* Regression: an older sidecar that omits kokoro_package_installed causes
         the proxy to forward undefined. The STANDARD_TTS filter is `e.pkg === false`
         so undefined must NOT trigger the package-missing path. */
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: 'http://localhost:9000',
        proxy: 'sidecar',
        device: 'cuda',
        vramReservedMb: 1024,
        vramTotalMb: 8192,
        qwenLoaded: false,
        qwenPackageInstalled: true,
        kokoroPackageInstalled: undefined, // old sidecar omitted this field
        // coquiPackageInstalled also absent → undefined
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const sidecar = byId(res.body.checks, 'sidecar');
      expect(sidecar.status).toBe('ok');
      expect(res.body.overall).toBe('ok');
    });

    describe('real-import signal + honest copy (#1965)', () => {
      /* This row used to read sidecar.<engine>PackageInstalled DIRECTLY,
         bypassing the voice-engine registry — so it was the one surface a
         registry-level honesty fix could never reach. It now goes through the
         same accessors models-status uses. */
      const reachable = (over: Record<string, unknown>) => ({
        status: 'reachable',
        url: 'http://localhost:9000',
        proxy: 'sidecar',
        device: 'cuda',
        vramReservedMb: 1024,
        vramTotalMb: 8192,
        qwenPackageInstalled: true,
        kokoroPackageInstalled: true,
        ...over,
      });

      it('kokoroImportOk false is reported even though find_spec says installed', async () => {
        // The #1944 shape: on the path this row reads, it was invisible before.
        probeSidecarHealth.mockResolvedValue(reachable({ kokoroImportOk: false }));
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.status).toBe('fail');
        expect(sidecar.detail).toMatch(/kokoro/i);
        expect(sidecar.detail).toMatch(/will not import/i);
      });

      it('qwenImportOk false is reported even though find_spec says installed', async () => {
        probeSidecarHealth.mockResolvedValue(reachable({ qwenImportOk: false }));
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.status).toBe('fail');
        expect(sidecar.detail).toMatch(/qwen/i);
        expect(sidecar.detail).toMatch(/will not import/i);
      });

      it('a MISSING package says "missing", not "not importable" — the copy matches what is detected', async () => {
        /* The old string claimed "package not importable" for a state the
           filter only ever reached via find_spec === false, i.e. the package
           was simply absent. Two different faults, two different remedies. */
        probeSidecarHealth.mockResolvedValue(reachable({ qwenPackageInstalled: false }));
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.detail).toMatch(/Qwen package missing/i);
        expect(sidecar.detail).not.toMatch(/importable/i);
      });

      it('package absent AND a load attempted → "missing" wins over "will not import"', async () => {
        /* The cell the case above cannot reach: it leaves qwenImportOk absent,
           so it only ever exercises importOk === undefined. Once ANYTHING has
           tried to load an engine whose package is genuinely not installed, the
           sidecar records importOk = false (the ImportError) AND find_spec
           false — both known, and pointing at the same single fault. "Missing"
           is the stronger and more actionable claim, so it must win; telling
           the operator to "repair" a package that was never installed sends
           them to the wrong remedy. */
        probeSidecarHealth.mockResolvedValue(
          reachable({ kokoroPackageInstalled: false, kokoroImportOk: false }),
        );
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.detail).toMatch(/Kokoro package missing/i);
        expect(sidecar.detail).not.toMatch(/will not import/i);
      });

      /* #1999 — "repair" is the wrong verb for a package that was never
         installed; the two faults must carry different verbs, on this row
         exactly as on the Setup checker. */
      it('a MISSING package points at installing it, never at repair', async () => {
        probeSidecarHealth.mockResolvedValue(reachable({ qwenPackageInstalled: false }));
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.detail).toMatch(/install in Model Manager/i);
        expect(sidecar.detail).not.toMatch(/repair/i);
      });

      it('a package that will not import still points at repair', async () => {
        probeSidecarHealth.mockResolvedValue(reachable({ qwenImportOk: false }));
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.detail).toMatch(/will not import — repair in Model Manager/i);
      });

      it('importOk true outranks a find_spec false — a real import beats the probe', async () => {
        probeSidecarHealth.mockResolvedValue(
          reachable({ kokoroPackageInstalled: false, kokoroImportOk: true }),
        );
        const res = await request(makeApp()).get('/api/diagnostics');
        expect(byId(res.body.checks, 'sidecar').status).toBe('ok');
      });

      it('importOk null (the common value — nothing loaded that engine yet) is never a fault on its own', async () => {
        probeSidecarHealth.mockResolvedValue(
          reachable({ kokoroImportOk: null, qwenImportOk: null }),
        );
        const res = await request(makeApp()).get('/api/diagnostics');
        expect(byId(res.body.checks, 'sidecar').status).toBe('ok');
      });

      it('Coqui stays OUT of this row — it is opt-in, so an uninstalled Coqui is not a fault', async () => {
        /* requirements/nvidia-cuda.txt:4 and amd-rocm.txt:7 both say Coqui is
           installed from the Model Manager, so including it here would fire on
           every install that deliberately never installed it. */
        probeSidecarHealth.mockResolvedValue(
          reachable({ coquiPackageInstalled: false, coquiImportOk: false }),
        );
        const res = await request(makeApp()).get('/api/diagnostics');
        const sidecar = byId(res.body.checks, 'sidecar');
        expect(sidecar.status).toBe('ok');
        expect(sidecar.detail).not.toMatch(/coqui/i);
      });
    });
  });

  describe('ASR (Whisper) row (srv-31)', () => {
    it('reports off when content-QA ASR is disabled (the default)', async () => {
      /* Default mock omits asrEnabled → ASR is off; never a failure. */
      const res = await request(makeApp()).get('/api/diagnostics');
      const asr = byId(res.body.checks, 'asr');
      expect(asr.status).toBe('ok');
      expect(asr.detail).toMatch(/off/i);
    });

    it('reports enabled · idle · device when ASR is on but not yet resident', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: '',
        proxy: 'sidecar',
        qwenLoaded: true,
        asrEnabled: true,
        asrLoaded: false,
        asrDevice: 'cpu',
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const asr = byId(res.body.checks, 'asr');
      expect(asr.status).toBe('ok');
      expect(asr.detail).toBe('enabled · idle · cpu');
    });

    it('reports enabled · resident · device when the Whisper model is loaded', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: '',
        proxy: 'sidecar',
        qwenLoaded: true,
        asrEnabled: true,
        asrLoaded: true,
        asrDevice: 'cuda',
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const asr = byId(res.body.checks, 'asr');
      expect(asr.status).toBe('ok');
      expect(asr.detail).toBe('enabled · resident · cuda');
    });

    it('warns when the Whisper model failed to load and content-QA ASR is on (#2131)', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: '',
        proxy: 'sidecar',
        qwenLoaded: true,
        asrEnabled: true,
        asrLoaded: false,
        asrDevice: 'cpu',
        asrLoadFailedModel: 'basee',
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const asr = byId(res.body.checks, 'asr');
      expect(asr.status).toBe('warn');
      expect(asr.detail).toContain('basee');
    });

    it('warns when the Whisper model failed to load even with content-QA ASR off (#2131)', async () => {
      /* Owner decision 4: the failure is engine state fixed for the running
         sidecar, not gated on SEG_ASR_ENABLED — caption export and clone
         ingest also call /transcribe and fail the same way. */
      probeSidecarHealth.mockResolvedValue({
        status: 'reachable',
        url: '',
        proxy: 'sidecar',
        qwenLoaded: true,
        asrEnabled: false,
        asrLoadFailedModel: 'basee',
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      const asr = byId(res.body.checks, 'asr');
      expect(asr.status).toBe('warn');
      expect(asr.detail).toContain('basee');
    });

    it('fails the ASR row when the voice engine is unreachable', async () => {
      probeSidecarHealth.mockResolvedValue({
        status: 'unreachable',
        url: '',
        proxy: 'sidecar',
        error: 'connection refused',
      });
      const res = await request(makeApp()).get('/api/diagnostics');
      expect(byId(res.body.checks, 'asr').status).toBe('fail');
    });
  });
});
