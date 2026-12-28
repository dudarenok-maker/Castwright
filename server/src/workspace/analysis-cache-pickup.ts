/* #6599 — the analysis cache moved from the install folder
   (`server/handoff/cache`) into the library (`<library>/.analysis-cache`). This
   copies the old files across. Copied, not moved, so the older version still
   finds its own. index.ts awaits it before anything reads the cache and before
   the upgrade coordinator prunes old releases; nothing else in this process runs
   yet, so no lock.

   Read: this install's folder and, for a versioned install, the ONE release
   that ran before it. Never older ones: a name missing from that release was
   deleted (or already lost), and an older copy would bring it back.

   The record lives in the SOURCE folder: `.picked-up` lists the ids of the
   libraries it was copied into (`<library>/.analysis-cache/.library-id`). It
   travels with a copied or renamed `server/handoff`, a moved library keeps its
   id, and a different library still gets its own copy. A folder is marked once
   it held a .json and every one of them is in the library; it is then never
   read again for that library.

   A failed copy is retried next start, unless its release is pruned in this one:
   after a held-back or failed update a newer release is still on disk, so the
   release that ran is not among the newest two the upgrade keeps. */

import { randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { compareVersions } from '../app-version.js';
import { resolveUpgradePaths } from '../upgrade/paths.js';
import { renameWithRetry } from './atomic-rename.js';
import { analysisCacheDir } from './paths.js';
import { writeJsonAtomic } from './state-io.js';

export const PICKUP_MARKER = '.picked-up';
export const LIBRARY_ID_FILE = '.library-id';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isLibraryId = (value: unknown) => typeof value === 'string' && UUID.test(value);

/** ENOENT means "not there"; any other failure is the caller's. */
async function orAbsent<T>(op: Promise<T>): Promise<T | null> {
  try {
    return await op;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** A JSON file, or `absent` when there is none. Throws on one that cannot be
    read or parsed, or that `valid` refuses. */
async function readRecord<T>(
  path: string,
  absent: T,
  valid: (value: unknown) => boolean,
): Promise<T> {
  const text = await orAbsent(readFile(path, 'utf8'));
  if (text === null) return absent;
  const value: unknown = JSON.parse(text);
  if (!valid(value)) throw new Error('unexpected content');
  return value as T;
}

/** Creates the library's id without ever replacing one, and returns the id on
    disk: of two starts at once, one writes it and both use it. */
async function createLibraryId(idFile: string): Promise<string> {
  const body = JSON.stringify(randomUUID());
  const tmp = `${idFile}.tmp-${randomUUID()}`;
  const exists = (err: unknown) => (err as NodeJS.ErrnoException).code === 'EEXIST';
  try {
    await writeFile(tmp, body, { flush: true });
    try {
      await link(tmp, idFile); // whole, and refused if the name is taken
    } catch (err) {
      /* A volume without hard links: still exclusive. */
      if (!exists(err))
        await writeFile(idFile, body, { flag: 'wx', flush: true }).catch((e) => {
          if (!exists(e)) throw e;
        });
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
  return readRecord(idFile, '', isLibraryId);
}

/** The release folder that ran before this one: the one the upgrade bookkeeping
    last saw, else (it already names this version, or a release that is gone)
    the highest below this one. */
async function previousRelease(
  releasesDir: string,
  current: string,
  lastRun: string | undefined,
): Promise<string | null> {
  const below = ((await orAbsent(readdir(releasesDir))) ?? [])
    .filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
    .map((name) => name.slice(1))
    .filter((version) => compareVersions(version, current) < 0)
    .sort(compareVersions);
  const version = lastRun && below.includes(lastRun) ? lastRun : below.at(-1);
  return version ? join(releasesDir, `v${version}`) : null;
}

async function sourceDirs(
  repoRoot: string,
  readLastRunVersion: () => Promise<string | undefined>,
  warn: (message: string) => void,
): Promise<string[]> {
  const roots = [repoRoot];
  const { isVersioned, releasesDir } = resolveUpgradePaths(repoRoot);
  if (isVersioned) {
    try {
      const lastRun = await readLastRunVersion().catch(() => undefined);
      const current = basename(repoRoot).slice(1);
      const previous = await previousRelease(releasesDir, current, lastRun);
      if (previous) roots.push(previous);
    } catch (err) {
      warn(`[analysis-cache] could not look for the previous release: ${(err as Error).message}`);
    }
  }
  return roots.map((root) => join(root, 'server', 'handoff', 'cache'));
}

/** The `.json` files of one source folder. `complete` is false when some of it
    could not be looked at, so the folder must not be marked. */
async function listSource(dir: string, failed: (what: string, err: unknown) => void) {
  const files: { name: string; path: string; mtimeMs: number }[] = [];
  let complete = true;
  const lost = (what: string, err: unknown) => {
    complete = false;
    failed(what, err);
  };
  try {
    for (const name of (await orAbsent(readdir(dir))) ?? []) {
      if (!name.endsWith('.json')) continue;
      const path = join(dir, name);
      try {
        /* A dangling link or a file gone since the listing holds nothing. */
        const info = await orAbsent(stat(path));
        if (info?.isFile()) files.push({ name, path, mtimeMs: info.mtimeMs });
      } catch (err) {
        lost(path, err);
      }
    }
  } catch (err) {
    lost(dir, err);
  }
  return { dir, files, complete };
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

/** Never throws: a failure is logged and leaves its folder unmarked, to be read
    again next start (see the module header for when it is gone by then). */
export async function pickUpAnalysisCache(
  repoRoot: string,
  {
    targetDir = analysisCacheDir(),
    log = (m: string) => console.log(m),
    warn = (m: string) => console.warn(m),
    /* The upgrade bookkeeping: read before the coordinator rewrites it. */
    readLastRunVersion = async (): Promise<string | undefined> => undefined,
  } = {},
): Promise<void> {
  const failed = (what: string, err: unknown) =>
    warn(`[analysis-cache] could not copy ${what} into the library: ${(err as Error).message}`);
  /* A record that cannot be trusted is left alone and nothing is copied on its
     say-so: guessing could bring back caches the app deleted. */
  const skipped = (what: string, path: string, err: unknown) =>
    warn(
      `[analysis-cache] skipped ${what}: cannot read ${path} (${(err as Error).message}). ` +
        `Delete that file to copy again; caches deleted since may come back.`,
    );

  const idFile = join(targetDir, LIBRARY_ID_FILE);
  let libraryId: string | null;
  try {
    libraryId = await readRecord<string | null>(idFile, null, isLibraryId);
  } catch (err) {
    skipped('the analysis cache pick-up', idFile, err);
    return;
  }

  try {
    const sources = [];
    for (const dir of await sourceDirs(repoRoot, readLastRunVersion, warn)) {
      const marker = join(dir, PICKUP_MARKER);
      let libraries: string[];
      try {
        libraries = await readRecord<string[]>(
          marker,
          [],
          (v) => Array.isArray(v) && v.every((id) => typeof id === 'string'),
        );
      } catch (err) {
        skipped(dir, marker, err);
        continue;
      }
      if (libraryId && libraries.includes(libraryId)) continue;
      sources.push({ ...(await listSource(dir, failed)), marker, libraries });
    }

    /* The newest file wins a name between the folders read. */
    const newest = new Map<string, { path: string; mtimeMs: number }>();
    for (const { name, ...file } of sources.flatMap((s) => s.files)) {
      const best = newest.get(name);
      if (!best || file.mtimeMs > best.mtimeMs) newest.set(name, file);
    }
    if (newest.size === 0) return;

    await mkdir(targetDir, { recursive: true });
    libraryId ??= await createLibraryId(idFile);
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

    for (const { dir, files, complete, marker, libraries } of sources) {
      if (!complete || files.length === 0 || !files.every((f) => present.has(f.name))) continue;
      try {
        await writeJsonAtomic(marker, [...libraries, libraryId]);
      } catch (err) {
        warn(
          `[analysis-cache] could not record that ${dir} was copied: ${(err as Error).message}. ` +
            `It is read again next start, so caches deleted since may come back.`,
        );
      }
    }
  } catch (err) {
    failed('the analysis cache', err);
  }
}
