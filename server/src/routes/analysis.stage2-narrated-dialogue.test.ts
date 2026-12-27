/* #6494 — the stage-2 seam on a reply that gives all dialogue to the narrator. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { hasWrappedLines } from '../analyzer/wrapped-lines.js';
import { wrapLines } from '../test-utils/wrap-lines.js';
import { attributeChapterStage2, selectStage2FailureCode } from './analysis.js';

const SPOKEN = Array.from({ length: 10 }, () => '“We leave at dawn,” said Anna.').join('\n');
const NARRATION = Array.from({ length: 10 }, () => 'The “sitting” lasted two hours.').join('\n');

/* Ten spoken paragraphs of a few lines each, every quotation running over a line end. No
   two alike, so that the joiner takes none of their lines for a page header. */
const INTACT = ['quarry', 'harbour', 'mill', 'chapel', 'orchard', 'ferry', 'tannery', 'market', 'bridge', 'granary']
  .map(
    (place) =>
      `“We leave for the ${place} at dawn, and nobody is to tell the warden before every cart has been loaded and roped down,” said Anna by the ${place} gate.`,
  )
  .join('\n\n');
const WRAPPED = wrapLines(INTACT);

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

  it.each([
    ['asks a short reply of a chapter with wrapped lines again in full text', 'narrator', 1],
    ['makes no extra call for a good short reply of a chapter with wrapped lines', 'anna', 0],
  ])('%s', async (_name, who, fullCalls) => {
    expect(hasWrappedLines(WRAPPED)).toBe(true);
    const d = double(who, 'anna');
    const result = await run(d.analyzer, WRAPPED);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).toHaveBeenCalledTimes(fullCalls);
    expect(reasons).toEqual(fullCalls ? ['narrated-dialogue'] : []);
    /* Both formats, and the check, read the joined text. */
    for (const [, , , call] of [...d.units.mock.calls, ...d.full.mock.calls]) {
      expect(hasWrappedLines(call.inputBody!.replace(/^\d+: /gm, ''))).toBe(false);
    }
    expect(result.coverage.ok).toBe(true);
  });

  it('counts speech over a line end when a chapter with wrapped lines runs full text', async () => {
    const d = double('narrator', 'narrator');
    const result = await attributeChapterStage2({
      analyzer: d.analyzer,
      manuscriptId: 'm6494',
      title: 'T',
      stage1: { characters: CAST, chapters: [{ id: 1, title: 'One' }] },
      chapter: { id: 1, title: 'One', body: WRAPPED },
      stageCall: { language: 'en' } as StageCall,
      analyzerEngine: 'local',
      outputShapeOverride: 'full',
    });
    expect(d.units).not.toHaveBeenCalled();
    expect(result.coverage.narratedQuotes).toMatchObject({ spans: 10, narrated: 10 });
    expect(result.coverage.ok).toBe(false);
  });

  it('accepts an all-narrator reply when the cast is only the narrator', async () => {
    const d = double('narrator', 'narrator');
    const result = await run(d.analyzer, SPOKEN, CAST.slice(0, 1));
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).not.toHaveBeenCalled();
    expect(result.coverage.ok).toBe(true);
  });
});

/* #6490 — a person the roster lacks goes to the narrator, but the model did not narrate
   their lines. */
describe('attributeChapterStage2 — dialogue of a person the cast lacks', () => {
  const LINES = Array.from({ length: 20 }, (_, i) => `“Go to gate ${i},” said a voice.`).join('\n');
  const by = (who: (i: number) => string): UnitsFn => async (_m, _c, _p, call) => ({
    u: call
      .inputBody!.split('\n')
      .filter(Boolean)
      .map((line, i) => {
        const text = line.replace(/^\d+: /, '');
        const spoken = text.startsWith('“');
        const at = Number(/gate (\d+)/.exec(text)?.[1] ?? -1);
        return [i + 1, cutTags(text).match(WORD_TOKEN_RE)![0], spoken ? who(at) : 'narrator'] as [
          number,
          string,
          string,
        ];
      }),
  });
  const read = async (who: (i: number) => string) => {
    const d = double('narrator', 'anna');
    d.units.mockImplementation(by(who));
    const result = await run(d.analyzer, LINES);
    return { ...d, result };
  };

  it('counts their lines as spoken for, so a reply under the limit makes no long call', async () => {
    /* One line for `anna`, two for a stranger, seventeen narrated: 85% narrated. */
    const d = await read((i) => (i === 0 ? 'anna' : i < 3 ? 'marlow' : 'narrator'));
    expect(reasons).toEqual([]);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).not.toHaveBeenCalled();
  });

  it('still asks again when the reply itself narrates nearly every line', async () => {
    const d = await read((i) => (i === 0 ? 'marlow' : 'narrator'));
    expect(reasons).toEqual(['narrated-dialogue']);
    expect(d.full).toHaveBeenCalled();
  });
});
