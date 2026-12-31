/* In-app Whisper ASR install affordance (srv-31, plan 186). Mirrors
   qwen-install.tsx for the content-QA ASR engine:

     GET  /api/whisper/detect          → { state, installed, gpuLibrary }
     POST /api/whisper/install         → { id, status, step, ... } (202)
     GET  /api/whisper/install/:id     → poll
     POST /api/whisper/install/:id/recheck → re-probe

   Progress is STEP-based (install-whisper.mjs streams `[install-whisper]` step
   lines). Self-contained — owns its install job, no redux. */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { PrimaryButton } from './primitives';
import { useInstallJobPoll } from '../hooks/use-install-job-poll';

export type WhisperInstallState = 'not-installed' | 'model-missing' | 'ready';

export interface WhisperInstallJob {
  id: string;
  status: 'detecting' | 'installing' | 'installed' | 'error';
  step: string | null;
  error: string | null;
  /** The graphics card library step (#6319); null: the job has not come to it. */
  libraryStep?: 'running' | 'done' | 'failed' | null;
  startedAt: number;
  updatedAt: number;
}

interface DetectResp {
  state: WhisperInstallState;
  installed: boolean;
  gpuLibrary?: 'not-needed' | 'present' | 'missing' | 'unsupported';
}

export function WhisperInstall({
  onInstalled,
  rereadKey,
}: {
  onInstalled?: () => void;
  /** A change reads the settings and the engine's health again. */
  rereadKey?: string;
} = {}) {
  const [detect, setDetect] = useState<DetectResp | null>(null);
  const [job, setJob] = useState<WhisperInstallJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /* Registry default until /api/config answers — matches qa.asr.model's own
     default (registry.ts), so a failed/slow config fetch never shows a wrong
     model name, only a possibly-stale one. */
  const [asrModel, setAsrModel] = useState<string>('base');
  /* #6319 — is the graphics card chosen, and can the voice engine already use
     it (it may have found a CUDA 12 toolkit on the machine). */
  const [wantsGpu, setWantsGpu] = useState<boolean | null>(null);
  const [onCard, setOnCard] = useState(false);
  /* Unknown until /api/config answers: the card then says nothing about it. */
  const [asrEnabled, setAsrEnabled] = useState<boolean | null>(null);

  const doDetect = useCallback(async () => {
    try {
      const res = await fetch('/api/whisper/detect');
      if (!res.ok) throw new Error(`detect failed: HTTP ${res.status}`);
      const body = (await res.json()) as DetectResp;
      setDetect(body);
      return body;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /* A new choice starts the card over; a running download is still followed.
     The key also changes when the engine's restart ends, so a failed library
     download keeps its reason until the library has arrived. */
  useEffect(() => {
    setError(null);
    setJob((j) =>
      j?.status === 'installed' || (j?.status === 'error' && j.libraryStep !== 'failed') ? null : j,
    );
    void doDetect().then((found) => {
      if (found && found.gpuLibrary !== 'missing') {
        setJob((j) => (j?.status === 'error' ? null : j));
      }
    });
  }, [rereadKey, doDetect]);

  useEffect(() => {
    /* PR #2008 review (m1): this card used to hard-code "the `base` model",
       which the Major-1 fix made outright wrong for anyone who overrides
       qa.asr.model — the installer now fetches the CONFIGURED model, not
       base. Best-effort: a failed/mocked-empty fetch just keeps the
       registry-default label above instead of erroring the whole card.
       Routed through api.getConfig() (#2344) rather than a raw fetch — the
       real implementation THROWS on a non-ok response instead of resolving
       null, so the swallow now happens in the .catch() below rather than
       the ternary that used to guard res.json(). Same end result: any
       failure (or a mocked-empty response with no qa.asr.model key) just
       keeps the registry-default label above. */
    void api
      .getConfig()
      .then((body) => {
        const effective = body.values?.['qa.asr.model']?.effective;
        if (typeof effective === 'string' && effective.trim()) setAsrModel(effective);
        const device = body.values?.['qa.asr.device']?.effective;
        if (typeof device === 'string') setWantsGpu(device.trim().toLowerCase().startsWith('cuda'));
        setAsrEnabled(body.values?.['qa.asr.enabled']?.effective === true);
      })
      .catch(() => {});
    void api
      .getSidecarHealth()
      .then((h) => setOnCard(h.asrGpuReady === true))
      .catch(() => {});
  }, [rereadKey]);

  const lost = useInstallJobPoll('/api/whisper/install', job, setJob, () => {
    void doDetect();
    onInstalled?.();
  });

  const startInstall = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/whisper/install', { method: 'POST' });
      if (!res.ok) throw new Error(`start failed: HTTP ${res.status}`);
      setJob((await res.json()) as WhisperInstallJob);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /* A job at the graphics card library comes before the "installed" view: that
     job runs, or fails, while Whisper itself is installed. */
  /* A failed library step says nothing once the graphics card is not chosen. */
  const moot = job?.libraryStep === 'failed' && wantsGpu === false;
  const shownJob = moot ? null : job;
  /* The install state may be from before that job: a full install ends there too. */
  useEffect(() => {
    if (!moot) return;
    setJob(null);
    void doDetect();
  }, [moot, doDetect]);
  const libraryStep = shownJob?.libraryStep;
  const jobFirst = libraryStep === 'running' || libraryStep === 'failed';
  const jobRunning = shownJob?.status === 'detecting' || shownJob?.status === 'installing';
  const cpuOnly =
    detect?.gpuLibrary === 'unsupported' ? ' On this machine Whisper runs on the CPU.' : '';

  if (!jobFirst && detect?.installed && detect.gpuLibrary === 'missing' && wantsGpu && !onCard) {
    return (
      <div
        data-testid="whisper-install-library-missing"
        className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-2"
      >
        <p className="text-sm font-semibold text-amber-900">Whisper ASR is installed</p>
        <p className="text-xs text-amber-900/80">
          Whisper is set to run on the graphics card, but it needs one more download (about 600 MB).
          Until then it runs on the CPU.
        </p>
        <PrimaryButton
          variant="dark"
          onClick={startInstall}
          disabled={busy || jobRunning}
          icon={false}
        >
          {busy || jobRunning ? 'Starting…' : 'Download'}
        </PrimaryButton>
        {error && <p className="text-xs text-rose-700">{error}</p>}
      </div>
    );
  }

  if (!jobFirst && detect?.installed) {
    return (
      <div
        data-testid="whisper-install-ready"
        className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4"
      >
        <div className="flex items-center gap-3">
          <span className="w-2 h-2 rounded-full bg-emerald-600" />
          <div className="flex-1">
            <p className="text-sm font-semibold text-emerald-900">Whisper ASR is installed</p>
            <p className="text-xs text-emerald-900/70">
              Per-sentence content QA is available.
              {asrEnabled === false && ' Turn it on with the Speech check item in the setup wizard.'}
              {cpuOnly}
            </p>
          </div>
          <button
            type="button"
            onClick={doDetect}
            disabled={busy}
            className="px-3 py-1.5 rounded-full border border-emerald-300 bg-white text-xs text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
          >
            Re-check
          </button>
        </div>
      </div>
    );
  }

  if (shownJob && (shownJob.status === 'detecting' || shownJob.status === 'installing')) {
    return (
      <div
        data-testid="whisper-install-job"
        data-job-status={shownJob.status}
        className="rounded-2xl border border-ink/10 bg-white p-4 space-y-2"
      >
        <div className="flex items-center gap-3">
          <span className="w-3 h-3 rounded-full border-2 border-magenta border-t-transparent animate-spin" />
          <p className="text-sm font-semibold text-ink">
            {shownJob.status === 'detecting'
              ? 'Checking your system…'
              : libraryStep === 'running'
                ? 'Installing the graphics card library…'
                : 'Installing Whisper ASR…'}
          </p>
        </div>
        <p className="text-xs text-ink/60">
          {shownJob.step ?? 'Installing faster-whisper + downloading the model — this can take a minute.'}
        </p>
        {lost && <p className="text-xs text-amber-800">Connection lost. Retrying…</p>}
      </div>
    );
  }

  if (shownJob && shownJob.status === 'error') {
    return (
      <div
        data-testid="whisper-install-error"
        className="rounded-2xl border border-rose-200 bg-rose-50 p-4 space-y-2"
      >
        <p className="text-sm font-semibold text-rose-900">
          {libraryStep === 'failed'
            ? 'Graphics card library not installed'
            : 'Whisper install failed'}
        </p>
        <p className="text-xs text-rose-900/80">{shownJob.error ?? 'Install failed.'}</p>
        <PrimaryButton variant="dark" onClick={startInstall} icon={false}>
          {busy ? 'Retrying…' : 'Try again'}
        </PrimaryButton>
      </div>
    );
  }

  return (
    <div
      data-testid="whisper-install-not-detected"
      className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3"
    >
      <div>
        <p className="text-sm font-semibold text-ink">Whisper ASR is not installed</p>
        <p className="mt-1 text-xs text-ink/60">
          The ASR content-QA gate transcribes each sentence and re-records "fluent but wrong words"
          generations the signal checks can't catch. Installing downloads faster-whisper + the{' '}
          <code className="font-mono">{asrModel}</code> model (the one configured for Content-QA;
          size varies by model) into the Hugging Face cache; it runs in the background.
          {asrEnabled === false && ' Then turn it on with the Speech check item in the setup wizard.'}
          {cpuOnly}
        </p>
      </div>
      <PrimaryButton variant="dark" onClick={startInstall} disabled={busy} icon={false}>
        {busy ? 'Starting…' : 'Install Whisper ASR'}
      </PrimaryButton>
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}
