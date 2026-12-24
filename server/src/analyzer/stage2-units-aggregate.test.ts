import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShadowRecord } from './stage2-units.js';
import {
  aggregateShadowRecords,
  blindLostSpeakers,
  checkRunCalls,
  pickDifferingUnits,
  formatAggregateReport,
  readShadowRecords,
} from './stage2-units-aggregate.js';

/* Hand-built records: counts and tokens only, no book text. */
type Compared = NonNullable<ShadowRecord['unitsVsFullA']>;
type Report = ShadowRecord['calls']['units']['usage'][number];

const compared = (over: Partial<Compared> = {}): Compared => ({
  comparedChars: 2000,
  agreeingChars: 1980,
  emotionAgreeingChars: 1900,
  unlocatedChars: { a: 0, b: 0 },
  ...over,
});
const report = (outputTokens?: number, reasoningTokens?: number): Report => ({
  usage: outputTokens === undefined ? undefined : { outputTokens, reasoningTokens },
  kind: 'ollama',
  model: 'm',
});
const noRun = { shifted: false, longest: 0, offset: null, atUnit: null, runs: [] };
const timing = { startedAt: null, endedAt: null };

/* A clean accepted call: units 22 output tokens, fullA 100, fullB 100. */
function rec(over: Partial<ShadowRecord> = {}): ShadowRecord {
  return {
    unitCount: 30,
    verdict: 'accepted',
    detail: null,
    fullA: { ok: true, errorClass: null, sentenceCount: 31 },
    fullB: { ok: true, errorClass: null, sentenceCount: 31 },
    runnerRetry: false,
    unitsVsFullA: compared(),
    fullBVsFullA: compared(),
    evRun: noRun,
    echo: { own: 30, neighbour: 0, stray: 0 },
    shRun: noRun,
    shRunClasses: [],
    controlShRun: noRun,
    splits: 0,
    serverStampedEmotions: 0,
    mixedUnits: 0,
    calls: {
      units: { ...timing, usage: [report(22)] },
      fullA: { ...timing, usage: [report(100)] },
      fullB: { ...timing, usage: [report(100)] },
    },
    ...over,
  };
}
const many = (n: number, make: (i: number) => ShadowRecord = () => rec()): ShadowRecord[] =>
  Array.from({ length: n }, (_, i) => make(i));
/* A units call that was rejected, with fullA's tokens counted as the fallback. */
const rejected = (verdict: string): ShadowRecord =>
  rec({ verdict, unitsVsFullA: null, shRun: null, shRunClasses: null });

describe('aggregateShadowRecords: the baseline', () => {
  it('passes 100 clean calls over 200,000 compared characters', () => {
    const out = aggregateShadowRecords(many(100));
    expect(out).toMatchObject({
      verdict: 'pass',
      callsAttempted: 100,
      rejectRate: 0,
      comparedChars: 200_000,
      excludedFromBar2: [],
      shiftAccepted: [],
      excludedFromTokens: [],
    });
    expect(out.tokenRatio).toBeCloseTo(0.22, 10);
    expect(out.unitsDisagreement).toBeCloseTo(0.01, 10);
    expect(out.controlDisagreement).toBeCloseTo(0.01, 10);
    expect(out.emotionDisagreement.units).toBeCloseTo(0.05, 10);
  });
});

