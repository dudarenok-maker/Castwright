/* #6599 -- the one-time copy of the analysis cache from the install folder
   (`server/handoff/cache`, plus the release that ran before it in a versioned
   install) into
   `<library>/.analysis-cache`. Real temp folders throughout; the library is the
   per-file temp WORKSPACE_DIR test-setup.ts assigns. */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickUpAnalysisCache, PICKUP_MARKER, LIBRARY_ID_FILE } from './analysis-cache-pickup.js';
import { analysisCacheDir } from './paths.js';
import { runUpgradeCoordinator } from './upgrade-coordinator.js';
import { releasesDirToPrune } from '../upgrade/paths.js';
import { cachePath, clearAnalysisCache, loadAnalysisCache } from '../store/analysis-cache.js';

const faults = vi.hoisted(() => ({
  read: null as string | null,
  rename: null as string | null,
  stat: null as string | null,
  statCode: 'EPERM',
  noHardLinks: false,
  /* Another start's id, written just before this one creates its own. */
  otherId: null as string | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    link: async (src: string, dest: string) => {
      if (faults.otherId) await real.writeFile(dest, JSON.stringify(faults.otherId));
      if (faults.noHardLinks)
        throw Object.assign(new Error('ENOTSUP: no hard links'), { code: 'ENOTSUP' });
      return real.link(src, dest);
    },
    readFile: (async (path: unknown, ...rest: unknown[]) => {
      if (faults.read && String(path) === faults.read)
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return (real.readFile as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.readFile,
    stat: (async (path: unknown, ...rest: unknown[]) => {
      if (faults.stat && String(path) === faults.stat)
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: faults.statCode });
      return (real.stat as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof real.stat,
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

const half = JSON.stringify({
  version: 2,
  chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'a' }] },
});
const inLibrary = (name: string) => join(analysisCacheDir(), name);
const read = (p: string) => readFileSync(p, 'utf8');
const cacheDirOf = (repoRoot: string) => join(repoRoot, 'server', 'handoff', 'cache');
const markerOf = (repoRoot: string) => join(cacheDirOf(repoRoot), PICKUP_MARKER);
const libraryId = (dir = analysisCacheDir()) =>
  JSON.parse(read(join(dir, LIBRARY_ID_FILE))) as string;
const marked = (repoRoot: string) => JSON.parse(read(markerOf(repoRoot))) as string[];
/** The library's cache files, without its own id file. */
const cached = (dir = analysisCacheDir()) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => n !== LIBRARY_ID_FILE)
        .sort()
    : [];
/** What a user does with "copy server/handoff into the new folder". */
function copyHandoff(from: string, to: string): void {
  cpSync(join(from, 'server', 'handoff'), join(to, 'server', 'handoff'), { recursive: true });
}
const lines: string[] = [];
const log = (m: string) => void lines.push(m);
const run = (repoRoot: string, opts: { targetDir?: string; lastRun?: string } = {}) =>
  pickUpAnalysisCache(repoRoot, {
    log,
    warn: log,
    ...(opts.targetDir ? { targetDir: opts.targetDir } : {}),
    readLastRunVersion: async () => opts.lastRun,
  });

beforeEach(() => {
  lines.length = 0;
  faults.read = null;
  faults.rename = null;
  faults.stat = null;
  faults.statCode = 'EPERM';
  faults.noHardLinks = false;
  faults.otherId = null;
  rmSync(analysisCacheDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The boot upgrade as index.ts runs it after the pick-up. */
const upgrade = (library: string, release: string) =>
  runUpgradeCoordinator({
    appVersion: '1.19.0',
    workspaceRoot: library,
    booksRoot: join(library, 'books'),
    userSettingsPath: join(library, 'user-settings.json'),
    readLastSeenAppVersion: async () => '1.18.0',
    writeMeta: async () => {},
    releasesDir: releasesDirToPrune(release),
  });

describe('the analysis cache lives in the library (#6599)', () => {
  it('cachePath is under <library>/.analysis-cache', () => {
    expect(cachePath('m_where')).toBe(inLibrary('m_where.json'));
  });
});

describe('pickUpAnalysisCache (#6599)', () => {
  it('source install: copies its own cache, keeps the original, marks the source with the library id', async () => {
    const repo = tmp();
    const src = seed(repo, 'm_src.json', half);
    await run(repo);
    expect(read(inLibrary('m_src.json'))).toBe(half);
    expect(read(src)).toBe(half);
    expect(libraryId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(marked(repo)).toEqual([libraryId()]);
    expect((await loadAnalysisCache('m_src')).chapters[1]).toHaveLength(1);
  });

  it('in-app update: the previous release is read when the new one is empty', async () => {
    const [old, next] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(old, 'm_update.json', half);
    await run(next, { lastRun: '1.18.0' });
    expect(read(inLibrary('m_update.json'))).toBe(half);
    expect(marked(old)).toEqual([libraryId()]);
  });

  it('a cache deleted in the previous version is not taken from an older release', async () => {
    const [older, previous, next] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    seed(older, 'm_replaced.json', half);
    seed(previous, 'm_other.json', half);
    await run(next, { lastRun: '1.18.0' });
    await run(next, { lastRun: '1.19.0' });
    expect(cached()).toEqual(['m_other.json']);
  });

  it('the release that ran last is read, not a higher one that never ran', async () => {
    const [ran, heldBack, next] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    seed(ran, 'm_ran.json', half);
    seed(heldBack, 'm_held.json', half);
    await run(next, { lastRun: '1.17.0' });
    expect(cached()).toEqual(['m_ran.json']);
  });

  it.each([
    ['nothing is recorded', undefined],
    ['the record names this version', '1.19.0'],
    ['the record names a release that is gone', '1.16.0'],
  ])('when %s, the highest release below this one is read', async (_what, lastRun) => {
    const [older, previous, next] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    seed(older, 'm_older.json', half);
    seed(previous, 'm_previous.json', half);
    await run(next, { lastRun });
    expect(cached()).toEqual(['m_previous.json']);
  });

  it('a last-run record that cannot be read does not stop the pick-up', async () => {
    const [previous, next] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(previous, 'm_p.json', half);
    await pickUpAnalysisCache(next, {
      log,
      warn: log,
      readLastRunVersion: async () => {
        throw new Error('settings unreadable');
      },
    });
    expect(cached()).toEqual(['m_p.json']);
  });

  it('a release higher than this one is never read', async () => {
    const [previous, next, later] = versionedInstall('v1.18.0', 'v1.19.0', 'v1.20.0');
    seed(previous, 'm_previous.json', half);
    seed(later, 'm_later.json', half);
    await run(next, { lastRun: '1.20.0' });
    expect(cached()).toEqual(['m_previous.json']);
  });

  it('between this folder and the previous release the newest file wins, in either direction', async () => {
    const [a, b] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(a, 'm_one.json', '{"from":"a"}', 1_700_000_300);
    seed(b, 'm_one.json', '{"from":"b"}', 1_700_000_100);
    seed(a, 'm_two.json', '{"from":"a"}', 1_700_000_100);
    seed(b, 'm_two.json', '{"from":"b"}', 1_700_000_300);
    await run(b);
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
    expect(cached()).toEqual([]);
  });

  it('never overwrites a file already in the library', async () => {
    const repo = tmp();
    seed(repo, 'm_keep.json', half, 1_900_000_000);
    mkdirSync(analysisCacheDir(), { recursive: true });
    writeFileSync(inLibrary('m_keep.json'), '{"mine":true}');
    await run(repo);
    expect(read(inLibrary('m_keep.json'))).toBe('{"mine":true}');
    expect(marked(repo)).toEqual([libraryId()]);
  });

  it('a second start does not bring back a cache the app deleted', async () => {
    const repo = tmp();
    seed(repo, 'm_gone.json', half);
    await run(repo);
    await clearAnalysisCache('m_gone');
    await run(repo);
    expect(cached()).toEqual([]);
  });

  it('a later folder made by copying server/handoff does not bring back a deleted cache', async () => {
    const v19 = tmp();
    seed(v19, 'm_deleted.json', half);
    await run(v19);
    await clearAnalysisCache('m_deleted');
    const v20 = tmp();
    copyHandoff(v19, v20);
    await run(v20);
    expect(cached()).toEqual([]);
  });

  it('a renamed install folder does not bring back a deleted cache', async () => {
    const before = tmp();
    seed(before, 'm_deleted.json', half);
    await run(before);
    await clearAnalysisCache('m_deleted');
    const after = join(tmp(), 'renamed');
    renameSync(before, after);
    await run(after);
    expect(cached()).toEqual([]);
  });

  it('another folder at a path already picked up (a second computer) is picked up', async () => {
    const repo = tmp();
    seed(repo, 'm_first.json', half);
    await run(repo);
    rmSync(cacheDirOf(repo), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    seed(repo, 'm_second.json', half);
    await run(repo);
    expect(cached()).toEqual(['m_first.json', 'm_second.json']);
  });

  it('a moved library keeps its id, so nothing is read again', async () => {
    const repo = tmp();
    seed(repo, 'm_moved.json', half);
    await run(repo);
    await clearAnalysisCache('m_moved');
    const moved = join(tmp(), '.analysis-cache');
    cpSync(analysisCacheDir(), moved, { recursive: true });
    await run(repo, { targetDir: moved });
    expect(cached(moved)).toEqual([]);
  });

  it('a second library gets its own copy, and the source lists both', async () => {
    const repo = tmp();
    seed(repo, 'm_lib.json', half);
    await run(repo);
    const second = join(tmp(), '.analysis-cache');
    await run(repo, { targetDir: second });
    expect(read(join(second, 'm_lib.json'))).toBe(half);
    expect(marked(repo)).toEqual([libraryId(), libraryId(second)]);
  });

  it('a library that already has its own id still gets a copy from a folder another library marked', async () => {
    const repo = tmp();
    seed(repo, 'm_shared.json', half);
    await run(repo);
    const second = join(tmp(), '.analysis-cache');
    mkdirSync(second, { recursive: true });
    writeFileSync(join(second, LIBRARY_ID_FILE), '"00000000-0000-0000-0000-000000000000"');
    await run(repo, { targetDir: second });
    expect(cached(second)).toEqual(['m_shared.json']);
  });

  it.each([
    ['with hard links', false],
    ['on a volume without hard links', true],
  ])('two first starts at once agree on one library id, %s', async (_what, noHardLinks) => {
    faults.noHardLinks = noHardLinks;
    const [a, b] = [tmp(), tmp()];
    seed(a, 'm_a.json', half);
    seed(b, 'm_b.json', half);
    await Promise.all([run(a), run(b)]);
    expect(marked(a)).toEqual([libraryId()]);
    expect(marked(b)).toEqual([libraryId()]);
    expect(readdirSync(analysisCacheDir()).sort()).toEqual([
      LIBRARY_ID_FILE,
      'm_a.json',
      'm_b.json',
    ]);
  });

  it.each([
    ['with hard links', false],
    ['on a volume without hard links', true],
  ])('an id another start wrote first is kept and used, %s', async (_what, noHardLinks) => {
    const other = '11111111-1111-1111-1111-111111111111';
    faults.noHardLinks = noHardLinks;
    faults.otherId = other;
    const repo = tmp();
    seed(repo, 'm_late.json', half);
    await run(repo);
    expect(libraryId()).toBe(other);
    expect(marked(repo)).toEqual([other]);
    expect(readdirSync(analysisCacheDir()).sort()).toEqual([LIBRARY_ID_FILE, 'm_late.json']);
  });

  it('an install with nothing to copy does not stop a later install from being picked up', async () => {
    const empty = tmp();
    mkdirSync(cacheDirOf(empty), { recursive: true });
    await run(empty);
    const withProgress = tmp();
    seed(withProgress, 'm_late.json', half);
    await run(withProgress);
    expect(cached()).toEqual(['m_late.json']);
  });

  it('files put into a so-far-empty folder after the first start are still picked up', async () => {
    const [previous, next] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(previous, 'm_old.json', half);
    mkdirSync(cacheDirOf(next), { recursive: true });
    await run(next);
    expect(existsSync(markerOf(next))).toBe(false);
    seed(next, 'm_copied_later.json', half);
    await run(next);
    expect(cached()).toEqual(['m_copied_later.json', 'm_old.json']);
  });

  it('interrupted copy: no file under the final name, no leftover temp, not marked, retried next start', async () => {
    const repo = tmp();
    seed(repo, 'm_a.json', half);
    seed(repo, 'm_b.json', half);
    faults.rename = 'm_b.json';
    await run(repo);
    expect(cached()).toEqual(['m_a.json']);
    expect(existsSync(markerOf(repo))).toBe(false);
    expect(lines.join('\n')).toContain('m_b.json');
    faults.rename = null;
    await run(repo);
    expect(cached()).toEqual(['m_a.json', 'm_b.json']);
    expect(marked(repo)).toEqual([libraryId()]);
  });

  it('a failing folder is retried; the good one is not repeated', async () => {
    const [good, bad] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(good, 'm_good.json', half);
    faults.read = seed(bad, 'm_bad.json', half);
    await run(bad);
    expect(existsSync(markerOf(bad))).toBe(false);
    const id = libraryId();
    await clearAnalysisCache('m_good');
    faults.read = null;
    await run(bad);
    expect(cached()).toEqual(['m_bad.json']);
    /* The library's id is stable: the good folder stays marked on later starts. */
    expect(libraryId()).toBe(id);
    await run(bad);
    expect(cached()).toEqual(['m_bad.json']);
  });

  it('when the newest copy of a name fails, no folder holding that name is marked', async () => {
    const [a, b] = versionedInstall('v1.18.0', 'v1.19.0');
    seed(a, 'm_one.json', half, 1_700_000_100);
    faults.read = seed(b, 'm_one.json', half, 1_700_000_200);
    await run(b);
    expect(existsSync(markerOf(a))).toBe(false);
    expect(existsSync(markerOf(b))).toBe(false);
  });

  it('a failed copy from the previous release survives the prune and is retried', async () => {
    const [oldest, previous, next] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    faults.read = seed(previous, 'm_retry.json', half);
    await run(next, { lastRun: '1.18.0' });
    const library = tmp();
    await upgrade(library, next);
    expect(existsSync(oldest)).toBe(false);
    faults.read = null;
    await run(next, { lastRun: '1.19.0' });
    expect(cached()).toEqual(['m_retry.json']);
  });

  it('one file that cannot be looked at does not hide the others, and its folder is retried', async () => {
    const repo = tmp();
    seed(repo, 'mns_a.json', half);
    faults.stat = seed(repo, 'mns_b.json', half);
    seed(repo, 'mns_z.json', half);
    await run(repo);
    expect(cached()).toEqual(['mns_a.json', 'mns_z.json']);
    expect(existsSync(markerOf(repo))).toBe(false);
    expect(lines.join('\n')).toContain('mns_b.json');
    faults.stat = null;
    await run(repo);
    expect(cached()).toEqual(['mns_a.json', 'mns_b.json', 'mns_z.json']);
  });

  it('a dangling entry holds nothing, so it does not keep its folder unmarked', async () => {
    const repo = tmp();
    seed(repo, 'mns_a.json', half);
    faults.stat = seed(repo, 'mns_b.json', half);
    faults.statCode = 'ENOENT';
    seed(repo, 'mns_z.json', half);
    await run(repo);
    expect(cached()).toEqual(['mns_a.json', 'mns_z.json']);
    expect(marked(repo)).toEqual([libraryId()]);
  });

  it('a source folder that cannot be written: the progress is copied, logged, and marked next time', async () => {
    const repo = tmp();
    seed(repo, 'm_ro.json', half);
    faults.rename = PICKUP_MARKER;
    await expect(run(repo)).resolves.toBeUndefined();
    expect(cached()).toEqual(['m_ro.json']);
    expect(existsSync(markerOf(repo))).toBe(false);
    expect(lines.join('\n')).toContain(cacheDirOf(repo));
    faults.rename = null;
    await run(repo);
    expect(marked(repo)).toEqual([libraryId()]);
  });

  it.each([
    ['not JSON', '{oops'],
    ['empty', ''],
    ['not a list', '{"done":true}'],
  ])(
    'a source marker that is %s: that folder is left alone, the other is still read',
    async (_what, text) => {
      const [a, b] = versionedInstall('v1.18.0', 'v1.19.0');
      seed(a, 'm_a.json', half);
      seed(b, 'm_b.json', half);
      writeFileSync(markerOf(a), text);
      await expect(run(b)).resolves.toBeUndefined();
      expect(cached()).toEqual(['m_b.json']);
      expect(read(markerOf(a))).toBe(text);
      expect(lines.join('\n')).toContain(markerOf(a));
    },
  );

  it.each([
    ['not JSON', '{oops'],
    ['empty', ''],
    ['not an id', '["x"]'],
  ])(
    'a library id that is %s: nothing is copied, it is left alone, and the log names it',
    async (_what, text) => {
      const repo = tmp();
      seed(repo, 'm_z.json', half);
      mkdirSync(analysisCacheDir(), { recursive: true });
      writeFileSync(inLibrary(LIBRARY_ID_FILE), text);
      await expect(run(repo)).resolves.toBeUndefined();
      expect(cached()).toEqual([]);
      expect(read(inLibrary(LIBRARY_ID_FILE))).toBe(text);
      expect(lines.join('\n')).toContain(inLibrary(LIBRARY_ID_FILE));
    },
  );

  it('a library id that cannot be read is treated the same way', async () => {
    const repo = tmp();
    seed(repo, 'm_z.json', half);
    mkdirSync(analysisCacheDir(), { recursive: true });
    writeFileSync(inLibrary(LIBRARY_ID_FILE), '"00000000-0000-0000-0000-000000000000"');
    faults.read = inLibrary(LIBRARY_ID_FILE);
    await expect(run(repo)).resolves.toBeUndefined();
    expect(cached()).toEqual([]);
  });

  it('an unreadable source file is logged; the others are copied; the folder is not marked', async () => {
    const repo = tmp();
    faults.read = seed(repo, 'm_locked.json', half);
    seed(repo, 'm_ok.json', half);
    await expect(run(repo)).resolves.toBeUndefined();
    expect(cached()).toEqual(['m_ok.json']);
    expect(existsSync(markerOf(repo))).toBe(false);
    expect(lines.join('\n')).toContain('m_locked.json');
  });

  it('an unwritable library is logged and does not throw', async () => {
    const repo = tmp();
    seed(repo, 'm_x.json', half);
    const blocker = join(tmp(), 'a-file');
    writeFileSync(blocker, '');
    await expect(
      run(repo, { targetDir: join(blocker, '.analysis-cache') }),
    ).resolves.toBeUndefined();
    expect(lines.join('\n')).toContain('analysis cache');
    expect(existsSync(markerOf(repo))).toBe(false);
  });

  it('copies a corrupt cache byte for byte, so it still fails loud as it did', async () => {
    const repo = tmp();
    seed(repo, 'm_corrupt.json', '{"chapters":');
    await run(repo);
    expect(read(inLibrary('m_corrupt.json'))).toBe('{"chapters":');
    await expect(loadAnalysisCache('m_corrupt')).rejects.toThrow();
  });

  it('ignores files that are not .json, and folders; nothing is written for such a folder', async () => {
    const repo = tmp();
    seed(repo, '.gitkeep', '');
    seed(repo, 'm_y.json.tmp-12-34', 'half a write');
    seed(repo, 'm_y.json.bak', 'old');
    mkdirSync(join(cacheDirOf(repo), 'folder.json'));
    await run(repo);
    expect(existsSync(analysisCacheDir())).toBe(false);
    expect(existsSync(markerOf(repo))).toBe(false);
  });

  it('no source folder at all: nothing is written', async () => {
    await run(tmp());
    expect(existsSync(analysisCacheDir())).toBe(false);
  });

  it('follows a linked handoff folder, as the Docker image has it, and survives a dangling one', async () => {
    const data = tmp();
    mkdirSync(join(data, 'handoff', 'cache'), { recursive: true });
    writeFileSync(join(data, 'handoff', 'cache', 'm_linked.json'), half);
    const repo = tmp();
    mkdirSync(join(repo, 'server'));
    symlinkSync(join(data, 'handoff'), join(repo, 'server', 'handoff'), 'junction');
    await run(repo);
    expect(cached()).toEqual(['m_linked.json']);
    expect(read(join(data, 'handoff', 'cache', PICKUP_MARKER))).toContain(libraryId());

    rmSync(analysisCacheDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(join(data, 'handoff'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await run(repo);
    expect(existsSync(analysisCacheDir())).toBe(false);
  });

  it('runs before the upgrade prunes old releases: the previous release has already been read', async () => {
    const [previous, , newest] = versionedInstall('v1.17.0', 'v1.18.0', 'v1.19.0');
    seed(previous, 'm_prune.json', half);
    await run(newest, { lastRun: '1.17.0' });
    await upgrade(tmp(), newest);
    expect(existsSync(previous)).toBe(false);
    expect(read(inLibrary('m_prune.json'))).toBe(half);
  });
});
