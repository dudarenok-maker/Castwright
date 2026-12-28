/* fs-1 — /api/upgrade/{stage,apply,abort,state}: the in-app upgrade flow.

   stage  (multipart zip) → validate + record a candidate, refusing while busy
                            (409) or for a downgrade (412).
   apply  → extract the candidate into a NEW releases/ sibling, npm ci,
            conditional venv pip, flip the .current-version pointer, spawn the
            detached restarter, then SIGTERM this server. Returns 202; the UI
            polls /state + /api/info until the new version answers.
   abort  → drop the staged zip.
   state  → current phase (+ live busy) so the UI overlay can render.

   The destructive work (validate, apply) lives in ../upgrade/* so it can be
   unit-tested; this router is the HTTP surface + state-file bookkeeping. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import multer from 'multer';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAppVersion } from '../app-version.js';
import { isContainer } from '../container.js';
import { anyJobInFlight } from '../upgrade/busy-probe.js';
import { readStamp } from '../../tts-sidecar/scripts/venv-migration.mjs';
import { validateUpgradeZip } from '../upgrade/zip-validate.js';
import { applyUpgrade, createApplySteps, SAME_VERSION_MESSAGE } from '../upgrade/apply.js';
import { resolveUpgradePaths, type UpgradePaths } from '../upgrade/paths.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { isLoopbackRequest } from '../lan-auth.js';

const LEGACY_SENTENCE = 'The upgrade failed. Check the server log on the computer running Castwright for details.';

const __dirname = dirname(fileURLToPath(import.meta.url));
/* server/{src,dist}/routes → repoRoot is three levels up. */
const REPO_ROOT = resolve(__dirname, '..', '..', '..');

export type UpgradePhase = 'idle' | 'staged' | 'applying' | 'restarting' | 'error';

interface UpgradeState {
  phase: UpgradePhase;
  candidateVersion?: string;
  reqHash?: string | null;
  topDir?: string;
  isDowngrade?: boolean;
  isSameVersion?: boolean;
  error?: string;
  /** Curated twin of `error` served to non-loopback clients (#4322). Never sent in a response. */
  errorLan?: string;
}

function paths(): UpgradePaths {
  return resolveUpgradePaths(REPO_ROOT);
}

function readState(p: UpgradePaths): UpgradeState {
  try {
    return JSON.parse(readFileSync(p.stateFile, 'utf8')) as UpgradeState;
  } catch {
    return { phase: 'idle' };
  }
}

function writeState(p: UpgradePaths, state: UpgradeState): void {
  mkdirSync(p.stagingDir, { recursive: true });
  writeFileSync(p.stateFile, JSON.stringify(state), 'utf8');
}

/* #3174 (G3) — writeState() itself throws on a disk failure (mkdirSync /
   writeFileSync, both unguarded). Inside the detached apply IIFE below that
   matters twice over: the catch block's OWN writeState call can throw, and
   the result.ok / else branches' calls run inside the try whose catch would
   just call writeState again and hit the same failure. Either way an
   uncaught throw there rejects the whole (void'd) IIFE — an unhandled
   rejection that also leaves the state file wherever it last landed (still
   'applying' from the synchronous write above), wedging the upgrade with no
   error ever recorded. Scoped to the apply IIFE only — writeState's other
   callers (stage/abort, the synchronous 'applying' write above) are
   synchronous Express handlers/statements outside this task. */
function tryWriteState(p: UpgradePaths, state: UpgradeState): void {
  try {
    writeState(p, state);
  } catch (writeErr) {
    console.error('[upgrade] could not record upgrade state', writeErr);
  }
}

const uploadMw = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const p = paths();
      mkdirSync(p.stagingDir, { recursive: true });
      cb(null, p.stagingDir);
    },
    filename: (_req, _file, cb) => cb(null, 'incoming.zip'),
  }),
  limits: { fileSize: 200 * 1024 * 1024 }, // a full bundle is ~30 MB; cap generously.
});

export const upgradeRouter = Router();

/* #433 -- in a container an in-app update would unpack into the container's own
   layer and then stop the container. */
const CONTAINER_REFUSAL = {
  error: 'Castwright is running in a container. Update it with "docker compose pull", then "docker compose up -d".',
  code: 'container',
};

/* #6595 -- outside a releases/ layout, launch.mjs would switch to shared folders
   the install never had, so the restarted app would open an empty library. */
const PLAIN_FOLDER_REFUSAL = {
  error:
    "This copy of Castwright can't update itself. With Pinokio, press Update there. Otherwise, install the new version in a new folder and keep your library.",
  code: 'plain-folder',
};

upgradeRouter.get('/state', (req: Request, res: Response) => {
  const p = paths();
  const busy = anyJobInFlight();
  const { errorLan, ...state } = readState(p);
  /* #5773 — a successful restart never wrote anything back, so 'restarting' stuck.
     Once the running version is the candidate, record idle. A different version means
     the old server is still shutting down: leave it alone. The restarter's rollback
     writes 'error' (not 'restarting'). A same-version apply never reaches
     'restarting': /apply refuses it with 409. */
  if (state.phase === 'restarting' && state.candidateVersion === getAppVersion()) {
    tryWriteState(p, { phase: 'idle' });
    return res.json({ phase: 'idle', busy: busy.busy, busyReason: busy.busy ? busy : undefined });
  }
  if (state.phase === 'error' && !isLoopbackRequest(req)) {
    state.error = errorLan ?? LEGACY_SENTENCE;
  }
  res.json({ ...state, busy: busy.busy, busyReason: busy.busy ? busy : undefined });
});

