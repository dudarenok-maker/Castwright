/* fs-21 wave 4 — pure decision functions for the Setup checker / Status
   popover's layered blocker diagnosis. Mirrors buildSetupReadiness's own
   pure, mock-free style (setup-readiness.test.ts): every diagnose* function
   here takes already-probed plain data and returns a BlockerDiagnosis — all
   I/O (fs, spawnSync, network) happens once in the setup-readiness.ts route
   handler and is threaded in. diagnoseSidecar() must run before
   diagnoseTts(), whose result it feeds (spec Design §1). */
import { RAM_LIMIT_ADVICE } from '../tts/restart-breadcrumb.js';
import { findPython312 } from '../tts/python-discovery.js';
import type { BlockerDiagnosis, BlockerCause } from './setup-readiness.js';
import type { PackageFault } from '../tts/models-status.js';
import type { AnalysisEngine } from '../analyzer/model-id.js';
import type { RuntimeUpdateState } from '../tts/venv-bootstrap.js';
import { isContainer } from '../container.js';

const PYTHON_PROBE_TTL_MS = 10_000;
let pythonProbeCache: { found: boolean; expiresAt: number } | null = null;

/** True if a Python 3.12 interpreter is found — TTL-cached (10s) so a
    stuck-venv incident's repeated polls don't repeatedly spawn interpreter
    probes. Only call this when runtimeState() is not 'complete' — a healthy system
    should never pay this subprocess cost. */
export function probePython312Cached(nowFn: () => number = Date.now): boolean {
  const now = nowFn();
  if (pythonProbeCache && pythonProbeCache.expiresAt > now) return pythonProbeCache.found;
  const found = findPython312() !== null;
  pythonProbeCache = { found, expiresAt: now + PYTHON_PROBE_TTL_MS };
  return found;
}

export function _resetPythonProbeCacheForTests(): void {
  pythonProbeCache = null;
}

export interface SidecarDiagnosisInput {
  /** runtimeState() === 'complete': an unfinished runtime reads as missing (#433). */
  venvPresent: boolean;
  /** Only meaningful when !venvPresent — pass probePython312Cached()'s result. */
  pythonFound: boolean;
  corePackageInstalled: boolean;
  /** The resolved venv directory (SIDECAR_VENV_DIR or the repo default) — named in the venv-broken remediation. */
  venvDir: string;
  /** getActiveSupervisor() !== null */
  supervisorActive: boolean;
  supervisorTripped: boolean;
  /** The trip's last exit was the hard RAM limit (#6775). */
  supervisorRamLimit?: boolean;
  supervisorExhausted: boolean;
  /** The supervisor is parked because the runtime is missing or being worked
      on (#433). Reads as "not set up", whatever else is true. */
  supervisorParked?: boolean;
  /** The runtime is complete but cannot run: another Python, or its interpreter
      is gone (#433). */
  needsPythonRebuild?: boolean;
  /** The in-place update after an image update: running, or failed (#433). */
  runtimeUpdate?: RuntimeUpdateState | null;
  /** The existing diagnostics 'sidecar' check reporting reachable. */
  sidecarReachable: boolean;
}

function diagnosis(
  status: 'pass' | 'warn' | 'fail',
  cause: BlockerCause,
  message: string,
  remediation: string,
  action?: BlockerDiagnosis['action'],
): BlockerDiagnosis {
  return { status, cause, message, remediation, action };
}

