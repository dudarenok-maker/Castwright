/* #2366 (plan 298, task 12, first share). The shadow-record reader and the go-bar
   aggregation. Every figure, the four bars of "Rollout" step 2 and bar 5's cases
   (plan "Bar 5, no lost speaker") come from this committed code, so the on-box result is reproducible rather than a throwaway
   calculation. `aggregateShadowRecords` is pure; `readShadowRecords` only lists a
   directory and reads its `*.shadow.json` files. It does not reuse
   `readHandoffCalls`, whose `REPLY_NAME` does not see these files. */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  shadowRecordSchema,
  type LostSpeaker,
  type ShadowRecord,
  type SpeechDiff,
} from './stage2-units.js';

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
/** How many differing speech units are picked for reading, and the pick's seed. */
export const DIFFS_TO_READ = 50;
const DIFF_SEED = '2366';

/* The verdicts U1 to U5 write (`UnitsRejectReason`), and `length-mismatch`, U1's
   verdict before replies were numbered, so old records still count. */
const U_RULE_REASONS: ReadonlySet<string> = new Set([
  'length-mismatch',
  'unit-numbers',
  'empty-speaker',
  'unknown-speaker',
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
  /* `needs-reading`: every other bar passed and `lostSpeakers` holds a case. */
  verdict: 'pass' | 'needs-reading' | 'fail' | 'insufficient';
  callsAttempted: number;
  rejectRate: number;
  rejectsByReason: Record<string, number>;
  /** Units naming a speaker outside the roster, over every record that counted them. */
  unknownSpeakers: number;
  unknownSpeakerCalls: Array<{ key: string; count: number }>;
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
  /** Bar 5's cases, for a person to read. */
  lostSpeakers: Array<{ key: string } & LostSpeaker>;
  /** Accepted calls bar 5 could not check: a full-text call failed. */
  lostSpeakerUnchecked: string[];
  /** Every speech unit the units reply and fullA disagree on. */
  speechDiffs: Array<{ key: string } & SpeechDiff>;
};

/** Every `*.shadow.json` in `dir` (or in each of several run directories, pooled),
    each parsed with `shadowRecordSchema`. A file that is not JSON or fails the schema
    is listed in `invalid`, never guessed at. `files[i]` is the file name of
    `records[i]`, for `aggregateShadowRecords`'s keys; with several directories it is
    prefixed by its directory, so a same-named record from two runs stays two records.
    A record that is the same call twice, a copy in a second run directory or one
    directory passed twice, is kept once and the later copy is listed in `duplicates`:
    pooling must never count a call twice. Identity is the three `calls.*.startedAt`
    stamps when all are set, else the file's exact bytes. */
export function readShadowRecords(dirOrDirs: string | string[]): {
  records: ShadowRecord[];
  files: string[];
  invalid: string[];
  duplicates: string[];
} {
  const dirs = Array.isArray(dirOrDirs) ? dirOrDirs : [dirOrDirs];
  const records: ShadowRecord[] = [];
  const files: string[] = [];
  const invalid: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const label = (name: string) => (dirs.length > 1 ? join(dir, name) : name);
    for (const name of readdirSync(dir).filter((n) => SHADOW_FILE_RE.test(n)).sort()) {
      try {
        const text = readFileSync(join(dir, name), 'utf8');
        const parsed = shadowRecordSchema.safeParse(JSON.parse(text));
        if (!parsed.success) {
          invalid.push(label(name));
          continue;
        }
        const { units, fullA, fullB } = parsed.data.calls;
        const stamps = [units.startedAt, fullA.startedAt, fullB.startedAt];
        const identity = stamps.every((t) => typeof t === 'string') ? stamps.join('|') : `bytes:${text}`;
        if (seen.has(identity)) {
          duplicates.push(label(name));
          continue;
        }
        seen.add(identity);
        records.push(parsed.data);
        files.push(label(name));
      } catch {
        invalid.push(label(name));
      }
    }
  }
  return { records, files, invalid, duplicates };
}

