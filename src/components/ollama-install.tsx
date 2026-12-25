/* Plan 61 — in-app Ollama install affordance.
 *
 * State machine surfaced to the user:
 *   not-detected → installing (with progress %) → installed-and-ready
 * On Linux (canInstall: false) the app installs nothing: the card shows the
 * command to run and a "Check again" button instead (#6138).
 *
 * Backed by:
 *   GET  /api/ollama/detect      → { installed, version, canInstall }
 *   POST /api/ollama/install     → { id, status, ... } (202)
 *   GET  /api/ollama/install/:id → poll
 *   POST /api/ollama/install/:id/recheck → re-probe (Windows GUI path)
 *
 * The component is intentionally self-contained — it owns its install
 * job and doesn't reach into redux. The Admin → Model Manager pane mounts
 * it and renders it as a fully-encapsulated card. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { PrimaryButton } from './primitives';
import { useInstallJobPoll } from '../hooks/use-install-job-poll';

export interface InstallJob {
  id: string;
  status: 'idle' | 'detecting' | 'downloading' | 'installing' | 'installed' | 'error';
  platform: string;
  arch: string;
  bytesReceived: number;
  bytesTotal: number | null;
  manualInstallerPath: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

interface DetectResp {
  installed: boolean;
  version: string | null;
  /* Missing counts as true. */
  canInstall?: boolean;
}

/* Poll interval while a job is mid-flight. Slow enough to keep the
   server happy, fast enough that a progress bar feels responsive. */
const POLL_INTERVAL_MS = 1_000;

const LINUX_INSTALL_COMMAND = 'curl -fsSL https://ollama.com/install.sh | sh';

const TOUCH_TARGET = 'min-h-[44px] fine-pointer:min-h-0';

