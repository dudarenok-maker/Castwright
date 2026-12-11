/* #2366 (plan 298, task 12, first share). The shadow-record reader and the go-bar
   aggregation. Every figure and the four bars of "Rollout" step 2 come from this
   committed code, so the on-box result is reproducible rather than a throwaway
   calculation. `aggregateShadowRecords` is pure; `readShadowRecords` only lists a
   directory and reads its `*.shadow.json` files. It does not reuse
   `readHandoffCalls`, whose `REPLY_NAME` does not see these files. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shadowRecordSchema, type ShadowRecord } from './stage2-units.js';

const SHADOW_FILE_RE = /\.shadow\.json$/;

/** Minimum sample, per row: below either, the row is `insufficient`, never a pass. */
export const MIN_ATTEMPTED_CALLS = 100;
export const MIN_COMPARED_CHARS = 200_000;
/** Bar 1: reject rate at most 5%. */
export const MAX_REJECT_RATE = 0.05;
/** Bar 2: units may disagree with fullA by at most the control's figure plus 0.5 points. */
export const BAR2_MARGIN = 0.005;
/** Bar 4: pooled output-token ratio at most 40%. */
export const MAX_TOKEN_RATIO = 0.4;
/** A record more than this share unlocated, on either side of either comparison, is left out of bar 2. */
export const MAX_UNLOCATED_SHARE = 0.1;
/** More than this share of units-attempted calls left out of the token pool gives `insufficient`. */
export const MAX_TOKEN_EXCLUDED_SHARE = 0.05;

/* The verdicts U1 to U5 write (`UnitsRejectReason`). */
const U_RULE_REASONS: ReadonlySet<string> = new Set([
  'length-mismatch',
  'empty-speaker',
  'split-not-found',
  'split-ambiguous',
  'shifted',
  'echo-mismatch',
]);
/* The two thrown classes that count as a reject (bar 1). */
const REJECTING_ERRORS: ReadonlySet<string> = new Set([
  'AnalyzerInvalidOutputError',
  'AnalyzerTruncatedError',
]);

export type ShadowAggregate = {
  verdict: 'pass' | 'fail' | 'insufficient';
  callsAttempted: number;
  rejectRate: number;
  rejectsByReason: Record<string, number>;
  unitsDisagreement: number;
  controlDisagreement: number;
  comparedChars: number;
  unlocatedChars: { units: number; control: number };
  excludedFromBar2: string[];
  emotionDisagreement: { units: number; control: number };
  shiftAccepted: Array<{ key: string; atUnit: number; offset: 1 | -1 }>;
  speechOnlyAccepted: number;
  controlShRunRate: number;
  tokenRatio: number | null;
  excludedFromTokens: string[];
  callsWithoutUsage: string[];
  reasoningTokensSeen: string[];
  mixedUnits: number;
  splits: number;
};

/** Every `*.shadow.json` in `dir`, each parsed with `shadowRecordSchema`. A file
    that is not JSON or fails the schema is listed in `invalid`, never guessed at.
    `files[i]` is the file name of `records[i]`, for `aggregateShadowRecords`'s keys. */
export function readShadowRecords(dir: string): {
  records: ShadowRecord[];
  files: string[];
  invalid: string[];
} {
  const records: ShadowRecord[] = [];
  const files: string[] = [];
  const invalid: string[] = [];
  for (const name of readdirSync(dir).filter((n) => SHADOW_FILE_RE.test(n)).sort()) {
    try {
      const parsed = shadowRecordSchema.safeParse(JSON.parse(readFileSync(join(dir, name), 'utf8')));
      if (parsed.success) {
        records.push(parsed.data);
        files.push(name);
      } else {
        invalid.push(name);
      }
    } catch {
      invalid.push(name);
    }
  }
  return { records, files, invalid };
}

type Usage = ShadowRecord['calls']['units']['usage'];

/* Σ `outputTokens` of one call's reports; `missing` when it made no report or a
   returned report lacks `outputTokens`. Only `outputTokens` is ever read. */
