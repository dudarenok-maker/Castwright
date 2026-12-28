/* The decision rule of the stage-2 format test, and its check on simulated data
   (plan 308, "Decision rule"). Applied per engine and language. The owner changed
   rows 3, 4 and 8 on 2026-12-27/28, after results were seen. Reachable from
   nothing in the app. */

import { bootstrap, seeded, type Measurement, type PassageScore } from './score.js';

export type Outcome = 'on' | 'off' | 'undecided';

export interface Decision {
  outcome: Outcome;
  /** The row of the plan's table that decided. */
  row: number;
}

export type DecisionInput = Pick<
  Measurement,
  'planned' | 'finished' | 'interval' | 'timeRatio' | 'lost' | 'failed'
> & {
  accuracy: { counted: { score: number } };
  /** Nothing more is run for this engine and language: it ends on or off. */
  final?: boolean;
};

/* Keeps a value that sits exactly on a bar from crossing it by rounding. */
const EPS = 1e-9;

export function decide(m: DecisionInput): Decision {
  const { score } = m.accuracy.counted;

  if (!m.planned || m.finished / m.planned < 0.8 - EPS) return { outcome: 'undecided', row: 1 };
  if (score <= -0.5 + EPS && m.interval.high < 0) return { outcome: 'off', row: 2 };
  if (m.timeRatio >= 1 - EPS) return { outcome: 'off', row: 3 };
  if (m.lost.compact - m.lost.full > 0.1 + EPS) return { outcome: 'off', row: 5 };
  if ((m.failed.compact - m.failed.full) / m.planned > 0.02 + EPS) return { outcome: 'off', row: 6 };
  if (m.interval.low >= -1.5 - EPS) return { outcome: 'on', row: 7 };
  if (!m.final) return { outcome: 'undecided', row: 8 };
  return { outcome: score >= -2 - EPS ? 'on' : 'off', row: 8 };
}

export const SWAP_RATES = [0, 1 / 60, 1 / 30, 1 / 15];
const WORSE = [0, 1, 2];
const SAMPLES = [
  { sample: 'English', passages: 120, books: 18 },
  { sample: 'Other language', passages: 60, books: 10 },
];

/* The assumed noise: a passage has 2 to 6 speakers of equal size, and a swap
   takes one speaker's words from the arm it happens in. Each arm swaps on its
   own. A format worse by k points swaps more often, by enough to lose k points
   on average. A quarter of the passages are long. */
const SPEAKERS = [2, 3, 4, 5, 6];
const MEAN_SHARE = SPEAKERS.reduce((sum, n) => sum + 1 / n, 0) / SPEAKERS.length;
const SPEECH_WORDS = 360;
const LONG_SPEECH_WORDS = 860;

/** Percent of the trials. */
export interface Shares {
  on: number;
  off: number;
  undecided: number;
}

export interface SimulationRow extends Shares {
  sample: string;
  /** How many points compact is worse by. */
  worse: number;
  swapRate: number;
  /** Both checks together: the rule on the first half, then, where that is
      undecided, the rule on the whole sample. `first` is the percent the first
      check settled. */
  halfway?: Shares & { first: number };
}

/* The passages of one trial, and the accuracy they give each format. */
function drawPassages(
  random: () => number,
  passages: number,
  books: number,
  swapRate: number,
  worse: number,
): PassageScore[] {
  const compactRate = Math.min(1, swapRate + worse / (100 * MEAN_SHARE));
  const arm = (total: number, share: number, rate: number) => ({
    right: random() < rate ? total * (1 - share) : total,
    located: total,
  });
  return Array.from({ length: passages }, (_, i) => {
    const total = i % 4 === 3 ? LONG_SPEECH_WORDS : SPEECH_WORDS;
    const share = 1 / SPEAKERS[Math.floor(random() * SPEAKERS.length)];
    const full = arm(total, share, swapRate);
    const compact = arm(total, share, compactRate);
    return { passageId: String(i).padStart(3, '0'), bookId: String(i % books), total, full, compact };
  });
}

/* The rule's answer on simulated passages: every row but the accuracy ones met. */
function outcomeOf(scores: PassageScore[], draws: number, seed: number, final: boolean): Outcome {
  let diff = 0;
  let words = 0;
  for (const p of scores) {
    diff += p.compact.right - p.full.right;
    words += p.total;
  }
  return decide({
    planned: scores.length,
    finished: scores.length,
    accuracy: { counted: { score: (100 * diff) / words } },
    interval: bootstrap(scores, draws, seed),
    timeRatio: 0,
    lost: { full: 0, compact: 0 },
    failed: { full: 0, compact: 0 },
    final,
  }).outcome;
}

/** How often `decide()` answers on, off and undecided on accuracy noise alone
    (the other rows are given values that meet their bars), on the whole sample
    and over the two checks of the halfway design. */
export function simulate({ trials = 1000, draws = 2000, seed = 308 } = {}): SimulationRow[] {
  const rows: SimulationRow[] = [];
  for (const { sample, passages, books } of SAMPLES) {
    for (const worse of WORSE) {
      for (const swapRate of SWAP_RATES) {
        const random = seeded(seed);
        const whole: Record<Outcome, number> = { on: 0, off: 0, undecided: 0 };
        const both: Record<Outcome, number> = { on: 0, off: 0, undecided: 0 };
        let settled = 0;
        for (let t = 0; t < trials; t++) {
          const scores = drawPassages(random, passages, books, swapRate, worse);
          const all = outcomeOf(scores, draws, seed + t, true);
          /* Books take turns, so the first half of the list holds every book. */
          const half = outcomeOf(scores.slice(0, passages / 2), draws, seed + t, false);
          whole[all]++;
          both[half === 'undecided' ? all : half]++;
          if (half !== 'undecided') settled++;
        }
        const percent = (n: number) => (100 * n) / trials;
        const shares = (c: Record<Outcome, number>) => ({
          on: percent(c.on),
          off: percent(c.off),
          undecided: percent(c.undecided),
        });
        rows.push({
          sample,
          worse,
          swapRate,
          ...shares(whole),
          halfway: { ...shares(both), first: percent(settled) },
        });
      }
    }
  }
  return rows;
}
