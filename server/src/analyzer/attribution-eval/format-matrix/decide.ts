/* The decision rule of the stage-2 format test, and its check on simulated data
   (plan 308, "Decision rule"). Applied per engine and language. The bars may not
   change after the first scored run. Reachable from nothing in the app. */

import { bootstrap, seeded, type Measurement, type PassageScore } from './score.js';

export type Outcome = 'on' | 'off' | 'undecided';

export interface Decision {
  outcome: Outcome;
  /** The row of the plan's table that decided. */
  row: number;
}

export type DecisionInput = Pick<
  Measurement,
  'planned' | 'finished' | 'interval' | 'shortCalls' | 'fallbacks' | 'tokenRatio' | 'lost' | 'failed'
> & { accuracy: { counted: { score: number } } };

/* Keeps a value that sits exactly on a bar from crossing it by rounding. */
const EPS = 1e-9;

export function decide(m: DecisionInput): Decision {
  const { score } = m.accuracy.counted;
  const fallbacks = Object.values(m.fallbacks).reduce((n, x) => n + x, 0);

  if (!m.planned || m.finished / m.planned < 0.8 - EPS) return { outcome: 'undecided', row: 1 };
  if (score <= -0.5 + EPS && m.interval.high < 0) return { outcome: 'off', row: 2 };
  if (fallbacks > 0.2 * m.shortCalls + EPS) return { outcome: 'off', row: 3 };
  if (m.tokenRatio > 0.7 + EPS) return { outcome: 'off', row: 4 };
  if (m.lost.compact - m.lost.full > 0.1 + EPS) return { outcome: 'off', row: 5 };
  if ((m.failed.compact - m.failed.full) / m.planned > 0.02 + EPS) return { outcome: 'off', row: 6 };
  if (m.interval.low >= -1.5 - EPS) return { outcome: 'on', row: 7 };
  return { outcome: 'undecided', row: 8 };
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

export interface SimulationRow {
  sample: string;
  /** How many points compact is worse by. */
  worse: number;
  swapRate: number;
  /** Percent of the trials. */
  on: number;
  off: number;
  undecided: number;
}

/** How often `decide()` answers on, off and undecided on accuracy noise alone:
    the other rows are given values that meet their bars. */
export function simulate({ trials = 1000, draws = 2000, seed = 308 } = {}): SimulationRow[] {
  const rows: SimulationRow[] = [];
  for (const { sample, passages, books } of SAMPLES) {
    for (const worse of WORSE) {
      for (const swapRate of SWAP_RATES) {
        const random = seeded(seed);
        const compactRate = Math.min(1, swapRate + worse / (100 * MEAN_SHARE));
        const arm = (total: number, share: number, rate: number) => ({
          right: random() < rate ? total * (1 - share) : total,
          located: total,
        });
        const counts: Record<Outcome, number> = { on: 0, off: 0, undecided: 0 };
        for (let t = 0; t < trials; t++) {
          const scores: PassageScore[] = [];
          let diff = 0;
          let words = 0;
          for (let i = 0; i < passages; i++) {
            const total = i % 4 === 3 ? LONG_SPEECH_WORDS : SPEECH_WORDS;
            const share = 1 / SPEAKERS[Math.floor(random() * SPEAKERS.length)];
            const full = arm(total, share, swapRate);
            const compact = arm(total, share, compactRate);
            diff += compact.right - full.right;
            words += total;
            scores.push({
              passageId: String(i).padStart(3, '0'),
              bookId: String(i % books),
              total,
              full,
              compact,
            });
          }
          const { outcome } = decide({
            planned: passages,
            finished: passages,
            accuracy: { counted: { score: (100 * diff) / words } },
            interval: bootstrap(scores, draws, seed + t),
            shortCalls: passages,
            fallbacks: {},
            tokenRatio: 0,
            lost: { full: 0, compact: 0 },
            failed: { full: 0, compact: 0 },
          });
          counts[outcome]++;
        }
        const percent = (n: number) => (100 * n) / trials;
        rows.push({
          sample,
          worse,
          swapRate,
          on: percent(counts.on),
          off: percent(counts.off),
          undecided: percent(counts.undecided),
        });
      }
    }
  }
  return rows;
}
