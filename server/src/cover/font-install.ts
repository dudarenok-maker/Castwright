/* #4013 (plan 302) — downloads the CJK cover fonts.

   The Noto Serif CJK files are too big to ship, so the server fetches any that
   are missing into coverFontsDir(). That directory can be shared by several
   server processes, so each download streams into its own `.part` file and only
   a verified one is renamed into place. Nothing is sent but the GET. */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { coverFontsDir, readCjkManifest, type CjkManifest } from './fonts.js';

export type CjkFontEntry = CjkManifest['fonts'][number];

export interface FontInstallResult {
  installed: string[];
  skipped: string[];
  failed: string[];
}

/** No bytes for this long aborts a download. A slow one that keeps moving is never cut off. */
const STALL_MS = 30_000;

async function hasSha256(path: string, sha256: string): Promise<boolean> {
  try {
    return (
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex') === sha256
    );
  } catch {
    return false;
  }
}

/** Streams `url` into the new file `part` and checks it against `entry`. Removes
    the file it created on any failure, and never touches one it did not. */
export async function downloadFont(
  url: string,
  part: string,
  entry: CjkFontEntry,
  { fetchImpl = fetch, stallMs = STALL_MS }: { fetchImpl?: typeof fetch; stallMs?: number } = {},
): Promise<void> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const restartStallTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(new Error(`no data for ${stallMs} ms`)), stallMs);
  };
  let created = false;
  try {
    restartStallTimer();
    const res = await fetchImpl(url, { signal: abort.signal });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const hash = createHash('sha256');
    let size = 0;
    const file = await open(part, 'wx');
    created = true;
    try {
      for await (const chunk of res.body) {
        restartStallTimer();
        size += chunk.byteLength;
        if (size > entry.size) throw new Error(`more than the expected ${entry.size} bytes`);
        hash.update(chunk);
        await file.writeFile(chunk);
      }
    } finally {
      await file.close();
    }
    if (size !== entry.size) throw new Error(`got ${size} bytes, expected ${entry.size}`);
    if (hash.digest('hex') !== entry.sha256) throw new Error('sha256 mismatch');
  } catch (err) {
    if (created) await rm(part, { force: true });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface InstallOptions {
  dir?: string;
  fetchImpl?: typeof fetch;
  manifest?: CjkManifest;
  /** Test seam for the stall timeout. */
  stallMs?: number;
}

async function installOne(
  dir: string,
  entry: CjkFontEntry,
  opts: InstallOptions,
): Promise<keyof FontInstallResult> {
  const target = join(dir, entry.file);
  if (await hasSha256(target, entry.sha256)) {
    console.log(`[cover-fonts] ${entry.file}: already installed`);
    return 'skipped';
  }
  const reasons: string[] = [];
  for (const url of [entry.url, entry.mirrorUrl]) {
    const part = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.part`;
    try {
      await downloadFont(url, part, entry, opts);
    } catch (err) {
      reasons.push(`${url}: ${(err as Error).message}`);
      continue;
    }
    try {
      await rename(part, target);
    } catch (err) {
      await rm(part, { force: true });
      /* Another process may have installed it and be holding it open. */
      if (await hasSha256(target, entry.sha256)) {
        console.log(`[cover-fonts] ${entry.file}: installed by another process`);
        return 'skipped';
      }
      reasons.push(`rename: ${(err as Error).message}`);
      break;
    }
    console.log(`[cover-fonts] ${entry.file}: downloaded`);
    return 'installed';
  }
  console.warn(`[cover-fonts] ${entry.file}: failed (${reasons.join('; ')})`);
  return 'failed';
}

async function install(dir: string, opts: InstallOptions): Promise<FontInstallResult> {
  const result: FontInstallResult = { installed: [], skipped: [], failed: [] };
  let manifest: CjkManifest;
  try {
    manifest = opts.manifest ?? (await readCjkManifest());
    await mkdir(dir, { recursive: true });
  } catch (err) {
    console.warn(`[cover-fonts] cannot install into ${dir}: ${(err as Error).message}`);
    result.failed = opts.manifest?.fonts.map((f) => f.file) ?? ['cjk-manifest.json'];
    return result;
  }
  for (const entry of manifest.fonts) {
    try {
      result[await installOne(dir, entry, opts)].push(entry.file);
    } catch (err) {
      console.warn(`[cover-fonts] ${entry.file}: failed (${(err as Error).message})`);
      result.failed.push(entry.file);
    }
  }
  return result;
}

const inFlight = new Map<string, Promise<FontInstallResult>>();

/** Downloads whatever the cover-fonts directory is missing. Never throws.
    Concurrent calls for one directory share one run. */
export function ensureCoverFonts(opts: InstallOptions = {}): Promise<FontInstallResult> {
  const dir = resolve(opts.dir ?? coverFontsDir());
  let run = inFlight.get(dir);
  if (!run) {
    run = install(dir, opts).finally(() => inFlight.delete(dir));
    inFlight.set(dir, run);
  }
  return run;
}

/** Calls `fn` at most once per `intervalMs`; the calls in between are dropped. */
export function atMostEvery(intervalMs: number, fn: () => void): () => void {
  let last: number | null = null;
  return () => {
    const now = Date.now();
    if (last !== null && now - last < intervalMs) return;
    last = now;
    fn();
  };
}
