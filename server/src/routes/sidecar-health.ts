/* Sidecar health proxy. The Generate screen polls this every 30s so the
   user can see "Sidecar: connected / unreachable / slow" right next to the
   Engine label, without waiting until a chapter actually fails. The server
   knows the LOCAL_TTS_URL env var; the frontend doesn't, so the indirection
   lives here. */

import { RAM_LIMIT_ADVICE } from '../tts/restart-breadcrumb.js';
import { Router } from 'express';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request, Response } from '../http.js';
import {
  getCachedCatalogAudit,
  getLastCatalogAuditOutcome,
  runCatalogAudit,
} from '../tts/coqui-catalog-audit.js';
import {
  getResolvedSidecarUrl,
  setLastKnownQwenInstallState,
  setLastKnownCoquiInstallState,
  type QwenInstallState,
  type CloneEngineInstallState,
} from '../workspace/user-settings.js';
import { detectCoquiInstallStateOnDisk, coquiWeightsPresent } from '../tts/coqui-install-detect.js';
import { setLastKnownCoquiVersion } from '../tts/coqui-version-state.js';
import { asrEnabled } from '../tts/segment-asr-qa.js';
import {
  getActiveSupervisor,
  isTtsGivenUp,
  SidecarHoldRefusedError,
} from '../tts/sidecar-supervisor.js';
import { getCoquiExtrasNotice } from '../tts/coqui-extras-autoinstall.js';
import { getWhisperGpuNotice } from '../tts/whisper-gpu-notice.js';
import { setLastKnownVram } from '../gpu/vram-state.js';
import {
  setLastKnownEngineDevices,
  type SidecarDeviceFamily,
  type SidecarDeviceMap,
} from '../gpu/engine-device-state.js';
import { TRACKED_ENGINES } from '../gpu/tracked-engines.js';
import { withCapacityRetry, createHardTimeoutAbortReason } from '../gpu/capacity-retry.js';
import { NoCapacityError } from '../tts/tts-errors.js';
import { setProbeSidecarHealthProvider } from '../gpu/sidecar-health-gate.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';

export const sidecarHealthRouter = Router();

/* server/src/routes/sidecar-health.ts → repo root is three levels up. Mirrors
   routes/coqui-install.ts's REPO_ROOT resolution — needed here too because
   the health-poll refresh below FALLS BACK to re-probing coqui's WEIGHTS
   presence off this repo's disk when the wire body doesn't carry
   `coqui_weights_present` (an older sidecar) or omits `coqui_package_installed`
   entirely (see deriveCoquiInstallState). This local probe only agrees with
   reality when the sidecar's venv is on this same box — a caveat the wire
   field (Task 20 fix round 1) closes for any sidecar new enough to send it. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/* Short by design — a hung sidecar shouldn't pin a UI polling request. The
   sidecar's /health route is a trivial dict return that responds in <50ms
   under normal load, so 2s is a generous ceiling that still surfaces a
   stuck/loaded process as "unreachable". */
const PROBE_TIMEOUT_MS = 2_000;

/* Cold-loading XTTS v2 from disk takes 30–60s on a warm CPU/GPU and can spike
   to ~90s on first ever pull (model weights cached after that). The /load
   proxy needs a budget that covers the slowest realistic case; otherwise the
   Node-side fetch aborts mid-load while the sidecar keeps loading happily,
   leaving the UI with a phantom error and a model that's about to be ready. */
const LOAD_TIMEOUT_MS = 90_000;

/* `/unload` is not a probe. Since #1894 `CoquiEngine.unload()` waits for any
   in-flight forward before dropping the model, so a Stop pressed mid-render
   blocks for the length of that sentence. The 2s PROBE_TIMEOUT_MS aborted and
   returned 503 while the unload completed anyway a moment later — the user saw
   a failure for something that worked (#1921). Same budget as LOAD_TIMEOUT_MS,
   for the same reason: this is a model-lifecycle call, not a health check. */
const UNLOAD_TIMEOUT_MS = 90_000;

/* When the sidecar PROCESS is down, Node's fetch rejects with the opaque
   `TypeError: fetch failed` (the real reason — ECONNREFUSED — hides in
   `.cause.code`). That bare "fetch failed" was leaking straight into the
   voice-engine pill's error banner when a user clicked Load before the
   sidecar had finished launching. Map any non-timeout proxy failure to copy
   the user can act on, with the technical code kept in parens for support. */
function friendlyUnreachableError(err: { message?: string; cause?: unknown }): string {
  const code = (err.cause as { code?: string } | undefined)?.code;
  const detail = code ?? err.message;
  return `Couldn't reach the voice engine — it may still be starting up, or it isn't running yet. Try again in a moment.${
    detail ? ` (${detail})` : ''
  }`;
}

