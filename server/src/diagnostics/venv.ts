/* fs-21 — is the TTS sidecar's Python runtime set up? It is upstream of every
   TTS engine (start.{sh,ps1} error out without it). Honours SIDECAR_VENV_DIR
   (versioned-install override). */
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/* #2192 — extracted so the boot-time ORT-marker heal (server/src/index.ts) can
   resolve the same venv path runtimeState uses, without duplicating the
   SIDECAR_VENV_DIR override logic. */
export function resolveSidecarVenvDir(repoRoot: string): string {
  return process.env.SIDECAR_VENV_DIR || join(repoRoot, 'server', 'tts-sidecar', '.venv');
}

/* fs-21 wave 4 — is the venv's package set there, not just the interpreter?
   Checks for fastapi: every accelerator profile depends on it via base.txt,
   since main.py's server needs it to start at all. */
export function venvCorePackageInstalled(repoRoot: string): boolean {
  const venv = resolveSidecarVenvDir(repoRoot);
  const candidates = [join(venv, 'Lib', 'site-packages', 'fastapi')];
  const libDir = join(venv, 'lib');
  try {
    if (existsSync(libDir)) {
      for (const py of readdirSync(libDir)) {
        candidates.push(join(libDir, py, 'site-packages', 'fastapi'));
      }
    }
  } catch {
    /* no posix lib dir — Windows-only layout */
  }
  return candidates.some((p) => existsSync(p));
}

export type RuntimeState = 'absent' | 'unfinished' | 'complete';

/* #433 — the one rule for "is the runtime complete". bootstrap-venv.mjs writes
   .venv-stamp.json last, so a folder without it was cut off part-way. Old native
   installs have no stamp, so outside a container the core package must be
   missing too. The interpreter is deliberately not consulted: existsSync follows
   links, and a dangling bin/python would read as "no runtime here". */
export function runtimeState(repoRoot: string): RuntimeState {
  const dir = resolveSidecarVenvDir(repoRoot);
  if (!existsSync(dir)) return 'absent';
  if (existsSync(join(dir, '.venv-stamp.json'))) return 'complete';
  if (process.env.CASTWRIGHT_CONTAINER !== '1' && venvCorePackageInstalled(repoRoot)) {
    return 'complete';
  }
  return 'unfinished';
}

/* The dot files the server writes into the runtime. */
export const COQUI_EXTRAS_MARKER = '.coqui-extras-check-failed.json';
export const REQ_HASH_FILE = '.req-hash';

/* What may sit directly in a folder we delete: what `python -m venv` and pip
   create, and the dot files and folders bootstrap-venv.mjs and the server write there. */
const RUNTIME_ENTRIES = new Set([
  'bin',
  'Scripts',
  'include',
  'Include',
  'lib',
  'Lib',
  'lib64',
  'share',
  // bootstrap-venv.mjs's download cache, left behind when an AMD install is killed.
  '.pip-cache',
  '.venv-stamp.json',
  '.accelerator-fallback.json',
  // bootstrap-venv.mjs's record of an AMD card check still to be run.
  '.amd-card-check-owed',
  COQUI_EXTRAS_MARKER,
  REQ_HASH_FILE,
]);

/* SIDECAR_VENV_DIR can point at anything. pyvenv.cfg marks a Python
   environment; without it (an install or a removal cut off part-way) every entry
   must be one of ours. An empty folder passes. */
function holdsOnlyARuntime(dir: string): boolean {
  if (!lstatSync(dir).isDirectory()) return false;
  if (existsSync(join(dir, 'pyvenv.cfg'))) return true;
  return readdirSync(dir).every((name) => RUNTIME_ENTRIES.has(name));
}

/* The app's only deletion of the runtime folder; Pinokio Install holds a copy of the
   rule for its own (pinokio-scripts/lib/run-step.js). Accepts nothing but the resolved
   folder, and never one that is a link or a junction (its target may be
   anything). `resolve` drops a trailing separator, which would make lstat follow
   the link. */
export async function removeRuntimeDir(repoRoot: string, dir: string): Promise<void> {
  const target = resolve(dir);
  if (target !== resolve(resolveSidecarVenvDir(repoRoot))) {
    throw new Error(`Refusing to remove ${target}: it is not the voice engine runtime folder.`);
  }
  if (lstatSync(target).isSymbolicLink()) {
    throw new Error(
      `Refusing to remove ${target}: it is a link. Delete the unfinished runtime yourself, then retry.`,
    );
  }
  if (!holdsOnlyARuntime(target)) {
    throw new Error(
      `Refusing to remove ${target}: it holds files that are not part of a voice engine runtime. Point SIDECAR_VENV_DIR at an empty folder, then retry.`,
    );
  }
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