describe('bar 1: reject rate', () => {
  const unitsRejects = (n: number) => many(n, () => rejected('shifted'));
  const thrown = (cls: string) => rejected(cls);

  it('counts U-rule rejects (U5 included), InvalidOutput and Truncated over every gate-passing call', () => {
    const records = [
      rejected('length-mismatch'),
      rejected('shifted'),
      rejected('echo-mismatch'),
      thrown('AnalyzerInvalidOutputError'),
      thrown('AnalyzerTruncatedError'),
      ...many(95),
    ];
    const out = aggregateShadowRecords(records);
    expect(out.rejectRate).toBe(0.05);
    expect(out.rejectsByReason).toEqual({
      'length-mismatch': 1,
      shifted: 1,
      'echo-mismatch': 1,
      AnalyzerInvalidOutputError: 1,
      AnalyzerTruncatedError: 1,
    });
  });

  it('counts a unit-numbers reject beside the older length-mismatch records', () => {
    const records = [rejected('unit-numbers'), rejected('length-mismatch'), ...many(98)];
    const out = aggregateShadowRecords(records);
    expect(out.rejectRate).toBe(0.02);
    expect(out.rejectsByReason).toEqual({ 'unit-numbers': 1, 'length-mismatch': 1 });
  });

  it('counts an unknown-speaker reject', () => {
    const out = aggregateShadowRecords([rejected('unknown-speaker'), ...many(99)]);
    expect(out.rejectRate).toBe(0.01);
    expect(out.rejectsByReason).toEqual({ 'unknown-speaker': 1 });
  });

  it('totals unknownSpeakers and prints each call that has any', () => {
    const records = [
      rec({ unknownSpeakers: 2 }),
      rec({ unknownSpeakers: 0 }),
      rec(),
      { ...rejected('unknown-speaker'), unknownSpeakers: 5 },
    ];
    const out = aggregateShadowRecords(records, ['one', 'zero', 'old', 'over']);
    expect(out.unknownSpeakers).toBe(7);
    expect(out.unknownSpeakerCalls).toEqual([
      { key: 'one', count: 2 },
      { key: 'over', count: 5 },
    ]);
    const report = formatAggregateReport(out).split('\n');
    expect(report).toContain('unknown speakers: 7');
    expect(report).toContain('unknown speakers by call: one (2), over (5)');
  });

  it('prints a zero total and no list when no call has an unknown speaker', () => {
    const report = formatAggregateReport(aggregateShadowRecords([rec()]));
    expect(report).toContain('unknown speakers: 0');
    expect(report).not.toContain('unknown speakers by call');
  });

  it('fails above 5% only because the thrown classes count', () => {
    /* 3 U-rule rejects + 3 thrown = 6%; counting only U-rule rejects would read 3% and pass. */
    const records = [
      ...unitsRejects(3),
      thrown('AnalyzerInvalidOutputError'),
      thrown('AnalyzerInvalidOutputError'),
      thrown('AnalyzerTruncatedError'),
      ...many(100),
    ];
    const out = aggregateShadowRecords(records);
    expect(out.rejectRate).toBeCloseTo(6 / 106, 10);
    expect(out.verdict).toBe('fail');
  });

  it('does not count an unrelated thrown class as a reject, but still as an attempt', () => {
    const out = aggregateShadowRecords([rejected('ECONNRESET'), ...many(99)]);
    expect(out.rejectRate).toBe(0);
    expect(out.callsAttempted).toBe(100);
  });
});

describe('bar 2: speaker disagreement against the same-run control', () => {
  const withDisagreement = (units: number, control: number): ShadowRecord[] =>
    many(100, () =>
      rec({
        unitsVsFullA: compared({ agreeingChars: 2000 - units }),
        fullBVsFullA: compared({ agreeingChars: 2000 - control }),
      }),
    );

  it('passes at the control plus 0.5 points and fails past it', () => {
    /* control 2% (40 of 2000), units 2.5% (50 of 2000): exactly at the margin. */
    expect(aggregateShadowRecords(withDisagreement(50, 40)).verdict).toBe('pass');
    expect(aggregateShadowRecords(withDisagreement(51, 40)).verdict).toBe('fail');
  });

  it('measures against the control, not against zero', () => {
    /* 2.3% against a 2% control passes; against 0 it would be 1.8 points over and fail. */
    const out = aggregateShadowRecords(withDisagreement(46, 40));
    expect(out.controlDisagreement).toBeCloseTo(0.02, 10);
    expect(out.unitsDisagreement).toBeCloseTo(0.023, 10);
    expect(out.verdict).toBe('pass');
  });

  it('leaves a record whose fullB threw out of both pools and lists it', () => {
    const bad = rec({
      fullB: { ok: false, errorClass: 'AnalyzerTruncatedError', sentenceCount: null },
      fullBVsFullA: null,
      unitsVsFullA: compared({ agreeingChars: 0 }),
    });
    const out = aggregateShadowRecords([bad, ...many(100)], ['bad.shadow.json']);
    expect(out.excludedFromBar2).toEqual(['bad.shadow.json']);
    expect(out.comparedChars).toBe(200_000);
    expect(out.unitsDisagreement).toBeCloseTo(0.01, 10);
    /* Bar 2 does without it, but bar 5 could not check the call. */
    expect(out.verdict).toBe('insufficient');
  });

  it('leaves out a record more than 10% unlocated on either side of either comparison', () => {
    const cases: Array<Partial<ShadowRecord>> = [
      { unitsVsFullA: compared({ unlocatedChars: { a: 300, b: 0 } }) },
      { unitsVsFullA: compared({ unlocatedChars: { a: 0, b: 300 } }) },
      { fullBVsFullA: compared({ unlocatedChars: { a: 300, b: 0 } }) },
      { fullBVsFullA: compared({ unlocatedChars: { a: 0, b: 300 } }) },
    ];
    for (const over of cases) {
      const out = aggregateShadowRecords([rec(over), ...many(100)]);
      expect(out.excludedFromBar2).toEqual(['#0']);
      expect(out.comparedChars).toBe(200_000);
    }
    /* 200 of 2200 is under the line: kept. */
    const kept = aggregateShadowRecords([
      rec({ unitsVsFullA: compared({ unlocatedChars: { a: 200, b: 0 } }) }),
    ]);
    expect(kept.excludedFromBar2).toEqual([]);
    expect(kept.unlocatedChars.units).toBe(200);
  });
});

