/* #6494 — the stage-2 seam on a reply that gives all dialogue to the narrator. */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { hasWrappedLines } from '../analyzer/wrapped-lines.js';
import { wrapLines } from '../test-utils/wrap-lines.js';
import { AnalysisAbortedError } from '../analyzer/errors.js';
import { readUnitsLineByLine } from '../analyzer/runner/units-lines.js';
import { attributeChapterStage2 } from './analysis.js';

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
let log: MockInstance<typeof console.log>;
const narratedLines = () =>
  log.mock.calls.map((a) => String(a[0])).filter((l) => l.includes('[analysis:narrated-dialogue]'));
const run = (
  analyzer: Analyzer,
  body: string,
  characters = CAST,
  shape: 'units' | 'full' = 'units',
) =>
  attributeChapterStage2({
    analyzer,
    manuscriptId: 'm6494',
    title: 'T',
    stage1: { characters, chapters: [{ id: 1, title: 'One' }] },
    chapter: { id: 1, title: 'One', body },
    stageCall: { language: 'en' } as StageCall,
    analyzerEngine: 'local',
    outputShapeOverride: shape,
    onUnitsFallback: (r) => reasons.push(r),
  });

beforeEach(() => {
  reasons.length = 0;
  vi.stubEnv('STAGE2_COVERAGE_RETRIES', '2');
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const speakers = (r: Awaited<ReturnType<typeof run>>) => [
  ...new Set(r.sentences.map((x) => x.characterId)),
];

describe('attributeChapterStage2 — all dialogue given to the narrator', () => {
  it('asks once more in full text and keeps the reply that uses the cast', async () => {
    const d = double('narrator', 'anna');
    const result = await run(d.analyzer, SPOKEN);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).toHaveBeenCalledTimes(1);
    expect(speakers(result)).toEqual(['anna']);
    expect(result.coverage.ok).toBe(true);
    expect(reasons).toEqual([]);
    expect(narratedLines()).toEqual([
      '[analysis:narrated-dialogue] ch=1 10/10 spoken lines on the narrator; asked once more in full text, kept the second reply (more-cast-lines, 0 sentences outside the cast moved to the narrator)',
    ]);
  });

  it('keeps the short reply when both are narrated, and flags nothing', async () => {
    const d = double('narrator', 'narrator');
    const result = await run(d.analyzer, SPOKEN);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).toHaveBeenCalledTimes(1);
    /* The short reply's sentences are its units, not the double's long lines. */
    expect(result.sentences.length).toBeGreaterThan(10);
    expect(result.coverage).toMatchObject({ ok: true, issues: [] });
    expect(narratedLines()).toEqual([expect.stringContaining('kept the first reply (no-more-cast-lines, 0 sentences')]);
  });

  it('keeps the short reply when the long one names only people outside the cast', async () => {
    const d = double('narrator', 'stranger');
    const result = await run(d.analyzer, SPOKEN);
    expect(speakers(result)).not.toContain('stranger');
    expect(result.sentences.length).toBeGreaterThan(10);
  });

  it('keeps a long reply with no one outside the cast left in it', async () => {
    const d = double('narrator', 'anna');
    d.full.mockImplementation(async (...args) => {
      const reply = await fullAs('anna')(...args);
      reply.sentences[0].characterId = 'stranger';
      return reply;
    });
    const result = await run(d.analyzer, SPOKEN);
    expect(speakers(result).sort()).toEqual(['anna', 'narrator']);
    expect(narratedLines()).toEqual([expect.stringContaining('1 sentences outside the cast')]);
  });

  it('keeps an honorific id that the run would repair later', async () => {
    const d = double('narrator', 'narrator');
    d.full
      .mockImplementationOnce(fullAs('narrator'))
      .mockImplementation(fullAs('奥杜万师傅'));
    const result = await attributeChapterStage2({
      analyzer: d.analyzer,
      manuscriptId: 'm6494',
      title: 'T',
      stage1: {
        characters: [CAST[0], { ...CAST[1], id: '奥杜万', name: '奥杜万' }],
        chapters: [{ id: 1, title: 'One' }],
      },
      chapter: {
        id: 1,
        title: 'One',
        body: Array.from({ length: 10 }, () => '奥杜万说：“我们明天一早就出发。”').join('\n'),
      },
      stageCall: { language: 'zh' } as StageCall,
      analyzerEngine: 'local',
      outputShapeOverride: 'full',
    });
    expect(d.full).toHaveBeenCalledTimes(2);
    expect(speakers(result)).toContain('奥杜万师傅');
  });

  it('resets the streamed progress before the second call', async () => {
    const d = double('narrator', 'anna');
    const onStreamReset = vi.fn(() => expect(d.full).not.toHaveBeenCalled());
    await attributeChapterStage2({
      analyzer: d.analyzer,
      manuscriptId: 'm6494',
      title: 'T',
      stage1: { characters: CAST, chapters: [{ id: 1, title: 'One' }] },
      chapter: { id: 1, title: 'One', body: SPOKEN },
      stageCall: { language: 'en' } as StageCall,
      analyzerEngine: 'local',
      outputShapeOverride: 'units',
      onStreamReset,
    });
    expect(onStreamReset).toHaveBeenCalledTimes(1);
  });

  it('asks a long reply once more too', async () => {
    const d = double('narrator', 'narrator');
    const result = await run(d.analyzer, SPOKEN, CAST, 'full');
    expect(d.units).not.toHaveBeenCalled();
    expect(d.full).toHaveBeenCalledTimes(2);
    expect(result.coverage.ok).toBe(true);
  });

  it('keeps the short reply when the long call fails', async () => {
    const d = double('narrator', 'anna');
    d.full.mockRejectedValue(new Error('timed out'));
    const result = await run(d.analyzer, SPOKEN);
    expect(d.full).toHaveBeenCalledTimes(1);
    /* The short reply's sentences: its units. */
    expect(result.sentences.length).toBeGreaterThan(10);
    expect(result.coverage.ok).toBe(true);
  });

  it('lets a user abort through', async () => {
    const d = double('narrator', 'anna');
    d.full.mockRejectedValue(new AnalysisAbortedError('stop'));
    await expect(run(d.analyzer, SPOKEN)).rejects.toBeInstanceOf(AnalysisAbortedError);
  });

  it('makes no extra call for a good short reply', async () => {
    const d = double('anna', 'anna');
    await run(d.analyzer, SPOKEN);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).not.toHaveBeenCalled();
    expect(narratedLines()).toEqual([]);
  });

  it('makes no extra call for narration with quoted words', async () => {
    const d = double('narrator', 'narrator');
    await run(d.analyzer, NARRATION);
    expect(d.full).not.toHaveBeenCalled();
  });

  it.each([
    ['only the narrator', ['narrator']],
    ['the narrator under both its ids', ['narrator', 'char-narrator']],
  ])('makes no extra call when the cast is %s', async (_name, ids) => {
    const d = double('narrator', 'narrator');
    await run(
      d.analyzer,
      SPOKEN,
      ids.map((id) => ({ ...CAST[0], id })),
    );
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).not.toHaveBeenCalled();
  });

  it.each([
    ['one long call for an all-narrator short reply of a wrapped chapter', 'narrator', 1],
    ['no long call for a good short reply of a wrapped chapter', 'anna', 0],
  ])('%s', async (_name, who, fullCalls) => {
    expect(hasWrappedLines(WRAPPED)).toBe(true);
    const d = double(who, 'anna');
    await run(d.analyzer, WRAPPED);
    expect(d.units).toHaveBeenCalledTimes(1);
    expect(d.full).toHaveBeenCalledTimes(fullCalls);
    /* Both formats, and the check, read the joined text. */
    for (const [, , , call] of [...d.units.mock.calls, ...d.full.mock.calls]) {
      expect(hasWrappedLines(call.inputBody!.replace(/^\d+: /gm, ''))).toBe(false);
    }
  });

  it('counts speech over a line end when a wrapped chapter runs full text', async () => {
    const d = double('narrator', 'narrator');
    await run(d.analyzer, WRAPPED, CAST, 'full');
    expect(d.full).toHaveBeenCalledTimes(2);
    expect(narratedLines()).toEqual([expect.stringContaining('10/10 spoken lines')]);
  });
});

