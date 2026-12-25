/* Plan 307 task 8 (#433) — in-app ffmpeg install, for a container only: the
   image ships without ffmpeg and the user has no package manager in it.

     POST /api/ffmpeg/install     → { id, status, step, error } (202)
     GET  /api/ffmpeg/install/:id → poll

   Owns its job; useInstallJobPoll polls it. */

import { useState } from 'react';
import { PrimaryButton } from './primitives';
import { useInstallJobPoll } from '../hooks/use-install-job-poll';
import type { components as ApiComponents } from '../lib/api-types';

type FfmpegInstallJob = ApiComponents['schemas']['FfmpegInstallJob'];

const POLL_INTERVAL_MS = 1_000;

export function FfmpegInstall({ onInstalled }: { onInstalled: () => void }) {
  const [job, setJob] = useState<FfmpegInstallJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const lost = useInstallJobPoll('/api/ffmpeg/install', job, setJob, onInstalled, POLL_INTERVAL_MS);

  const start = async () => {
    setError(null);
    setJob(null);
    setBusy(true);
    try {
      const res = await fetch('/api/ffmpeg/install', { method: 'POST' });
      const body = (await res.json()) as FfmpegInstallJob;
      if (!res.ok) throw new Error(body.error ?? `start failed: HTTP ${res.status}`);
      setJob(body);
      if (body.status === 'installed') onInstalled();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (job && (job.status === 'detecting' || job.status === 'installing')) {
    return (
      <div data-testid="ffmpeg-install-job" className="flex items-center gap-3">
        <span className="w-3 h-3 rounded-full border-2 border-magenta border-t-transparent animate-spin shrink-0" />
        <div>
          <p className="text-xs text-amber-900">{job.step ?? 'Installing ffmpeg…'}</p>
          {lost && <p className="text-xs text-amber-800">Connection lost. Retrying…</p>}
        </div>
      </div>
    );
  }

  const failure = job?.status === 'error' ? (job.error ?? 'Install failed.') : error;

  return (
    <div className="space-y-2">
      {failure && <p className="text-xs text-rose-700 break-words">{failure}</p>}
      {job?.status === 'installed' ? (
        <p className="text-xs text-amber-900">ffmpeg installed.</p>
      ) : (
        <PrimaryButton variant="dark" onClick={start} disabled={busy} icon={false}>
          {busy ? 'Starting…' : failure ? 'Try again' : 'Install ffmpeg'}
        </PrimaryButton>
      )}
    </div>
  );
}