interface SidecarHealthBody {
  engines?: string[];
  /* fs-1 — sidecar app version (server/tts-sidecar/version.py), surfaced by
     /api/info next to the server version. Absent on an older sidecar → null. */
  __version__?: string;
  model_loaded?: boolean;
  loading?: boolean;
  /* Kokoro mirrors the Coqui pair. Distinct names (not a generic map) so
     the frontend's per-engine pill state reads flat properties off a single
     /health response — preserves the consolidated useTtsLifecycle hook's
     one-poll-per-tick invariant. */
  kokoro_loaded?: boolean;
  kokoro_loading?: boolean;
  /* Qwen mirrors the Kokoro pair (plan 108). Like Kokoro it does NOT
     auto-evict the analyzer; its bespoke per-character voices share the
     same single /health response so useTtsLifecycle stays on one poll. */
  qwen_loaded?: boolean;
  qwen_base17_loaded?: boolean;
  qwen_base17_weights_present?: boolean;
  qwen_loading?: boolean;
  /* Install-state (plan: Qwen-default). Distinct from load-state: tells
     "package not pip-installed" / "installed, weights not downloaded" apart
     from "ready" / "loaded". Absent on an older sidecar → treated as
     'not-installed' below (never optimistically claim Qwen is usable). */
  qwen_package_installed?: boolean;
  qwen_weights_present?: boolean;
  qwen_install_state?: 'not-installed' | 'weights-missing' | 'ready' | 'loaded';
  /* Task 8 — per-engine pip-importability booleans from the sidecar's
     find_spec probe. Absent on an older sidecar → false (default-safe). */
  coqui_package_installed?: boolean;
  /* #1944 — sticky, real-import-attempt truth from the sidecar, distinct
     from `coqui_package_installed`'s find_spec-only probe above (which can
     say "installed" for a package that genuinely cannot load — the
     speechbrain lazy-proxy collision this field exists to catch). `null`
     until the sidecar has attempted a real `from TTS.api import TTS` (the
     eager startup pin or a real cold-load); `true`/`false` after that.
     Absent on an older sidecar predating this field → behaves exactly like
     `null` (see deriveCoquiInstallState). */
  coqui_import_ok?: boolean | null;
  /* fs-38 Wave 3c, Task 20 fix round 1 (IMPORTANT-1) — the wire counterpart
     of `qwen_weights_present`: a real stat() of the XTTS v2 `model.pth`
     blob, from the sidecar's OWN box. Absent on an older sidecar predating
     this field → `deriveCoquiInstallState` falls back to a local disk
     probe (see that function's doc comment). */
  coqui_weights_present?: boolean;
  kokoro_package_installed?: boolean;
  whisper_package_installed?: boolean;
  /* #1965 — the same sticky, real-import-attempt truth as `coqui_import_ok`
     above, for the three engines that only had the find_spec probe. Unlike
     coqui these have NO eager startup pin (Coqui's costs a measured +11.7 s of
     unreachable boot and nobody wants that per engine), so `null` — no real
     import attempted yet in this sidecar process — is the COMMON value, not an
     edge case: it stays null for ever on an install that never renders on that
     engine. Absent on an older sidecar predating these fields → reads exactly
     like null. Callers fall back to `*_package_installed`; null is never
     "broken".
     `qwen_import_ok` means strictly "`from qwen_tts import Qwen3TTSModel`
     returned" — NOT "the Qwen engine loaded", which continues on into
     `from_pretrained` and a `.to(device)` retry loop. */
  kokoro_import_ok?: boolean | null;
  qwen_import_ok?: boolean | null;
  whisper_import_ok?: boolean | null;
  /* fs-38 Wave 3c Task 19 — the currently-installed coqui-tts version
     (importlib.metadata, no `import TTS`), the clone-voice resolver's
     currentArtifactVersion('coqui') oracle. null when the sidecar couldn't
     resolve it OR is older than this field; absent entirely on an even
     older sidecar reads the same as null via the `?? null` below. */
  coqui_version?: string | null;
  /* ASR content-QA Whisper engine (srv-31). Display-only in the model-watch
     pill — no per-engine Load/Stop (ASR loads lazily on /transcribe and
     idle-evicts). `asr_device` is 'cpu' | 'cuda' (where Whisper runs). Absent on
     an older sidecar → false / null below. */
  asr_loaded?: boolean;
  asr_device?: string | null;
  /* #6319 — whether Whisper can use the card. null while the sidecar cannot
     say (or the setting does not ask for it); absent on an older sidecar. */
  asr_gpu_ready?: boolean | null;
  /* #2131 — the name of the Whisper model that last failed to load in this
     running sidecar process. Sticky engine state, not a lint of the config
     (owner decision 1): cleared when a load succeeds, empty again after any
     sidecar restart, and reported null on the wire while no load has failed.
     Only the sidecar can know it — a model CONSTRUCTION failure, never a
     failed inference. Absent on an older sidecar reads the same as null. */
  asr_load_failed_model?: string | null;
  device?: string | null;
  /* side-14 — per-engine device ground-truth. Sidecar values are normalised
     families ('cuda' | 'rocm' | 'directml' | 'mps' | 'cpu') or null while
     unknowable; devices_state tracks the startup probe ('pending' until torch is imported in the
     background, 'ready', or 'error' when torch is missing/broken). Absent on an
     older sidecar → null. */
  devices?: Record<string, string | null>;
  devices_state?: string;
  /* side-11 item 2 — SOFT recycle signal. `recycle_pending` flips true once the
     sidecar's committed-private memory crosses SIDECAR_RECYCLE_SOFT_MB (below the
     hard ceiling); the generation worker reads it off this poll and triggers a
     clean recycle between batches or chapters. `committed_mb` is the figure
     behind that decision
     (may be null when psutil can't read it). `recycle_pending` ALSO flips true
     when reserved VRAM crosses the VRAM soft ceiling (plan 159) — the server
     can't tell the two pressures apart and doesn't need to; the recycle
     is identical. `vram_reserved_mb` / `vram_total_mb` are the VRAM figures
     behind that decision (observability). `qwen_design_ever_loaded` is true when
     the VoiceDesign model has been resident at any point in this sidecar process —
     used by the VRAM sampler's clean-process gate. Absent on an older sidecar →
     false / null below. */
  qwen_design_ever_loaded?: boolean;
  /* LIVE (non-latching) counterpart to `qwen_design_ever_loaded` above —
     true only while a VoiceDesign is actually resident or mid-load/mid-design
     RIGHT NOW (`self._design is not None or self._design_in_flight.busy` on
     the sidecar). Unlike the latch, this resets to false once the design
     finishes/unloads — used by capacity-retry.ts to tell "in-flight now"
     apart from "ever loaded". Absent on an older sidecar → false below. */
  qwen_design_resident?: boolean;
  /* #2678 review finding — the concrete "cuda:N" card a resident QwenEngine
     (base or design; they share one `_device`) sits on. Absent on an older
     sidecar → null below. Reused, not re-derived: the sidecar's own
     `_is_resident("qwen")` probe (main.py) computes it. */
  qwen_device_key?: string | null;
  recycle_pending?: boolean;
  committed_mb?: number | null;
  vram_reserved_mb?: number | null;
  vram_total_mb?: number | null;
  /* #1976 / #1993 review (m8) — the multi-GPU-safe complement to
     `vram_reserved_mb`/`vram_total_mb` above, which are CURRENT-DEVICE-ONLY
     (see `_cuda_vram_mb_per_device`'s docstring in main.py: measured
     reporting `50` while nvidia-smi showed 3587 MiB reserved on cuda:0,
     because torch's current device wasn't 0). `{}` / absent on an older
     sidecar or a CUDA-unavailable box. */
  vram_reserved_mb_by_device?: Record<string, { reserved_mb: number; total_mb: number }>;
  /* Castwright#2709/#2710 — real-session CUDA self-test result from Kokoro's
     first load. `null` until the sidecar has attempted the self-test (mirrors
     the coqui_import_ok/kokoro_import_ok tri-state convention above). Absent
     on an older sidecar → treated the same as null. */
  cuda_verified?: boolean | null;
  cuda_verification_detail?: string | null;
}