/* A units reply that only the #6490 rules accept: the JSON is broken, each spoken line's
   echo is its quote mark, and the first tag line carries a split found nowhere. */
const toleratedReply =
  (lostSplit: boolean): UnitsFn =>
  async (...args) => {
    const extras = { split: { start: 'no such words here', who: 'anna' } };
    const reply = await unitsAs('narrator')(...args);
    const raw = JSON.stringify({
      u: reply.u.map(([n, w, who]) => [
        n,
        w || '“',
        who,
        ...(lostSplit && n === 2 ? [extras] : []),
      ]),
    }).replace('],[3,', ',[3,');
    return readUnitsLineByLine(raw, args[3].inputBody!)!;
  };

describe('attributeChapterStage2 — a tolerated short reply that is all narrator (#6490)', () => {
  const attribute = async (full: string, lostSplit = true) => {
    const d = double('narrator', full);
    d.units.mockImplementation(toleratedReply(lostSplit));
    const stages: unknown[] = [];
    const result = await attributeChapterStage2({
      analyzer: d.analyzer,
      manuscriptId: 'm6490',
      title: 'T',
      stage1: { characters: CAST, chapters: [{ id: 1, title: 'One' }] },
      chapter: { id: 1, title: 'One', body: SPOKEN },
      stageCall: { language: 'en' } as StageCall,
      analyzerEngine: 'local',
      outputShapeOverride: 'units',
      onUnitsFallback: (r) => reasons.push(r),
      onStages: (s) => stages.push(s.raw, s.deterministic),
    });
    const marked = [result.sentences, ...(stages as SentenceOutput[][])]
      .flat()
      .filter((x) => 'review' in x);
    return { d, result, marked };
  };

  it('keeps the first reply with the dropped split’s line marked for review', async () => {
    const { d, result, marked } = await attribute('narrator');
    expect(d.full).toHaveBeenCalledTimes(1);
    expect(reasons).toEqual([]);
    expect(narratedLines()).toEqual([expect.stringContaining('kept the first reply')]);
    expect(result.sentences).toHaveLength(20);
    expect(result.sentences[1].confidence).toBe(0.5);
    expect(marked).toEqual([]);

    const whole = await attribute('narrator', false);
    expect(whole.result.sentences[1].confidence).toBeGreaterThan(0.5);
  });

  it('keeps the second reply with no mark carried over from the first', async () => {
    const { d, result, marked } = await attribute('anna');
    expect(d.full).toHaveBeenCalledTimes(1);
    expect(reasons).toEqual([]);
    expect(narratedLines()).toEqual([expect.stringContaining('kept the second reply')]);
    expect(result.sentences).toHaveLength(10);
    expect(result.sentences.filter((x) => x.confidence === 0.5)).toEqual([]);
    expect(marked).toEqual([]);
  });
});
