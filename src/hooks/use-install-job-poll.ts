/* #433 — the polling loop of the install cards. */

import { useEffect, useRef, useState } from 'react';
import { recoveryHint } from '../lib/lan-recovery-hint';

/* A connection that hangs without failing (an SSH tunnel) is a missed poll too. */
export const POLL_TIMEOUT_MS = 15_000;

/** The message for a poll answered 401 or 403, which asking again will not
    change; null for any other status. */
export function pollRefusal(status: number): string | null {
  if (status !== 401 && status !== 403) return null;
  return `This device is no longer authorized for Castwright on your network and must be paired again. ${recoveryHint()}`;
}

/** Polls `${base}/${job.id}` until the job ends. `reread` runs when the job
    installs, or when the server no longer knows it (it restarted), which also
    drops the job. A refused poll ends the job as an error. Returns true while
    polls are being missed. */
export function useInstallJobPoll<J extends { id: string; status: string; error?: string | null }>(
  base: string,
  job: J | null,
  setJob: (job: J | null) => void,
  reread: () => void,
  intervalMs = 1_500,
): boolean {
  /* Polls missed in a row. Counting them re-arms the poll, since `job` does not
     change when one fails. */
  const [missed, setMissed] = useState(0);
  const rereadRef = useRef(reread);
  rereadRef.current = reread;

  useEffect(() => {
    if (!job || job.status === 'installed' || job.status === 'error') {
      setMissed(0);
      return;
    }
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`${base}/${job.id}`, {
          signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
        });
        if (!alive) return;
        if (res.status === 404) {
          setJob(null);
          rereadRef.current();
          return;
        }
        const refused = pollRefusal(res.status);
        if (refused) {
          setJob({ ...job, status: 'error', error: refused });
          return;
        }
        if (!res.ok) throw new Error(`poll failed: HTTP ${res.status}`);
        const body = (await res.json()) as J;
        if (!alive) return;
        setMissed(0);
        setJob(body);
        if (body.status === 'installed') rereadRef.current();
      } catch {
        if (alive) setMissed((n) => n + 1);
      }
    }, intervalMs);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [base, job, missed, setJob, intervalMs]);

  return missed > 0;
}
