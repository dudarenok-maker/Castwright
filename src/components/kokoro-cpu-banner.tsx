/* #6170 — "Kokoro is on the CPU" notice, at the top of every view (mounted in
   layout.tsx). Self-gated on GET /api/info kokoroCpuReason. Dismissal is one
   localStorage value, `<reason>:<appVersion>`, so a new version or another
   reason shows the banner again. Nothing clears it: a null reason also means
   "still loading" or "being updated". */

import { useState } from 'react';
import { useAppInfo } from '../lib/use-app-info';
import { KOKORO_CPU_SENTENCE } from './kokoro-cpu-notice';

const STORAGE_KEY = 'castwright.dismissedKokoroCpuNotice';

function readDismissed(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(value: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    /* storage unavailable — session state still holds the dismissal */
  }
}

export function KokoroCpuBanner() {
  const { info } = useAppInfo();
  const [dismissed, setDismissed] = useState(readDismissed);
  const reason = info?.kokoroCpuReason;
  if (!info || !reason) return null;

  const key = `${reason}:${info.appVersion}`;
  if (dismissed === key) return null;

  const dismiss = () => {
    setDismissed(key);
    writeDismissed(key);
  };

  return (
    <div
      role="status"
      data-testid="kokoro-cpu-banner"
      className="mx-4 mt-3 rounded-xl border border-magenta/20 bg-peach/40 px-4 py-3 text-ink"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1 text-sm">
          <p>{KOKORO_CPU_SENTENCE[reason]}</p>
          <a
            href="#/models"
            className="inline-flex items-center min-h-[44px] fine-pointer:min-h-0 font-medium underline"
          >
            Model Manager
          </a>
        </div>
        <button
          type="button"
          onClick={dismiss}
          className="min-h-[44px] fine-pointer:min-h-0 shrink-0 rounded-lg px-3 py-1 text-xs font-medium text-ink/70 hover:bg-white/60"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
