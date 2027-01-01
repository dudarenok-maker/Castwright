/* #6919 step 1 -- the lookup never reads a held state.json as "no such book". */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { held } from '../test-utils/held-state.js';

vi.mock('./state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-migrate.js')>();
  const { heldRead } = await import('../test-utils/held-state.js');
  return { ...actual, readStateJsonWithRecovery: heldRead(actual.readStateJsonWithRecovery) };
});

let root: string;
let scan: typeof import('./scan.js');
let paths: typeof import('./paths.js');
let BookStateUnreadableError: typeof import('./book-state-unreadable.js').BookStateUnreadableError;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-scan-held-'));
  process.env.WORKSPACE_DIR = root;
  scan = await import('./scan.js');
  paths = await import('./paths.js');
  ({ BookStateUnreadableError } = await import('./book-state-unreadable.js'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  held.clear();
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seed(title: string, raw?: string): string {
  const dir = join(paths.BOOKS_ROOT, 'A', 'S', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    paths.stateJsonPath(dir),
    raw ?? JSON.stringify({ bookId: `id-${title}`, manuscriptId: `m-${title}`, title, chapters: [] }),
  );
  return paths.stateJsonPath(dir);
}

const readsOf = (path: string): number => held.reads.filter((p) => p === path).length;

describe('findBookByBookId with a held state.json', () => {
  it('held at both looks -> the path-free error', async () => {
    const state = seed('One');
    held.always.add(state);
    const err = await scan.findBookByBookId('id-One').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BookStateUnreadableError);
    expect((err as Error).message).not.toContain(root);
    expect(readsOf(state)).toBe(2);
  });

  it('held at the first look only -> found', async () => {
    held.once.add(seed('One'));
    expect((await scan.findBookByBookId('id-One'))?.title).toBe('One');
  });

  it('another folder held, the wanted one fine -> found, with one look at each', async () => {
    const other = seed('A-first');
    seed('Two');
    held.always.add(other);
    expect((await scan.findBookByBookId('id-Two'))?.title).toBe('Two');
    expect(readsOf(other)).toBe(1);
  });

  it('a damaged state.json or a folder without one never leads to the error', async () => {
    const damaged = seed('Damaged', '{ not json');
    mkdirSync(join(paths.BOOKS_ROOT, 'A', 'S', 'Empty'), { recursive: true });
    expect(await scan.findBookByBookId('id-nobody')).toBeNull();
    expect(readsOf(damaged)).toBe(1);
  });

  it('a missing id with nothing held takes one look per folder', async () => {
    seed('One');
    seed('Two');
    expect(await scan.findBookByBookId('id-nobody')).toBeNull();
    expect(held.reads).toHaveLength(2);
  });

  it('two held folders are both looked at again, after the whole walk', async () => {
    const one = seed('One');
    const two = seed('Two');
    held.once.add(one);
    held.once.add(two);
    expect(await scan.findBookByBookId('id-nobody')).toBeNull();
    expect(held.reads).toEqual([one, two, one, two]);
  });
});

describe('findBookByManuscriptId with a held state.json', () => {
  it('held at both looks -> the path-free error', async () => {
    held.always.add(seed('One'));
    await expect(scan.findBookByManuscriptId('m-One')).rejects.toBeInstanceOf(BookStateUnreadableError);
  });

  it('held at the first look only -> found', async () => {
    held.once.add(seed('One'));
    expect((await scan.findBookByManuscriptId('m-One'))?.title).toBe('One');
  });
});

describe('a held folder that was read before', () => {
  it('is known to be another book: a missing id is null, not "in use"', async () => {
    const state = seed('One');
    await scan.findBookByBookId('id-One');
    held.always.add(state);
    expect(await scan.findBookByBookId('id-nobody')).toBeNull();
    expect(await scan.findBookByManuscriptId('m-nobody')).toBeNull();
  });

  it('a folder that stays unreadable is logged once, not at every lookup', async () => {
    const state = seed('Locked');
    held.always.add(state);
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    for (let i = 0; i < 3; i += 1) await scan.findBookByBookId('id-nobody').catch(() => {});
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