function outputTokens(reports: Usage): { sum: number; missing: boolean } {
  let sum = 0;
  let missing = reports.length === 0;
  for (const report of reports) {
    const n = report.usage?.outputTokens;
    if (typeof n === 'number') sum += n;
    else missing = true;
  }
  return { sum, missing };
}

/* The share of the body a side failed to place, read off the record: the body's
   characters are not stored, so the denominator is the compared characters plus the
   side's unlocated ones, which is never above the body's own count. */
function unlocatedShare(compared: number, unlocated: number): number {
  const total = compared + unlocated;
  return total === 0 ? 0 : unlocated / total;
}

/** The figures and the four go bars over one set of shadow records. `keys[i]`
    names `records[i]` in the lists (default `#<index>`; pass `readShadowRecords`'s `files`). */
export function aggregateShadowRecords(records: ShadowRecord[], keys?: string[]): ShadowAggregate {
  const keyOf = (i: number): string => keys?.[i] ?? `#${i}`;
  const callsAttempted = records.length;

  let rejects = 0;
  const rejectsByReason: Record<string, number> = {};
  const excludedFromBar2: string[] = [];
  const shiftAccepted: ShadowAggregate['shiftAccepted'] = [];
  const excludedFromTokens: string[] = [];
  const callsWithoutUsage: string[] = [];
  const reasoningTokensSeen: string[] = [];
  let speechOnlyAccepted = 0;
  let mixedUnits = 0;
  let splits = 0;
  let controlShRuns = 0;
  let controlShRunsShifted = 0;

  const pool = {
    compared: 0,
    unitsAgree: 0,
    unitsEmotion: 0,
    unitsUnlocated: 0,
    controlCompared: 0,
    controlAgree: 0,
    controlEmotion: 0,
    controlUnlocated: 0,
  };
  let tokenNumerator = 0;
  let tokenDenominator = 0;

  records.forEach((rec, i) => {
    const key = keyOf(i);
    const accepted = rec.verdict === 'accepted';

    /* Bar 1: U-rule rejects (U5's `shifted` and `echo-mismatch` included) and the two
       thrown classes, over every gate-passing call. Any other thrown class is an
       attempt that is not a reject. */
    if (U_RULE_REASONS.has(rec.verdict) || REJECTING_ERRORS.has(rec.verdict)) {
      rejects += 1;
      rejectsByReason[rec.verdict] = (rejectsByReason[rec.verdict] ?? 0) + 1;
    }

    /* Bar 3: every `shift` run of an accepted reply, not only the longest. `speech-only`
       runs are counted and reported, never gated. */
    if (accepted && rec.shRun && rec.shRunClasses) {
      rec.shRun.runs.forEach((run, r) => {
        const cls = rec.shRunClasses?.[r];
        if (cls === 'shift') {
          shiftAccepted.push({ key, atUnit: (run.units[0] ?? 0) + 1, offset: run.offset });
        } else if (cls === 'speech-only') {
          speechOnlyAccepted += 1;
        }
      });
    }
    if (rec.controlShRun) {
      controlShRuns += 1;
      if (rec.controlShRun.shifted) controlShRunsShifted += 1;
    }
    mixedUnits += rec.mixedUnits ?? 0;
    splits += rec.splits ?? 0;

    /* Bar 2: one record set for both pools. */
    const u = rec.unitsVsFullA;
    const c = rec.fullBVsFullA;
    if (u) {
      const usable =
        rec.fullB.ok &&
        c !== null &&
        unlocatedShare(u.comparedChars, u.unlocatedChars.a) <= MAX_UNLOCATED_SHARE &&
        unlocatedShare(u.comparedChars, u.unlocatedChars.b) <= MAX_UNLOCATED_SHARE &&
        unlocatedShare(c.comparedChars, c.unlocatedChars.a) <= MAX_UNLOCATED_SHARE &&
        unlocatedShare(c.comparedChars, c.unlocatedChars.b) <= MAX_UNLOCATED_SHARE;
      if (usable && c) {
        pool.compared += u.comparedChars;
        pool.unitsAgree += u.agreeingChars;
        pool.unitsEmotion += u.emotionAgreeingChars;
        pool.unitsUnlocated += u.unlocatedChars.a + u.unlocatedChars.b;
        pool.controlAgree += c.agreeingChars;
        pool.controlEmotion += c.emotionAgreeingChars;
        pool.controlUnlocated += c.unlocatedChars.a + c.unlocatedChars.b;
        /* The control is measured over the same denominator as units: the record's own
           units-vs-fullA characters would differ, so each side keeps its own. */
        pool.controlCompared += c.comparedChars;
      } else {
        excludedFromBar2.push(key);
      }
    }

    /* Bar 4. fullB's usage is never read. */
    const all = [rec.calls.units, rec.calls.fullA, rec.calls.fullB];
    if (all.some((call) => call.usage.some((r) => (r.usage?.reasoningTokens ?? 0) > 0))) {
      reasoningTokensSeen.push(key);
    }
    const unitsThrew = !accepted && !U_RULE_REASONS.has(rec.verdict);
    const unitsNoResult = unitsThrew && rec.calls.units.usage.length === 0;
    const fullANoResult = !rec.fullA.ok && rec.calls.fullA.usage.length === 0;
    if (unitsNoResult || fullANoResult) {
      excludedFromTokens.push(key);
    } else {
      const unitsTokens = outputTokens(rec.calls.units.usage);
      const fullATokens = outputTokens(rec.calls.fullA.usage);
      if (unitsTokens.missing || fullATokens.missing) {
        callsWithoutUsage.push(key);
      } else {
        tokenNumerator += unitsTokens.sum + (accepted ? 0 : fullATokens.sum);
        tokenDenominator += fullATokens.sum;
      }
    }
  });

  const rejectRate = callsAttempted === 0 ? 0 : rejects / callsAttempted;
  const disagreement = (agree: number, compared: number): number =>
    compared === 0 ? 0 : 1 - agree / compared;
  const unitsDisagreement = disagreement(pool.unitsAgree, pool.compared);
  const controlDisagreement = disagreement(pool.controlAgree, pool.controlCompared);
  const tokenRatio =
    callsWithoutUsage.length > 0 || tokenDenominator === 0 ? null : tokenNumerator / tokenDenominator;

  const insufficient =
    callsAttempted < MIN_ATTEMPTED_CALLS ||
    pool.compared < MIN_COMPARED_CHARS ||
    excludedFromTokens.length > MAX_TOKEN_EXCLUDED_SHARE * callsAttempted ||
    tokenRatio === null;
  const bars =
    rejectRate <= MAX_REJECT_RATE &&
    unitsDisagreement <= controlDisagreement + BAR2_MARGIN + 1e-12 &&
    shiftAccepted.length === 0 &&
    tokenRatio !== null &&
    tokenRatio <= MAX_TOKEN_RATIO;

  return {
    verdict: insufficient ? 'insufficient' : bars ? 'pass' : 'fail',
    callsAttempted,
    rejectRate,
    rejectsByReason,
    unitsDisagreement,
    controlDisagreement,
    comparedChars: pool.compared,
    unlocatedChars: { units: pool.unitsUnlocated, control: pool.controlUnlocated },
    excludedFromBar2,
    emotionDisagreement: {
      units: disagreement(pool.unitsEmotion, pool.compared),
      control: disagreement(pool.controlEmotion, pool.controlCompared),
    },
    shiftAccepted,
    speechOnlyAccepted,
    controlShRunRate: controlShRuns === 0 ? 0 : controlShRunsShifted / controlShRuns,
    tokenRatio,
    excludedFromTokens,
    callsWithoutUsage,
    reasoningTokensSeen,
    mixedUnits,
    splits,
  };
}
