/* In-app voice-engine runtime bootstrap affordance (fs-21 wave 1b).
   CONTROLLED: the idle state comes from a required `status` prop (derived from
   models-status by the parent); the card owns only the bootstrap-job POST/poll.
   It also follows `status.job`, a job this card did not start (#433).

   Three idle states driven by status:

     1. installedOnDisk                 → green "Voice engine runtime ready" card
     2. !installedOnDisk && !pythonFound → decision-Z degrade: per-OS manual
                                          instructions + Re-check button
     3. !installedOnDisk && pythonFound  → one-click "Set up the voice engine
                                          runtime" button that POSTs bootstrap

   Routes:
     POST /api/setup/venv/bootstrap       → { id, status, step, error, ... } (202);
                                            `{ rebuild: true }` replaces the runtime
     GET  /api/setup/venv/bootstrap/:id   → poll

   The process/liveness pill is rendered by the parent (StepVoice), NOT here —
   this card is disk-only. */

import { useEffect, useRef, useState } from 'react';
import { PrimaryButton } from './primitives';
import { useAppInfo } from '../lib/use-app-info';
import type { ModelsStatus, RuntimeProcessState } from '../lib/api';
import type { components as ApiComponents } from '../lib/api-types';
import { VenvRebuildDialog } from './venv-rebuild-dialog';
import { KOKORO_CPU_SENTENCE } from './kokoro-cpu-notice';
import { RUNTIME_NAME, installedOptionalEngines, runtimeSizeSentence } from './venv-runtime';
import { POLL_TIMEOUT_MS, pollRefusal } from '../hooks/use-install-job-poll';

/* fe-57 (#1883): was hand-written, and was WRONG — it declared
   `status: 'installing'`, which this endpoint never emits. The venv
   bootstrapper's states are 'detecting' | 'bootstrapping' | 'installed' |
   'error' (server/src/tts/venv-bootstrap.ts:43); 'installing' is the SIBLING
   ollama/coqui/kokoro bootstrappers' vocabulary, copied here by mistake. The
   in-progress branch below therefore never matched in production, so the
   progress card never rendered during a real multi-minute bootstrap.
   Now aliased to the generated type so that class of drift is a compile error. */
export type VenvBootstrapJob = ApiComponents['schemas']['VenvBootstrapJob'];

const POLL_INTERVAL_MS = 1_500;

/* A restarted server numbers its jobs from 1 again, so the id alone is not enough. */
const jobKey = (j: VenvBootstrapJob) => `${j.id}:${j.startedAt}`;

/** No Python 3.12. Installing it is enough: Re-check then shows the set-up
    button. The by-hand commands are for a plain folder only, because a releases/
    install reads its runtime from another folder than the one they build. */
