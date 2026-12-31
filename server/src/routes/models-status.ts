/* GET /api/setup/models-status — the single client-facing voice-engine status
   payload. Does the I/O (disk probes, one /health probe, VRAM, runtime axes)
   then delegates the pure composition to buildModelsStatus. `computeModelsStatus`
   is exported so setup-readiness.ts derives its sidecar/tts badges from the SAME
   computation (no second source). */
import { Router } from 'express';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from '../http.js';
import {
  buildModelsStatus,
  type EngineProbeResult,
  type ModelsStatus,
  type RuntimeProcessState,
} from '../tts/models-status.js';
import { VOICE_ENGINES, type VoiceEngineId } from '../tts/voice-engine-registry.js';
import { runtimeState } from '../diagnostics/venv.js';
import { readRuntimeRebuildInfo } from '../tts/runtime-rebuild.js';
import { getRunningVenvBootstrapJob } from '../tts/venv-bootstrap.js';
import { readShownKokoroCpuReason } from '../tts/kokoro-cpu-reason.js';
import { jobForClient } from '../lan-paths.js';
import { probePython312Cached } from './setup-diagnosis.js';
import { probeSidecarHealth, type SidecarHealthResult } from './sidecar-health.js';
import { getActiveSupervisor } from '../tts/sidecar-supervisor.js';
import { getDeviceTotalVramMb } from '../gpu/device-total.js';
import { gpuLineLabel } from '../gpu/engine-device-state.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Map the sidecar/supervisor liveness to the runtime.process axis. */
function deriveProcess(input: {
  reachable: boolean;
  supervisorActive: boolean;
  supervisorTripped: boolean;
  supervisorExhausted: boolean;
  supervisorParked: boolean;
}): RuntimeProcessState {
  if (input.reachable) return 'ready';
  if (input.supervisorParked) return 'down'; // #433 — not crashed, not starting.
  if (input.supervisorTripped || input.supervisorExhausted) return 'crashed';
  if (input.supervisorActive) return 'starting';
  return 'down';
}

/* Build the human GPU string from the SINGLE /health probe result (+ the
   boot-time nvidia-smi total for the sidecar-down case). This deliberately does
   NOT call buildDiagnostics — computeModelsStatus must make exactly ONE
   probeSidecarHealth() call (setup-readiness.ts:119-127 documents a "no second
   probe" invariant; a second one here would re-fire the setLastKnown* side
   effects and double the Models-step probe count). */
function gpuDetail(health: Partial<SidecarHealthResult>, bootTotalMb: number | null): string {
  const gb = (mb: number | null | undefined) => (mb != null ? (mb / 1024).toFixed(1) : '?');
  if (health.status === 'reachable') {
    const total = health.vramTotalMb ?? bootTotalMb;
    const reserved = health.vramReservedMb ?? null;
    const cuda = health.device === 'cuda' || total != null;
    if (!cuda) return health.device ? `device: ${health.device}` : 'CPU — no GPU detected';
    const label = gpuLineLabel(health.devices);
    if (reserved != null && total != null) return `${label} · ${gb(reserved)} / ${gb(total)} GB reserved`;
    return total != null ? `${label} · ${gb(total)} GB` : `device: ${health.device}`;
  }
  // Sidecar down — fall back to the boot nvidia-smi total (sidecar-independent).
  return bootTotalMb != null ? `GPU · ~${gb(bootTotalMb)} GB (voice engine offline)` : 'CPU — no GPU detected';
}

export async function computeModelsStatus(repoRoot: string): Promise<ModelsStatus> {
  const installedOnDisk = runtimeState(repoRoot) === 'complete';
  const pythonFound = installedOnDisk ? true : probePython312Cached();
  const supervisor = getActiveSupervisor();
  const health: Partial<SidecarHealthResult> = installedOnDisk
    ? await probeSidecarHealth()
    : { status: 'unreachable' };
  const reachable = health.status === 'reachable';

  const engines = {} as Record<VoiceEngineId, EngineProbeResult>;
  for (const e of VOICE_ENGINES) {
    engines[e.id] = {
      packageOnDisk: e.packageInstalledOnDisk(repoRoot),
      weightsOnDisk: e.weightsPresentOnDisk(repoRoot),
      loaded: reachable ? e.liveLoaded(health) : false,
      /* #1965 — the real-import result and the find_spec probe are forwarded
         separately; buildModelsStatus decides which one governs. Sidecar down →
         both unknown (undefined), which can never read as broken. */
      importOk: reachable ? e.liveImportOk(health) : undefined,
      specPresent: reachable ? e.liveSpecPresent(health) : undefined,
    };
  }

  const { cardGuessed, ...rebuild } = await readRuntimeRebuildInfo(repoRoot);

  // GPU string + total from the SINGLE probe (no second buildDiagnostics probe).
  const bootTotalMb = getDeviceTotalVramMb();
  const job = getRunningVenvBootstrapJob();

  return buildModelsStatus({
    runtime: {
      installedOnDisk,
      pythonFound,
      process: deriveProcess({
        reachable,
        supervisorActive: supervisor !== null,
        supervisorTripped: supervisor?.tripEvent() != null,
        supervisorExhausted: supervisor?.exhaustedEvent() ?? false,
        supervisorParked: supervisor?.parked?.() != null,
      }),
      ...rebuild,
      job,
      // A running job has the plain build in place for a while; a verified CUDA session wins.
      kokoroCpuReason: readShownKokoroCpuReason(repoRoot, {
        live: {
          importOk: health.kokoroImportOk,
          packageInstalled: health.kokoroPackageInstalled,
        },
        cudaVerified: health.cudaVerified,
        jobRunning: job !== null,
      }),
    },
    engines,
    info: { gpu: gpuDetail(health, bootTotalMb), vramTotalMb: bootTotalMb },
    cardGuessed,
  });
}

export const modelsStatusRouter = Router();

modelsStatusRouter.get('/models-status', async (req: Request, res: Response) => {
  const status = await computeModelsStatus(REPO_ROOT);
  const { job } = status.runtime;
  if (job) status.runtime.job = jobForClient(req, job);
  res.json(status);
});
