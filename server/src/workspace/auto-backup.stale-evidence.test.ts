/* Plan 290 (#3837, round 10) — a backup restore is the third producer of the
   stale-evidence marker `sentencesPredateChapters`. A restore swaps state.json
   only; manuscript-edits.json stays. So the restored state is marked when the
   local edits hold sentences (or cannot be read) AND the snapshot's chapter
   list (ids + titles, in order) or extractor stamp (#4217) differs from the
   book's current one, or the current state is already marked. The snapshot's own marker is never carried.

   Same temp-workspace harness as auto-backup.test.ts. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let workspaceRoot: string;
let mod: typeof import('./auto-backup.js');
let paths: typeof import('./paths.js');

type Chapter = { id: number; title: string; slug: string };
const CHAPTERS: Chapter[] = [
  { id: 1, title: 'One', slug: '01-one' },
  { id: 2, title: 'Two', slug: '02-two' },
  { id: 3, title: 'Three', slug: '03-three' },
];
const EDITS = JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'A saved sentence.' }] });

function makeState(bookId: string, extra: object): Record<string, unknown> {
  return {
    bookId,
    manuscriptId: bookId,
    title: 'Test Book',
    author: 'tester',
    series: 'myseries',
    seriesPosition: null,
    isStandalone: false,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: false,
    chapters: CHAPTERS,
    coverGradient: ['#111111', '#222222'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'backup-stale-evidence-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  vi.resetModules();
  paths = await import('./paths.js');
  mod = await import('./auto-backup.js');
});

afterEach(async () => {
  delete process.env.WORKSPACE_DIR;
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/* `restoreBackup` takes the handle its caller's `withBookOp` resolved, as the
   restore route passes it. A book that cannot be resolved never reaches it. */
async function restore(bookId: string, file: string): Promise<void> {
  const { withBookOp, BOOK_GONE } = await import('./book-op-lock.js');
  const outcome = await withBookOp(bookId, (book) => mod.restoreBackup(book, file));
  if (outcome === BOOK_GONE) throw new mod.BackupRestoreError('book not found');
}

/** Snapshot a book whose state is `snapshot`, then make its live state `current`
    (and its edits `edits`), then restore the snapshot. Returns the restored state. */
async function restoreOnto(
  name: string,
  snapshot: object,
  current: object,
  edits: string | null,
): Promise<Record<string, unknown>> {
  const bookId = `tester__myseries__${name}`;
  const bookDir = join(workspaceRoot, 'books', 'tester', 'myseries', name);
  await mkdir(join(bookDir, '.audiobook'), { recursive: true });
  await writeFile(join(bookDir, 'manuscript.txt'), 'chapter one', 'utf8');
  await writeFile(paths.stateJsonPath(bookDir), JSON.stringify(makeState(bookId, snapshot)), 'utf8');
  const file = await mod.backupBook({ bookId, bookDir }, { keep: 5, now: new Date(2026, 0, 1, 9, 0, 0) });
  await writeFile(paths.stateJsonPath(bookDir), JSON.stringify(makeState(bookId, current)), 'utf8');
  if (edits !== null) await writeFile(paths.manuscriptEditsJsonPath(bookDir), edits, 'utf8');
  await restore(bookId, file!);
  const after = JSON.parse(await readFile(paths.stateJsonPath(bookDir), 'utf8')) as Record<string, unknown>;
  if (edits !== null) {
    /* A restore never touches the edits file. */
    expect(await readFile(paths.manuscriptEditsJsonPath(bookDir), 'utf8')).toBe(edits);
  }
  return after;
}

const retitled = CHAPTERS.map((c) => (c.id === 2 ? { ...c, title: 'Two (merged)' } : c));
const renumbered = CHAPTERS.map((c) => (c.id === 3 ? { ...c, id: 4 } : c));
const shorter = CHAPTERS.slice(0, 2);

