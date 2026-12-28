/* Plan 307 task 7 (#433) — in-app ffmpeg install, shaped like the Kokoro routes:

     GET  /api/ffmpeg/detect       — is ffmpeg on PATH (no job)
     POST /api/ffmpeg/install      — start the install (202 + job); containers only
     GET  /api/ffmpeg/install/:id  — poll job progress

   Outside a container the OS package manager is the way to get ffmpeg. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { jobForClient } from '../lan-paths.js';
import { isContainer } from '../container.js';
import { FfmpegInstallBootstrap } from '../ffmpeg/install-bootstrap.js';

export const ffmpegInstallRouter = Router();

const defaultBootstrap = new FfmpegInstallBootstrap();
let bootstrap: FfmpegInstallBootstrap = defaultBootstrap;

/** Test injection — swap in a stubbed bootstrap (offline, no spawn). */
export function setFfmpegInstallBootstrap(b: FfmpegInstallBootstrap): void {
  bootstrap = b;
}
export function _resetFfmpegInstallBootstrap(): void {
  bootstrap = defaultBootstrap;
}

ffmpegInstallRouter.get('/detect', async (_req: Request, res: Response) => {
  return res.json(await bootstrap.detect());
});

ffmpegInstallRouter.post('/install', (req: Request, res: Response) => {
  if (!isContainer()) {
    return res.status(409).json({
      error:
        'Installing ffmpeg from the app works only in a container. ' +
        "Install it with your system's package manager.",
    });
  }
  return res.status(202).json(jobForClient(req, bootstrap.start()));
});

ffmpegInstallRouter.get('/install/:id', (req: Request, res: Response) => {
  const job = bootstrap.getJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No ffmpeg install job '${req.params.id}'` });
  }
  return res.json(jobForClient(req, job));
});
