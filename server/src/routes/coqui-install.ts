/* In-app Coqui XTTS v2 installer routes. Mirrors the Qwen install routes
   (server/src/routes/qwen-install.ts) so Admin → Model Manager can pre-fetch the
   XTTS v2 weights without a terminal:

     GET  /api/coqui/detect          — install-state probe (no job)
     POST /api/coqui/install         — kick off install-coqui.mjs (202 + job)
     GET  /api/coqui/install/:id     — poll job progress
     POST /api/coqui/install/:id/recheck — re-probe install-state

   Coqui is the ALTERNATE engine (never auto-selected as the default), so
   unlike Qwen install-state never feeds getResolvedTtsModelKey. But fs-38
   Wave 3c Task 19 gave Coqui its own last-known-install-state cache (the
   cloned-voice resolver's per-engine "is this engine unavailable this run"
   signal) — synced here on every successful probe/job, same as Qwen's
   syncResolverCache below, so an in-app install becomes visible immediately
   rather than waiting for the next /health poll (routes/sidecar-health.ts). */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { jobForClient } from '../lan-paths.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoquiInstallBootstrap, type CoquiInstallJob } from '../tts/coqui-install-bootstrap.js';
import type { CoquiInstallState } from '../tts/coqui-install-detect.js';
import { setLastKnownCoquiInstallState } from '../workspace/user-settings.js';
import { probeSidecarHealth } from './sidecar-health.js';

export const coquiInstallRouter = Router();

/* server/src/routes/coqui-install.ts → repo root is three levels up. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/* Repair on a "installed but fails to load" card must run the installer even
   though the weights + TTS dir are on disk (#6044): consult the live import. */
export async function coquiImportBroken(): Promise<boolean> {
  const h = await probeSidecarHealth();
  return h.coquiImportOk === false || h.status !== 'reachable';
}
const defaultBootstrap = new CoquiInstallBootstrap({
  repoRoot: REPO_ROOT,
  importBrokenFn: coquiImportBroken,
});
let bootstrap: CoquiInstallBootstrap = defaultBootstrap;

/** Test injection — swap in a stubbed bootstrap (offline, no spawn). */
export function setCoquiInstallBootstrap(b: CoquiInstallBootstrap): void {
  bootstrap = b;
}
export function _resetCoquiInstallBootstrap(): void {
  bootstrap = defaultBootstrap;
}

/* Sync the resolver's cache from a job/detect snapshot so a freshly-installed
   Coqui is visible without a poll round-trip. Mirrors qwen-install.ts's
   syncResolverCache. */
function syncResolverCache(job: CoquiInstallJob | { status: string; finalState?: CoquiInstallState }): void {
  /* An install that landed without its weights (#6045) is not 'ready'. */
  if (job.status === 'installed') setLastKnownCoquiInstallState(job.finalState ?? 'ready');
}

coquiInstallRouter.get('/detect', async (_req: Request, res: Response) => {
  const result = await bootstrap.detect();
  setLastKnownCoquiInstallState(result.state);
  return res.json(result);
});

coquiInstallRouter.post('/install', (req: Request, res: Response) => {
  const job = bootstrap.start();
  return res.status(202).json(jobForClient(req, job));
});

coquiInstallRouter.get('/install/:id', (req: Request, res: Response) => {
  const job = bootstrap.getJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No Coqui install job '${req.params.id}'` });
  }
  syncResolverCache(job);
  return res.json(jobForClient(req, job));
});

coquiInstallRouter.post('/install/:id/recheck', async (req: Request, res: Response) => {
  const job = await bootstrap.recheck(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No Coqui install job '${req.params.id}'` });
  }
  syncResolverCache(job);
  return res.json(jobForClient(req, job));
});