describe('bar 3: shift runs in accepted replies', () => {
  const runs = [
    { offset: 1 as const, units: [4, 5, 6] },
    { offset: -1 as const, units: [10, 11, 12, 13] },
    { offset: 1 as const, units: [20, 21, 22] },
  ];
  const shiftRun = { shifted: true, longest: 4, offset: -1 as const, atUnit: 11, runs };

  it('lists every shift run, including one that is not the longest', () => {
    const shifted = rec({ shRun: shiftRun, shRunClasses: ['shift', 'speech-only', 'shift'] });
    const out = aggregateShadowRecords([shifted, ...many(99)], ['a.shadow.json']);
    expect(out.shiftAccepted).toEqual([
      { key: 'a.shadow.json', atUnit: 5, offset: 1 },
      { key: 'a.shadow.json', atUnit: 21, offset: 1 },
    ]);
    expect(out.speechOnlyAccepted).toBe(1);
    expect(out.verdict).toBe('fail');
  });

  it('counts speech-only runs and does not fail on them', () => {
    const speechOnly = rec({ shRun: shiftRun, shRunClasses: ['speech-only', 'speech-only', 'speech-only'] });
    const out = aggregateShadowRecords([speechOnly, ...many(99)]);
    expect(out.speechOnlyAccepted).toBe(3);
    expect(out.shiftAccepted).toEqual([]);
    expect(out.verdict).toBe('pass');
  });

  it('reports the control false-flag rate from controlShRun', () => {
    const flagged = rec({ controlShRun: { ...shiftRun, runs: [] } });
    const out = aggregateShadowRecords([flagged, flagged, ...many(2), rec({ controlShRun: null })]);
    expect(out.controlShRunRate).toBe(0.5);
  });

  it('sums mixed units and splits', () => {
    const out = aggregateShadowRecords([rec({ mixedUnits: 2, splits: 1 }), rec({ mixedUnits: 3, splits: 4 })]);
    expect(out).toMatchObject({ mixedUnits: 5, splits: 5 });
  });
});

