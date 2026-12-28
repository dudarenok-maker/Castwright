/* In-app Kokoro install affordance. Mirrors coqui-install.tsx but for the
   default Kokoro engine. CONTROLLED: the idle state comes from a required
   `status` prop (derived from models-status by the parent); the card owns only
   the install-job POST/poll:

     POST /api/kokoro/install         → { id, status, step, ... } (202)
     GET  /api/kokoro/install/:id     → poll

   Progress is STEP-based (install-kokoro.mjs streams step lines; the ~330 MB
   download has no single byte total). Kokoro is the DEFAULT engine — copy frames
   it as such. */

import { useState } from 'react';
import { PrimaryButton } from './primitives';
import { useInstallJobPoll } from '../hooks/use-install-job-poll';
import { KOKORO_CPU_SENTENCE, type KokoroCpuReason } from './kokoro-cpu-notice';
import type { EngineHealthState, PackageFault } from '../lib/api';

export interface KokoroInstallJob {
  id: string;
  status: 'detecting' | 'installing' | 'installed' | 'error';
  step: string | null;
  error: string | null;
  /** What the ONNX runtime restore did (#6170). */
  ortOutcome?:
    | 'not-needed'
    | 'already-in-place'
    | 'swapped'
    | 'cpu-fallback'
    | 'runtime-outdated'
    | null;
  /** The job was "Try the GPU again" on an installed Kokoro (#6170). */
  gpuRetry?: boolean;
  /** Whether Kokoro still works after a failed retry; null when unknown. */
  kokoroUsable?: boolean | null;
  startedAt: number;
  updatedAt: number;
}