/* side-14 — per-engine device ground-truth. Sidecar values are normalised
   families ('cuda' | 'rocm' | 'directml' | 'mps' | 'cpu') or null while
   unknowable; devices_state tracks the startup probe ('pending' until torch is
   imported in the background, 'ready', or 'error' when torch is missing/broken).
   rocm/directml are the AMD families (phase 2). Absent on an older sidecar → null.

   #2013 — `SidecarDeviceFamily`/`SidecarDeviceMap` now live in
   `gpu/engine-device-state.ts` (imported above) rather than here, so that
   module — under `server/src/gpu/` — never has to import this route module
   back to use them; re-exported under the same names so existing consumers
   (e.g. `routes/info.ts`) needed no change. */
export type { SidecarDeviceFamily, SidecarDeviceMap };
export type SidecarDevicesState = 'pending' | 'ready' | 'error';

const DEVICE_FAMILIES: readonly SidecarDeviceFamily[] = [
  'cuda',
  'rocm',
  'directml',
  'mps',
  'cpu',
];
const DEVICES_STATES: readonly SidecarDevicesState[] = ['pending', 'ready', 'error'];

/* side-14 — normalise the sidecar's devices map. Old sidecar omits it → null;
   junk values per-slot → null (never forward an unknown string to the UI). */
export function normaliseDevices(raw: unknown): SidecarDeviceMap | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out = {} as SidecarDeviceMap;
  for (const engine of TRACKED_ENGINES) {
    const v = rec[engine];
    out[engine] = DEVICE_FAMILIES.includes(v as SidecarDeviceFamily)
      ? (v as SidecarDeviceFamily)
      : null;
  }
  return out;
}

export function normaliseDevicesState(raw: unknown): SidecarDevicesState | null {
  return DEVICES_STATES.includes(raw as SidecarDevicesState)
    ? (raw as SidecarDevicesState)
    : null;
}

/* Normalise cudaVerified field from sidecar /health response. Should be a
   boolean or null/undefined; any other shape is coerced to null. */
export function normaliseCudaVerified(raw: unknown): boolean | null {
  return typeof raw === 'boolean' ? raw : null;
}

/* Normalise cudaVerificationDetail field from sidecar /health response. Should
   be a string or null/undefined; any other shape is coerced to null. */
export function normaliseCudaVerificationDetail(raw: unknown): string | null {
  return typeof raw === 'string' ? raw : null;
}

const QWEN_INSTALL_STATES: readonly QwenInstallState[] = [
  'not-installed',
  'weights-missing',
  'ready',
  'loaded',
];

/* Normalise the sidecar's qwen_install_state. An old sidecar omits the field
   entirely → 'not-installed' so a stale build never reports Qwen as ready. */
function normaliseQwenInstallState(raw: unknown): QwenInstallState {
  return QWEN_INSTALL_STATES.includes(raw as QwenInstallState)
    ? (raw as QwenInstallState)
    : 'not-installed';
}

/* Derive the install-state the resolver cache should trust from a /health body.
   `qwen_loaded: true` means the Base model is resident in the sidecar's memory —
   the strongest possible proof Qwen is installed AND usable — so it OVERRIDES
   the qwen_install_state field rather than being subordinate to it.

   Why this override is load-bearing: a pre-plan-130 sidecar omits
   qwen_install_state entirely, which the normaliser maps to 'not-installed'.
   Without the override, a stale-but-running sidecar (model loaded, happily
   serving Qwen) reports 'not-installed' on every 30s poll, which poisons
   getLastKnownQwenInstallState() and makes generation silently fall EVERY Qwen
   character back to Kokoro — wrong engine, wrong voices, no warning. A loaded
   model can never be "not installed", so honour it. (Stale-build incident,
   2026-05-29 — see docs/features/archive/135-qwen-loud-fallback.md.) */
function deriveQwenInstallState(body: SidecarHealthBody): QwenInstallState {
  if (body.qwen_loaded === true) return 'loaded';
  return normaliseQwenInstallState(body.qwen_install_state);
}