describe('bar 4: output-token ratio', () => {
  it("never reads fullB's tokens", () => {
    const heavyB = many(100, () =>
      rec({
        calls: {
          units: { ...timing, usage: [report(22)] },
          fullA: { ...timing, usage: [report(100)] },
          fullB: { ...timing, usage: [report(100_000)] },
        },
      }),
    );
    expect(aggregateShadowRecords(heavyB).tokenRatio).toBeCloseTo(0.22, 10);
  });

  it('adds fullA for a non-accepted call, and both transport calls of a retried attempt', () => {
    const retried = rec({
      runnerRetry: true,
      calls: {
        units: { ...timing, usage: [report(30), report(30)] },
        fullA: { ...timing, usage: [report(100)] },
        fullB: { ...timing, usage: [report(100)] },
      },
    });
    const fallback = rejected('echo-mismatch'); // units 22 + fullA 100 over fullA 100
    const out = aggregateShadowRecords([retried, fallback]);
    expect(out.tokenRatio).toBeCloseTo((60 + 22 + 100) / 200, 10);
  });

  it('fails the bar above 40%', () => {
    const records = many(100, () =>
      rec({
        calls: {
          units: { ...timing, usage: [report(41)] },
          fullA: { ...timing, usage: [report(100)] },
          fullB: { ...timing, usage: [report(100)] },
        },
      }),
    );
    expect(aggregateShadowRecords(records)).toMatchObject({ verdict: 'fail' });
  });

  const threw = rec({
    verdict: 'AnalyzerInvalidOutputError',
    unitsVsFullA: null,
    calls: {
      units: { ...timing, usage: [] },
      fullA: { ...timing, usage: [report(100)] },
      fullB: { ...timing, usage: [] },
    },
  });

  it('leaves a call that threw before a transport result out of the pool and lists it', () => {
    const out = aggregateShadowRecords([threw, ...many(100)], ['t.shadow.json']);
    expect(out.excludedFromTokens).toEqual(['t.shadow.json']);
    expect(out.tokenRatio).toBeCloseTo(0.22, 10);
    expect(out.verdict).toBe('pass');
  });

  it('gives insufficient when more than 5% of attempted calls are so excluded', () => {
    expect(aggregateShadowRecords([...many(5, () => threw), ...many(100)]).verdict).toBe('pass');
    expect(aggregateShadowRecords([...many(6, () => threw), ...many(100)]).verdict).toBe('insufficient');
  });

  it('does not exclude a truncation that returned a transport result first', () => {
    const truncated = rec({
      verdict: 'AnalyzerTruncatedError',
      unitsVsFullA: null,
      calls: {
        units: { ...timing, usage: [report(500)] },
        fullA: { ...timing, usage: [report(100)] },
        fullB: { ...timing, usage: [] },
      },
    });
    const out = aggregateShadowRecords([truncated]);
    expect(out.excludedFromTokens).toEqual([]);
    expect(out.tokenRatio).toBeCloseTo(6, 10);
  });

  it('is null, listed, and insufficient (never pass) when a returned result lacks outputTokens', () => {
    const noUsage = rec({
      calls: {
        units: { ...timing, usage: [report(undefined)] },
        fullA: { ...timing, usage: [report(100)] },
        fullB: { ...timing, usage: [] },
      },
    });
    const out = aggregateShadowRecords([noUsage, ...many(99)], ['n.shadow.json']);
    expect(out.tokenRatio).toBeNull();
    expect(out.callsWithoutUsage).toEqual(['n.shadow.json']);
    expect(out.verdict).toBe('insufficient');
  });

  it('lists a report with reasoningTokens above 0', () => {
    const reasoning = rec({
      calls: {
        units: { ...timing, usage: [report(22)] },
        fullA: { ...timing, usage: [report(100, 40)] },
        fullB: { ...timing, usage: [] },
      },
    });
    const out = aggregateShadowRecords([reasoning, rec({ calls: { ...rec().calls, units: { ...timing, usage: [report(22, 0)] } } })]);
    expect(out.reasoningTokensSeen).toEqual(['#0']);
  });
});

describe('minimum sample', () => {
  it('gives insufficient at 99 attempted calls whatever the bars say, and can pass at 100', () => {
    expect(aggregateShadowRecords(many(99, () => rec({ unitsVsFullA: compared({ comparedChars: 2100 }) }))).verdict).toBe(
      'insufficient',
    );
    expect(aggregateShadowRecords(many(100)).verdict).toBe('pass');
  });

  it('gives insufficient at 199,999 compared characters, and can pass at 200,000', () => {
    const short = many(100);
    short[0] = rec({ unitsVsFullA: compared({ comparedChars: 1999 }) });
    const out = aggregateShadowRecords(short);
    expect(out.comparedChars).toBe(199_999);
    expect(out.verdict).toBe('insufficient');
    expect(aggregateShadowRecords(many(100)).comparedChars).toBe(200_000);
  });

  it('stays insufficient even when a bar would fail', () => {
    expect(aggregateShadowRecords(many(10, () => rejected('shifted'))).verdict).toBe('insufficient');
  });
});

