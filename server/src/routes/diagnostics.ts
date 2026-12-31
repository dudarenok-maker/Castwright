/* fs-18 — GET /api/diagnostics. One aggregator that fans out to every health
   probe the operator runs by hand today (sidecar reachability + resident
   models + VRAM, analyzer connectivity, ffmpeg/ffprobe, free disk) and returns
   a single green/amber/red board. Powers the all-users Admin watch console
   (src/views/admin.tsx) + the top-bar status dot.

   Reuses the in-process probe helpers extracted from the dedicated health
   routes (no HTTP self-calls): probeSidecarHealth / probeOllamaHealth /
   readGpuQueueState, plus the two net-new probes (ffmpeg, disk). Each check
   runs under its own try/catch so one slow or throwing probe degrades to a
   single `fail` row rather than 500ing the whole board. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { probeSidecarHealth } from './sidecar-health.js';
import { probeOllamaHealth } from './ollama-health.js';
import { readGpuQueueState } from './gpu-queue.js';
import { gpuLineLabel } from '../gpu/engine-device-state.js';
import { probeFfmpeg } from '../diagnostics/ffmpeg.js';
import { probeDiskSpace, DISK_WARN_GB, DISK_FAIL_GB } from '../diagnostics/disk.js';
import {
  getResolvedAnalysisEngine,
  getResolvedGeminiApiKey,
} from '../workspace/user-settings.js';
import { WORKSPACE_ROOT } from '../workspace/paths.js';
import { readinessSeverity } from '../tts/engine-presence.js';
import { VOICE_ENGINES, type VoiceEngineId } from '../tts/voice-engine-registry.js';
import type { EngineId } from '../tts/engine-health.js';
import { classifyPackageFault } from '../tts/models-status.js';
import { textForClient } from '../lan-paths.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export type CheckId = 'gpu' | 'sidecar' | 'asr' | 'analyzer' | 'gemini' | 'ffmpeg' | 'disk';

export interface DiagnosticsCheck {
  id: CheckId;
  label: string;
  status: CheckStatus;
  /* Human-readable technical line, e.g. "cuda · 1.2 / 8.0 GB reserved". */
  detail: string;
  /* Optional machine value the UI can render compactly (GB free, etc.). */
  value?: string | number | null;
}

export interface DiagnosticsResponse {
  ts: string;
  overall: CheckStatus;
  checks: DiagnosticsCheck[];
}

export const diagnosticsRouter = Router();

const RANK: Record<CheckStatus, number> = { ok: 0, warn: 1, fail: 2 };

function worst(checks: DiagnosticsCheck[]): CheckStatus {
  return checks.reduce<CheckStatus>(
    (acc, c) => (RANK[c.status] > RANK[acc] ? c.status : acc),
    'ok',
  );
}

/* Run a single check body, collapsing any throw to a fail row so the board
   always returns 200 with a complete check list. */
async function runCheck(
  id: CheckId,
  label: string,
  body: () => Promise<DiagnosticsCheck> | DiagnosticsCheck,
): Promise<DiagnosticsCheck> {
  try {
    return await body();
  } catch (e) {
    return { id, label, status: 'fail', detail: (e as Error).message || 'probe failed' };
  }
}

function fmtGb(mb: number | null | undefined): string {
  return mb == null ? '?' : (mb / 1024).toFixed(1);
}

