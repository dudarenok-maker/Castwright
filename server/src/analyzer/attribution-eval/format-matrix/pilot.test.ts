import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeRosters, pickPilot, toRoster } from './pilot.js';
import type { Passage } from './runner.js';

const candidate = (bookId: string, start: number, long: boolean) => ({
  bookId,
  start,
  end: start + 10,
  long,
});

describe('pickPilot', () => {
  const book = (bookId: string) => ({
    bookId,
    candidates: () => [
      candidate(bookId, 0, false),
      candidate(bookId, 20, false),
      candidate(bookId, 40, true),
    ],
  });

  it('takes one of each length from two books, clear of the manifest', () => {
    const taken = [
      { bookId: 'a', start: 5, end: 8 },
      { bookId: 'b', start: 5, end: 8 },
    ];
    const picked = pickPilot([book('a'), book('b')], taken, 1);
    expect(picked.map((p) => p.long)).toEqual([false, true]);
    expect(new Set(picked.map((p) => p.bookId)).size).toBe(2);
    expect(picked[0].start).toBe(20);
  });

  it('fails when the books have nothing unused', () => {
    expect(() => pickPilot([book('a')], [], 1)).toThrow(/not enough/);
  });
});

describe('makeRosters', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rosters-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const passage = (id: string, roster: string) => ({ id, roster }) as Passage;
  const passages = [passage('1', 'x'), passage('2', 'x'), passage('3', 'y')];

  it('stops at the time limit, then continues without redoing a roster', async () => {
    const asked: string[][] = [];
    let clock = 0;
    const run = () =>
      makeRosters({
        dir,
        passages,
        maxMinutes: 1,
        now: () => clock,
        log: () => {},
        detect: async (mine) => {
          asked.push(mine.map((p) => p.id));
          clock += 60_000;
          return [];
        },
      });
    expect(await run()).toEqual({ made: 1, left: 1 });
    expect(await run()).toEqual({ made: 1, left: 0 });
    expect(await run()).toEqual({ made: 0, left: 0 });
    expect(asked).toEqual([['1', '2'], ['3']]);
    expect(JSON.parse(readFileSync(join(dir, 'x.json'), 'utf8'))).toEqual(toRoster([]));
  });
});