upgradeRouter.post('/stage', (req: Request, res: Response) => {
  if (isContainer()) return res.status(409).json(CONTAINER_REFUSAL);
  if (!paths().isVersioned) return res.status(409).json(PLAIN_FOLDER_REFUSAL);
  const busy = anyJobInFlight();
  if (busy.busy) {
    return res.status(409).json({ error: 'A generation or analysis job is in flight.', ...busy });
  }
  uploadMw.single('zip')(req as never, res as never, async (err: unknown) => {
    const p = paths();
    if (err) {
      return res.status(400).json({ error: err instanceof multer.MulterError ? err.code : 'upload failed' });
    }
    if (!existsSync(p.stagedZip)) {
      return res.status(400).json({ error: 'No zip uploaded (field name must be "zip").' });
    }
    try {
      // Hash the overlay for this venv's profile so the hint matches apply's gate.
      const v = await validateUpgradeZip(p.stagedZip, getAppVersion(), {
        profile: readStamp(p.venvDir)?.profile ?? null,
      });
      if (!v.ok) {
        rmSync(p.stagedZip, { force: true });
        writeState(p, { phase: 'idle' });
        const status = v.code === 'downgrade' ? 412 : 400;
        return res.status(status).json({ error: v.reason, code: v.code });
      }
      const steps = createApplySteps({ venvDir: p.venvDir });
      const requiresPipInstall = !!v.reqHash && v.reqHash !== steps.readReqHash();
      writeState(p, {
        phase: 'staged',
        candidateVersion: v.candidateVersion,
        reqHash: v.reqHash,
        topDir: v.topDir,
        isDowngrade: v.isDowngrade,
        isSameVersion: v.isSameVersion,
      });
      return res.json({
        candidateVersion: v.candidateVersion,
        runningVersion: getAppVersion(),
        reqHash: v.reqHash,
        requiresPipInstall,
        isDowngrade: v.isDowngrade,
        isSameVersion: v.isSameVersion,
      });
    } catch (e) {
      rmSync(p.stagedZip, { force: true });
      /* #4236 — an fs error from writeState embeds the absolute staging path; the
         client gets the curated sentence, the raw error stays in the log. */
      console.error('[upgrade] stage failed:', e);
      return res.status(400).json({ error: requestFailureMessageFs(e, (e as Error).message) });
    }
  });
});

upgradeRouter.post('/abort', (_req: Request, res: Response) => {
  const p = paths();
  rmSync(p.stagedZip, { force: true });
  writeState(p, { phase: 'idle' });
  res.json({ ok: true });
});

upgradeRouter.post('/apply', async (_req: Request, res: Response) => {
  if (isContainer()) return res.status(409).json(CONTAINER_REFUSAL);
  const p = paths();
  if (!p.isVersioned) return res.status(409).json(PLAIN_FOLDER_REFUSAL);
  const busy = anyJobInFlight();
  if (busy.busy) {
    return res.status(409).json({ error: 'A generation or analysis job is in flight.', ...busy });
  }
  const state = readState(p);
  if (state.phase !== 'staged' || !state.candidateVersion || !state.topDir) {
    return res.status(409).json({ error: 'Nothing staged. POST /stage a zip first.' });
  }

  /* Applying the running version would clear <releasesDir>/v<version> — the running release. */
  if (state.candidateVersion === getAppVersion()) {
    return res.status(409).json({ error: SAME_VERSION_MESSAGE, code: 'same-version' });
  }

  writeState(p, { ...state, phase: 'applying' });
  res.status(202).json({ status: 'applying', toVersion: state.candidateVersion });

  // Background — the response has already been sent. Update the state file as it
  // progresses; on success flip to 'restarting' and SIGTERM ourselves so the
  // detached restarter (spawned inside applyUpgrade) sees us exit and boots the
  // new release.
  void (async () => {
    try {
      const result = await applyUpgrade(
        {
          installRoot: p.installRoot,
          releasesDir: p.releasesDir,
          stagedZipPath: p.stagedZip,
          topDir: state.topDir as string,
          candidateVersion: state.candidateVersion as string,
          runningVersion: getAppVersion(),
          oldPid: process.pid,
        },
        createApplySteps({ venvDir: p.venvDir, log: (m) => console.log(m) }),
      );
      if (result.ok) {
        tryWriteState(p, { phase: 'restarting', candidateVersion: result.version });
        console.log(`[upgrade] applied v${result.version}; restarting.`);
        setTimeout(() => process.kill(process.pid, 'SIGTERM'), 250);
      } else {
        tryWriteState(p, { phase: 'error', candidateVersion: state.candidateVersion, error: `${result.phase}: ${result.error}`, errorLan: `${result.phase}: ${result.errorLan ?? LEGACY_SENTENCE}` });
        console.error(`[upgrade] apply failed at ${result.phase}: ${result.error}`);
      }
    } catch (e) {
      tryWriteState(p, { phase: 'error', candidateVersion: state.candidateVersion, error: (e as Error).message, errorLan: requestFailureMessageFs(e, LEGACY_SENTENCE) });
      console.error('[upgrade] apply threw:', e);
    }
  })();
});
