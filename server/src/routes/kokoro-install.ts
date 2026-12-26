/* In-app Kokoro install routes (fs-21). Mirrors the Coqui/Whisper install
   routes so Admin → Model Manager can install the Kokoro ONNX weights without a
   terminal:

     GET  /api/kokoro/detect              — install-state probe (no job)
     POST /api/kokoro/install             — kick off install-kokoro.mjs (202 + job)
     GET  /api/kokoro/install/:id         — poll job progress
     POST /api/kokoro/install/:id/recheck — re-probe install-state

   No resolver-cache sync (unlike Qwen) — Kokoro's presence is detected at
   sidecar startup, not via a lazy resolver; install-state never feeds
   getResolvedTtsModelKey on the server side. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { jobForClient } from '../lan-paths.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KokoroInstallBootstrap } from '../tts/kokoro-install-bootstrap.js';
import { probeSidecarHealth } from './sidecar-health.js';
import { kokoroKnownBroken } from '../tts/kokoro-cpu-reason.js';

export const kokoroInstallRouter = Router();

/* server/src/routes/kokoro-install.ts → repo root is three levels up. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/* Repair on a "installed but fails to load" card must run the installer even
   though the weights are on disk (#6044): consult the live import. */
const defaultBootstrap = new KokoroInstallBootstrap({
  repoRoot: REPO_ROOT,
  importBrokenFn: async () => {
    const h = await probeSidecarHealth();
    return h.kokoroImportOk === false || h.status !== 'reachable';
  },
  importKnownBrokenFn: async () => {
    const h = await probeSidecarHealth();
    return kokoroKnownBroken({
      importOk: h.kokoroImportOk,
      packageInstalled: h.kokoroPackageInstalled,
    });
  },
});
let bootstrap: KokoroInstallBootstrap = defaultBootstrap;

/** Test injection — swap in a stubbed bootstrap (offline, no spawn). */
export function setKokoroInstallBootstrap(b: KokoroInstallBootstrap): void {
  bootstrap = b;
}
export function _resetKokoroInstallBootstrap(): void {
  bootstrap = defaultBootstrap;
}

kokoroInstallRouter.get('/detect', async (_req: Request, res: Response) => {
  return res.json(await bootstrap.detect());
});

kokoroInstallRouter.post('/install', (req: Request, res: Response) => {
  const job = bootstrap.start();
  return res.status(202).json(jobForClient(req, job));
});

kokoroInstallRouter.get('/install/:id', (req: Request, res: Response) => {
  const job = bootstrap.getJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No Kokoro install job '${req.params.id}'` });
  }
  return res.json(jobForClient(req, job));
});

kokoroInstallRouter.post('/install/:id/recheck', async (req: Request, res: Response) => {
  const job = await bootstrap.recheck(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No Kokoro install job '${req.params.id}'` });
  }
  return res.json(jobForClient(req, job));
});
