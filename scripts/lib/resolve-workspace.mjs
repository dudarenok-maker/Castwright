// The Node scripts' copy of the workspace-root precedence in
// server/src/workspace/paths.ts (#2347), so a one-off script and a running
// server agree on which library they touch. Pure and dependency-free (the
// server's own module resolves at import time and pulls in server runtime
// code, so a script cannot import it); the parity test
// server/src/workspace/resolve-workspace-parity.test.ts runs both against the
// same fixtures. Keep in lockstep with paths.ts.
//
// Precedence: the folder saved in Settings (`workspaceDirOverride` from
// USER_SETTINGS_FILE, else ~/.castwright/user-settings.json, else -- only with
// no USER_SETTINGS_FILE -- the pre-plan-122 server/user-settings.json) >
// process WORKSPACE_DIR > WORKSPACE_DIR in server/.env > ../castwright-workspace.
// Relative paths resolve against server/.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

function readWorkspaceOverrideFrom(path) {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw.startsWith('﻿') ? raw.slice(1) : raw);
    const override = parsed?.workspaceDirOverride;
    return typeof override === 'string' && override.trim().length > 0 ? override.trim() : null;
  } catch {
    return null;
  }
}

export function readBootOverride(sharedPath, legacyPath, env = process.env) {
  const fromShared = readWorkspaceOverrideFrom(sharedPath);
  if (fromShared) return fromShared;
  if (env.USER_SETTINGS_FILE?.trim()) return null;
  return readWorkspaceOverrideFrom(legacyPath);
}

/* A variable already in the process env is never overwritten by server/.env
   (process.loadEnvFile), so the .env file is consulted only when the process
   has no WORKSPACE_DIR at all -- even a blank one blocks it. `envFilePath`
   exists for the parity test. */
function readEnvDir(serverRoot, env, envFilePath) {
  if ('WORKSPACE_DIR' in env) return env.WORKSPACE_DIR?.trim();
  try {
    return parseEnv(readFileSync(envFilePath ?? join(serverRoot, '.env'), 'utf8')).WORKSPACE_DIR?.trim();
  } catch {
    return undefined;
  }
}

export function resolveWorkspaceRoot({
  serverRoot,
  env = process.env,
  home = homedir(),
  envFilePath,
}) {
  const sharedPath = env.USER_SETTINGS_FILE?.trim() || join(home, '.castwright', 'user-settings.json');
  const override = readBootOverride(sharedPath, join(serverRoot, 'user-settings.json'), env);
  const envDir = readEnvDir(serverRoot, env, envFilePath);
  return resolve(serverRoot, override ?? (envDir && envDir.length > 0 ? envDir : '../castwright-workspace'));
}
