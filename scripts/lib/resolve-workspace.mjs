// The Node scripts' copy of the workspace-root precedence in
// server/src/workspace/paths.ts (#2347), so a one-off script and a running
// server agree on which library they touch. Pure and dependency-free (the
// server's own module resolves at import time and pulls in server runtime
// code, so a script cannot import it); the parity test
// server/src/workspace/resolve-workspace-parity.test.ts runs
// resolveServerWorkspaceRoot against the real module on the same fixtures.
// Keep in lockstep with paths.ts.
//
// Server order (resolveServerWorkspaceRoot): the folder saved in Settings
// (`workspaceDirOverride` from USER_SETTINGS_FILE, else
// ~/.castwright/user-settings.json, else -- only with no USER_SETTINGS_FILE --
// the pre-plan-122 server/user-settings.json) > WORKSPACE_DIR > WORKSPACE_DIR
// in server/.env > ../castwright-workspace. Relative paths resolve against
// server/. In a container (CASTWRIGHT_CONTAINER=1, server/src/container.ts, #433)
// the saved folder is skipped.
// server/.env is overlaid onto the process env the way process.loadEnvFile does
// it (a key the process already has, even blank, is never overwritten), so
// USER_SETTINGS_FILE set there isolates a worktree here exactly as it does the
// server.
//
// One-off scripts (resolveWorkspaceRoot) put an EXPLICIT per-run workspace in
// front of that (#5159, owner decision 2026-12-04): a `--workspace` flag, or a
// WORKSPACE_DIR (always; then the script's own extra BASE / AUDIOBOOK_WORKSPACE,
// after it) set in the process environment for this invocation, beats the saved folder. A
// WORKSPACE_DIR that only comes from server/.env is not explicit. Explicit
// values are per-run, so a relative one resolves against the cwd, not server/.
//
// CLI (for the PowerShell reconcile script, so there is one implementation):
//   node scripts/lib/resolve-workspace.mjs [--workspace X] [--server-root S] [--home H]

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { isDirectlyInvoked } from './is-main-module.mjs';

const DEFAULT_SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'server');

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
  if (env.CASTWRIGHT_CONTAINER === '1') return null;
  const fromShared = readWorkspaceOverrideFrom(sharedPath);
  if (fromShared) return fromShared;
  if (env.USER_SETTINGS_FILE?.trim()) return null;
  return readWorkspaceOverrideFrom(legacyPath);
}

/* server/.env overlaid onto `env` without overwriting a key the process
   already has -- even a blank one (process.loadEnvFile semantics). The parser
   is Node's own, so quotes and inline comments read as the server reads them.
   `envFilePath` exists for the parity test. */
function overlayDotEnv(env, serverRoot, envFilePath) {
  let fromFile = {};
  try {
    fromFile = parseEnv(readFileSync(envFilePath ?? join(serverRoot, '.env'), 'utf8'));
  } catch {
    // no .env: the process env stands alone
  }
  const merged = { ...fromFile };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/* What the server resolves at boot, from the same inputs. */
export function resolveServerWorkspaceRoot({
  serverRoot = DEFAULT_SERVER_ROOT,
  env = process.env,
  home = homedir(),
  envFilePath,
} = {}) {
  const merged = overlayDotEnv(env, serverRoot, envFilePath);
  const settingsFile = merged.USER_SETTINGS_FILE?.trim();
  const sharedPath = settingsFile ? resolve(serverRoot, settingsFile) : join(home, '.castwright', 'user-settings.json');
  const override = readBootOverride(sharedPath, join(serverRoot, 'user-settings.json'), merged);
  const envDir = merged.WORKSPACE_DIR?.trim();
  return resolve(serverRoot, override ?? (envDir ? envDir : '../castwright-workspace'));
}

/* What a one-off script should touch: an explicit per-run workspace, else what
   the server would resolve. A process WORKSPACE_DIR is ALWAYS explicit (#5159)
   and is checked FIRST; `explicitEnvKeys` are a script's EXTRA keys (BASE,
   AUDIOBOOK_WORKSPACE) and add to it, checked after it in the order given. They
   can never replace it, so a script cannot silently drop a shell WORKSPACE_DIR.
   Process env only, never server/.env. */
export function resolveWorkspaceRoot({
  flag,
  explicitEnvKeys = [],
  env = process.env,
  cwd = process.cwd(),
  ...rest
} = {}) {
  const fromFlag = flag?.trim();
  if (fromFlag) return resolve(cwd, fromFlag);
  for (const key of ['WORKSPACE_DIR', ...explicitEnvKeys]) {
    const value = env[key]?.trim();
    if (value) return resolve(cwd, value);
  }
  return resolveServerWorkspaceRoot({ env, ...rest });
}

/* The server's analysisCacheDir() (server/src/workspace/paths.ts) for a
   resolved workspace (#6599). */
export function analysisCacheDirIn(workspaceRoot) {
  return join(workspaceRoot, '.analysis-cache');
}

if (isDirectlyInvoked(import.meta.url)) {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };
  process.stdout.write(
    resolveWorkspaceRoot({ flag: arg('--workspace'), serverRoot: arg('--server-root'), home: arg('--home') }) + '\n',
  );
}