describe('readShadowRecords', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('reads every *.shadow.json and lists a malformed record in invalid', () => {
    dir = mkdtempSync(join(tmpdir(), 'shadow-'));
    writeFileSync(join(dir, 'm-stagec2-ch1.shadow.json'), JSON.stringify(rec()));
    writeFileSync(join(dir, 'm-stagec2-ch2.shadow.json'), JSON.stringify({ unitCount: 3 }));
    writeFileSync(join(dir, 'm-stagec2-ch3.shadow.json'), '{ not json');
    writeFileSync(join(dir, 'm-stage2-ch1.json'), JSON.stringify(rec()));
    const out = readShadowRecords(dir);
    expect(out.records).toHaveLength(1);
    expect(out.files).toEqual(['m-stagec2-ch1.shadow.json']);
    expect(out.invalid).toEqual(['m-stagec2-ch2.shadow.json', 'm-stagec2-ch3.shadow.json']);
  });
});

/* A record whose three call start times are unique to `n`, as a real one's are. */
const timed = (n: number): ShadowRecord => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 12, 10, 0, n * 10 + s)).toISOString();
  const r = rec();
  r.calls.units.startedAt = at(0);
  r.calls.fullA.startedAt = at(1);
  r.calls.fullB.startedAt = at(2);
  return r;
};

describe('a record saved before unknownSpeakers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-old-'));
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('still parses, and one with the field keeps it', () => {
    writeFileSync(join(dir, 'a.shadow.json'), JSON.stringify(rec()));
    writeFileSync(join(dir, 'b.shadow.json'), JSON.stringify(rec({ unknownSpeakers: 3 })));
    const out = readShadowRecords(dir);
    expect(out.invalid).toEqual([]);
    expect(out.records.map((r) => r.unknownSpeakers)).toEqual([undefined, 3]);
  });
});

describe('readShadowRecords pooling', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('pools several directories, keeping a same-named record from each run', () => {
    const runs = ['one', 'two'].map((_, i) => {
      const d = mkdtempSync(join(tmpdir(), 'shadow-run-'));
      dirs.push(d);
      writeFileSync(join(d, 'm-stagec2-ch1.shadow.json'), JSON.stringify(timed(i)));
      return d;
    });
    const out = readShadowRecords(runs);
    expect(out.records).toHaveLength(2);
    expect(new Set(out.files).size).toBe(2);
    expect(out.files.every((f) => f.endsWith('m-stagec2-ch1.shadow.json'))).toBe(true);
    expect(out.duplicates).toEqual([]);
  });

  it('labels an unparseable file with its directory when several are pooled', () => {
    const d1 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    const d2 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    dirs.push(d1, d2);
    writeFileSync(join(d1, 'm-stagec2-ch1.shadow.json'), '{ not json');
    writeFileSync(join(d2, 'm-stagec2-ch2.shadow.json'), JSON.stringify({ unitCount: 3 }));
    expect(readShadowRecords([d1, d2]).invalid).toEqual([
      join(d1, 'm-stagec2-ch1.shadow.json'),
      join(d2, 'm-stagec2-ch2.shadow.json'),
    ]);
  });

  it('drops a record copied into a second directory, and the same directory passed twice', () => {
    const d1 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    const d2 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    dirs.push(d1, d2);
    writeFileSync(join(d1, 'a.shadow.json'), JSON.stringify(timed(1)));
    writeFileSync(join(d2, 'a.shadow.json'), JSON.stringify(timed(1)));
    writeFileSync(join(d2, 'b.shadow.json'), JSON.stringify(timed(2)));
    const copied = readShadowRecords([d1, d2]);
    expect(copied.records).toHaveLength(2);
    expect(copied.duplicates).toEqual([join(d2, 'a.shadow.json')]);
    const twice = readShadowRecords([d1, d1]);
    expect(twice.records).toHaveLength(1);
    expect(twice.duplicates).toEqual([join(d1, 'a.shadow.json')]);
  });

  it('drops a copy whose bytes differ but whose call start times match', () => {
    const d1 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    const d2 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    dirs.push(d1, d2);
    writeFileSync(join(d1, 'a.shadow.json'), JSON.stringify(timed(1)));
    writeFileSync(join(d2, 'a.shadow.json'), JSON.stringify(timed(1), null, 2));
    expect(readShadowRecords([d1, d2]).records).toHaveLength(1);
  });

  it('keeps two records that share a units start time but differ in the fullA/fullB ones', () => {
    /* Phase 1's pool starts its workers in one synchronous loop, so two chapters' units
       calls can stamp the same millisecond; only the later calls tell them apart. */
    const d1 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    dirs.push(d1);
    const a = timed(1);
    const b = timed(2);
    b.calls.units.startedAt = a.calls.units.startedAt;
    writeFileSync(join(d1, 'a.shadow.json'), JSON.stringify(a));
    writeFileSync(join(d1, 'b.shadow.json'), JSON.stringify(b));
    const out = readShadowRecords([d1]);
    expect(out.records).toHaveLength(2);
    expect(out.duplicates).toEqual([]);
  });

  it('drops a copied record whose fullA threw, so its stamps are null (the byte fallback)', () => {
    const d1 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    const d2 = mkdtempSync(join(tmpdir(), 'shadow-run-'));
    dirs.push(d1, d2);
    const threw = rec({ fullA: { ok: false, errorClass: 'timeout', sentenceCount: null } });
    threw.calls.fullB.startedAt = null;
    writeFileSync(join(d1, 'a.shadow.json'), JSON.stringify(threw));
    writeFileSync(join(d2, 'a.shadow.json'), JSON.stringify(threw));
    const out = readShadowRecords([d1, d2]);
    expect(out.records).toHaveLength(1);
    expect(out.duplicates).toEqual([join(d2, 'a.shadow.json')]);
  });
});