export function diagnoseSidecar(input: SidecarDiagnosisInput): BlockerDiagnosis {
  if (input.runtimeUpdate?.state === 'updating') {
    const step = input.runtimeUpdate.step;
    return diagnosis(
      'fail',
      'venv-updating',
      `The voice engine runtime is being updated${step ? `: ${step}` : '.'}`,
      'This runs once after an app update and can take several minutes.',
    );
  }
  /* An update that took the core package with it leaves nothing to start. */
  if (
    input.runtimeUpdate?.state === 'failed' &&
    !input.corePackageInstalled &&
    !input.sidecarReachable
  ) {
    return diagnosis(
      'fail',
      'venv-broken',
      'The voice engine runtime update failed and left the runtime unusable.',
      'Rebuild the voice engine runtime. Your models and voices are kept.',
      { kind: 'venv-rebuild', label: 'Rebuild the voice engine runtime' },
    );
  }
  /* Ahead of the parked branch, whose "Set up" answers "Already installed.". A
     reachable engine is running from somewhere else, so this branch skips it
     (the next one still reports a parked supervisor). */
  if (input.venvPresent && input.needsPythonRebuild && !input.sidecarReachable) {
    return diagnosis(
      'fail',
      'venv-broken',
      'The voice engine runtime was built for a different Python and cannot start.',
      'Rebuild the voice engine runtime. Your models and voices are kept.',
      { kind: 'venv-rebuild', label: 'Rebuild the voice engine runtime' },
    );
  }
  if (!input.venvPresent || input.supervisorParked) {
    if (!input.pythonFound) {
      return diagnosis(
        'fail',
        'python-missing',
        'No Python 3.12 interpreter was found — the voice engine runtime cannot be built.',
        'Run node server/tts-sidecar/scripts/ensure-python312.mjs, or install Python 3.12 from python.org.',
      );
    }
    return diagnosis(
      'fail',
      'venv-missing',
      'Voice engine runtime not set up.',
      'Set up the voice engine runtime — a one-time download that takes about 8 GB of disk space for NVIDIA, up to 19 GB for AMD and 2 GB for CPU.',
      { kind: 'venv-bootstrap', label: 'Set up the voice engine runtime' },
    );
  }
  if (!input.corePackageInstalled) {
    return diagnosis(
      'fail',
      'venv-broken',
      'The voice engine runtime looks incomplete — a previous setup may have been interrupted.',
      `Re-run the voice engine runtime setup. If it reports the runtime was built for a different profile, delete ${input.venvDir} and re-run setup.`,
      { kind: 'venv-rebuild', label: 'Rebuild the voice engine runtime' },
    );
  }
  if (input.supervisorExhausted) {
    return diagnosis(
      'fail',
      'supervisor-exhausted',
      'The voice engine crashed repeatedly and stopped trying to restart.',
      'Reset and restart the voice engine.',
      { kind: 'sidecar-restart', label: 'Reset & restart voice engine' },
    );
  }
  if (input.supervisorTripped && input.supervisorRamLimit) {
    return diagnosis(
      'fail',
      'supervisor-tripped',
      'The voice engine is held down after repeated crash-loop exits; the last one was the RAM limit.',
      RAM_LIMIT_ADVICE,
    );
  }
  if (input.supervisorTripped) {
    return diagnosis(
      'fail',
      'supervisor-tripped',
      'The voice engine is held down after repeated crash-loop exits (code-43 streak).',
      'Restarting the voice engine alone cannot recover this — the device assignment ' +
        'needs fixing, then the server itself needs restarting.',
    );
  }
  if (!input.sidecarReachable) {
    if (!input.supervisorActive) {
      return diagnosis(
        'fail',
        'unreachable-no-supervisor',
        'The voice engine is not running, and auto-start is off, so nothing will start it.',
        'Enable auto-start for the voice engine in Model Manager, or start it manually.',
        { kind: 'navigate', label: 'Open Model Manager', href: '#/models' },
      );
    }
    return diagnosis(
      'fail',
      'unreachable-transient',
      'The voice engine is starting up.',
      'This usually resolves within a few seconds.',
    );
  }
  if (input.runtimeUpdate?.state === 'failed') {
    return diagnosis(
      'warn',
      'venv-update-failed',
      'The voice engine runtime could not be updated. It is running on the previous one.',
      'Retry the update, or restart the app to try again.',
      { kind: 'venv-update', label: 'Retry the update' },
    );
  }
  return diagnosis('pass', 'pass', 'Voice engine ready.', '');
}

export interface TtsDiagnosisInput {
  /** True only when kokoro/coqui/qwen all report 'not-installed' on disk. */
  noEngineAtAll: boolean;
  /** True when at least one engine is BOTH 'ready' on disk AND not live-
      confirmed-broken — i.e. an engine a book could actually render with
      right now. Deliberately richer than a plain disk-readiness check
      (round-3 plan review finding 1): gating `weights-missing` alone on
      disk-readiness (an earlier draft) still let a *live-broken* engine's
      package-broken verdict fail the whole blocker even when a DIFFERENT
      engine was fully usable — the same "usable engine, reported not-ready"
      reversal the disk-only check was created to prevent (round-2 finding
      A2), reproduced one layer down. Both `weights-missing` and
      `package-broken` below gate on this single combined signal instead of
      two different ones, so there's one definition of "is anything actually
      usable," not two that can disagree. */
  anyEngineUsable: boolean;
  /** First engine reporting 'weights-missing' on disk, or null. Only acted
      on when anyEngineUsable is false — see above. */
  weightsMissingEngine: 'kokoro' | 'qwen' | 'coqui' | null;
  /** From the sidecar's live /health payload (via classifyPackageFault) — only
      meaningful once sidecar is reachable. #1999 — carries the same missing-vs-
      broken classification the Admin console's diagnostics row now reads, so
      this surface no longer collapses the two faults into one boolean. */
  kokoroPackageFault: PackageFault;
  qwenPackageFault: PackageFault;
}

