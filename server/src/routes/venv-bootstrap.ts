/* In-app venv bootstrap routes (fs-21 decision Z). Mirrors kokoro-install.ts
   so Admin → Model Manager can bootstrap the Python venv without a terminal:

     GET  /api/setup/venv/detect              — venv + python probe (no job)
     POST /api/setup/venv/bootstrap           — kick off bootstrap-venv.mjs (202 + job);
                                                `{ rebuild: true }` replaces the runtime,
                                                `{ update: true }` retries the in-place update (#433)
     GET  /api/setup/venv/bootstrap/:id       — poll job progress
     POST /api/setup/venv/bootstrap/:id/recheck — re-probe venv state

   Verb is `/bootstrap`, NOT `/install` — the venv is not a model; we're
   setting up the runtime environment, not downloading weights. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { jobForClient } from '../lan-paths.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isBootInRuntime,
  VenvBootstrap,
  registerVenvBootstrap,
  RUNTIME_BUSY_MESSAGE,
} from '../tts/venv-bootstrap.js';
import { getWhisperInstall } from '../tts/whisper-install-bootstrap.js';
import { activeGenerationBooks } from './generation.js';
import { isAnyDesignBusy, isAnyAnalysisBusy } from '../tts/design-lock.js';

export const venvBootstrapRouter = Router();

/* server/src/routes/venv-bootstrap.ts → repo root is three levels up. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const defaultBootstrap = new VenvBootstrap({ repoRoot: REPO_ROOT });
let bootstrap: VenvBootstrap = defaultBootstrap;
registerVenvBootstrap(defaultBootstrap);

/** The instance behind these routes, so boot's runtime update is one of its
    jobs and can be polled like any other (#433). */
export function getVenvBootstrap(): VenvBootstrap {
  return bootstrap;
}

/** Test injection — swap in a stubbed bootstrap (offline, no spawn). */
export function setVenvBootstrap(b: VenvBootstrap): void {
  bootstrap = b;
  registerVenvBootstrap(b);
}
export function _resetVenvBootstrap(): void {
  bootstrap = defaultBootstrap;
  registerVenvBootstrap(defaultBootstrap);
}

venvBootstrapRouter.get('/detect', (_req: Request, res: Response) => {
  return res.json(bootstrap.detect());
});

/** Why a rebuild or update must not take the voice engine away now, or null. */
function busyRefusal(verb: 'rebuild' | 'update'): string | null {
  if (activeGenerationBooks().length === 0 && !isAnyDesignBusy() && !isAnyAnalysisBusy()) {
    return null;
  }
  return (
    'A generation, voice-design, or analysis job is running — ' +
    `${verb} the voice engine runtime when the queue is idle.`
  );
}

venvBootstrapRouter.post('/bootstrap', (req: Request, res: Response) => {
  /* Install, rebuild and update alike. */
  if (isBootInRuntime()) {
    return res.status(409).json({
      error: RUNTIME_BUSY_MESSAGE,
      busyBooks: activeGenerationBooks(),
    });
  }
  const rebuild = req.body?.rebuild === true;
  const update = !rebuild && req.body?.update === true;
  if (rebuild || update) {
    /* Refused before any hold: both take the voice engine away. */
    const busyBooks = activeGenerationBooks();
    const refusal = busyRefusal(rebuild ? 'rebuild' : 'update');
    if (refusal) {
      return res.status(409).json({ error: refusal, busyBooks });
    }
    // #6319 — a Whisper job runs pip in the runtime these replace or update.
    if (getWhisperInstall()?.getRunningJob()) {
      return res.status(409).json({
        error:
          'Whisper is being installed — ' +
          `${rebuild ? 'rebuild' : 'update'} the voice engine runtime when it has finished.`,
        busyBooks,
      });
    }
  }
  const job = bootstrap.start(
    update
      ? { mode: 'update', hold: true }
      : rebuild
        ? { mode: 'rebuild', busyRefusal: () => busyRefusal('rebuild') }
        : { mode: 'install' },
  );
  return res.status(202).json(jobForClient(req, job));
});

venvBootstrapRouter.get('/bootstrap/:id', (req: Request, res: Response) => {
  const job = bootstrap.getJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No venv bootstrap job '${req.params.id}'` });
  }
  return res.json(jobForClient(req, job));
});

venvBootstrapRouter.post('/bootstrap/:id/recheck', async (req: Request, res: Response) => {
  const job = await bootstrap.recheck(req.params.id);
  if (!job) {
    return res.status(404).json({ error: `No venv bootstrap job '${req.params.id}'` });
  }
  return res.json(jobForClient(req, job));
});