describe('checkRunCalls', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const runStart = new Date('2026-12-12T10:00:00Z');
  const touch = (name: string, fresh: boolean) => {
    const p = join(dir, name);
    writeFileSync(p, 'x');
    const t = new Date(runStart.getTime() + (fresh ? 60_000 : -60_000));
    utimesSync(p, t, t);
  };

  it('fails a chapter whose only stage-2 file is older than runStart', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    touch('m-stage2-ch3.md', false);
    const out = checkRunCalls(dir, runStart, [3], 'full');
    expect(out.pass).toBe(false);
    expect(out.perChapter[3]).toEqual({ stage2: 0, stagec2: 0, stagef2: 0 });
  });

  it('passes full mode on one fresh stage-2 file, and fails a chapter with none', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    touch('m-stage2-ch3.md', true);
    expect(checkRunCalls(dir, runStart, [3], 'full').pass).toBe(true);
    expect(checkRunCalls(dir, runStart, [3, 4], 'full').pass).toBe(false);
  });

  it('in shadow fails a fresh stage2 file with no fresh stagef2 file', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    touch('m-stage2-ch3.md', true);
    touch('m-stagec2-ch3.md', true);
    touch('m-stagef2-ch3.md', false);
    expect(checkRunCalls(dir, runStart, [3], 'shadow').pass).toBe(false);
  });

  it('in shadow passes one fresh stage2, stagec2 and stagef2 per chapter, chunked or not', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    for (const ch of [3, 4]) {
      touch(`m-stage2-ch${ch}.md`, true);
      touch(`m-stagec2-ch${ch}.md`, true);
      touch(`m-stagef2-ch${ch}.md`, true);
    }
    touch('m-stage2-ch5-c1.md', true);
    touch('m-stagec2-ch5-c1.md', true);
    touch('m-stagef2-ch5-c1.md', true);
    const out = checkRunCalls(dir, runStart, [3, 4, 5], 'shadow');
    expect(out.pass).toBe(true);
    expect(out.perChapter[5]).toEqual({ stage2: 1, stagec2: 1, stagef2: 1 });
  });

  it('passes compact mode on a fresh stagec2 file, with or without a fallback stage2 file', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    touch('m-stagec2-ch3.md', true);
    touch('m-stagec2-ch4-c1.md', true);
    touch('m-stage2-ch4-c1.md', true);
    expect(checkRunCalls(dir, runStart, [3, 4], 'compact').pass).toBe(true);
  });

  it('fails compact mode on a chapter with no fresh stagec2 file: it ran in full text', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    touch('m-stage2-ch3.md', true);
    touch('m-stagec2-ch3.md', false);
    expect(checkRunCalls(dir, runStart, [3], 'compact').pass).toBe(false);
  });

  it('fails compact mode on a fresh stagef2 file: the run was in shadow', () => {
    dir = mkdtempSync(join(tmpdir(), 'inbox-'));
    for (const kind of ['2', 'c2', 'f2']) touch(`m-stage${kind}-ch3.md`, true);
    expect(checkRunCalls(dir, runStart, [3], 'compact').pass).toBe(false);
  });
});

