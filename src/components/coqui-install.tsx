/* In-app Coqui XTTS v2 install affordance. Mirrors qwen-install.tsx but for the
   alternate Coqui engine. CONTROLLED: the idle state comes from a required
   `status` prop (derived from models-status by the parent); the card owns only
   the install-job POST/poll:

     POST /api/coqui/install         → { id, status, step, ... } (202)
     GET  /api/coqui/install/:id     → poll

   Progress is STEP-based (install-coqui.mjs streams `[install-coqui]` step
   lines; the ~1.8 GB download has no single byte total). The job pip-installs the
   opt-in coqui-tts package and then pre-fetches the weights; Coqui is the
   ALTERNATE engine, so the copy frames it as optional rather than the default. */

import { useState } from 'react';
import { PrimaryButton } from './primitives';
import { useInstallJobPoll } from '../hooks/use-install-job-poll';
import type { EngineHealthState, PackageFault } from '../lib/api';

export interface CoquiInstallJob {
  id: string;
  status: 'detecting' | 'installing' | 'installed' | 'error';
  step: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

interface CoquiInstallProps {
  status: { state: EngineHealthState; packageBroken: boolean; packageFault: PackageFault };
  onInstalled?: () => void;
  /* #6605 — the sidecar predicts Coqui will run on the processor. Only Model
     Manager passes this. */
  runsOnCpu?: boolean;
}

/* A fragment, so the note arriving after the first render doesn't remount the
   card and drop a running install job. */
export function CoquiInstall(props: CoquiInstallProps) {
  return (
    <>
      <CoquiInstallCard {...props} />
      {props.runsOnCpu && (
        <p data-testid="coqui-cpu-slow" className="mt-2 text-xs text-amber-800">
          Coqui will run on this computer&rsquo;s processor, so it is slow. A short line can take much
          longer to make than to play.
        </p>
      )}
    </>
  );
}

function CoquiInstallCard({ status, onInstalled, runsOnCpu }: CoquiInstallProps) {
  const [job, setJob] = useState<CoquiInstallJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const lost = useInstallJobPoll('/api/coqui/install', job, setJob, () => onInstalled?.());

  const startInstall = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/coqui/install', { method: 'POST' });
      if (!res.ok) throw new Error(`start failed: HTTP ${res.status}`);
      setJob((await res.json()) as CoquiInstallJob);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = (status.state === 'ready' || status.state === 'loaded') && !status.packageBroken;

  if (!job || job.status === 'installed') {
    if (ready) {
      return (
        <div
          data-testid="coqui-install-ready"
          className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4"
        >
          <div className="flex items-center gap-3">
            <span className="w-2 h-2 rounded-full bg-emerald-600" />
            <div className="flex-1">
              <p className="text-sm font-semibold text-emerald-900">Coqui XTTS v2 is installed</p>
              <p className="text-xs text-emerald-900/70">
                Its zero-shot cloning voices are available in the per-character voice picker.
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
        </div>
      );
    }

    if (status.packageFault === 'broken') {
      return (
        <div
          data-testid="coqui-install-repair"
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">
              Coqui XTTS v2 is installed but fails to load
            </p>
            <p className="mt-1 text-xs text-amber-900/70">
              The Coqui package is on disk but the voice engine can't import it. Repair reinstalls
              the package.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Repair Coqui XTTS v2'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    /* #2010 (Major 2) — see kokoro-install.tsx's identical branch: a live
       sidecar-confirmed "missing" fault takes priority over the disk-only
       state check below, so this card can't say "Repair" for a fault the
       Setup checker / Admin console are calling "missing" and pointing at
       Install for. */
    if (status.packageFault === 'missing') {
      return (
        <div
          data-testid="coqui-install-missing"
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">The Coqui package is missing</p>
            <p className="mt-1 text-xs text-amber-900/70">
              The voice engine confirmed the Coqui package is not installed. Install reinstalls it.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Install Coqui XTTS v2'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    if (status.state === 'package-missing') {
      return (
        <div
          data-testid="coqui-install-package-missing"
          className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-amber-900">
              Coqui XTTS v2 weights present — package needs repair
            </p>
            <p className="mt-1 text-xs text-amber-900/70">
              The XTTS v2 weights are downloaded but the Coqui package is missing. Repair reinstalls
              it.
            </p>
          </div>
          <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
            {busy ? 'Starting…' : 'Repair Coqui XTTS v2'}
          </PrimaryButton>
          {error && <p className="text-xs text-rose-700">{error}</p>}
        </div>
      );
    }

    if (status.state === 'weights-missing') {
      return (
        <div
          data-testid="coqui-install-weights-missing"
          className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3"
        >
          <div>
            <p className="text-sm font-semibold text-ink">
              Coqui XTTS v2 is installed — voice weights not downloaded
            </p>
            <p className="mt-1 text-xs text-ink/60">
              The Coqui package is ready; pre-fetch the XTTS v2 model (~1.8 GB) to enable its
              zero-shot voice cloning.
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
        data-testid="coqui-install-not-detected"
        className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3"
      >
        <div>
          <p className="text-sm font-semibold text-ink">Coqui XTTS v2 is not installed</p>
          <p className="mt-1 text-xs text-ink/60">
            Coqui XTTS v2 is an alternate engine — zero-shot voice cloning from a short reference clip,
            plus ~30 baked multilingual voices. Installing pre-fetches the model (~1.8 GB)
            {runsOnCpu ? '.' : ' and it needs ~3 GB VRAM to run.'} Optional: Kokoro and Qwen cover the
            defaults — install Coqui only if you want its zero-shot cloning.
          </p>
        </div>
        <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
          {busy ? 'Starting…' : 'Install Coqui XTTS v2'}
        </PrimaryButton>
        {error && <p className="text-xs text-rose-700">{error}</p>}
      </div>
    );
  }

  if (job.status === 'detecting' || job.status === 'installing') {
    return (
      <div
        data-testid="coqui-install-job"
        data-job-status={job.status}
        className="rounded-2xl border border-ink/10 bg-white p-4 space-y-2"
      >
        <div className="flex items-center gap-3">
          <span className="w-3 h-3 rounded-full border-2 border-magenta border-t-transparent animate-spin" />
          <p className="text-sm font-semibold text-ink">
            {job.status === 'detecting' ? 'Checking your system…' : 'Installing Coqui XTTS v2…'}
          </p>
        </div>
        <p className="text-xs text-ink/60">
          {job.step ?? 'Downloading the XTTS v2 model (~1.8 GB) — this can take a few minutes.'}
        </p>
        {lost && <p className="text-xs text-amber-800">Connection lost. Retrying…</p>}
      </div>
    );
  }

  return (
    <div
      data-testid="coqui-install-error"
      className="rounded-2xl border border-rose-200 bg-rose-50 p-4 space-y-2"
    >
      <p className="text-sm font-semibold text-rose-900">Coqui install failed</p>
      <p className="text-xs text-rose-900/80">{job.error ?? 'Install failed.'}</p>
      <PrimaryButton variant="dark" onClick={startInstall} icon={false}>
        {busy ? 'Retrying…' : 'Try again'}
      </PrimaryButton>
    </div>
  );
}
