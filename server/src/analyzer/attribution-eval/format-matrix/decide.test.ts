import { describe, expect, it } from 'vitest';
import { decide, simulate, SWAP_RATES, type DecisionInput } from './decide.js';

/* A sample that the rule switches on: every bar is met with room to spare. */
const GOOD: DecisionInput = {
  planned: 100,
  finished: 100,
  accuracy: { counted: { score: 0 } },
  interval: { low: -1, high: 1 },
  timeRatio: 0.3,
  lost: { full: 0.4, compact: 0.4 },
  failed: { full: 0, compact: 0 },
};
const score = (points: number) => ({ counted: { score: points } });
const run = (change: Partial<DecisionInput>) => decide({ ...GOOD, ...change });

/* What makes each off row fire, on its own. */
const OFF: Array<[number, string, Partial<DecisionInput>]> = [
  [2, 'a loss with its whole interval below 0', { accuracy: score(-0.5), interval: { low: -1, high: -0.1 } }],
  [3, 'no time saved', { timeRatio: 1 }],
  [5, 'more lost words', { lost: { full: 0.4, compact: 0.51 } }],
  [6, 'more outright failures', { failed: { full: 1, compact: 4 } }],
];

describe('decide', () => {
  it('is undecided under 80% finished, and not at 80%', () => {
    expect(run({ finished: 79 })).toEqual({ outcome: 'undecided', row: 1 });
    expect(run({ finished: 80 })).toEqual({ outcome: 'on', row: 7 });
    expect(run({ planned: 0, finished: 0 })).toEqual({ outcome: 'undecided', row: 1 });
  });

  it.each(OFF)('row %i switches off for %s', (row, _why, change) => {
    expect(run(change)).toEqual({ outcome: 'off', row });
  });

  it('keeps each bar where the plan puts it', () => {
    const notRow2 = [
      { accuracy: score(-0.49), interval: { low: -1, high: -0.1 } },
      { accuracy: score(-0.5), interval: { low: -1, high: 0 } },
    ];
    for (const change of notRow2) expect(run(change)).toEqual({ outcome: 'on', row: 7 });
    expect(run({ timeRatio: 0.99 })).toEqual({ outcome: 'on', row: 7 });
    expect(run({ lost: { full: 0.2, compact: 0.3 } })).toEqual({ outcome: 'on', row: 7 });
    expect(run({ failed: { full: 1, compact: 3 } })).toEqual({ outcome: 'on', row: 7 });
  });

  it('switches on when the low end is -1.5 or higher, and is otherwise undecided', () => {
    expect(run({ interval: { low: -1.5, high: 1 } })).toEqual({ outcome: 'on', row: 7 });
    expect(run({ interval: { low: -1.51, high: 1 } })).toEqual({ outcome: 'undecided', row: 8 });
  });

  it('ends an uncertain result of the whole sample on at -2.0 or higher, else off', () => {
    const uncertain = (points: number, final: boolean) =>
      run({ accuracy: score(points), interval: { low: -3, high: 1 }, final });
    expect(uncertain(-2, true)).toEqual({ outcome: 'on', row: 8 });
    expect(uncertain(-2.01, true)).toEqual({ outcome: 'off', row: 8 });
    expect(uncertain(-2.01, false)).toEqual({ outcome: 'undecided', row: 8 });
    expect(run({ final: true, finished: 79 })).toEqual({ outcome: 'undecided', row: 1 });
  });

  it.each(OFF)('row 1 comes before row %i (%s)', (_row, _why, change) => {
    expect(run({ ...change, finished: 79 })).toEqual({ outcome: 'undecided', row: 1 });
  });

  it('names the first off row when several fire', () => {
    for (let i = 0; i + 1 < OFF.length; i++) {
      expect(run({ ...OFF[i + 1][2], ...OFF[i][2], final: true }).row).toBe(OFF[i][0]);
    }
  });
});

describe('simulate', () => {
  const rows = simulate({ trials: 40, draws: 200 });

  it('covers both samples, three gaps and the four swap rates of the plan', () => {
    expect(SWAP_RATES).toEqual([0, 1 / 60, 1 / 30, 1 / 15]);
    expect(rows).toHaveLength(2 * 3 * 4);
    for (const r of rows) expect(r.on + r.off + r.undecided).toBeCloseTo(100, 10);
    /* The whole sample always ends on or off. */
    for (const r of rows) expect(r.undecided).toBe(0);
  });

  it('is never wrong without noise between equal formats, and repeats exactly', () => {
    for (const r of rows.filter((x) => x.worse === 0 && x.swapRate === 0)) {
      expect(r).toMatchObject({ on: 100, off: 0, undecided: 0 });
    }
    expect(simulate({ trials: 40, draws: 200 })).toEqual(rows);
  });

  it('plays both checks on the same samples', () => {
    for (const r of rows) {
      const two = r.halfway!;
      expect(two.on + two.off + two.undecided).toBeCloseTo(100, 10);
      /* What neither half nor whole settles is undecided over both checks too. */
      expect(two.undecided).toBeLessThanOrEqual(r.undecided);
    }
    for (const r of rows.filter((x) => x.worse === 0 && x.swapRate === 0)) {
      expect(r.halfway).toEqual({ on: 100, off: 0, undecided: 0, first: 100 });
    }
    /* A second chance to end on: more often than on the whole sample alone. */
    expect(rows.some((r) => r.worse === 2 && r.halfway!.on > r.on)).toBe(true);
    expect(rows.some((r) => r.halfway!.first > 0 && r.halfway!.first < 100)).toBe(true);
  });

  it('switches off more often for a worse format', () => {
    const at = (worse: number) =>
      rows.find((r) => r.sample === 'English' && r.worse === worse && r.swapRate === 1 / 30)!;
    expect(at(2).off).toBeGreaterThan(at(0).off);
    expect(at(2).on).toBeLessThan(at(0).on);
  });
});