describe('bar 5: lost speakers', () => {
  const lostCase = {
    id: 'wren',
    units: [4, 5, 9],
    given: { oduvan: 2, marcus: 1 },
    givenUnits: { oduvan: [4, 9], marcus: [5] },
  };
  const withCase = () => rec({ lostSpeakers: [lostCase] });

  it('turns a pass with one case into needs-reading', () => {
    const out = aggregateShadowRecords([withCase(), ...many(99)], ['a.shadow.json']);
    expect(out.verdict).toBe('needs-reading');
    expect(out.lostSpeakers).toEqual([{ key: 'a.shadow.json', ...lostCase }]);
  });

  it('still passes records with no case, null, or saved before lostSpeakers', () => {
    const out = aggregateShadowRecords([
      rec({ lostSpeakers: [] }),
      rec({ lostSpeakers: null }),
      ...many(98),
    ]);
    expect(out.verdict).toBe('pass');
    expect(out.lostSpeakers).toEqual([]);
  });

  it('leaves fail and insufficient as they are, and prints their cases', () => {
    const failed = aggregateShadowRecords([
      withCase(),
      ...many(10, () => rejected('shifted')),
      ...many(100),
    ]);
    const few = aggregateShadowRecords([withCase()]);
    expect([failed.verdict, few.verdict]).toEqual(['fail', 'insufficient']);
    for (const out of [failed, few]) {
      expect(formatAggregateReport(out)).toContain('lost speaker case 1:');
    }
  });

  it('makes no case of the units the units reply leaves with the right speaker', () => {
    const kept = {
      key: 'k',
      id: 'wren',
      units: [1, 2, 3],
      given: { wren: 1, q: 2 },
      givenUnits: { wren: [1], q: [2, 3] },
    };
    expect(blindLostSpeakers([kept], () => 0).lines).toEqual([
      'lost speaker case 1: k units 2, 3: answer 1 = q; answer 2 = wren',
    ]);
  });

  it('prints each case unlabelled, in an order only the key records', () => {
    const out = aggregateShadowRecords([withCase()], ['a.shadow.json']);
    const unitsFirst = blindLostSpeakers(out.lostSpeakers, () => 0);
    const fullFirst = blindLostSpeakers(out.lostSpeakers, () => 0.9);
    /* One speaker per answer: a list on one side would show which is the units reply. */
    const one = 'lost speaker case 1: a.shadow.json units 4, 9:';
    const two = 'lost speaker case 2: a.shadow.json units 5:';
    expect(unitsFirst.lines).toEqual([
      `${one} answer 1 = oduvan; answer 2 = wren`,
      `${two} answer 1 = marcus; answer 2 = wren`,
    ]);
    expect(fullFirst.lines).toEqual([
      `${one} answer 1 = wren; answer 2 = oduvan`,
      `${two} answer 1 = wren; answer 2 = marcus`,
    ]);
    const entries = [
      { case: 1, call: 'a.shadow.json', id: 'wren', units: [4, 9] },
      { case: 2, call: 'a.shadow.json', id: 'wren', units: [5] },
    ];
    expect(unitsFirst.key).toEqual(entries.map((e) => ({ ...e, answer1: 'units', answer2: 'full' })));
    expect(fullFirst.key).toEqual(entries.map((e) => ({ ...e, answer1: 'full', answer2: 'units' })));

    const report = formatAggregateReport(out, [], [], fullFirst, 'dir/lost-speakers-key.json');
    expect(report.split('\n')).toContain(fullFirst.lines[0]);
    expect(report.split('\n')).toContain('bar 5 lost speakers: 1');
    expect(report.split('\n')).toContain('lost speaker key: dir/lost-speakers-key.json');
    expect(report).not.toContain('answer1');
  });

  it.each(['fullA', 'fullB'] as const)(
    'gives insufficient, and counts the call, when %s failed on an accepted reply',
    (side) => {
      const unchecked = rec({
        [side]: { ok: false, errorClass: 'AnalyzerTruncatedError', sentenceCount: null },
        unitsVsFullA: null,
        fullBVsFullA: null,
        lostSpeakers: null,
      });
      const out = aggregateShadowRecords([unchecked, ...many(100)], ['u.shadow.json']);
      expect(out.verdict).toBe('insufficient');
      expect(out.lostSpeakerUnchecked).toEqual(['u.shadow.json']);
      const report = formatAggregateReport(out).split('\n');
      expect(report).toContain('bar 5 calls not checked: 1');
      expect(report).toContain('not checked by bar 5: u.shadow.json');
    },
  );

  it('keeps fail over an unchecked call, and does not count a rejected reply as unchecked', () => {
    const failedB = { ok: false, errorClass: 'Error', sentenceCount: null };
    const out = aggregateShadowRecords([
      rec({ fullB: failedB }),
      { ...rejected('shifted'), fullB: failedB },
      ...many(10, () => rejected('shifted')),
      ...many(100),
    ]);
    expect(out.verdict).toBe('fail');
    expect(out.lostSpeakerUnchecked).toEqual(['#0']);
  });

  it('gives insufficient, not needs-reading, when a case sits beside an unchecked call', () => {
    const out = aggregateShadowRecords([
      withCase(),
      rec({ fullB: { ok: false, errorClass: 'Error', sentenceCount: null } }),
      ...many(100),
    ]);
    expect(out.verdict).toBe('insufficient');
    expect(formatAggregateReport(out)).toContain('lost speaker case 1:');
  });
});

