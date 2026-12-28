/* #6599 -- the one-time copy of the analysis cache from the install folder
   (`server/handoff/cache`, plus the other releases of a versioned install) into
   `<library>/.analysis-cache`. Real temp folders throughout; the library is the
   per-file temp WORKSPACE_DIR test-setup.ts assigns. */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickUpAnalysisCache, PICKUP_MARKER } from './analysis-cache-pickup.js';
import { analysisCacheDir } from './paths.js';
import { runUpgradeCoordinator } from './upgrade-coordinator.js';
import { releasesDirToPrune } from '../upgrade/paths.js';
import { cachePath, clearAnalysisCache, loadAnalysisCache } from '../store/analysis-cache.js';

const faults = vi.hoisted(() => ({
  read: null as string | null,
  rename: null as string | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (path: unknown, ...rest: unknown[]) => {
      if (faults.read && String(path) === faults.read)
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return (real.readFile as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.readFile,
  };
});
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./atomic-rename.js')>();
  return {
    ...real,
    renameWithRetry: async (src: string, dest: string) => {
      if (faults.rename && dest.endsWith(faults.rename))
        throw Object.assign(new Error('EXDEV: interrupted'), { code: 'EXDEV' });
      return real.renameWithRetry(src, dest);
    },
  };
});

const roots: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cache-pickup-'));
  roots.push(dir);
  return dir;
}

/** `<repoRoot>/server/handoff/cache/<name>` with a fixed mtime (seconds). */
function seed(repoRoot: string, name: string, body: string, mtime = 1_700_000_000): string {
  const dir = join(repoRoot, 'server', 'handoff', 'cache');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, body);
  utimesSync(file, mtime, mtime);
  return file;
}

/** A versioned install: `<root>/.current-version` + `<root>/releases/<v>/`. */
function versionedInstall(...versions: string[]): string[] {
  const root = tmp();
  writeFileSync(join(root, '.current-version'), versions.at(-1)!);
  return versions.map((v) => {
    const release = join(root, 'releases', v);
    mkdirSync(join(release, 'server'), { recursive: true });
    return release;
  });
}

const half = JSON.stringify({ version: 2, chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'a' }] } });
const inLibrary = (name: string) => join(analysisCacheDir(), name);
const read = (p: string) => readFileSync(p, 'utf8');
const lines: string[] = [];
const log = (m: string) => void lines.push(m);
const run = (repoRoot: string, targetDir?: string) =>
  pickUpAnalysisCache(repoRoot, { log, warn: log, ...(targetDir ? { targetDir } : {}) });

