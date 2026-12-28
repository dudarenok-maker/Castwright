/* #6599 — the analysis cache moved from the install folder
   (`server/handoff/cache`) into the library (`<library>/.analysis-cache`). This
   copies the old files across once per library: from this install and, for a
   versioned install, from the other releases/v* folders (an in-app update's new
   release folder is empty). Copied, not moved, so the older version still finds
   its own. index.ts awaits it before anything reads the cache and before the
   upgrade coordinator prunes old releases; nothing else runs yet, so no lock.

   The marker is written only when every copy succeeded. With it present nothing
   is picked up again, so a cache the app deleted on purpose stays deleted. */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveUpgradePaths } from '../upgrade/paths.js';
import { renameWithRetry } from './atomic-rename.js';
import { analysisCacheDir } from './paths.js';

export const PICKUP_MARKER = '.picked-up';

/** ENOENT means "not there"; any other failure is the caller's. */
async function orAbsent<T>(op: Promise<T>): Promise<T | null> {
  try {
    return await op;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** This install first, then (versioned install only) every release folder. */
async function sourceDirs(repoRoot: string): Promise<string[]> {
  const roots = [repoRoot];
  const { isVersioned, releasesDir } = resolveUpgradePaths(repoRoot);
  if (isVersioned) {
    for (const name of (await orAbsent(readdir(releasesDir))) ?? []) {
      if (name.startsWith('v')) roots.push(join(releasesDir, name));
    }
  }
  return roots.map((root) => join(root, 'server', 'handoff', 'cache'));
}

/** Every `<name>.json` in the sources; the newest file wins a name. */
async function newestByName(dirs: string[], failed: (what: string, err: unknown) => void) {
  const found = new Map<string, { path: string; mtimeMs: number }>();
  for (const dir of dirs) {
    try {
      for (const name of (await orAbsent(readdir(dir))) ?? []) {
        if (!name.endsWith('.json')) continue;
        const path = join(dir, name);
        const info = await stat(path);
        if (!info.isFile()) continue;
        const best = found.get(name);
        if (!best || info.mtimeMs > best.mtimeMs) found.set(name, { path, mtimeMs: info.mtimeMs });
      }
    } catch (err) {
      failed(dir, err);
    }
  }
  return found;
}

/** Bytes verbatim (a corrupt cache keeps failing loud on load, rather than being
    re-analysed and then lost when its release is pruned), written whole under a
    name no loader reads before it gets the final one. */
async function copyWhole(src: string, dest: string): Promise<void> {
  const tmp = `${dest}.tmp-${process.pid}`;
  try {
    await writeFile(tmp, await readFile(src), { flush: true });
    await renameWithRetry(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Never throws: a failure is logged, leaves no marker, and is retried next start. */
export async function pickUpAnalysisCache(
  repoRoot: string,
  {
    targetDir = analysisCacheDir(),
    log = (m: string) => console.log(m),
    warn = (m: string) => console.warn(m),
  } = {},
): Promise<void> {
  let failures = 0;
  const failed = (what: string, err: unknown) => {
    failures += 1;
    warn(`[analysis-cache] could not copy ${what} into the library: ${(err as Error).message}`);
  };
  try {
    const marker = join(targetDir, PICKUP_MARKER);
    if (await orAbsent(stat(marker))) return;
    const found = await newestByName(await sourceDirs(repoRoot), failed);
    await mkdir(targetDir, { recursive: true });
    let copied = 0;
    for (const [name, { path }] of found) {
      try {
        const dest = join(targetDir, name);
        if (await orAbsent(stat(dest))) continue;
        await copyWhole(path, dest);
        copied += 1;
      } catch (err) {
        failed(path, err);
      }
    }
    if (copied > 0) log(`[analysis-cache] copied ${copied} file(s) into ${targetDir}.`);
    if (failures === 0) await writeFile(marker, '', { flush: true });
  } catch (err) {
    failed('the analysis cache', err);
  }
}