function pct(job: InstallJob): number | null {
  if (job.status === 'installed') return 100;
  if (!job.bytesTotal || job.bytesTotal === 0) return null;
  return Math.round((job.bytesReceived / job.bytesTotal) * 100);
}

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function ManualInstall({
  busy,
  stillAbsent,
  error,
  onCheck,
}: {
  busy: boolean;
  stillAbsent: boolean;
  error: string | null;
  onCheck: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const resetRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(resetRef.current), []);

  const copy = async () => {
    try {
      /* Missing over plain HTTP on a phone; the text stays selectable. */
      await navigator.clipboard.writeText(LINUX_INSTALL_COMMAND);
      setCopied(true);
      clearTimeout(resetRef.current);
      resetRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      data-testid="ollama-install-manual"
      className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3 text-xs text-ink/60 break-words"
    >
      <p className="text-sm font-semibold text-ink">Install Ollama with one command</p>
      <p>
        Castwright can't install Ollama on Linux by itself. Run this in a terminal on the computer
        that runs Castwright:
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 basis-48 select-all whitespace-pre-wrap break-all rounded-xl bg-ink/5 p-3 font-mono text-ink">
          {LINUX_INSTALL_COMMAND}
        </code>
        <PrimaryButton variant="ghost" size="sm" onClick={copy} icon={false} className={TOUCH_TARGET}>
          {copied ? 'Copied' : 'Copy'}
        </PrimaryButton>
      </div>
      <p>It asks for your password. When it's done, press Check again.</p>
      <PrimaryButton
        variant="dark"
        onClick={onCheck}
        disabled={busy}
        icon={false}
        className={TOUCH_TARGET}
      >
        Check again
      </PrimaryButton>
      {stillAbsent && (
        <p role="status">
          Ollama isn't answering yet. If the command has finished, start it with "ollama serve", then
          check again.
        </p>
      )}
      {error && <p className="text-rose-700">{error}</p>}
    </div>
  );
}

/* onChecked: detect has answered again (found or not) or a job has ended, so the
   host re-reads what sits beside the card. */
export function OllamaInstall({ onChecked }: { onChecked?: () => void } = {}) {
  const [detect, setDetect] = useState<DetectResp | null>(null);
  const [job, setJob] = useState<InstallJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stillAbsent, setStillAbsent] = useState(false);

  const doDetect = useCallback(async () => {
    try {
      const res = await fetch('/api/ollama/detect');
      if (!res.ok) throw new Error(`detect failed: HTTP ${res.status}`);
      const body = (await res.json()) as DetectResp;
      setDetect(body);
      setError(null);
      return body;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, []);

  useEffect(() => {
    void doDetect();
  }, [doDetect]);

  const lookAgain = useCallback(async () => {
    setError(null);
    setStillAbsent(false);
    setBusy(true);
    const body = await doDetect();
    setBusy(false);
    if (body) onChecked?.();
    return body;
  }, [doDetect, onChecked]);

  const lost = useInstallJobPoll(
    '/api/ollama/install',
    job,
    setJob,
    () => {
      void doDetect();
      onChecked?.();
    },
    POLL_INTERVAL_MS,
  );

  const startInstall = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/ollama/install', { method: 'POST' });
      if (!res.ok) throw new Error(`start failed: HTTP ${res.status}`);
      const body = (await res.json()) as InstallJob;
      setJob(body);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const recheck = async () => {
    if (!job) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/ollama/install/${job.id}/recheck`, { method: 'POST' });
      if (!res.ok) throw new Error(`recheck failed: HTTP ${res.status}`);
      const body = (await res.json()) as InstallJob;
      setJob(body);
      void lookAgain();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /* Re-check and the manual card's button: a user who pressed one of them and
     lands on, or stays on, the manual card may only need to start Ollama. */
  const checkAgain = async () => {
    const body = await lookAgain();
    if (body && !body.installed) setStillAbsent(true);
  };

  /* Top-level states the UI surfaces:
       1. installed (either detected at boot or the job just finished)
       2. in-flight job (detecting / downloading / installing)
       3. not-installed, no active job — show the "Install Ollama" button, or
          the manual command when the server can't install it
     Plus error overlays. Until detect answers, no install affordance shows:
     the server may be one that can't install. */

  if (detect?.installed) {
    return (
      <div
        data-testid="ollama-install-ready"
        className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4"
      >
        <div className="flex items-center gap-3">
          <span className="w-2 h-2 rounded-full bg-emerald-600" />
          <div className="flex-1">
            <p className="text-sm font-semibold text-emerald-900">Ollama is installed</p>
            <p className="text-xs text-emerald-900/70 font-mono">
              {detect.version ?? 'version unknown'}
            </p>
          </div>
          <button
            type="button"
            onClick={checkAgain}
            disabled={busy}
            className={`${TOUCH_TARGET} px-3 py-1.5 rounded-full border border-emerald-300 bg-white text-xs text-emerald-900 hover:bg-emerald-100 disabled:opacity-50`}
          >
            Re-check
          </button>
        </div>
        {error && <p className="mt-2 text-xs text-rose-700">{error}</p>}
      </div>
    );
  }

  if (!detect) {
    return (
      <div
        data-testid="ollama-install-checking"
        className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3 text-xs text-ink/60"
      >
        {error ? (
          <>
            <p className="text-rose-700">{error}</p>
            <PrimaryButton
              variant="dark"
              onClick={lookAgain}
              disabled={busy}
              icon={false}
              className={TOUCH_TARGET}
            >
              Check again
            </PrimaryButton>
          </>
        ) : (
          <p>Checking for Ollama…</p>
        )}
      </div>
    );
  }

  if (detect.canInstall === false) {
    return (
      <ManualInstall busy={busy} stillAbsent={stillAbsent} error={error} onCheck={checkAgain} />
    );
  }

  if (job && job.status !== 'idle') {
    const progress = pct(job);
    return (
      <div
        data-testid="ollama-install-job"
        data-job-status={job.status}
        className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3"
      >
        <div className="flex items-center justify-between">
          <p className="text-sm font-semibold text-ink">
            {job.status === 'detecting' && 'Checking your system…'}
            {job.status === 'downloading' && 'Downloading Ollama installer…'}
            {job.status === 'installing' && 'Installing Ollama…'}
            {job.status === 'installed' && 'Ollama installed.'}
            {job.status === 'error' && 'Install failed.'}
          </p>
          <span className="text-xs font-mono text-ink/60">
            {job.platform}/{job.arch}
          </span>
        </div>

        {lost && <p className="text-xs text-amber-800">Connection lost. Retrying…</p>}
        {error && <p className="text-xs text-rose-700">{error}</p>}

        {job.status === 'downloading' && (
          <div>
            <div className="h-2 rounded-full bg-ink/10 overflow-hidden">
              <div
                data-testid="ollama-install-progress-bar"
                className="h-full bg-magenta transition-all"
                style={{ width: `${progress ?? 0}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-ink/60">
              {progress !== null ? `${progress}%` : 'Starting…'}
              {' · '}
              {formatMB(job.bytesReceived)}
              {job.bytesTotal ? ` / ${formatMB(job.bytesTotal)}` : ''}
            </p>
          </div>
        )}

        {job.status === 'installing' && job.manualInstallerPath && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 space-y-2">
            <p className="text-xs text-amber-900">
              Windows installer is GUI-based. Double-click this file to finish the install:
            </p>
            <p className="text-xs font-mono text-amber-900/85 break-all">
              {job.manualInstallerPath}
            </p>
            <PrimaryButton variant="dark" onClick={recheck} icon={false} className={TOUCH_TARGET}>
              {busy ? 'Re-checking…' : "I've finished — re-check"}
            </PrimaryButton>
          </div>
        )}

        {job.status === 'error' && (
          <div className="rounded-xl bg-rose-50 border border-rose-200 p-3 space-y-2">
            <p className="text-xs text-rose-900">{job.error ?? 'Install failed.'}</p>
            <PrimaryButton variant="dark" onClick={startInstall} icon={false} className={TOUCH_TARGET}>
              {busy ? 'Retrying…' : 'Try again'}
            </PrimaryButton>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="ollama-install-not-detected"
      className="rounded-2xl border border-ink/10 bg-white p-4 space-y-3"
    >
      <div>
        <p className="text-sm font-semibold text-ink">Ollama is not installed</p>
        <p className="mt-1 text-xs text-ink/60">
          The local analyzer needs Ollama to run on-device. Install it here, or set the analyzer
          engine to Gemini above.
        </p>
      </div>
      <PrimaryButton
        variant="dark"
        onClick={startInstall}
        disabled={busy}
        icon={false}
        className={TOUCH_TARGET}
      >
        {busy ? 'Starting…' : 'Install Ollama'}
      </PrimaryButton>
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}