export async function buildDiagnostics(opts?: { skip?: CheckId[] }): Promise<DiagnosticsResponse> {
  /* Probe the sidecar once and reuse it for both the sidecar row AND the GPU
     row — the sidecar /health is where VRAM figures come from. */
  const sidecar = await probeSidecarHealth().catch(
    (e: Error) => ({ status: 'unreachable' as const, url: '', proxy: 'sidecar' as const, error: e.message }),
  );
  const engine = getResolvedAnalysisEngine();
  /* Callers that only need a subset of checks (e.g. GET /api/setup/readiness,
     which re-derives its own ffmpeg/analyzer diagnosis from richer data than
     a DiagnosticsCheck row exposes) can skip the rest so this aggregator
     doesn't pay for a probe whose result gets thrown away. Default (no skip)
     preserves the full board for GET /api/diagnostics and any other caller. */
  const skip = new Set(opts?.skip ?? []);

  const checkDefs: {
    id: CheckId;
    label: string;
    body: () => Promise<DiagnosticsCheck> | DiagnosticsCheck;
  }[] = [
    // GPU / VRAM headroom — derived from the sidecar's torch CUDA figures.
    { id: 'gpu', label: 'GPU / VRAM', body: async () => {
      if (sidecar.status !== 'reachable') {
        return {
          id: 'gpu',
          label: 'GPU / VRAM',
          status: 'fail',
          detail: 'sidecar unreachable — cannot read VRAM',
        };
      }
      const device = sidecar.device ?? null;
      const reserved = sidecar.vramReservedMb;
      const total = sidecar.vramTotalMb;
      /* CUDA presence is engine-independent: the sidecar reports vramTotalMb iff
         torch.cuda.is_available() (see _cuda_vram_mb). Don't key off the `device`
         field alone — it only reflects the Coqui engine and only when Coqui is
         loaded, so a Qwen-only run (Coqui idle) reports device=null while the GPU
         is plainly in use. */
      const cudaPresent = device === 'cuda' || total != null;
      if (!cudaPresent) {
        return {
          id: 'gpu',
          label: 'GPU / VRAM',
          status: 'ok',
          detail: device ? `device: ${device}` : 'CPU — no GPU detected',
        };
      }
      const queue = await readGpuQueueState();
      const ratio = reserved != null && total != null && total > 0 ? reserved / total : null;
      const status: CheckStatus = ratio != null && ratio > 0.85 ? 'warn' : 'ok';
      const detail =
        `${gpuLineLabel(sidecar.devices)} · ${fmtGb(reserved)} / ${fmtGb(total)} GB reserved` +
        (queue.queueDepth > 0 ? ` · ${queue.queueDepth} queued` : '');
      return {
        id: 'gpu',
        label: 'GPU / VRAM',
        status,
        detail,
        value: total != null ? `${fmtGb(reserved)}/${fmtGb(total)} GB` : null,
      };
    } },

    // Voice engine (TTS sidecar) reachability + resident models.
    { id: 'sidecar', label: 'Voice engine', body: () => {
      if (sidecar.status !== 'reachable') {
        return {
          id: 'sidecar',
          label: 'Voice engine',
          status: 'fail',
          detail: sidecar.error || 'unreachable',
        };
      }
      const resident: string[] = [];
      if (sidecar.modelLoaded) resident.push('coqui');
      if (sidecar.kokoroLoaded) resident.push('kokoro');
      if (sidecar.qwenLoaded) resident.push('qwen');

      /* Check the standard TTS engines for a sidecar-confirmed unusable
         package. #1965 — this reads the voice-engine registry's live accessors
         rather than `sidecar.<engine>PackageInstalled` directly, so it inherits
         the real-import signal (`*_import_ok`) exactly like models-status does.
         Before that it bypassed the registry entirely, and so was the one
         surface a registry-level fix could never reach.

         Coqui is deliberately NOT in this list. It is opt-in — see
         requirements/nvidia-cuda.txt:4 and amd-rocm.txt:7, "install it from the
         Model Manager" — so including it would fire this row on every install
         that quite deliberately never installed Coqui. */
      const STANDARD_TTS: { engine: EngineId & VoiceEngineId; name: string }[] = [
        { engine: 'kokoro', name: 'Kokoro' },
        { engine: 'qwen', name: 'Qwen' },
      ];
      /* Two distinct faults, and the copy must not conflate them (the old
         string said "not importable" for what the filter actually detected,
         which was a MISSING package):
           - find_spec says false → the package is simply not installed.
           - find_spec unknown/true but a real import raised → present but
             broken (#1944).
         Unknown on both axes is never a fault — see the fail-open rule at
         voice-engine-registry.ts:26-29.

         #1999 — the precedence order this used to spell out inline now lives
         once in classifyPackageFault (tts/models-status.ts), shared with the
         Setup checker (setup-diagnosis.ts) so the two surfaces can't disagree
         about which fault a given engine has. Each fault gets its own verb:
         "missing" points at installing it; "will not import" keeps pointing
         at Model Manager repair — "repair" is the wrong verb for a package
         that was never installed. */
      const broken = STANDARD_TTS.flatMap((e) => {
        const entry = VOICE_ENGINES.find((v) => v.id === e.engine);
        if (!entry) return [];
        const fault = classifyPackageFault(entry.liveImportOk(sidecar), entry.liveSpecPresent(sidecar));
        if (fault === 'missing') {
          return [{ ...e, phrase: `${e.name} package missing — install in Model Manager` }];
        }
        if (fault === 'broken') {
          return [{ ...e, phrase: `${e.name} package will not import — repair in Model Manager` }];
        }
        return [];
      });
      if (broken.length > 0) {
        const sev: CheckStatus = broken
          .map((e) =>
            readinessSeverity({ engine: e.engine, state: 'package-missing', sidecarConfirmed: true }),
          )
          .includes('block')
          ? 'fail'
          : 'warn';
        return {
          id: 'sidecar',
          label: 'Voice engine',
          status: sev,
          detail: `reachable · ${broken.map((e) => e.phrase).join(', ')}`,
          value: resident.join(', ') || null,
        };
      }

      return {
        id: 'sidecar',
        label: 'Voice engine',
        status: 'ok',
        detail: resident.length ? `reachable · ${resident.join(', ')}` : 'reachable · no model resident',
        value: resident.join(', ') || null,
      };
    } },

    // ASR (Whisper) content-QA engine (srv-31). Display-only — it loads lazily
    // on /transcribe and idle-evicts, so there's no Load/Stop here. OFF unless
    // SEG_ASR_ENABLED, in which case we surface whether it's resident + device;
    // a load failure warns even with content-QA off (#2131). Never a `fail`
    // row: an idle (not-yet-loaded) ASR is the normal state.
    { id: 'asr', label: 'ASR (Whisper)', body: () => {
      if (sidecar.status !== 'reachable') {
        return {
          id: 'asr',
          label: 'ASR (Whisper)',
          status: 'fail',
          detail: 'voice engine unreachable — cannot read ASR state',
        };
      }
      // #2131 — the sidecar reports the name of the Whisper model that last
      // failed to load (sticky for the running process). `warn`, never `fail`,
      // and shown whatever SEG_ASR_ENABLED is: caption export and clone
      // ingest also call /transcribe (owner decision 4).
      if (sidecar.asrLoadFailedModel != null) {
        return {
          id: 'asr',
          label: 'ASR (Whisper)',
          status: 'warn',
          detail: `model "${sidecar.asrLoadFailedModel}" failed to load`,
        };
      }
      if (!sidecar.asrEnabled) {
        return {
          id: 'asr',
          label: 'ASR (Whisper)',
          status: 'ok',
          detail: 'off — content-QA disabled',
        };
      }
      const device = sidecar.asrDevice ?? 'cpu';
      return {
        id: 'asr',
        label: 'ASR (Whisper)',
        status: 'ok',
        detail: sidecar.asrLoaded
          ? `enabled · resident · ${device}`
          : `enabled · idle · ${device}`,
        value: sidecar.asrLoaded ? device : null,
      };
    } },

    // Analyzer (Ollama) connectivity — only meaningful when the local engine
    // is selected; with Gemini it's not in use and never a failure.
    { id: 'analyzer', label: 'Analyzer (Ollama)', body: async () => {
      if (engine !== 'local') {
        return {
          id: 'analyzer',
          label: 'Analyzer (Ollama)',
          status: 'ok',
          detail: `not in use (engine: ${engine})`,
        };
      }
      const ollama = await probeOllamaHealth();
      if (ollama.status !== 'reachable') {
        return {
          id: 'analyzer',
          label: 'Analyzer (Ollama)',
          status: 'fail',
          detail: ollama.error || 'unreachable',
        };
      }
      if (!ollama.modelPulled) {
        return {
          id: 'analyzer',
          label: 'Analyzer (Ollama)',
          status: 'warn',
          detail: `reachable · model "${ollama.expectedModel}" not pulled`,
        };
      }
      return {
        id: 'analyzer',
        label: 'Analyzer (Ollama)',
        status: 'ok',
        detail: ollama.modelResident
          ? `reachable · ${ollama.expectedModel} resident`
          : `reachable · ${ollama.expectedModel} pulled`,
        value: ollama.expectedModel ?? null,
      };
    } },

    // Gemini config presence (no live call) — only fails when Gemini is the
    // selected engine but no key is configured.
    { id: 'gemini', label: 'Analyzer (Gemini)', body: () => {
      const hasKey = getResolvedGeminiApiKey() != null;
      if (engine !== 'gemini') {
        return {
          id: 'gemini',
          label: 'Analyzer (Gemini)',
          status: 'ok',
          detail: hasKey ? 'not in use · API key configured' : 'not in use',
        };
      }
      return hasKey
        ? { id: 'gemini', label: 'Analyzer (Gemini)', status: 'ok', detail: 'API key configured' }
        : {
            id: 'gemini',
            label: 'Analyzer (Gemini)',
            status: 'fail',
            detail: 'GEMINI_API_KEY not set',
          };
    } },

    // ffmpeg + ffprobe presence on PATH.
    { id: 'ffmpeg', label: 'ffmpeg / ffprobe', body: () => {
      const { ffmpeg, ffprobe, version, belowFloor, minimum } = probeFfmpeg();
      if (ffmpeg && ffprobe) {
        /* ops-35: surface the version — the audio path parses ffmpeg's
           loudnorm output, so "which ffmpeg" is a support question we get
           asked. Below the floor warns rather than fails: untested, not
           broken. */
        const detail = version ? `both present · ffmpeg ${version}` : 'both present';
        if (belowFloor) {
          return {
            id: 'ffmpeg',
            label: 'ffmpeg / ffprobe',
            status: 'warn',
            detail: `${detail} — older than the supported ${minimum}+`,
          };
        }
        return { id: 'ffmpeg', label: 'ffmpeg / ffprobe', status: 'ok', detail };
      }
      const missing = [!ffmpeg && 'ffmpeg', !ffprobe && 'ffprobe'].filter(Boolean).join(' + ');
      return {
        id: 'ffmpeg',
        label: 'ffmpeg / ffprobe',
        status: 'fail',
        detail: `${missing} not found on PATH`,
      };
    } },

    // Free disk on the workspace volume.
    { id: 'disk', label: 'Free disk', body: async () => {
      const probe = await probeDiskSpace(WORKSPACE_ROOT);
      const detail =
        probe.status === 'fail'
          ? `${probe.freeGb} GB free — below ${DISK_FAIL_GB} GB`
          : probe.status === 'warn'
            ? `${probe.freeGb} GB free — below ${DISK_WARN_GB} GB`
            : `${probe.freeGb} GB free`;
      return { id: 'disk', label: 'Free disk', status: probe.status, detail, value: probe.freeGb };
    } },
  ];

  const checks = await Promise.all(
    checkDefs.filter((c) => !skip.has(c.id)).map((c) => runCheck(c.id, c.label, c.body)),
  );

  return {
    ts: new Date().toISOString(),
    overall: worst(checks),
    checks,
  };
}

diagnosticsRouter.get('/', async (req: Request, res: Response) => {
  const out = await buildDiagnostics();
  res.json({
    ...out,
    checks: out.checks.map((c) => ({
      ...c,
      detail: typeof c.detail === 'string' ? textForClient(req, c.detail) : c.detail,
    })),
  });
});