describe('restoreBackup — stale-evidence marker (plan 290, round 10)', () => {
  it('same chapters + saved sentences: no marker', async () => {
    const after = await restoreOnto('same', { v: 'snap' }, { v: 'live' }, EDITS);
    expect(after.v).toBe('snap');
    expect(after).not.toHaveProperty('sentencesPredateChapters');
  });

  it.each([
    ['a title', 'title', retitled],
    ['an id', 'id', renumbered],
    ['the count', 'count', shorter],
  ] as const)('chapters differing in %s + saved sentences: marker', async (_l, tag, liveChapters) => {
    const after = await restoreOnto(`differs-${tag}`, {}, { chapters: liveChapters }, EDITS);
    expect(after.chapters).toEqual(CHAPTERS);
    expect(after.sentencesPredateChapters).toBe(true);
  });

  it('a corrupt edits file counts as stale when the chapters differ', async () => {
    const after = await restoreOnto('corrupt', {}, { chapters: retitled }, '{ not json');
    expect(after.sentencesPredateChapters).toBe(true);
  });

  it('same chapters, the current state already marked + saved sentences: marker', async () => {
    const after = await restoreOnto('marked', {}, { sentencesPredateChapters: true }, EDITS);
    expect(after.sentencesPredateChapters).toBe(true);
  });

  it("a snapshot carrying the marker onto the same chapters: the snapshot's marker is not carried", async () => {
    const after = await restoreOnto('snap-marked', { sentencesPredateChapters: true }, {}, EDITS);
    expect(after).not.toHaveProperty('sentencesPredateChapters');
  });

  /* #4217 pass 1 -- the extractor stamp is the second thing the saved sentences
     are keyed to: the v1 and v2 bodies of the same chapters split differently. */
  it.each([
    ['unstamped snapshot, re-parsed (v2) current', {}, { manuscriptExtractorVersion: 2 }],
    ['v2 snapshot, unstamped current', { manuscriptExtractorVersion: 2 }, {}],
  ] as const)('same chapters, differing extractor stamp (%s) + saved sentences: marker', async (_l, snap, cur) => {
    const after = await restoreOnto(`stamp-${_l.length}`, snap, cur, EDITS);
    expect(after.sentencesPredateChapters).toBe(true);
  });

  it('same chapters, same extractor stamp + saved sentences: no marker', async () => {
    const after = await restoreOnto(
      'stamp-same',
      { manuscriptExtractorVersion: 2 },
      { manuscriptExtractorVersion: 2 },
      EDITS,
    );
    expect(after).not.toHaveProperty('sentencesPredateChapters');
  });

  it('a differing extractor stamp with no saved sentences: no marker', async () => {
    const after = await restoreOnto('stamp-noedits', {}, { manuscriptExtractorVersion: 2 }, null);
    expect(after).not.toHaveProperty('sentencesPredateChapters');
  });

  it('no saved sentences: no marker even when the chapters differ', async () => {
    expect(await restoreOnto('absent', {}, { chapters: retitled }, null)).not.toHaveProperty('sentencesPredateChapters');
    expect(
      await restoreOnto('empty', {}, { chapters: retitled }, JSON.stringify({ sentences: [] })),
    ).not.toHaveProperty('sentencesPredateChapters');
  });
});

/* Owner round 11 (PR #3966) — a restore that stamps the marker clears the
   analysis cache of the restored state's manuscriptId (the paired full-pipeline
   repro is routes/backup.restore-clears-cache.test.ts); one that stamps nothing
   leaves it as it was. The cache lives under handoff/cache, outside the temp
   workspace, so each case removes its own file. */