export function KokoroInstall({
  status,
  cpuReason,
  onInstalled,
}: {
  status: { state: EngineHealthState; packageBroken: boolean; packageFault: PackageFault };
  /** Why Kokoro runs on the CPU, or null when it does not (#6170). */
  cpuReason?: KokoroCpuReason | null;
  onInstalled?: () => void;
}) {
  const [job, setJob] = useState<KokoroInstallJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const lost = useInstallJobPoll('/api/kokoro/install', job, setJob, () => onInstalled?.());

  const startInstall = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/kokoro/install', { method: 'POST' });
      if (!res.ok) throw new Error(`start failed: HTTP ${res.status}`);
      setJob((await res.json()) as KokoroInstallJob);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = (status.state === 'ready' || status.state === 'loaded') && !status.packageBroken;

  /* A retry that failed and left Kokoro working keeps the installed card. The
     server says so. A failed job never calls onInstalled: in the Model Manager
     that restarts the voice engine, which a refusal is there to prevent. */
  const retryFailed = job?.status === 'error' && !!job.gpuRetry && job.kokoroUsable === true;
  /* A status that names a package fault outranks that answer: Re-check on the
     installed card restarts the voice engine in the Model Manager. */
  const packageFaulty =
    status.packageBroken || status.packageFault !== 'ok' || status.state === 'package-missing';

  /* Only `not-installed` can be retried: on a processor with no GPU build
     (`no-build`) every install ends `cpu-fallback`, and on `not-working` the
     GPU files are already installed, so trying again cannot help. */
  const gpuSupportFailed =
    cpuReason === 'not-installed' && job?.ortOutcome === 'cpu-fallback' ? (
      <p className="text-xs text-amber-800">
        The GPU support could not be installed. Check your internet connection and free disk space,
        then try again. The server log has the details.
      </p>
    ) : cpuReason === 'not-installed' && job?.ortOutcome === 'runtime-outdated' ? (
      <p className="text-xs text-amber-800">
        The voice engine runtime is older than the app. Rebuild it in the Model Manager to use the
        graphics card.
      </p>
    ) : null;

  if (!job || job.status === 'installed' || retryFailed) {
    if (retryFailed ? !packageFaulty : ready) {
      return (
        <div
          data-testid="kokoro-install-ready"
          className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 space-y-2"
        >
          <div className="flex items-center gap-3">
            <span className="w-2 h-2 rounded-full bg-emerald-600" />
            <div className="flex-1">
              <p className="text-sm font-semibold text-emerald-900">Kokoro is installed</p>
              <p className="text-xs text-emerald-900/70">
                The default voice engine is ready — English voices are available in the
                per-character voice picker.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onInstalled?.()}
              className="px-3 py-1.5 rounded-full border border-emerald-300 bg-white text-xs text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
            >
              Re-check
            </button>
          </div>
          {cpuReason === 'no-build' && (
            <p className="text-xs text-amber-800">It runs on the CPU on this machine.</p>
          )}
          {cpuReason === 'not-working' && (
            <p className="text-xs text-amber-800">{KOKORO_CPU_SENTENCE['not-working']}</p>
          )}
          {cpuReason === 'not-installed' && (
            <div className="flex items-center gap-3 flex-wrap">
              <p className="flex-1 text-xs text-amber-800">It runs on the CPU for now.</p>
              <button
                type="button"
                onClick={startInstall}
                disabled={busy}
                className="min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full border border-ink/20 bg-white text-xs font-semibold text-ink hover:bg-ink/5 disabled:opacity-50"
              >
                {busy ? 'Starting…' : 'Try the GPU again'}
              </button>
            </div>
          )}
          {gpuSupportFailed}
          {retryFailed && <p className="text-xs text-rose-700">{job?.error ?? 'Install failed.'}</p>}
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    if (status.packageFault === 'broken') {
      return (
        <div
          data-testid="kokoro-install-repair"
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">
              Kokoro is installed but fails to load
            </p>
            <p className="mt-1 text-xs text-amber-900/70">
              The Kokoro package is on disk but the voice engine can't import it. Repair checks the
              voice files and the ONNX runtime, and tells you if the package itself needs
              reinstalling.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Repair Kokoro'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    /* #2010 (Major 2) — the voice engine has confirmed the package is genuinely
       missing (not merely disk-state's `package-missing`, which can be stale
       until the sidecar has actually probed it). packageFault takes priority
       over the disk-only state below so this card can never say "Repair" for
       a fault the Setup checker / Admin console are simultaneously calling
       "missing" and pointing at Install for. */
    if (status.packageFault === 'missing') {
      return (
        <div
          data-testid="kokoro-install-missing"
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">The Kokoro package is missing</p>
            <p className="mt-1 text-xs text-amber-900/70">
              The voice engine confirmed the Kokoro package is not installed. Install downloads the
              voice files, then tells you if the package still needs installing.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Install Kokoro'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    if (status.state === 'package-missing') {
      return (
        <div
          data-testid="kokoro-install-package-missing"
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">
              Kokoro weights present — package needs repair
            </p>
            <p className="mt-1 text-xs text-amber-900/70">
              The voice weights are downloaded but the Kokoro package is missing. Repair checks the
              voice files and the ONNX runtime, and tells you if the package itself needs
              reinstalling.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Repair Kokoro'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    if (status.state === 'weights-missing') {
      return (
        <div
          data-testid="kokoro-install-weights-missing"
          className="rounded-2xl border border-ink/10 bg-canvas p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-ink">
              Kokoro is installed — voice weights not downloaded
            </p>
            <p className="mt-1 text-xs text-ink/60">
              The Kokoro package is ready; fetch its ~330 MB voice weights to start generating
              audio.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Download weights'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    return (
      <div
        data-testid="kokoro-install-not-detected"
        className="rounded-2xl border border-ink/10 bg-canvas p-4 space-y-3"
      >
        <div>
          <p className="text-sm font-semibold text-ink">Kokoro is not installed</p>
          <p className="mt-1 text-xs text-ink/60">
            Kokoro is the default voice engine — 28 expressive English voices, fast CPU inference,
            and a compact ~330 MB footprint. Install it once and every book benefits immediately.
            Qwen (voice design) and Coqui (zero-shot cloning) are separate optional engines.
          </p>
        </div>
        <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
          {busy ? 'Starting…' : 'Install Kokoro'}
        </PrimaryButton>
        {error && <p className="text-xs text-rose-700">{error}</p>}
      </div>
    );
  }

  if (job.status === 'detecting' || job.status === 'installing') {
    return (
      <div
        data-testid="kokoro-install-job"
        data-job-status={job.status}
        className="rounded-2xl border border-ink/10 bg-canvas p-4 space-y-2"
      >
        <div className="flex items-center gap-3">
          <span className="w-3 h-3 rounded-full border-2 border-magenta border-t-transparent animate-spin" />
          <p className="text-sm font-semibold text-ink">
            {job.status === 'detecting' ? 'Checking your system…' : 'Installing Kokoro…'}
          </p>
        </div>
        <p className="text-xs text-ink/60">
          {job.step ?? 'Downloading Kokoro weights (~330 MB) — this should only take a minute.'}
        </p>
        {lost && <p className="text-xs text-amber-800">Connection lost. Retrying…</p>}
      </div>
    );
  }

  return (
    <div
      data-testid="kokoro-install-error"
      className="rounded-2xl border border-rose-200 bg-rose-50 p-4 space-y-2"
    >
      <p className="text-sm font-semibold text-rose-900">Kokoro install failed</p>
      <p className="text-xs text-rose-900/80">{job.error ?? 'Install failed.'}</p>
      {gpuSupportFailed}
      <PrimaryButton variant="dark" onClick={startInstall} icon={false}>
        {busy ? 'Retrying…' : 'Try again'}
      </PrimaryButton>
    </div>
  );
}