const ENGINE_INSTALL_ACTION: Record<'kokoro' | 'qwen' | 'coqui', BlockerDiagnosis['action']> = {
  kokoro: { kind: 'kokoro-install', label: 'Install Kokoro' },
  qwen: { kind: 'qwen-install', label: 'Install Qwen3-TTS' },
  coqui: { kind: 'coqui-install', label: 'Install Coqui XTTS v2' },
};

/* #2010 (n2) — the "broken" remediation ("Repair X in Model Manager") needs a
   clickable action for the same reason the "missing" one got one above: an
   instruction with nothing to click is a dead end. Model Manager's own Repair
   control (kokoro-install.tsx et al.) hits this exact same install-job
   endpoint regardless of which fault produced the row — reinstalling the
   package IS the repair — so only the button's label needs to differ from
   ENGINE_INSTALL_ACTION. */
const ENGINE_REPAIR_ACTION: Record<'kokoro' | 'qwen' | 'coqui', BlockerDiagnosis['action']> = {
  kokoro: { kind: 'kokoro-install', label: 'Repair Kokoro' },
  qwen: { kind: 'qwen-install', label: 'Repair Qwen3-TTS' },
  coqui: { kind: 'coqui-install', label: 'Repair Coqui XTTS v2' },
};

/** #1999 — display names matching the Admin console's diagnostics row
    (diagnostics.ts's STANDARD_TTS), so the two surfaces name the same fault
    the same way. */
const PACKAGE_FAULT_ENGINE_NAME: Record<'kokoro' | 'qwen', string> = {
  kokoro: 'Kokoro',
  qwen: 'Qwen',
};

export function diagnoseTts(sidecar: BlockerDiagnosis, input: TtsDiagnosisInput): BlockerDiagnosis {
  if (sidecar.status === 'fail' && sidecar.cause !== 'unreachable-transient') {
    return diagnosis(
      'fail',
      'sidecar-blocked',
      'The voice engine needs to be fixed before a voice can be confirmed.',
      'Fix the voice engine above first.',
    );
  }
  if (input.noEngineAtAll) {
    return diagnosis(
      'fail',
      'no-engine-installed',
      'No voice engine is installed.',
      'Install Kokoro — the always-available default voice engine.',
      ENGINE_INSTALL_ACTION.kokoro,
    );
  }
  if (!input.anyEngineUsable && input.weightsMissingEngine) {
    return diagnosis(
      'fail',
      'weights-missing',
      `${input.weightsMissingEngine} is installed but its voice weights have not been downloaded.`,
      `Download ${input.weightsMissingEngine}'s voice weights.`,
      ENGINE_INSTALL_ACTION[input.weightsMissingEngine],
    );
  }
  /* Only a failing sidecar leaves the engine unconfirmed. A warn (a failed
     runtime update, #433) means it answered and is speaking. */
  if (sidecar.status === 'fail') {
    return diagnosis(
      'fail',
      'cannot-confirm-engine',
      'Waiting for the voice engine to respond to confirm this.',
      'Try again shortly.',
    );
  }
  if (!input.anyEngineUsable) {
    /* #1999 / #2010 (Major 1) — a "broken" fault (a real import that was
       attempted and raised) is preferred over a "missing" one (nothing on
       disk, so nothing has even been attempted) REGARDLESS of which engine
       has which: a broken package is the fault the user cannot infer on
       their own, while a missing one is self-evident from Model Manager's
       own inventory. Naming Kokoro for a plain "not installed" while Qwen
       silently fails to import — the #1944 shape this whole lane exists
       for — hid the real breakage entirely. Kokoro is still checked first
       when both engines share the SAME fault, matching the pre-split
       `kokoroPackageConfirmedBroken || qwenPackageConfirmedBroken` order. */
    const engine: 'kokoro' | 'qwen' | null =
      input.kokoroPackageFault === 'broken'
        ? 'kokoro'
        : input.qwenPackageFault === 'broken'
          ? 'qwen'
          : input.kokoroPackageFault === 'missing'
            ? 'kokoro'
            : input.qwenPackageFault === 'missing'
              ? 'qwen'
              : null;
    if (engine) {
      const fault = engine === 'kokoro' ? input.kokoroPackageFault : input.qwenPackageFault;
      const name = PACKAGE_FAULT_ENGINE_NAME[engine];
      if (fault === 'missing') {
        return diagnosis(
          'fail',
          'package-broken',
          `The ${name} package is missing from the voice engine runtime.`,
          `Install ${name} in Model Manager.`,
          ENGINE_INSTALL_ACTION[engine],
        );
      }
      return diagnosis(
        'fail',
        'package-broken',
        `The ${name} package is present but will not import in the voice engine runtime.`,
        `Repair ${name} in Model Manager.`,
        ENGINE_REPAIR_ACTION[engine],
      );
    }
  }
  return diagnosis('pass', 'pass', 'A voice engine is ready.', '');
}