/* fs-38 Wave 3c Task 19 fix round 1 (IMPORTANT-1), Task 20 fix round 1
   (IMPORTANT-1) — Coqui's health-poll refresh, mirroring
   deriveQwenInstallState's shape but not its mechanism: unlike Qwen, the
   sidecar does not report a full coqui_install_state enum. It DOES report
   `coqui_package_installed` + (as of this fix round) `coqui_weights_present`
   — real booleans from the venv/disk the sidecar is actually running
   against — and `model_loaded`/`loading` (which the sidecar reuses for
   Coqui specifically — see SidecarHealthBody's `model_loaded` doc above).
   Trust the wire for what the wire knows — getResolvedSidecarUrl's SSRF
   guard permits any private/LAN host, not just loopback, so "the sidecar's
   venv/disk" and "this repo's local disk" are DIFFERENT machines for a
   remote-sidecar deployment (a LAN box, or a Pinokio install with its own
   venv); a local-only disk probe would pin `not-installed`/`weights-missing`
   forever on a box where Coqui works fine.

     - `model_loaded: true` is the strongest "definitely usable" proof (same
       as `qwen_loaded`), and is always correct regardless of where the
       sidecar runs — it overrides everything else.
     - `coqui_package_installed: false` is equally trustworthy — a real
       find_spec() result from the sidecar's own venv — so it's `not-installed`
       immediately, no local probe involved.
     - `coqui_package_installed: true`: read `coqui_weights_present` off the
       SAME wire body when the sidecar sent it (a real `os.path.isfile`
       stat() of `model.pth` under the SIDECAR's own resolved TTS user-data
       dir — `main.py`'s `_coqui_weights_present()`, which mirrors this
       module's `coquiWeightsPresent()` field-for-field so the two probes
       can never disagree on WHERE to look, only on WHICH box they're
       looking at). This closes the exact bug the pre-fix version of this
       comment flagged as "a real, undisclosed-nowhere-else gap": a remote
       sidecar with Coqui fully `ready` used to read `weights-missing` here
       forever (no self-correction — Coqui isn't loaded until first synth,
       which the cloned-voice pre-pass precedes), hard-failing every
       coqui-cloned chapter. `coqui_weights_present` absent on the body
       (an older sidecar predating this field) falls back to the LOCAL
       `coquiWeightsPresent()` stat() — correct only when the sidecar's venv
       is on this same box, same caveat as before, but strictly an upgrade
       path now rather than the only option.
     - `coqui_package_installed` absent (an even older sidecar predating
       BOTH fields): no wire signal for EITHER half, so this falls back to
       the full local disk probe — unchanged from this function's original
       (pre-fix-round) behaviour, and no worse than it was.

     #1944 — `coqui_import_ok: false` (a REAL attempted `from TTS.api import
     TTS` failed, not just a find_spec probe) is checked right after
     `model_loaded` and BEFORE `coqui_package_installed`: it is stronger
     evidence than a package-installed boolean that never actually imports,
     and it means the engine genuinely cannot start regardless of what that
     boolean says. `undefined`/`null` (an older sidecar, or no real attempt
     yet) falls through unchanged to the existing package/weights logic
     below — this field only ever narrows, never contradicts, that
     behaviour. */
function deriveCoquiInstallState(body: SidecarHealthBody): CloneEngineInstallState {
  if (body.model_loaded === true) return 'loaded';
  if (body.coqui_import_ok === false) return 'not-installed';
  if (body.coqui_package_installed === false) return 'not-installed';
  if (body.coqui_package_installed === true) {
    const weightsPresent =
      typeof body.coqui_weights_present === 'boolean'
        ? body.coqui_weights_present
        : coquiWeightsPresent();
    return weightsPresent ? 'ready' : 'weights-missing';
  }
  return detectCoquiInstallStateOnDisk(REPO_ROOT);
}

/* Shape returned by probeSidecarHealth(). The /health route forwards this
   verbatim; the /api/diagnostics aggregator (fs-18) consumes it in-process so
   it never has to HTTP self-call this route (and never double-fires the
   setLastKnownQwenInstallState side effect against a different code path). */
export interface SidecarHealthResult {
  status: 'reachable' | 'unreachable';
  url: string;
  proxy: 'sidecar';
  engines?: string[];
  modelLoaded?: boolean;
  loading?: boolean;
  kokoroLoaded?: boolean;
  kokoroLoading?: boolean;
  qwenLoaded?: boolean;
  qwenBase17Loaded?: boolean;
  qwenBase17WeightsPresent?: boolean;
  qwenDesignEverLoaded?: boolean;
  qwenDesignResident?: boolean;
  /* #2678 review finding — forwarded verbatim from qwen_device_key (see
     SidecarHealthBody above). null on an older sidecar or when unresolvable. */
  qwenDeviceKey?: string | null;
  qwenLoading?: boolean;
  qwenPackageInstalled?: boolean;
  qwenWeightsPresent?: boolean;
  qwenInstallState?: QwenInstallState;
  /* Task 8 — per-engine pip-importability forwarded from the sidecar body. */
  coquiPackageInstalled?: boolean;
  kokoroPackageInstalled?: boolean;
  whisperPackageInstalled?: boolean;
  /* #1963 — the sticky real-import-attempt signal (see `coqui_import_ok` on
     SidecarHealthBody above), forwarded so Node-side consumers other than
     this route's own deriveCoquiInstallState (voice-engine-registry's
     livePackageImportable, models-inventory's packageInstalled) can also
     prefer it over the find_spec-only `coquiPackageInstalled` above. `null`
     covers BOTH "no real import attempted yet" and "an older sidecar that
     doesn't send the field" — callers must treat those two the same. */
  coquiImportOk?: boolean | null;
  /* #1965 — the kokoro/qwen/whisper counterparts of coquiImportOk. Same
     tri-state and the same "null and absent mean the same thing" rule, except
     null is the COMMON value here (no startup pin — see the wire fields above).
     Read alongside the matching `*PackageInstalled` find_spec flag, never
     instead of it: undefined/null falls back to that probe. */
  kokoroImportOk?: boolean | null;
  qwenImportOk?: boolean | null;
  whisperImportOk?: boolean | null;
  /* fs-38 Wave 3c Task 19 — the currently-installed coqui-tts version,
     forwarded verbatim from the sidecar body's coqui_version. '' (not null)
     when unknown, matching getLastKnownCoquiVersion()'s own empty-string
     "no oracle yet" convention. */
  coquiVersion?: string;
  /* ASR (Whisper) model-watch state (srv-31). `asrEnabled` is the SERVER's
     SEG_ASR_ENABLED (not from the sidecar body) — drives whether the model-watch
     shows an ASR pill at all. `asrLoaded` = the Whisper model is resident in the
     sidecar; `asrDevice` = 'cpu' | 'cuda'. */
  asrEnabled?: boolean;
  asrLoaded?: boolean;
  asrDevice?: string | null;
  /* #6319 — forwarded from asr_gpu_ready; null on an older sidecar too. */
  asrGpuReady?: boolean | null;
  /* #2131 — the sidecar's sticky record of the Whisper model that last
     failed to load, forwarded from the body's asr_load_failed_model. null
     when no load has failed, on an older sidecar, or on wire garbage
     (empty / non-string) — see the normalising forward below. */
  asrLoadFailedModel?: string | null;
  device?: string | null;
  recyclePending?: boolean;
  committedMb?: number | null;
  vramReservedMb?: number | null;
  vramTotalMb?: number | null;
  /* #1993 review (m8) — per-card breakdown forwarded verbatim from the
     sidecar body's vram_reserved_mb_by_device (see SidecarHealthBody's own
     doc above for why the scalar fields above can't be trusted on a
     multi-GPU box). undefined on an older sidecar. */
  vramReservedMbByDevice?: Record<string, { reserved_mb: number; total_mb: number }>;
  /* side-14 — per-engine device map + probe state, forwarded from the sidecar. */
  devices?: SidecarDeviceMap | null;
  devicesState?: SidecarDevicesState | null;
  /* Castwright#2709/#2710 — forwarded verbatim from the sidecar body's
     cuda_verified/cuda_verification_detail (see SidecarHealthBody above).
     KOKORO-ONLY: measures whether Kokoro's ORT session landed on CUDA.
     Does NOT indicate CUDA placement for other engines (Qwen, Coqui, Whisper).
     A caller verifying overall box GPU health should NOT treat cudaVerified: true
     as proof every engine is on GPU. */
  cudaVerified?: boolean | null;
  cudaVerificationDetail?: string | null;
  error?: string;
}