beforeEach(() => {
  lines.length = 0;
  faults.read = null;
  faults.rename = null;
  rmSync(analysisCacheDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('the analysis cache lives in the library (#6599)', () => {
  it('cachePath is under <library>/.analysis-cache', () => {
    expect(cachePath('m_where')).toBe(inLibrary('m_where.json'));
  });
});

describe('pickUpAnalysisCache (#6599)', () => {
  it('source install: copies its own cache, keeps the original, writes the marker', async () => {
    const repo = tmp();
    const src = seed(repo, 'm_src.json', half);
    await run(repo);
    expect(read(inLibrary('m_src.json'))).toBe(half);
    expect(read(src)).toBe(half);
    expect(existsSync(inLibrary(PICKUP_MARKER))).toBe(true);
    expect((await loadAnalysisCache('m_src')).chapters[1]).toHaveLength(1);
  });

  it('in-app update: an old release folder is read when the new one is empty', async () => {
    const [old, next] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(old, 'm_update.json', half);
    await run(next);
    expect(read(inLibrary('m_update.json'))).toBe(half);
  });

  it('several sources: the newest file wins, in either direction', async () => {
    const [a, b, c] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    seed(a, 'm_one.json', '{"from":"a"}', 1_700_000_300);
    seed(b, 'm_one.json', '{"from":"b"}', 1_700_000_100);
    seed(a, 'm_two.json', '{"from":"a"}', 1_700_000_100);
    seed(b, 'm_two.json', '{"from":"b"}', 1_700_000_300);
    seed(c, 'm_two.json', '{"from":"c"}', 1_700_000_200);
    await run(c);
    expect(read(inLibrary('m_one.json'))).toBe('{"from":"a"}');
    expect(read(inLibrary('m_two.json'))).toBe('{"from":"b"}');
  });

  it('a folder merely under releases/ is not a versioned install: siblings are ignored', async () => {
    const root = tmp();
    const sibling = join(root, 'releases', 'v1.0.0');
    const own = join(root, 'releases', 'v2.0.0');
    seed(sibling, 'm_sibling.json', half);
    mkdirSync(own, { recursive: true });
    await run(own);
    expect(existsSync(inLibrary('m_sibling.json'))).toBe(false);
  });

  it('never overwrites a file already in the library', async () => {
    const repo = tmp();
    seed(repo, 'm_keep.json', half, 1_900_000_000);
    mkdirSync(analysisCacheDir(), { recursive: true });
    writeFileSync(inLibrary('m_keep.json'), '{"mine":true}');
    await run(repo);
    expect(read(inLibrary('m_keep.json'))).toBe('{"mine":true}');
  });

  it('a second start does not bring back a cache the app deleted', async () => {
    const repo = tmp();
    seed(repo, 'm_gone.json', half);
    await run(repo);
    await clearAnalysisCache('m_gone');
    await run(repo);
    expect(existsSync(inLibrary('m_gone.json'))).toBe(false);
  });

  it('the marker is per library: a second library gets its own pick-up', async () => {
    const repo = tmp();
    seed(repo, 'm_lib.json', half);
    await run(repo);
    const second = join(tmp(), '.analysis-cache');
    await run(repo, second);
    expect(read(join(second, 'm_lib.json'))).toBe(half);
  });

  it('interrupted copy: no file under the final name, no leftover temp, no marker, retried next start', async () => {
    const repo = tmp();
    seed(repo, 'm_a.json', half);
    seed(repo, 'm_b.json', half);
    faults.rename = 'm_b.json';
    await run(repo);
    expect(readdirSync(analysisCacheDir())).toEqual(['m_a.json']);
    expect(lines.join('\n')).toContain('m_b.json');
    faults.rename = null;
    await run(repo);
    expect(readdirSync(analysisCacheDir()).sort()).toEqual([PICKUP_MARKER, 'm_a.json', 'm_b.json'].sort());
  });

  it('an unreadable source file is logged; the others are copied; no marker', async () => {
    const repo = tmp();
    faults.read = seed(repo, 'm_locked.json', half);
    seed(repo, 'm_ok.json', half);
    await expect(run(repo)).resolves.toBeUndefined();
    expect(existsSync(inLibrary('m_ok.json'))).toBe(true);
    expect(existsSync(inLibrary('m_locked.json'))).toBe(false);
    expect(existsSync(inLibrary(PICKUP_MARKER))).toBe(false);
    expect(lines.join('\n')).toContain('m_locked.json');
  });

  it('an unwritable library is logged and does not throw', async () => {
    const repo = tmp();
    seed(repo, 'm_x.json', half);
    const blocker = join(tmp(), 'a-file');
    writeFileSync(blocker, '');
    await expect(run(repo, join(blocker, '.analysis-cache'))).resolves.toBeUndefined();
    expect(lines.join('\n')).toContain('analysis cache');
  });

  it('copies a corrupt cache byte for byte, so it still fails loud as it did', async () => {
    const repo = tmp();
    seed(repo, 'm_corrupt.json', '{"chapters":');
    await run(repo);
    expect(read(inLibrary('m_corrupt.json'))).toBe('{"chapters":');
    await expect(loadAnalysisCache('m_corrupt')).rejects.toThrow();
  });

  it('ignores files that are not .json, and folders', async () => {
    const repo = tmp();
    seed(repo, '.gitkeep', '');
    seed(repo, 'm_y.json.tmp-12-34', 'half a write');
    seed(repo, 'm_y.json.bak', 'old');
    mkdirSync(join(repo, 'server', 'handoff', 'cache', 'folder.json'));
    await run(repo);
    expect(readdirSync(analysisCacheDir())).toEqual([PICKUP_MARKER]);
  });

  it('no source folder at all: nothing to copy, marker written', async () => {
    await run(tmp());
    expect(readdirSync(analysisCacheDir())).toEqual([PICKUP_MARKER]);
  });

  it('follows a linked handoff folder, as the Docker image has it, and survives a dangling one', async () => {
    const data = tmp();
    mkdirSync(join(data, 'handoff', 'cache'), { recursive: true });
    writeFileSync(join(data, 'handoff', 'cache', 'm_linked.json'), half);
    const repo = tmp();
    mkdirSync(join(repo, 'server'));
    symlinkSync(join(data, 'handoff'), join(repo, 'server', 'handoff'), 'junction');
    await run(repo);
    expect(read(inLibrary('m_linked.json'))).toBe(half);

    rmSync(analysisCacheDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(join(data, 'handoff'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await run(repo);
    expect(readdirSync(analysisCacheDir())).toEqual([PICKUP_MARKER]);
  });

  it('runs before the upgrade prunes old releases: the pruned release has already been read', async () => {
    const [oldest, , newest] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    seed(oldest, 'm_prune.json', half);
    await run(newest);
    const library = tmp();
    await runUpgradeCoordinator({
      appVersion: '1.19.0',
      workspaceRoot: library,
      booksRoot: join(library, 'books'),
      userSettingsPath: join(library, 'user-settings.json'),
      readLastSeenAppVersion: async () => '1.18.0',
      writeMeta: async () => {},
      releasesDir: releasesDirToPrune(newest),
    });
    expect(existsSync(oldest)).toBe(false);
    expect(read(inLibrary('m_prune.json'))).toBe(half);
  });
});