describe('differing speech units to read', () => {
  const diffs = Array.from({ length: 80 }, (_, i) => ({
    key: 'a.shadow.json',
    unit: i + 1,
    units: 'oduvan',
    full: 'wren',
  }));

  it('picks 50, the same ones in the same order on every run', () => {
    const picked = pickDifferingUnits(diffs);
    expect(picked.lines).toHaveLength(50);
    expect(pickDifferingUnits([...diffs].reverse())).toEqual(picked);
    /* A seeded pick, not the first 50. */
    expect(picked.key.map((k) => k.unit)).not.toEqual(diffs.slice(0, 50).map((d) => d.unit));
  });

  it('takes them all when there are fewer than 50', () => {
    expect(pickDifferingUnits(diffs.slice(0, 3)).lines).toHaveLength(3);
  });

  it('prints them unlabelled, with both orders, and says which was which only in the key', () => {
    const picked = pickDifferingUnits(diffs);
    picked.lines.forEach((l, i) => {
      const { unit, answer1, answer2 } = picked.key[i];
      const speaker = { units: 'oduvan', full: 'wren' };
      expect(l).toBe(
        `differing unit ${i + 1}: a.shadow.json unit ${unit}: ` +
          `answer 1 = ${speaker[answer1]}; answer 2 = ${speaker[answer2]}`,
      );
    });
    expect(new Set(picked.key.map((k) => k.answer1))).toEqual(new Set(['units', 'full']));
  });

  it('pools them from the records into the report', () => {
    const out = aggregateShadowRecords(
      [rec({ speechDiffs: [{ unit: 7, units: 'oduvan', full: 'wren' }] }), rec(), rec({ speechDiffs: null })],
      ['a.shadow.json'],
    );
    const report = formatAggregateReport(out, [], [], undefined, undefined, 'dir/d.json').split('\n');
    expect(report).toContain('differing speech units: 1, to read: 1');
    expect(report).toContain(pickDifferingUnits(out.speechDiffs).lines[0]);
    expect(report).toContain('differing unit key: dir/d.json');
  });
});
