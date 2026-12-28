/* #6599 — the analysis cache moved from the install folder
   (`server/handoff/cache`) into the library (`<library>/.analysis-cache`). This
   copies the old files across: from this install and, for a versioned install,
   from the other releases/v* folders (an in-app update's new release folder is
   empty). Copied, not moved, so the older version still finds its own. index.ts
   awaits it before anything reads the cache and before the upgrade coordinator
   prunes old releases; nothing else in this process runs yet, so no lock.

   Several installs can open one library, so the marker lists the SOURCE folders
   already picked up, not the library. A folder is listed once it held a .json
   and every one of them is in the library; it is then never read again, so a
   cache the app deleted on purpose stays deleted. A folder with nothing to copy
   is not listed: files put there later are still picked up. */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveUpgradePaths } from '../upgrade/paths.js';
import { renameWithRetry } from './atomic-rename.js';
import { analysisCacheDir } from './paths.js';
import { writeJsonAtomic } from './state-io.js';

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
  /* A versioned install's own folder is also one of releases/v*. */
  return [...new Set(roots.map((root) => join(root, 'server', 'handoff', 'cache')))];
}

/** The `.json` files of one source folder. `complete` is false when some of it
    could not be looked at, so the folder must not be recorded. */
async function listSource(dir: string, failed: (what: string, err: unknown) => void) {
  const files: { name: string; path: string; mtimeMs: number }[] = [];
  try {
    for (const name of (await orAbsent(readdir(dir))) ?? []) {
      if (!name.endsWith('.json')) continue;
      const path = join(dir, name);
      const info = await stat(path);
      if (info.isFile()) files.push({ name, path, mtimeMs: info.mtimeMs });
    }
    return { dir, files, complete: true };
  } catch (err) {
    failed(dir, err);
    return { dir, files, complete: false };
  }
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

/** The source folders already picked up. Throws on a marker it cannot trust. */
async function readMarker(path: string): Promise<string[]> {
  const text = await orAbsent(readFile(path, 'utf8'));
  if (text === null) return [];
  const list: unknown = JSON.parse(text);
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string'))
    throw new Error('not a list of folders');
  return list;
}

/** Never throws: a failure is logged, leaves its folder unrecorded, and is
    retried next start. */
export async function pickUpAnalysisCache(
  repoRoot: string,
  {
    targetDir = analysisCacheDir(),
    log = (m: string) => console.log(m),
    warn = (m: string) => console.warn(m),
    caseInsensitive = process.platform === 'win32',
  } = {},
): Promise<void> {
  const failed = (what: string, err: unknown) =>
    warn(`[analysis-cache] could not copy ${what} into the library: ${(err as Error).message}`);
  const key = (path: string) => (caseInsensitive ? resolve(path).toLowerCase() : resolve(path));
  const marker = join(targetDir, PICKUP_MARKER);

  /* A marker that cannot be read or parsed: copy nothing and leave it. Treating
     it as empty could bring back caches the app deleted, while the old folders
     keep their files until someone removes the marker. */
  let done: string[];
  try {
    done = await readMarker(marker);
  } catch (err) {
    warn(
      `[analysis-cache] skipped the analysis cache pick-up: cannot read ${marker} ` +
        `(${(err as Error).message}). Delete that file to run the pick-up again.`,
    );
    return;
  }

  try {
    const recorded = new Set(done.map(key));
    const sources = [];
    for (const dir of await sourceDirs(repoRoot)) {
      if (!recorded.has(key(dir))) sources.push(await listSource(dir, failed));
    }

    /* The newest file wins a name among the folders read this start. */
    const newest = new Map<string, { path: string; mtimeMs: number }>();
    for (const { name, ...file } of sources.flatMap((s) => s.files)) {
      const best = newest.get(name);
      if (!best || file.mtimeMs > best.mtimeMs) newest.set(name, file);
    }
    if (newest.size === 0) return;

    await mkdir(targetDir, { recursive: true });
    const present = new Set<string>();
    let copied = 0;
    for (const [name, { path }] of newest) {
      try {
        const dest = join(targetDir, name);
        if (!(await orAbsent(stat(dest)))) {
          await copyWhole(path, dest);
          copied += 1;
        }
        present.add(name);
      } catch (err) {
        failed(path, err);
      }
    }
    if (copied > 0) log(`[analysis-cache] copied ${copied} file(s) into ${targetDir}.`);

    const added = sources.filter(
      (s) => s.complete && s.files.length > 0 && s.files.every((f) => present.has(f.name)),
    );
    if (added.length > 0) await writeJsonAtomic(marker, [...done, ...added.map((s) => s.dir)]);
  } catch (err) {
    failed('the analysis cache', err);
  }
}