/** The CLI's options. `shadow` is repeatable: without `multiple`, `parseArgs` keeps
    only the last one and a pooled run would silently read a single directory. */
export function parseAggregateArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    options: {
      shadow: { type: 'string', multiple: true },
      'check-calls': { type: 'string' },
      chapters: { type: 'string' },
      'run-start': { type: 'string' },
      mode: { type: 'string', default: 'full' },
    },
  }).values;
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

/** The figures, the four go bars and bar 5's cases over one set of shadow records. `keys[i]`
    names `records[i]` in the lists (default `#<index>`; pass `readShadowRecords`'s `files`). */
export function aggregateShadowRecords(records: ShadowRecord[], keys?: string[]): ShadowAggregate {
  const keyOf = (i: number): string => keys?.[i] ?? `#${i}`;
  const callsAttempted = records.length;

  let rejects = 0;
  const rejectsByReason: Record<string, number> = {};
  const excludedFromBar2: string[] = [];
  const unknownSpeakerCalls: ShadowAggregate['unknownSpeakerCalls'] = [];
  const shiftAccepted: ShadowAggregate['shiftAccepted'] = [];
  const excludedFromTokens: string[] = [];
  const callsWithoutUsage: string[] = [];
  const reasoningTokensSeen: string[] = [];
  let speechOnlyAccepted = 0;
  let mixedUnits = 0;
  let splits = 0;
  let controlShRuns = 0;
  let controlShRunsShifted = 0;
  const lostSpeakers: ShadowAggregate['lostSpeakers'] = [];
  const lostSpeakerUnchecked: string[] = [];
  const speechDiffs: ShadowAggregate['speechDiffs'] = [];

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

    if (rec.unknownSpeakers) unknownSpeakerCalls.push({ key, count: rec.unknownSpeakers });
    for (const lost of rec.lostSpeakers ?? []) lostSpeakers.push({ key, ...lost });
    if (accepted && !(rec.fullA.ok && rec.fullB.ok)) lostSpeakerUnchecked.push(key);
    for (const diff of rec.speechDiffs ?? []) speechDiffs.push({ key, ...diff });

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
    verdict: insufficient
      ? 'insufficient'
      : !bars
        ? 'fail'
        : /* Like a call without usage under bar 4: one is enough, and reading the
             other cases cannot make up for it. */
          lostSpeakerUnchecked.length > 0
          ? 'insufficient'
          : lostSpeakers.length > 0
            ? 'needs-reading'
            : 'pass',
    callsAttempted,
    rejectRate,
    rejectsByReason,
    unknownSpeakers: unknownSpeakerCalls.reduce((n, call) => n + call.count, 0),
    unknownSpeakerCalls,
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
    lostSpeakers,
    lostSpeakerUnchecked,
    speechDiffs,
  };
}

type Side = 'units' | 'full';

/** Bar 5's cases as printed, and the key that says which answer was which. */
export type BlindedCases = {
  lines: string[];
  key: Array<{
    case: number;
    call: string;
    id: string;
    units: number[];
    answer1: Side;
    answer2: Side;
  }>;
};

/** Each case with its two answers in random order and no label. A lost speaker
    becomes one case per other speaker the units reply gives their units to, so each
    answer is one speaker: a list on one side would show which reply it is. `random`
    is `Math.random` except in tests. */
export function blindLostSpeakers(
  cases: ShadowAggregate['lostSpeakers'],
  random: () => number = Math.random,
): BlindedCases {
  const out: BlindedCases = { lines: [], key: [] };
  for (const c of cases) {
    for (const [other, units] of Object.entries(c.givenUnits)) {
      if (other === c.id) continue;
      const n = out.key.length + 1;
      const answer = { units: other, full: c.id };
      const [answer1, answer2]: Side[] = random() < 0.5 ? ['units', 'full'] : ['full', 'units'];
      out.lines.push(
        `lost speaker case ${n}: ${c.key} units ${units.join(', ')}: ` +
          `answer 1 = ${answer[answer1]}; answer 2 = ${answer[answer2]}`,
      );
      out.key.push({ case: n, call: c.key, id: c.id, units, answer1, answer2 });
    }
  }
  return out;
}

