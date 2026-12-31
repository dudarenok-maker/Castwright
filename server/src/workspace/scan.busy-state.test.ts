/* #7017 — the library calls a book `unreadable` when its state.json cannot be read.
   A file that another program holds for a moment gets one more look first. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const held = vi.hoisted(() => ({ path: '', times: 0, reads: 0, all: false }));

/* A length of its own, so the waits can be counted. Before any import reads it. */
const WAIT_MS = vi.hoisted(() => {
  (globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs = 7;
  return 7;
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (held.all && String(args[0]).endsWith('state.json')) {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    if (String(args[0]) === held.path) {
      held.reads++;
      if (held.times > 0) {
        held.times--;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, readFile };
});

let workspaceRoot: string;
let scan: typeof import('./scan.js');
let statePath: string;

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'scan-busy-state-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  scan = await import('./scan.js');
});

afterAll(async () => {
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const dir = join(workspaceRoot, 'books', 'A', 'S', 'Book');
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, 'manuscript.md'), '# One\n\nText.\n');
  statePath = join(dir, '.audiobook', 'state.json');
  writeFileSync(
    statePath,
    JSON.stringify({ bookId: 'own-id', manuscriptId: 'm', title: 'Book', author: 'A', series: 'S', chapters: [], castConfirmed: false }),
  );
  Object.assign(held, { path: statePath, times: 0, reads: 0, all: false });
});

const row = async () => (await scan.scanLibrary()).authors[0].series[0].books[0];

describe('scanLibrary and a state.json another program holds (#7017)', () => {
  it('a file that is free again at the second look is an ordinary book', async () => {
    held.times = 1;
    expect(await row()).toMatchObject({ bookId: 'own-id', idFromFolder: false, status: 'analysing' });
  });

  it('a file that stays held is unreadable', async () => {
    held.times = Infinity;
    expect(await row()).toMatchObject({ idFromFolder: true, status: 'unreadable' });
  });

  it.each(['the library', 'one series'])('many held files cost one wait, not one each (%s)', async (which) => {
    for (let i = 0; i < 9; i++) {
      const dir = join(workspaceRoot, 'books', 'A', 'S', `Book ${i}`, '.audiobook');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'state.json'), '{}');
    }
    held.all = true;
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const books =
        which === 'one series'
          ? await scan.scanSeriesBooks('A', 'S')
          : (await scan.scanLibrary()).authors[0].series[0].books;
      expect(books.map((b) => b.status)).toEqual(Array(10).fill('unreadable'));
      expect(timers.mock.calls.filter(([, ms]) => ms === WAIT_MS)).toHaveLength(1);
    } finally {
      timers.mockRestore();
    }
  });

  it('a library that can be read does not wait', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      await row();
      expect(timers.mock.calls.filter(([, ms]) => ms === WAIT_MS)).toHaveLength(0);
    } finally {
      timers.mockRestore();
    }
  });

  it('a damaged file is not asked for twice: the scan does not wait for it', async () => {
    await row();
    const ordinary = held.reads;
    writeFileSync(statePath, Buffer.alloc(400));
    held.reads = 0;
    expect(await row()).toMatchObject({ status: 'unreadable' });
    expect(held.reads).toBeLessThanOrEqual(ordinary);
  });
});