function ManualSetup({ onRecheck, error }: { onRecheck?: () => void; error: string | null }) {
  const { info } = useAppInfo();
  return (
    <div
      data-testid="venv-bootstrap-manual"
      className="rounded-2xl border border-ink/10 bg-canvas p-4 space-y-3"
    >
      <div>
        <p className="text-sm font-semibold text-ink">Python 3.12 not found</p>
        <p className="mt-1 text-xs text-ink/60">
          The voice engine runtime requires Python 3.12. Install it from{' '}
          <span className="font-medium text-ink">python.org</span>, then press Re-check and use the
          set-up button. If Python is still not found, restart Castwright.
        </p>
      </div>

      {info?.plainFolder === true && (
        <>
          <p className="text-xs text-ink/60">
            Or set it up yourself: run one of these commands from the Castwright folder.
          </p>

          <div className="space-y-2">
            <p className="text-xs font-semibold text-ink/70 uppercase tracking-wide">Windows</p>
            <pre className="text-xs bg-ink/5 text-ink rounded-lg p-3 overflow-x-auto leading-relaxed">
              {`node server\\tts-sidecar\\scripts\\bootstrap-venv.mjs py -3.12`}
            </pre>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-semibold text-ink/70 uppercase tracking-wide">
              macOS / Linux
            </p>
            <pre className="text-xs bg-ink/5 text-ink rounded-lg p-3 overflow-x-auto leading-relaxed">
              {`node server/tts-sidecar/scripts/bootstrap-venv.mjs python3.12`}
            </pre>
          </div>

          <p className="text-xs text-ink/60">
            The script finds your graphics card. To use the CPU instead, first run{' '}
            <code className="text-xs bg-ink/5 px-1 rounded">{'$env:ACCELERATOR = "cpu"'}</code>{' '}
            (Windows PowerShell), or put ACCELERATOR=cpu in front of the command (macOS / Linux). If
            you have an NVIDIA card but no lspci, or on WSL, put ACCELERATOR=nvidia in front of it.
            If server/tts-sidecar/.venv already exists, delete it first.
          </p>
        </>
      )}

      <button
        type="button"
        onClick={() => onRecheck?.()}
        className="px-3 py-1.5 rounded-full border border-ink/20 bg-white text-xs text-ink hover:bg-ink/5"
      >
        Re-check
      </button>
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}

/* #6340 — why an AMD card went unused, by the reason in the fallback marker.
   The rebuild advice names the Model Manager, the only page that always offers it. */
const AMD_FALLBACK_SENTENCE: Record<string, string> = {
  'path-too-long':
    "Your AMD card could not be used, because Castwright's folder path is too long for AMD's files. Running on the CPU. Move Castwright to a folder with a shorter path, or turn on long paths in Windows, then rebuild the runtime in the Model Manager.",
  'card-unsupported':
    "Your AMD card could not be used, because it cannot run AMD's current files. Running on the CPU.",
  'rocm-install-failed':
    "Your AMD card could not be used, because AMD's files could not be installed. Running on the CPU. Check your internet connection and free disk space, then rebuild the runtime in the Model Manager.",
};

export function VenvBootstrap({
  status,
  engines,
  updating = false,
  allowRebuild = false,
  onBootstrapped,
}: {
  // `process` is part of the prop shape for uniformity but the CARD is disk-only.
  status: {
    installedOnDisk: boolean;
    pythonFound: boolean;
    process: RuntimeProcessState;
  } & Partial<
    Pick<
      ModelsStatus['runtime'],
      'wantedProfile' | 'cardUnknown' | 'needsRebuild' | 'fallback' | 'job' | 'kokoroCpuReason'
    >
  >;
  /** Install states, so a Rebuild can name what it removes. */
  engines?: ModelsStatus['engines'];
  /** The running job is the automatic update. */
  updating?: boolean;
  /** Offer Rebuild on a runtime nothing is wrong with. */
  allowRebuild?: boolean;
  /** Called when a job ends, however it ends. */
  onBootstrapped?: () => void;
}) {
  const [job, setJob] = useState<VenvBootstrapJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /* A failed install is stale once the runtime is on disk (#1647); any other
     failed job has something to say over a runtime that is still there. */
  const [installJobId, setInstallJobId] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /* Polls missed in a row. Counting them re-arms the poll, since `job` does not
     change when one fails. */
  const [missed, setMissed] = useState(0);
  /* A job the server no longer knows, which a stale `status.job` must not revive. */
  const forgotten = useRef<string | null>(null);

  const running = status.job ?? null;
  useEffect(() => {
    if (!running || jobKey(running) === forgotten.current) return;
    setJob((prev) => (prev && jobKey(prev) === jobKey(running) ? prev : running));
  }, [running]);

  useEffect(() => {
    if (!job) return;
    if (job.status === 'installed' || job.status === 'error') return;
    if (pollRef.current) clearTimeout(pollRef.current);
    pollRef.current = setTimeout(async () => {
      try {
        const res = await fetch(`/api/setup/venv/bootstrap/${job.id}`, {
          signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
        });
        if (res.status === 404) {
          /* The server restarted: the parent re-reads the state from disk. */
          forgotten.current = jobKey(job);
          setMissed(0);
          setJob((prev) => (prev && jobKey(prev) === jobKey(job) ? null : prev));
          onBootstrapped?.();
          return;
        }
        const refused = pollRefusal(res.status);
        if (refused) {
          setMissed(0);
          setJob({ ...job, status: 'error', error: refused });
          return;
        }
        if (!res.ok) throw new Error(`poll failed: HTTP ${res.status}`);
        const body = (await res.json()) as VenvBootstrapJob;
        setMissed(0);
        setJob(body);
        if (body.status === 'installed' || body.status === 'error') {
          onBootstrapped?.();
        }
      } catch {
        setMissed((n) => n + 1);
      }
    }, POLL_INTERVAL_MS);
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [job, missed, onBootstrapped]);

  const startBootstrap = async (rebuild = false) => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/setup/venv/bootstrap', {
        method: 'POST',
        ...(rebuild
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rebuild: true }),
            }
          : {}),
      });
      if (!res.ok) {
        const refusal = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(refusal?.error ?? `start failed: HTTP ${res.status}`);
      }
      const started = (await res.json()) as VenvBootstrapJob;
      setInstallJobId(rebuild ? null : started.id);
      setJob(started);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const amdReason =
    status.fallback?.wanted === 'amd' ? AMD_FALLBACK_SENTENCE[status.fallback.reason] : undefined;
  const fallbackNote = status.fallback ? (
    <p className="text-xs text-amber-800">
      {amdReason ?? (
        <>
          Your{' '}
          {RUNTIME_NAME[status.fallback.wanted as keyof typeof RUNTIME_NAME] ??
            status.fallback.wanted}{' '}
          card could not be used; running on the CPU.
        </>
      )}
    </p>
  ) : null;

  // Job in progress. BOTH pre-terminal states must render the card: the job
  // starts at 'detecting' and spends the long tail in 'bootstrapping'.
  if (job && (job.status === 'detecting' || job.status === 'bootstrapping')) {
    return (
      <div
        data-testid="venv-bootstrap-job"
        data-job-status={job.status}
        className="rounded-2xl border border-ink/10 bg-canvas p-4 space-y-2"
      >
        <div className="flex items-center gap-3">
          <span className="w-3 h-3 rounded-full border-2 border-magenta border-t-transparent animate-spin" />
          <p className="text-sm font-semibold text-ink">
            {updating ? 'Updating' : 'Setting up'} the voice engine runtime…
          </p>
        </div>
        {job.step && <p className="text-xs text-ink/60">{job.step}</p>}
        <p className="text-xs text-ink/60">
          {updating || status.cardUnknown ? '' : `${runtimeSizeSentence(status.wantedProfile)} `}
          This can take several minutes.
        </p>
        {missed > 0 && <p className="text-xs text-amber-800">Connection lost. Retrying…</p>}
      </div>
    );
  }

  // Job error — but the disk truth wins: if the venv is actually present on disk
  // (observed by the parent's status refetch), a stale error job must not keep
  // "Setup failed" up over the green ready state below.
  if (job && job.status === 'error' && !status.installedOnDisk) {
    return (
      <div
        data-testid="venv-bootstrap-error"
        className="rounded-2xl border border-rose-200 bg-rose-50 p-4 space-y-2"
      >
        <p className="text-sm font-semibold text-rose-900">Setup failed</p>
        <p className="text-xs text-rose-900/80">{job.error ?? 'Bootstrap failed.'}</p>
        <PrimaryButton variant="dark" onClick={() => void startBootstrap()} icon={false}>
          {busy ? 'Retrying…' : 'Try again'}
        </PrimaryButton>
      </div>
    );
  }

  // State 1: runtime present on disk (or just installed)
  if (status.installedOnDisk || job?.status === 'installed') {
    const needsRebuild = status.needsRebuild ?? null;
    const jobError =
      job?.status === 'error' && job.id !== installJobId ? (job.error ?? 'Failed.') : null;
    return (
      <div
        data-testid="venv-bootstrap-ready"
        className={[
          'rounded-2xl border p-4 space-y-2',
          needsRebuild ? 'border-amber-200 bg-amber-50' : 'border-emerald-200 bg-emerald-50',
        ].join(' ')}
      >
        <div className="flex items-center gap-3 flex-wrap">
          <span
            className={`w-2 h-2 rounded-full ${needsRebuild ? 'bg-amber-600' : 'bg-emerald-600'}`}
          />
          <div className="flex-1 min-w-[12rem]">
            <p
              className={`text-sm font-semibold ${needsRebuild ? 'text-amber-900' : 'text-emerald-900'}`}
            >
              {needsRebuild
                ? 'Voice engine runtime needs a rebuild'
                : 'Voice engine runtime ready'}
            </p>
            <p
              className={`text-xs ${needsRebuild ? 'text-amber-900/80' : 'text-emerald-900/70'}`}
            >
              {needsRebuild === 'python'
                ? 'It was built for a different Python and cannot start.'
                : needsRebuild === 'card'
                  ? 'It was built for a different card than the one now in use.'
                  : needsRebuild === 'torch'
                    ? 'It uses an old version of PyTorch with a known security hole.'
                    : 'The Python runtime is set up — all voice engines can be loaded.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onBootstrapped?.()}
            className="min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full border border-emerald-300 bg-white text-xs text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
          >
            Re-check
          </button>
          {(needsRebuild || allowRebuild) && (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              disabled={busy}
              className="min-h-[44px] fine-pointer:min-h-0 px-3 py-1.5 rounded-full border border-ink/20 bg-white text-xs font-semibold text-ink hover:bg-ink/5 disabled:opacity-50"
            >
              {busy ? 'Starting…' : 'Rebuild the runtime'}
            </button>
          )}
        </div>
        {fallbackNote}
        {status.kokoroCpuReason && (
          <p className="text-xs text-amber-800">{KOKORO_CPU_SENTENCE[status.kokoroCpuReason]}</p>
        )}
        {(error ?? jobError) && <p className="text-xs text-rose-700">{error ?? jobError}</p>}
        <VenvRebuildDialog
          open={confirming}
          wantedProfile={status.cardUnknown ? undefined : status.wantedProfile}
          installed={engines ? installedOptionalEngines(engines) : null}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void startBootstrap(true);
          }}
        />
      </div>
    );
  }

  // State 3: decision-Z — no Python found → manual instructions
  if (!status.pythonFound) {
    return <ManualSetup onRecheck={onBootstrapped} error={error} />;
  }

  // State 2: Python found but no venv → one-click setup
  return (
    <div
      data-testid="venv-bootstrap-setup"
      className="rounded-2xl border border-ink/10 bg-canvas p-4 space-y-3"
    >
      <div>
        <p className="text-sm font-semibold text-ink">Voice engine runtime not set up</p>
        <p className="mt-1 text-xs text-ink/60">
          Voice engines need a Python runtime with their dependencies installed.
          This is a one-time setup.{' '}
          {!status.cardUnknown && runtimeSizeSentence(status.wantedProfile)}
        </p>
      </div>
      <PrimaryButton
        variant="dark"
        onClick={() => void startBootstrap()}
        disabled={busy}
        icon={false}
      >
        {busy ? 'Starting…' : 'Set up the voice engine runtime'}
      </PrimaryButton>
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}