/** The differing units picked for reading, as printed, and the key. */
export type PickedDiffs = {
  lines: string[];
  key: Array<{ case: number; call: string; unit: number; answer1: Side; answer2: Side }>;
};

/** Up to 50 differing speech units, picked and each put in order by a seeded hash of
    the unit, so the same records give the same report. Not labelled, as in bar 5. */
export function pickDifferingUnits(diffs: ShadowAggregate['speechDiffs']): PickedDiffs {
  const out: PickedDiffs = { lines: [], key: [] };
  diffs
    .map((d) => ({
      ...d,
      hash: createHash('sha256').update(`${DIFF_SEED}|${d.key}|${d.unit}`).digest('hex'),
    }))
    .sort((a, b) => a.hash.localeCompare(b.hash))
    .slice(0, DIFFS_TO_READ)
    .forEach((d, i) => {
      /* The last hex digit: the first ones are what the pick sorted on. */
      const [answer1, answer2]: Side[] =
        parseInt(d.hash.slice(-1), 16) < 8 ? ['units', 'full'] : ['full', 'units'];
      out.lines.push(
        `differing unit ${i + 1}: ${d.key} unit ${d.unit}: ` +
          `answer 1 = ${d[answer1]}; answer 2 = ${d[answer2]}`,
      );
      out.key.push({ case: i + 1, call: d.key, unit: d.unit, answer1, answer2 });
    });
  return out;
}

/* Inbox file of one stage-2 call: `<manuscriptId>-stage{2|c2|f2}-ch<N>[-c<seq>].md`
   (`inboxPath` in handoff/protocol.ts). `writeInbox` overwrites it on every call, so a
   fresh mtime is a fresh call. */
const INBOX_FILE_RE = /-stage(2|c2|f2)-ch(\d+)(?:-c(\d+))?\.md$/;

export type RunCallsReport = {
  pass: boolean;
  perChapter: Record<number, { stage2: number; stagec2: number; stagef2: number }>;
};

/** Run proof (plan 298 decision N11): counts, per measured chapter, the inbox files
    newer than `runStart`. `full` passes when each chapter has at least one fresh stage-2
    file; `shadow` also needs, for every fresh stage-2 file, a fresh `stagec2` and a
    fresh `stagef2` file with the same chunk suffix. `compact` passes when each chapter
    has a fresh `stagec2` file (a stage-2 file is then only a fallback) and no fresh
    `stagef2` file, which only shadow writes. */
export function checkRunCalls(
  inboxDir: string,
  runStart: Date,
  chapterIds: number[],
  mode: 'full' | 'shadow' | 'compact',
): RunCallsReport {
  const since = runStart.getTime();
  const fresh = new Map<number, { stage2: Set<string>; stagec2: Set<string>; stagef2: Set<string> }>();
  for (const id of chapterIds) {
    fresh.set(id, { stage2: new Set(), stagec2: new Set(), stagef2: new Set() });
  }
  for (const name of readdirSync(inboxDir)) {
    const m = INBOX_FILE_RE.exec(name);
    if (!m) continue;
    const bucket = fresh.get(Number(m[2]));
    if (!bucket) continue;
    if (statSync(join(inboxDir, name)).mtimeMs < since) continue;
    const kind = m[1] === '2' ? 'stage2' : m[1] === 'c2' ? 'stagec2' : 'stagef2';
    bucket[kind].add(m[3] ?? '');
  }
  const perChapter: RunCallsReport['perChapter'] = {};
  let pass = true;
  for (const id of chapterIds) {
    const b = fresh.get(id)!;
    perChapter[id] = { stage2: b.stage2.size, stagec2: b.stagec2.size, stagef2: b.stagef2.size };
    if (mode === 'compact') {
      if (b.stagec2.size === 0 || b.stagef2.size > 0) pass = false;
    } else if (b.stage2.size === 0) pass = false;
    if (mode === 'shadow') {
      for (const suffix of b.stage2) {
        if (!b.stagec2.has(suffix) || !b.stagef2.has(suffix)) pass = false;
      }
    }
  }
  return { pass, perChapter };
}