describe('restoreBackup — the analysis cache (owner round 11)', () => {
  const CACHE_BYTES = JSON.stringify({ chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'Old take.' }] } });

  async function withCache(name: string, run: (cacheFile: string) => Promise<void>): Promise<void> {
    const { cachePath } = await import('../store/analysis-cache.js');
    const { mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    const cacheFile = cachePath(`tester__myseries__${name}`);
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, CACHE_BYTES, 'utf8');
    try {
      await run(cacheFile);
    } finally {
      rmSync(cacheFile, { force: true });
    }
  }

  it('same chapters + saved sentences: the cache is byte-identical after the restore', async () => {
    await withCache('cache-same', async (cacheFile) => {
      const after = await restoreOnto('cache-same', {}, {}, EDITS);
      expect(after).not.toHaveProperty('sentencesPredateChapters');
      expect(await readFile(cacheFile, 'utf8')).toBe(CACHE_BYTES);
    });
  });

  it('chapters differing + saved sentences (marker stamped): the cache is removed', async () => {
    const { existsSync } = await import('node:fs');
    await withCache('cache-differs', async (cacheFile) => {
      const after = await restoreOnto('cache-differs', {}, { chapters: retitled }, EDITS);
      expect(after.sentencesPredateChapters).toBe(true);
      expect(existsSync(cacheFile)).toBe(false);
    });
  });

  /* PR #3966 pass 3 -- the clear runs AFTER the swap landed, so a transient fs
     fault (AV / sync-client lock) must not leave the cache behind for a later
     non-fresh analysis to replay. Bounded retry; the last error still surfaces. */
  async function restoreWithRmFault(
    name: string,
    failures: number,
    code: string,
    run: (cacheFile: string, rmCalls: () => number) => Promise<void>,
  ): Promise<void> {
    let calls = 0;
    vi.doMock('node:fs/promises', async (orig) => {
      const real = await orig<typeof import('node:fs/promises')>();
      return {
        ...real,
        rm: (async (p: string, o?: object) => {
          if (String(p).includes(`${name}.json`)) {
            calls++;
            if (calls <= failures) throw Object.assign(new Error(`${code}: injected`), { code });
          }
          return real.rm(p, o as never);
        }) as typeof real.rm,
      };
    });
    vi.resetModules();
    paths = await import('./paths.js');
    mod = await import('./auto-backup.js');
    try {
      await withCache(name, (cacheFile) => run(cacheFile, () => calls));
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  }

  it('one transient EBUSY on the cache rm: the restore still succeeds and the cache is cleared', async () => {
    const { existsSync } = await import('node:fs');
    await restoreWithRmFault('cache-transient', 1, 'EBUSY', async (cacheFile, rmCalls) => {
      const after = await restoreOnto('cache-transient', {}, { chapters: retitled }, EDITS);
      expect(after.sentencesPredateChapters).toBe(true);
      expect(existsSync(cacheFile)).toBe(false);
      expect(rmCalls()).toBe(2);
    });
  });

  it('a persistent fault on the cache rm: the restore still rejects, after a bounded 3 attempts', async () => {
    const { existsSync } = await import('node:fs');
    await restoreWithRmFault('cache-persistent', 99, 'EBUSY', async (cacheFile, rmCalls) => {
      await expect(restoreOnto('cache-persistent', {}, { chapters: retitled }, EDITS)).rejects.toMatchObject({
        code: 'EBUSY',
      });
      expect(rmCalls()).toBe(3);
      expect(existsSync(cacheFile)).toBe(true);
    });
  });

  it('a non-transient fault (ENOSPC) is not retried', async () => {
    await restoreWithRmFault('cache-enospc', 99, 'ENOSPC', async (_cacheFile, rmCalls) => {
      await expect(restoreOnto('cache-enospc', {}, { chapters: retitled }, EDITS)).rejects.toMatchObject({
        code: 'ENOSPC',
      });
      expect(rmCalls()).toBe(1);
    });
  });
});

/* PR #3966 review pass 1 — the restore drops the warm ManuscriptRecord for the
   id the book carried AND the snapshot's id. With the two ids differing, each
   call is load-bearing on its own. */
describe('restoreBackup — warm manuscript records', () => {
  it("drops both the current and the snapshot's record when their manuscriptIds differ", async () => {
    const store = await import('../store/manuscripts.js');
    const record = (manuscriptId: string) =>
      ({
        manuscriptId,
        format: 'txt',
        title: 'Test Book',
        wordCount: 2,
        byteSize: 11,
        uploadedAt: '2026-01-01T00:00:00.000Z',
        sourceText: 'chapter one',
        chapterHints: [],
      }) as unknown as Parameters<typeof store.putManuscript>[0];
    const snapId = 'mns_restore_snapshot_id';
    const liveId = 'mns_restore_current_id';
    store.putManuscript(record(snapId));
    store.putManuscript(record(liveId));
    await restoreOnto('two-ids', { manuscriptId: snapId }, { manuscriptId: liveId }, null);
    expect(store.getManuscript(liveId)).toBeUndefined();
    expect(store.getManuscript(snapId)).toBeUndefined();
  });
});
