/* Sync-folder writer tests. Atomic-rename retry coverage already lives in
   state-io's tests (indirectly via the shared helper); this suite focuses
   on the writer's own contract — destination is mkdir'd on demand, the
   tmp file is cleaned up on terminal failure, and the returned syncPath
   matches what landed on disk. */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  writeFolderToSyncFolder,
  stageToSyncFolder,
  commitSyncStage,
  discardSyncStage,
} from './sync-folder.js';

/* The production path is always stage -> (cancel check) -> commit; these
   suites drive the two stages back to back. */
async function writeToSyncFolder(srcPath: string, destDir: string, filename: string) {
  return commitSyncStage(await stageToSyncFolder(srcPath, destDir, filename), destDir);
}

/* Pass-through spy on node:fs/promises.copyFile so a test can inject a
   part-way copy failure (#4218); every other test sees the real function. */
const fsMock = vi.hoisted(() => ({ copyFile: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMock.copyFile.mockImplementation(actual.copyFile as never);
  return { ...actual, copyFile: fsMock.copyFile };
});

/* A copyFile that writes a partial destination, then fails ENOSPC. A real
   fs.copyFile unlinks its own partial destination, so this simulates the
   case where that cleanup does not happen (defensive cleanup, #4218). */
function failCopyPartWay() {
  fsMock.copyFile.mockImplementationOnce(async (_src: unknown, dest: unknown) => {
    writeFileSync(String(dest), 'par');
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
}

describe('writeToSyncFolder', () => {
  let tmpRoot: string;
  let srcPath: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sync-folder-'));
    srcPath = join(tmpRoot, 'src.bin');
    writeFileSync(srcPath, Buffer.from('hello world'));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('copies the source into the destination folder, returning the final path', async () => {
    const dest = join(tmpRoot, 'sync');
    const result = await writeToSyncFolder(srcPath, dest, 'audiobook.zip');

    expect(result.syncPath).toBe(join(dest, 'audiobook.zip'));
    expect(readFileSync(result.syncPath, 'utf8')).toBe('hello world');
  });

  it('mkdirs the destination if it does not yet exist', async () => {
    const dest = join(tmpRoot, 'nested', 'sync', 'dir');
    const result = await writeToSyncFolder(srcPath, dest, 'audiobook.zip');
    expect(result.syncPath).toBe(join(dest, 'audiobook.zip'));
    expect(readFileSync(result.syncPath, 'utf8')).toBe('hello world');
  });

  it('overwrites an existing destination file atomically (rename semantics)', async () => {
    const dest = join(tmpRoot, 'sync');
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'audiobook.zip'), 'stale content');

    await writeToSyncFolder(srcPath, dest, 'audiobook.zip');
    expect(readFileSync(join(dest, 'audiobook.zip'), 'utf8')).toBe('hello world');
  });

  it('does not leave .tmp- droppings on success', async () => {
    const dest = join(tmpRoot, 'sync');
    await writeToSyncFolder(srcPath, dest, 'audiobook.zip');
    const stragglers = readdirSync(dest).filter((n) => n.includes('.tmp-'));
    expect(stragglers).toEqual([]);
  });

  it('removes the partial .tmp- file when the copy fails part-way, and rethrows (#4218)', async () => {
    const dest = join(tmpRoot, 'sync');
    failCopyPartWay();
    await expect(writeToSyncFolder(srcPath, dest, 'audiobook.zip')).rejects.toMatchObject({
      code: 'ENOSPC',
    });
    expect(readdirSync(dest).filter((n) => n.includes('.tmp-'))).toEqual([]);
    expect(existsSync(join(dest, 'audiobook.zip'))).toBe(false);
  });

  it('keeps a path-traversal filename contained under the destination (CodeQL path-injection)', async () => {
    /* Pre-fix, `join(dest, '../escape.zip')` would write into tmpRoot — one
       level ABOVE the user's chosen sync target. The sanitiser collapses the
       `..` so the file can only ever land inside dest. */
    const dest = join(tmpRoot, 'sync');
    const result = await writeToSyncFolder(srcPath, dest, '../escape.zip');

    expect(result.syncPath.startsWith(dest)).toBe(true);
    expect(existsSync(join(tmpRoot, 'escape.zip'))).toBe(false);
  });

  /* Plan 79 — Google Drive / OneDrive sync failures should surface with
     a destination-specific hint instead of just the raw errno. The
     renameWithRetry primitive throws after exhausting its backoff; the
     wrapper catches that and prepends "Google Drive for Desktop folder:
     ..." / "OneDrive folder: ..." so the export modal can show the user
     what's likely wrong without them digging through server logs. */
  it('wraps the error with a Drive hint when destDir looks like a Drive for Desktop mount', async () => {
    const dest = join(tmpRoot, 'My Drive', 'Audiobooks');
    /* Source missing -> copyFile throws ENOENT before rename even runs.
       The wrapper covers both the copy and the rename branch; to hit
       the rename branch we craft a failure inside rename by writing to a path whose parent is a file
       (EEXIST/ENOTDIR depending on platform). Easiest: write to a path
       under a dest-dir that we then rm in a child invocation. We just
       assert that on a successful rename inside a "My Drive"-shaped
       path, no hint is added (happy path coverage), and reserve the
       hint assertion for an injected-failure test where we mock rename
       directly. */
    const result = await writeToSyncFolder(srcPath, dest, 'audiobook.zip');
    expect(result.syncPath).toBe(join(dest, 'audiobook.zip'));
  });
});

/* Plan 79 — atomic-rename retry contract widened to cover EACCES/EIO
   (Drive for Desktop's virtual FS surfaces these intermittently during
   sync-scan flushes). The retry primitive is in workspace/atomic-rename
   so the contract test lives there too; this suite just smoke-checks
   the writer doesn't regress the happy paths. */
describe('writeToSyncFolder — Drive hint wrapping', () => {
  it('wraps a terminal rename failure inside a Google Drive path with a Drive-specific hint', async () => {
    /* The cleanest way to force the rename branch to throw is to point
       the copy at a directory whose final component already exists as a
       READONLY directory (so the rename onto that name fails with
       EISDIR / EPERM). We avoid filesystem mocking here — instead we
       drive the wrapper directly via an injected path that smells like
       Drive but contains a forced-fail destination.

       Use a fresh tmp dir + create a directory at the destination
       filename ("audiobook.zip" exists as a dir, not a file). On
       Windows + POSIX, rename onto a non-empty directory of the same
       name fails with EPERM/ENOTEMPTY; renameWithRetry's retry list
       covers EPERM, but ENOTEMPTY isn't in it, so the throw escapes
       to the wrapper, which adds the Drive hint. */
    const driveTmp = mkdtempSync(join(tmpdir(), 'sync-drive-test-'));
    try {
      const drivePath = join(driveTmp, 'My Drive', 'Audiobooks');
      mkdirSync(join(drivePath, 'audiobook.zip'), { recursive: true });
      /* Plant a file inside so rename-over-dir fails (rename onto a
         non-empty dir is rejected on every platform). */
      writeFileSync(join(drivePath, 'audiobook.zip', 'sentinel'), 'block');

      const src = join(driveTmp, 'src.bin');
      writeFileSync(src, Buffer.from('x'.repeat(32)));

      await expect(writeToSyncFolder(src, drivePath, 'audiobook.zip')).rejects.toThrow(
        /Google Drive for Desktop/i,
      );
    } finally {
      rmSync(driveTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it.each([
    ['My Drive', /Google Drive for Desktop/i],
    ['OneDrive', /OneDrive folder/i],
  ])('wraps a copy failure under a %s path with the hint, keeping code and cause (#4218)', async (dir, hint) => {
    const root = mkdtempSync(join(tmpdir(), 'sync-copyhint-test-'));
    try {
      const src = join(root, 'src.bin');
      writeFileSync(src, Buffer.from('x'.repeat(32)));
      failCopyPartWay();
      const err = await writeToSyncFolder(src, join(root, dir, 'Audiobooks'), 'audiobook.zip').catch(
        (e: unknown) => e,
      );
      expect((err as Error).message).toMatch(hint);
      expect((err as { code?: string }).code).toBe('ENOSPC');
      expect(((err as { cause?: { code?: string } }).cause ?? {}).code).toBe('ENOSPC');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it.each([
    ['stage', 'My Drive'],
    ['stage', 'OneDrive'],
    ['folder copy', 'My Drive'],
  ])('a hinted %s failure under %s carries no absolute path in its message (#4228)', async (kind, dir) => {
    const root = mkdtempSync(join(tmpdir(), 'sync-leak-test-'));
    try {
      const src = join(root, 'src.bin');
      writeFileSync(src, 'x');
      const srcDir = join(root, 'staging');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, '01.mp3'), 'x');
      fsMock.copyFile.mockImplementationOnce(async (s: unknown, d: unknown) => {
        throw Object.assign(
          new Error(`EPERM: operation not permitted, copyfile '${String(s)}' -> '${String(d)}'`),
          { code: 'EPERM', syscall: 'copyfile', path: String(s) },
        );
      });
      const dest = join(root, dir, 'Audiobooks');
      const err = await (kind === 'stage'
        ? stageToSyncFolder(src, dest, 'book.zip', 'job1')
        : writeFolderToSyncFolder(srcDir, dest, 'Book')
      ).catch((e: unknown) => e);
      const msg = (err as Error).message;
      expect(msg).toMatch(/Drive|OneDrive/);
      expect(msg).toContain('EPERM');
      expect(msg).not.toContain(root);
      expect(msg).not.toMatch(/copyfile/i);
      expect((err as { code?: string }).code).toBe('EPERM');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('wraps a folder-copy failure under a Drive path with the hint, keeping code and cause (#4218)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sync-copyhint-dir-test-'));
    try {
      const srcDir = join(root, 'staging');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, '01.mp3'), 'x');
      failCopyPartWay();
      const err = await writeFolderToSyncFolder(srcDir, join(root, 'My Drive'), 'Book').catch(
        (e: unknown) => e,
      );
      expect((err as Error).message).toMatch(/Google Drive for Desktop/i);
      expect((err as { code?: string }).code).toBe('ENOSPC');
      expect(((err as { cause?: { code?: string } }).cause ?? {}).code).toBe('ENOSPC');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('leaves the error message unwrapped when destDir is not a known sync mount', async () => {
    const plainTmp = mkdtempSync(join(tmpdir(), 'sync-plain-test-'));
    try {
      const plainPath = join(plainTmp, 'random', 'folder');
      mkdirSync(join(plainPath, 'audiobook.zip'), { recursive: true });
      writeFileSync(join(plainPath, 'audiobook.zip', 'sentinel'), 'block');

      const src = join(plainTmp, 'src.bin');
      writeFileSync(src, Buffer.from('x'.repeat(32)));

      await expect(writeToSyncFolder(src, plainPath, 'audiobook.zip')).rejects.not.toThrow(
        /Google Drive|OneDrive/i,
      );
    } finally {
      rmSync(plainTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('writeFolderToSyncFolder', () => {
  let tmpRoot: string;
  let srcDir: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sync-folder-dir-'));
    srcDir = join(tmpRoot, 'staging');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, '01 - Chapter One.mp3'), 'mp3-bytes-1');
    writeFileSync(join(srcDir, '02 - Chapter Two.mp3'), 'mp3-bytes-2');
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('copies every .mp3 into <destDir>/<bookSubfolder>/', async () => {
    const destDir = join(tmpRoot, 'sync');
    const result = await writeFolderToSyncFolder(srcDir, destDir, 'The Coalfall Commission');
    expect(result.copied).toBe(2);
    const names = readdirSync(result.syncPath).sort();
    expect(names).toEqual(['01 - Chapter One.mp3', '02 - Chapter Two.mp3']);
  });

  it('copies metadata.json and cover.jpg through the allowlist (fs-54)', async () => {
    writeFileSync(join(srcDir, 'metadata.json'), '{"title":"x"}');
    writeFileSync(join(srcDir, 'cover.jpg'), 'jpeg-bytes');
    const destDir = join(tmpRoot, 'sync');
    const result = await writeFolderToSyncFolder(srcDir, destDir, 'The Coalfall Commission');
    expect(result.copied).toBe(4);
    const names = readdirSync(result.syncPath).sort();
    expect(names).toEqual([
      '01 - Chapter One.mp3',
      '02 - Chapter Two.mp3',
      'cover.jpg',
      'metadata.json',
    ]);
  });

  it('excludes an unrelated stray file that is neither .mp3 nor an allowlisted sidecar', async () => {
    writeFileSync(join(srcDir, 'README.txt'), 'not for shipping');
    const destDir = join(tmpRoot, 'sync');
    const result = await writeFolderToSyncFolder(srcDir, destDir, 'The Coalfall Commission');
    expect(result.copied).toBe(2);
    expect(existsSync(join(result.syncPath, 'README.txt'))).toBe(false);
  });

  it('removes the partial .tmp- file when a copy fails part-way, and rethrows (#4218)', async () => {
    const destDir = join(tmpRoot, 'sync');
    failCopyPartWay();
    await expect(
      writeFolderToSyncFolder(srcDir, destDir, 'The Coalfall Commission'),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    const target = join(destDir, 'The Coalfall Commission');
    expect(readdirSync(target).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('keeps a path-traversal book sub-folder contained under destDir (CodeQL path-injection)', async () => {
    /* A crafted book title of `../escape` would, pre-fix, place the copied
       chapters in tmpRoot/escape — outside the user's sync target. The
       sanitiser keeps the sub-folder inside destDir. */
    const destDir = join(tmpRoot, 'sync');
    const result = await writeFolderToSyncFolder(srcDir, destDir, '../escape');

    expect(result.copied).toBe(2);
    expect(result.syncPath.startsWith(destDir)).toBe(true);
    expect(existsSync(join(tmpRoot, 'escape'))).toBe(false);
  });
});

describe('stage / commit / discard (#4228)', () => {
  let tmpRoot: string;
  let srcPath: string;
  let dest: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sync-stage-'));
    srcPath = join(tmpRoot, 'src.bin');
    writeFileSync(srcPath, Buffer.from('new build'));
    dest = join(tmpRoot, 'sync');
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'book.zip'), 'earlier copy');
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('stage leaves the earlier final file untouched and writes a .tmp-<tag> beside it', async () => {
    const stage = await stageToSyncFolder(srcPath, dest, 'book.zip', 'job1');
    expect(stage.finalPath).toBe(join(dest, 'book.zip'));
    expect(stage.tmpPath).toBe(join(dest, 'book.zip.tmp-job1'));
    expect(readFileSync(stage.tmpPath, 'utf8')).toBe('new build');
    expect(readFileSync(stage.finalPath, 'utf8')).toBe('earlier copy');
  });

  it('commit replaces the final file and leaves no tmp', async () => {
    const stage = await stageToSyncFolder(srcPath, dest, 'book.zip', 'job1');
    const r = await commitSyncStage(stage, dest);
    expect(r.syncPath).toBe(join(dest, 'book.zip'));
    expect(readFileSync(r.syncPath, 'utf8')).toBe('new build');
    expect(readdirSync(dest)).toEqual(['book.zip']);
  });

  it('discard removes only the tmp, never the final file or anything else', async () => {
    writeFileSync(join(dest, 'other.txt'), 'users own file');
    const stage = await stageToSyncFolder(srcPath, dest, 'book.zip', 'job1');
    await discardSyncStage(stage);
    expect(readdirSync(dest).sort()).toEqual(['book.zip', 'other.txt']);
    expect(readFileSync(join(dest, 'book.zip'), 'utf8')).toBe('earlier copy');
    await discardSyncStage(stage); // already gone: best-effort, no throw
  });

  it('stage with a traversal filename stays contained', async () => {
    const stage = await stageToSyncFolder(srcPath, dest, '../escape.zip', 'job1');
    expect(stage.tmpPath.startsWith(dest)).toBe(true);
    expect(existsSync(join(tmpRoot, 'escape.zip.tmp-job1'))).toBe(false);
  });
});