/** The aggregate as the CLI prints it: the figures, one per line. `keyPath` is
    where `lost.key` was written and `diffKeyPath` where the differing units' key
    was; only the paths are printed. */
export function formatAggregateReport(
  a: ShadowAggregate,
  invalid: string[] = [],
  duplicates: string[] = [],
  lost: BlindedCases = blindLostSpeakers(a.lostSpeakers),
  keyPath?: string,
  diffKeyPath?: string,
): string {
  const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
  const lines = [
    `verdict: ${a.verdict}`,
    `calls attempted: ${a.callsAttempted} (minimum ${MIN_ATTEMPTED_CALLS})`,
    `compared chars: ${a.comparedChars} (minimum ${MIN_COMPARED_CHARS})`,
    `bar 1 reject rate: ${pct(a.rejectRate)} (max ${pct(MAX_REJECT_RATE)}) ${JSON.stringify(a.rejectsByReason)}`,
    `bar 2 disagreement: units ${pct(a.unitsDisagreement)} vs control ${pct(a.controlDisagreement)} + ${pct(BAR2_MARGIN)}`,
    `unlocated chars: units ${a.unlocatedChars.units}, control ${a.unlocatedChars.control}`,
    `emotion disagreement: units ${pct(a.emotionDisagreement.units)}, control ${pct(a.emotionDisagreement.control)}`,
    `bar 3 shift runs in accepted replies: ${a.shiftAccepted.length}`,
    `speech-only runs accepted: ${a.speechOnlyAccepted}`,
    `control SH-RUN rate: ${pct(a.controlShRunRate)}`,
    `bar 4 token ratio: ${a.tokenRatio === null ? 'null' : pct(a.tokenRatio)} (max ${pct(MAX_TOKEN_RATIO)})`,
    `mixed units: ${a.mixedUnits}, splits: ${a.splits}`,
    `unknown speakers: ${a.unknownSpeakers}`,
    `bar 5 lost speakers: ${a.lostSpeakers.length}`,
    `bar 5 calls not checked: ${a.lostSpeakerUnchecked.length}`,
  ];
  const lists: Array<[string, string[]]> = [
    ['unknown speakers by call', a.unknownSpeakerCalls.map((c) => `${c.key} (${c.count})`)],
    ['excluded from bar 2', a.excludedFromBar2],
    ['not checked by bar 5', a.lostSpeakerUnchecked],
    ['excluded from tokens', a.excludedFromTokens],
    ['calls without usage', a.callsWithoutUsage],
    ['reasoning tokens seen', a.reasoningTokensSeen],
    ['invalid records', invalid],
  ];
  if (duplicates.length > 0) {
    lines.push(`duplicate records dropped: ${duplicates.length}`);
    lists.push(['duplicate records', duplicates]);
  }
  for (const [label, list] of lists) if (list.length > 0) lines.push(`${label}: ${list.join(', ')}`);
  for (const s of a.shiftAccepted) lines.push(`shift: ${s.key} at unit ${s.atUnit} offset ${s.offset}`);
  lines.push(...lost.lines);
  if (keyPath && lost.key.length > 0) lines.push(`lost speaker key: ${keyPath}`);
  const picked = pickDifferingUnits(a.speechDiffs);
  lines.push(`differing speech units: ${a.speechDiffs.length}, to read: ${picked.lines.length}`);
  lines.push(...picked.lines);
  if (diffKeyPath && picked.key.length > 0) lines.push(`differing unit key: ${diffKeyPath}`);
  return `${lines.join('\n')}\n`;
}

/** The run-proof report the CLI prints. */
export function formatRunCallsReport(r: RunCallsReport): string {
  const lines = [`run proof: ${r.pass ? 'pass' : 'FAIL'}`];
  for (const [id, c] of Object.entries(r.perChapter)) {
    lines.push(`chapter ${id}: stage2 ${c.stage2}, stagec2 ${c.stagec2}, stagef2 ${c.stagef2}`);
  }
  return `${lines.join('\n')}\n`;
}