export interface FfmpegDiagnosisInput {
  ffmpegPresent: boolean;
  ffprobePresent: boolean;
  /** Parsed "MAJOR.MINOR", or null when absent / unparseable (git builds). */
  version: string | null;
  /** True only when present AND parsed AND below the declared floor. */
  belowFloor: boolean;
  /** The declared floor, for the message copy. Null = check disabled. */
  minimum: string | null;
  /** Defaults to CASTWRIGHT_CONTAINER (#433). */
  inContainer?: boolean;
}

/** A missing binary. In a container the app installs it; elsewhere the user's
    package manager does. */
function ffmpegMissing(
  input: FfmpegDiagnosisInput,
  cause: BlockerCause,
  message: string,
  remediation: string,
): BlockerDiagnosis {
  if (input.inContainer ?? isContainer()) {
    return diagnosis('fail', cause, message, 'Install ffmpeg with the button.', {
      kind: 'ffmpeg-install',
      label: 'Install ffmpeg',
    });
  }
  return diagnosis('fail', cause, message, remediation);
}

export function diagnoseFfmpeg(input: FfmpegDiagnosisInput): BlockerDiagnosis {
  if (!input.ffmpegPresent && !input.ffprobePresent) {
    return ffmpegMissing(
      input, 'both-missing',
      'ffmpeg and ffprobe are not on PATH.',
      'Install ffmpeg (which bundles ffprobe) for your OS, then click Recheck.',
    );
  }
  if (!input.ffmpegPresent) {
    return ffmpegMissing(input, 'ffmpeg-missing', 'ffmpeg is not on PATH.', 'Install ffmpeg for your OS, then click Recheck.');
  }
  if (!input.ffprobePresent) {
    return ffmpegMissing(input, 'ffprobe-missing', 'ffprobe is not on PATH.', 'Install ffmpeg (which bundles ffprobe) for your OS, then click Recheck.');
  }
  /* ops-35 (#1877): installed, but older than the declared SUPPORT floor.
     That is "we have not tested this", not "this is broken" — so it WARNS.
     setup-readiness.ts computes `ready` as every(pass || warn), so the Setup
     Wizard stays advanceable and generation is never blocked. Only the
     dev/CI preflight hard-fails. */
  if (input.belowFloor && input.version && input.minimum) {
    return diagnosis(
      'warn', 'ffmpeg-too-old',
      `ffmpeg ${input.version} is older than Castwright supports (${input.minimum}+).`,
      `Castwright is tested against ffmpeg ${input.minimum} and newer — the audio pipeline parses ffmpeg's loudness output, which changes between versions. Upgrade ffmpeg, then click Recheck.`,
    );
  }
  return diagnosis('pass', 'pass', 'ffmpeg and ffprobe are both installed.', '');
}

/** True when at least one pulled tag prefix-matches a curated analyzer model
    from the pull allowlist — mirrors ollama-health.ts's tag-canonicalisation
    (bare ⇄ family-root / `-suffix`). Excludes non-analyzer installs (e.g. an
    embedding-only `nomic-embed-text`, absent from the allowlist). Backup label
    ONLY — never the gate. */
