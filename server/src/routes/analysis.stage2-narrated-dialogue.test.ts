/* #6494 — the stage-2 seam on a reply that gives all dialogue to the narrator. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { attributeChapterStage2, selectStage2FailureCode } from './analysis.js';

const SPOKEN = Array.from({ length: 10 }, () => '“We leave at dawn,” said Anna.').join('\n');
const NARRATION = Array.from({ length: 10 }, () => 'The “sitting” lasted two hours.').join('\n');

const CAST = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'ink' },
  { id: 'anna', name: 'Anna', role: 'lead', color: 'peach' },
] as unknown as Stage1Output['characters'];

type UnitsFn = NonNullable<Analyzer['runStage2ChapterUnits']>;

/** `who` for the lines that open with a quote mark; narrator for the rest. */
const unitsAs =
  (who: string): UnitsFn =>
  async (_m, _c, _p, call) => ({
    u: call
      .inputBody!.split('\n')
      .filter(Boolean)
      .map((line) => {
        const text = line.replace(/^\d+: /, '');
        return [
          Number(/^(\d+): /.exec(line)![1]),
          cutTags(text).match(WORD_TOKEN_RE)?.[0] ?? '',
          text.startsWith('“') ? who : 'narrator',
        ] as [number, string, string];
      }),
  });

const fullAs = (who: string): Analyzer['runStage2Chapter'] => async (_m, _c, _p, call) => ({
  sentences: call
    .inputBody!.split('\n')
    .filter(Boolean)
    .map(
      (text, i): SentenceOutput => ({ id: i + 1, chapterId: 1, characterId: who, confidence: 0.9, text }),
    ),
});

function double(units: string, full: string) {
  const fullCalls = vi.fn(fullAs(full));
  const unitCalls = vi.fn(unitsAs(units));
  const analyzer = {
    runStage2Chapter: fullCalls,
    runStage2ChapterUnits: unitCalls,
    runAttributionEscalation: () => Promise.resolve(null),
  } as unknown as Analyzer;
  return { analyzer, full: fullCalls, units: unitCalls };
}

const reasons: string[] = [];
const run = (analyzer: Analyzer, body: string, characters = CAST) =>
  attributeChapterStage2({
    analyzer,
    manuscriptId: 'm6494',
    title: 'T',
    stage1: { characters, chapters: [{ id: 1, title: 'One' }] },
    chapter: { id: 1, title: 'One', body },
    stageCall: { language: 'en' } as StageCall,
    analyzerEngine: 'local',
    outputShapeOverride: 'units',
    onUnitsFallback: (r) => reasons.push(r),
  });

beforeEach(() => {
  reasons.length = 0;
  vi.stubEnv('STAGE2_COVERAGE_RETRIES', '2');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('attributeChapterStage2 — all dialogue given to the narrator', () => {
  it('asks a short reply again in full text', async () => {
    const d = double('narrator', 'anna');
    const result = await run(d.analyzer, SPOKEN);
    expect(reasons).toEqual(['narrated-dialogue']);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).toHaveBeenCalledTimes(1);
    expect(result.coverage.ok).toBe(true);
  });

  it('makes no extra call for a good short reply', async () => {
    const d = double('anna', 'anna');
    await run(d.analyzer, SPOKEN);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).not.toHaveBeenCalled();
  });

  it('makes no extra call for narration with quoted words', async () => {
    const d = double('narrator', 'narrator');
    await run(d.analyzer, NARRATION);
    expect(d.full).not.toHaveBeenCalled();
  });

  it('ends and keeps the result when every reply is narrated, without asking short again', async () => {
    const d = double('narrator', 'narrator');
    const result = await run(d.analyzer, SPOKEN);
    expect(d.units).toHaveBeenCalledTimes(1);
    /* The fallback, then one retry that repeats it. */
    expect(d.full).toHaveBeenCalledTimes(2);
    expect(result.sentences.length).toBeGreaterThan(0);
    expect(result.coverage.ok).toBe(false);
    expect(selectStage2FailureCode(result.coverage)).toBe('attribution-collapse');
  });

  it('accepts an all-narrator reply when the cast is only the narrator', async () => {
    const d = double('narrator', 'narrator');
    const result = await run(d.analyzer, SPOKEN, CAST.slice(0, 1));
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).not.toHaveBeenCalled();
    expect(result.coverage.ok).toBe(true);
  });
});