/* Probe the sidecar's /health once and normalise the result. Extracted from
   the route handler so /api/diagnostics can reuse it (plan: admin console). */
export async function probeSidecarHealth(): Promise<SidecarHealthResult> {
  const url = getResolvedSidecarUrl();
  const target = `${url}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(target, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) {
      return {
        status: 'unreachable',
        url,
        proxy: 'sidecar',
        error: `Sidecar returned ${response.status} ${response.statusText}`,
      };
    }
    const body = (await response.json().catch(() => ({}))) as SidecarHealthBody;
    const qwenInstallState = deriveQwenInstallState(body);
    /* A loaded model implies its package + weights are on disk — keep the
       forwarded booleans consistent with the derived 'loaded' state so the UI
       never shows the contradictory "loaded but not-installed" combination a
       stale sidecar's raw report would otherwise produce. */
    const qwenLoaded = body.qwen_loaded === true;
    /* Feed the in-process cache getResolvedTtsModelKey reads synchronously, so
       the conditional Qwen-when-installed default tracks reality on every poll
       without that resolver having to block on a sidecar fetch. Only updated on
       a reachable response — an unreachable poll leaves the last-known state
       intact (a transient timeout shouldn't downgrade a known-ready Qwen). */
    setLastKnownQwenInstallState(qwenInstallState);
    /* fs-38 Wave 3c Task 19 — same per-poll refresh for Coqui, into the same
       per-engine store (see deriveCoquiInstallState's doc above for why this
       is a disk re-probe rather than a wire-reported enum). Only updated on
       a reachable response, same "don't downgrade on a transient timeout"
       rule as Qwen. */
    setLastKnownCoquiInstallState(deriveCoquiInstallState(body));
    /* fs-38 Wave 3c Task 19 — the current-coqui-version oracle. Only updated
       on a reachable response, same rule as every other cache fed off this
       poll (setLastKnownVram/setLastKnownEngineDevices below). */
    const coquiVersion =
      typeof body.coqui_version === 'string' ? body.coqui_version : null;
    setLastKnownCoquiVersion(coquiVersion);
    setLastKnownVram({
      totalMb: typeof body.vram_total_mb === 'number' ? body.vram_total_mb : null,
    });
    const devices = normaliseDevices(body.devices);
    setLastKnownEngineDevices(devices);
    return {
      status: 'reachable',
      url,
      proxy: 'sidecar',
      engines: Array.isArray(body.engines) ? body.engines : undefined,
      modelLoaded: body.model_loaded === true,
      loading: body.loading === true,
      kokoroLoaded: body.kokoro_loaded === true,
      kokoroLoading: body.kokoro_loading === true,
      qwenLoaded,
      qwenBase17Loaded: body.qwen_base17_loaded === true,
      qwenBase17WeightsPresent: body.qwen_base17_weights_present === true,
      qwenLoading: body.qwen_loading === true,
      /* #2533 — mirror the kokoro/coqui/whisper normalisation just below: an
         absent wire field must forward undefined (unknown), not false, so
         classifyPackageFault's fail-open rule ("unknown is never a fault")
         still applies to qwen. The old `body.qwen_package_installed === true`
         form coerced an absent key straight to false, which read as a
         confident "package missing" for a qwen package that was actually
         installed but simply unprobed. The `qwenLoaded ||` prefix is
         unchanged: a loaded model still implies its package is present. */
      qwenPackageInstalled:
        qwenLoaded ||
        (typeof body.qwen_package_installed === 'boolean' ? body.qwen_package_installed : undefined),
      qwenWeightsPresent: qwenLoaded || body.qwen_weights_present === true,
      qwenInstallState: qwenInstallState,
      coquiPackageInstalled: typeof body.coqui_package_installed === 'boolean' ? body.coqui_package_installed : undefined,
      /* #1963 — normalise absent (older sidecar) to null so every consumer
         sees the same "no real import attempt to trust" value regardless of
         which shape the wire omission took. */
      coquiImportOk: typeof body.coqui_import_ok === 'boolean' ? body.coqui_import_ok : null,
      kokoroPackageInstalled: typeof body.kokoro_package_installed === 'boolean' ? body.kokoro_package_installed : undefined,
      whisperPackageInstalled: typeof body.whisper_package_installed === 'boolean' ? body.whisper_package_installed : undefined,
      /* #1965 — same absent → null normalisation as coquiImportOk above, for
         the same reason: every consumer sees ONE "no real import attempt to
         trust" value regardless of which shape the wire omission took. */
      kokoroImportOk: typeof body.kokoro_import_ok === 'boolean' ? body.kokoro_import_ok : null,
      qwenImportOk: typeof body.qwen_import_ok === 'boolean' ? body.qwen_import_ok : null,
      whisperImportOk: typeof body.whisper_import_ok === 'boolean' ? body.whisper_import_ok : null,
      coquiVersion: coquiVersion ?? '',
      asrEnabled: asrEnabled(),
      asrLoaded: body.asr_loaded === true,
      asrDevice: typeof body.asr_device === 'string' ? body.asr_device : null,
      asrGpuReady: typeof body.asr_gpu_ready === 'boolean' ? body.asr_gpu_ready : null,
      /* #2131 — forward the name of the model that last failed to load. A
         non-empty string passes through; everything else (the sidecar's own
         null for "no failure", an absent key on an older sidecar, non-string
         or empty wire garbage) becomes null, so "no failure" is never a
         falsy-but-set value. */
      asrLoadFailedModel:
        typeof body.asr_load_failed_model === 'string' && body.asr_load_failed_model !== ''
          ? body.asr_load_failed_model
          : null,
      device: typeof body.device === 'string' ? body.device : null,
      /* side-11 item 2 — forward the soft-recycle signal (default false / null
         for an older sidecar that omits them). */
      recyclePending: body.recycle_pending === true,
      committedMb: typeof body.committed_mb === 'number' ? body.committed_mb : null,
      qwenDesignEverLoaded: body.qwen_design_ever_loaded === true,
      qwenDesignResident: body.qwen_design_resident === true,
      qwenDeviceKey: typeof body.qwen_device_key === 'string' ? body.qwen_device_key : null,
      vramReservedMb:
        typeof body.vram_reserved_mb === 'number' ? body.vram_reserved_mb : null,
      vramTotalMb: typeof body.vram_total_mb === 'number' ? body.vram_total_mb : null,
      vramReservedMbByDevice:
        body.vram_reserved_mb_by_device && typeof body.vram_reserved_mb_by_device === 'object'
          ? body.vram_reserved_mb_by_device
          : undefined,
      devices,
      devicesState: normaliseDevicesState(body.devices_state),
      cudaVerified: normaliseCudaVerified(body.cuda_verified),
      cudaVerificationDetail: normaliseCudaVerificationDetail(body.cuda_verification_detail),
    };
  } catch (e) {
    clearTimeout(timer);
    const err = e as { name?: string; message?: string };
    const isTimeout = err.name === 'AbortError';
    return {
      status: 'unreachable',
      url,
      /* Hop tag — we reached Node fine (this handler ran), the failure was
         in the Node → sidecar fetch. Frontend uses it to surface the right
         "restart X" message. */
      proxy: 'sidecar',
      /* Distinguish "process down / unreachable host" from "process up but
         not responding" — both leave the user stuck but the remediation
         differs (start the process vs. wait or restart). */
      error: isTimeout
        ? `No response from ${url} within ${PROBE_TIMEOUT_MS}ms — the sidecar may be loading a model or stuck on a long synth.`
        : err.message || 'Sidecar fetch failed.',
    };
  }
}

/* Register this module's own probe into the stateless leaf gate
   (../gpu/sidecar-health-gate.ts) so gpu/capacity-retry.ts can name what's
   holding the VRAM (#1839) without statically importing this module — this
   module already imports gpu/capacity-retry.ts (withCapacityRetry, above),
   so the reverse import would be a direct two-file cycle. See
   sidecar-health-gate.ts's file header for the fail-closed contract this
   registration satisfies. */
setProbeSidecarHealthProvider(probeSidecarHealth);

sidecarHealthRouter.get('/health', async (_req: Request, res: Response) => {
  /* #4961 — the boot-time Coqui text-splitting auto-install notice rides here
     (not in probeSidecarHealth, which /api/diagnostics reuses) and is attached
     to unreachable replies too: the install runs BEFORE the sidecar is up. */
  const coquiExtras = getCoquiExtrasNotice();
  const health = await probeSidecarHealth();
  /* #6426 — tell the UI the supervisor has stopped trying, so it can say so before a render is
     started. Only while unreachable: a sidecar that answers is usable whatever the supervisor says.
     `ttsTripped` marks a code-43 trip, which POST /restart refuses, so the UI offers no button. */
  const supervisor = getActiveSupervisor();
  const ttsDown = health.status === 'unreachable' && isTtsGivenUp(supervisor);
  const ttsTripped = ttsDown && !!supervisor?.tripEvent();
  const ttsRamLimit = ttsTripped && !!supervisor?.tripEvent()?.ramLimit;
  /* #6319 — where Whisper's graphics card library stands. Not part of the probe
     either: it is this server's own state, known without the voice engine. */
  const whisperGpu = await getWhisperGpuNotice(health);
  res.json({
    ...health,
    ...(coquiExtras ? { coquiExtras } : {}),
    ...(whisperGpu ? { whisperGpu } : {}),
    ...(ttsDown ? { ttsDown } : {}),
    ...(ttsTripped ? { ttsTripped } : {}),
    ...(ttsRamLimit ? { ttsRamLimit } : {}),
  });
});

/* POST /api/sidecar/load — proxies to the sidecar's /load endpoint with a
   90s ceiling (vs. /health's 2s) because a cold XTTS load actually does take
   that long (Kokoro is ~1s but reuses the same ceiling — over-budgeted is
   safe). Idempotent on the sidecar side: a second call while the model
   is loaded returns `ready` immediately, so the UI can fire this on every
   screen entry without burning compute.

   Body: `{ engine?: 'coqui' | 'kokoro' | 'qwen', model?: string }`. Forwarded
   verbatim — see the sidecar's /load route for default-resolution logic. */
sidecarHealthRouter.post('/load', async (req: Request, res: Response) => {
  const url = getResolvedSidecarUrl();
  const target = `${url}/load`;
  const controller = new AbortController();
  /* Marked with createHardTimeoutAbortReason() (#2678 re-review N3) so
     withCapacityRetry's design-budget catch block recognises THIS abort as
     its own hard timeout and converts it to NoCapacityError — as opposed to
     an unmarked abort (e.g. a user Pause on the synthesis path), which must
     pass through unconverted. See capacity-retry.ts's own comment. */
  /* #4995 — the ceiling budgets the load, not the outside-usage phase (the levers' own 25 s bound plus
     the wait for the card): withCapacityRetry reports each phase through `onOutsidePhase`, the ceiling is
     paused for its length and re-armed with the budget that was left, so a cold load that succeeds on
     main is not turned into this timeout by a slow Unload URL. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let spentMs = 0;
  let sliceStart = Date.now();
  const arm = () => {
    timer = setTimeout(() => controller.abort(createHardTimeoutAbortReason('Sidecar /load caller timeout')), LOAD_TIMEOUT_MS - spentMs);
  };
  arm();
  try {
    const engine = (((req.body ?? {}) as { engine?: unknown }).engine as string) || 'coqui';
    const upstream = await withCapacityRetry(
      (signal, capacityHeaders) =>
        fetch(target, {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', ...capacityHeaders },
          body: JSON.stringify(req.body ?? {}),
        }),
      {
        engine,
        signal: controller.signal,
        qwenTier:
          engine !== 'qwen' ? undefined : (req.body as { model?: unknown } | undefined)?.model === '1.7b' ? '1.7b' : '0.6b',
        onOutsidePhase: (state) => {
          if (state === 'start') {
            spentMs += Date.now() - sliceStart;
            clearTimeout(timer);
          } else {
            sliceStart = Date.now();
            arm();
          }
        },
      },
    );
    clearTimeout(timer);
    const body = (await upstream.json().catch(() => ({}))) as { status?: string; error?: string };
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        status: 'error',
        error: body.error || `Sidecar /load returned ${upstream.status}`,
      });
    }
    return res.json(body);
  } catch (e) {
    clearTimeout(timer);
    if (e instanceof NoCapacityError) {
      /* #2678 review finding (F6) — carry the error's own message through
         rather than a hardcoded "stop the analyzer" remedy: NoCapacityError's
         constructor (tts-errors.ts) already folds `blockers` into `.message`,
         naming whatever is actually holding the VRAM (analyzer, Kokoro, or —
         since e92cf9bf/ec98bf40 — a resident voice design) with its own
         actionable remedy, falling back to the generic "free VRAM or attach a
         second GPU" line only when `blockers` is empty. Mirrors the pattern
         already used by voice-sample.ts's /synthesize NoCapacityError catch. */
      return res.status(503).json({
        status: 'error',
        error: requestFailureMessageFs(e, e.message),
      });
    }
    const err = e as { name?: string; message?: string; cause?: unknown };
    const isTimeout = err.name === 'AbortError';
    return res.status(503).json({
      status: 'error',
      error: isTimeout
        ? `Sidecar /load did not complete within ${LOAD_TIMEOUT_MS}ms — model load is unusually slow or the process is stuck.`
        : requestFailureMessageFs(e, friendlyUnreachableError(err)),
    });
  }
});

/* POST /api/sidecar/unload — drops a TTS engine's loaded model and frees GPU
   memory. Idempotent: returns `idle` whether or not the sidecar had a model
   resident.

   NOT a fast path any more (#1894): `CoquiEngine.unload()` now acquires
   `_synth_lock` before dropping the model, so an unload that lands during an
   in-flight synth blocks for the length of that forward — tens of seconds to
   minutes, not the sub-second case a health probe assumes. That's why this
   route gets its own `UNLOAD_TIMEOUT_MS`, matching `/load`'s budget: this is
   a model-lifecycle call, not a health check, and the caller's contract is
   "when this returns, the VRAM is free" — the Analysing screen's analyzer
   auto-evict depends on that being true, not just eventually true. A forward
   that runs longer than 90s still reports a timeout (#1921).

   Body: `{ engine?: 'coqui' | 'kokoro' | 'qwen' }`, default `'coqui'`. We
   forward the full body so the sidecar can dispatch — the Kokoro / Qwen
   Stop pills set `engine: 'kokoro'` / `engine: 'qwen'` here. */
sidecarHealthRouter.post('/unload', async (req: Request, res: Response) => {
  const url = getResolvedSidecarUrl();
  const target = `${url}/unload`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UNLOAD_TIMEOUT_MS);
  try {
    const upstream = await fetch(target, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body ?? {}),
    });
    clearTimeout(timer);
    const body = (await upstream.json().catch(() => ({}))) as { status?: string };
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        status: 'error',
        error: `Sidecar /unload returned ${upstream.status}`,
      });
    }
    return res.json(body);
  } catch (e) {
    clearTimeout(timer);
    const err = e as { name?: string; message?: string; cause?: unknown };
    const isTimeout = err.name === 'AbortError';
    return res.status(503).json({
      status: 'error',
      error: isTimeout
        ? `Sidecar /unload did not respond within ${UNLOAD_TIMEOUT_MS}ms.`
        : requestFailureMessageFs(e, friendlyUnreachableError(err)),
    });
  }
});

/* POST /api/sidecar/restart — kill the running sidecar child and let the
   supervisor respawn it. Because buildOpts() is re-evaluated on every spawn,
   the fresh process picks up any restart-sidecar overrides that were saved
   to the config store since the last spawn.

   Strategy: kill the current child (which the supervisor does NOT own the
   "stopped" flag for, so its onChildExit fires and triggers the normal respawn
   path with backoff). Then poll /health until the new process responds, up to
   RESTART_HEALTH_POLL_TIMEOUT_MS, and return { ok: true }. If no child is
   currently supervised (autoStart off, or already stopped), the sidecar can't
   be restarted via this route and we return 409. The SSRF guard is inherited
   from getResolvedSidecarUrl (same as /health, /load, /unload). */
const RESTART_HEALTH_POLL_MS = 500;
const RESTART_HEALTH_POLL_TIMEOUT_MS = 60_000; // generous — a Kokoro boot is ~1s, Coqui ~60s

/** Poll /health until the sidecar responds OK or the deadline passes. Shared
    by both /restart branches (kill-and-wait for a running child; reset-and-
    wait for an exhausted supervisor) so there is one poll loop, not two
    copies that can drift. */
async function waitForSidecarHealthy(deadlineMs: number): Promise<boolean> {
  const url = getResolvedSidecarUrl();
  const target = `${url}/health`;
  while (Date.now() < deadlineMs) {
    await new Promise((r) => setTimeout(r, RESTART_HEALTH_POLL_MS));
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      const r = await fetch(target, { signal: controller.signal }).finally(() => clearTimeout(timer));
      if (r.ok) return true;
    } catch {
      /* sidecar still starting — keep polling */
    }
  }
  return false;
}

sidecarHealthRouter.post('/restart', async (_req: Request, res: Response) => {
  const supervisor = getActiveSupervisor();
  if (!supervisor) {
    return res.status(409).json({
      ok: false,
      error: 'No active supervisor — sidecar auto-start is disabled or the server is still booting.',
    });
  }
  /* #433 — parked: nothing may be restarted until the runtime is installed.
     Optional call: tests register partial supervisor stubs. */
  const parkedReason = supervisor.parked?.();
  if (parkedReason) {
    return res.status(409).json({ ok: false, error: parkedReason });
  }
  const handle = supervisor.current();
  if (!handle) {
    /* A code-43 streak trip (Wave 2 §W2.5) also leaves current()===null, but
       with NO respawn coming — the supervisor stopped trying on purpose.
       Give that case its own message rather than the generic "will spawn
       shortly" claim, which would be actively misleading here: this route
       can't recover a trip by killing-and-waiting (a tripped supervisor has
       nothing to kill and nothing will respawn) unless it explicitly calls
       resetAndRespawn(), which the branch below does. */
    const trip = supervisor.tripEvent();
    if (trip) {
      return res.status(409).json({
        ok: false,
        error:
          'The sidecar is held down after repeated crash-loop exits (code-43 streak) — ' +
          'no automatic respawn is coming. Restarting via this route cannot recover it; ' +
          (trip.ramLimit
            ? `the last exit was the RAM limit. ${RAM_LIMIT_ADVICE}`
            : 'the current device assignment needs fixing and the server restarted.'),
      });
    }
    /* Plain (non-code-43) exhaustion: consecutiveFailures exceeded the cap and
       the supervisor gave up. Unlike the trip case above, this IS recoverable
       from this route — resetAndRespawn() zeroes the counter and spawns a
       fresh child, unless an install/update holds the sidecar (a fence), in
       which case it rejects with SidecarHoldRefusedError: nothing was reset
       or spawned, so answer 409 at once rather than polling 60s for a
       sidecar nothing is starting. The exhaustedEvent()/resetAndRespawn()
       check-then-call here has no intervening await, which is what makes a
       second near-simultaneous request to this same route safe (see
       sidecar-supervisor.ts's resetAndRespawn doc). */
    if (supervisor.exhaustedEvent()) {
      try {
        await supervisor.resetAndRespawn();
      } catch (err) {
        if (err instanceof SidecarHoldRefusedError) {
          return res.status(409).json({ ok: false, error: err.message });
        }
        throw err;
      }
      const healthy = await waitForSidecarHealthy(Date.now() + RESTART_HEALTH_POLL_TIMEOUT_MS);
      if (healthy) return res.json({ ok: true });
      return res.status(503).json({
        ok: false,
        error: `Sidecar did not become healthy within ${RESTART_HEALTH_POLL_TIMEOUT_MS / 1000}s after reset.`,
      });
    }
    return res.status(409).json({
      ok: false,
      error: 'No sidecar child is currently running. If auto-start is on, the supervisor will spawn one shortly.',
    });
  }

  /* Kill the child. The supervisor's onChildExit callback fires (since
     stopped=false) and schedules a respawn with backoff. */
  await handle.kill();
  const healthy = await waitForSidecarHealthy(Date.now() + RESTART_HEALTH_POLL_TIMEOUT_MS);
  if (healthy) return res.json({ ok: true });
  return res.status(503).json({
    ok: false,
    error: `Sidecar did not become healthy within ${RESTART_HEALTH_POLL_TIMEOUT_MS / 1000}s after restart.`,
  });
});

/* Catalog-audit endpoint. Returns the diff between voice-mapping.ts's
   COQUI_PROFILE_VOICES and the speaker manifest XTTS v2 actually loaded.
   Auto-runs once at server startup; this route serves the cached result
   so the UI / curl can read it without re-polling. Triggers a fresh
   audit on demand if `?refresh=1` is passed or the startup audit hasn't
   completed yet (sidecar might have been down at boot). */
sidecarHealthRouter.get('/catalog-audit', async (req: Request, res: Response) => {
  const url = getResolvedSidecarUrl();
  const refresh = req.query.refresh === '1';
  const cached = getCachedCatalogAudit();
  if (cached && !refresh) {
    return res.json({ status: 'ready', audit: cached });
  }
  /* Tight loop — caller is explicitly asking, so don't poll for 2 min;
     just take one shot at the sidecar. The user can re-hit the endpoint
     if the sidecar is still loading. */
  const audit = await runCatalogAudit({
    sidecarUrl: url,
    maxAttempts: 1,
    attemptDelayMs: 0,
    probeTimeoutMs: 3_000,
  });
  if (audit) return res.json({ status: 'ready', audit });
  const modelNotLoaded = getLastCatalogAuditOutcome() === 'model-not-loaded';
  return res.status(503).json({
    status: 'pending',
    message: modelNotLoaded
      ? 'Sidecar is reachable but the Coqui XTTS model is not loaded. The audit is available once it is loaded.'
      : 'Sidecar not responding to /speakers yet (model may still be loading).',
    sidecarUrl: url,
  });
});