export function anyAnalyzerModelPulled(pulledTags: string[], curated: string[]): boolean {
  return pulledTags.some((tag) => {
    const tagRoot = tag.split(':')[0];
    return curated.some((m) => {
      const root = m.split(':')[0];
      return tag === m || tag.startsWith(`${m}-`) || (tagRoot === root && tag.startsWith(`${root}:`));
    });
  });
}

export interface AnalyzerDiagnosisInput {
  engine: AnalysisEngine;
  ollamaReachable: boolean;
  ollamaError: string | null;
  /** Resolved analyzer model pulled — today's gate signal (model-specific). */
  modelPulled: boolean;
  /** Any analyzer-capable model pulled — backup label only. */
  anyAnalyzerModelPulled: boolean;
  expectedModel: string;
  pullable: string[];
  geminiKeySet: boolean;
  /** #3084 — engine 'openai': the default analysis model names a saved endpoint. */
  defaultEndpointConfigured: boolean;
  /** Defaults to this process: a container cannot install Ollama into itself. */
  inContainer?: boolean;
  /** Defaults to this process: the app does not install Ollama on Linux (#6138). */
  platform?: NodeJS.Platform;
}

export function diagnoseAnalyzer(input: AnalyzerDiagnosisInput): BlockerDiagnosis {
  if (input.engine === 'openai') {
    return input.defaultEndpointConfigured
      ? diagnosis('pass', 'pass', 'The analyzer uses an OpenAI-compatible endpoint.', '')
      : diagnosis(
          'fail', 'endpoint-missing',
          'The default analysis model points at an analyzer endpoint that is not configured.',
          'Add the endpoint in Model Manager → Analyzer endpoints, or pick another default analysis model.',
          { kind: 'navigate', label: 'Open Model Manager', href: '#/models' },
        );
  }
  // ── Gate: byte-identical to today's pass/fail (fallback NOT modeled) ──
  if (input.engine === 'gemini') {
    if (!input.geminiKeySet) {
      return diagnosis(
        'fail', 'no-gemini-key',
        'No Gemini API key is configured.',
        'Enter a Gemini API key in Advanced Settings.',
        { kind: 'navigate', label: 'Open Advanced Settings', href: '#/advanced' },
      );
    }
  } else {
    if (!input.ollamaReachable) {
      if (input.inContainer ?? isContainer()) {
        return diagnosis(
          'fail', 'ollama-unreachable',
          input.ollamaError ?? 'The Ollama analyzer is not reachable.',
          'Set COMPOSE_PROFILES=ollama in .env for the bundled Ollama, or OLLAMA_URL for your own, then run docker compose up -d.',
        );
      }
      if ((input.platform ?? process.platform) === 'linux') {
        return diagnosis(
          'fail', 'ollama-unreachable',
          input.ollamaError ?? 'The local Ollama analyzer is not reachable.',
          'Install and start Ollama. Model Manager shows the command.',
          { kind: 'navigate', label: 'Open Model Manager', href: '#/models' },
        );
      }
      return diagnosis(
        'fail', 'ollama-unreachable',
        input.ollamaError ?? 'The local Ollama analyzer is not reachable.',
        'Install and start Ollama.',
        { kind: 'ollama-install', label: 'Install Ollama' },
      );
    }
    if (!input.modelPulled) {
      const action = input.pullable.includes(input.expectedModel)
        ? { kind: 'ollama-pull' as const, label: `Pull ${input.expectedModel}`, params: { model: input.expectedModel } }
        : undefined;
      return diagnosis(
        'fail', 'model-not-pulled',
        `The analyzer model "${input.expectedModel}" has not been pulled.`,
        action ? `Pull ${input.expectedModel}.` : `Pull it via the terminal: ollama pull ${input.expectedModel}`,
        action,
      );
    }
  }

  // ── activeUsable === true. Backup label splits green vs yellow (never gates). ──
  const geminiBackup = input.geminiKeySet;
  const localBackup = input.ollamaReachable && (input.anyAnalyzerModelPulled || input.modelPulled);
  if (geminiBackup && localBackup) {
    return diagnosis('pass', 'pass', 'Analyzer ready.', '');
  }
  return diagnosis('warn', 'pass', 'Analyzer ready — no backup analyzer configured.', '');
}
