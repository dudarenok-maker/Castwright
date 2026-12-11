/* #2366 (plan 298, "Seam, fallback, knob") — the stage-2 units seam in
   `attributeChapterStage2`, driven on parsed Coalfall Chapter One with a
   test-double analyzer. */

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { stage1Schema, stage2Schema, type SentenceOutput, type Stage1Output } from '../handoff/schemas.js';
import { stage2HandoffKey } from '../handoff/protocol.js';
import { readPrompt } from '../config/prompts.js';
import { configValue } from '../config/resolver.js';
import { AnalyzerInvalidOutputError, AnalyzerTruncatedError } from '../analyzer/errors.js';
import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { buildStage2Units, renderUnitLines } from '../analyzer/stage2-units.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { dedupeRosterByName, EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { attributeChapterStage2 } from './analysis.js';

vi.mock('../config/prompts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/prompts.js')>();
  return {
    ...actual,
    readPrompt: vi.fn(async (id: string) => ({ id, text: 't', defaultText: 't', isForked: false })),
  };
});

vi.mock('../config/resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/resolver.js')>();
  return { ...actual, configValue: vi.fn(actual.configValue) };
});

const { configValue: realConfigValue } =
  await vi.importActual<typeof import('../config/resolver.js')>('../config/resolver.js');

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const BODY = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;

const CHAPTER = { id: 1, title: 'Chapter One', body: BODY };

const STAGE1: Stage1Output = {
  characters: stage1Schema.shape.characters.parse(
    JSON.parse(read('../analyzer/__fixtures__/stage2-units/coalfall-ch1.roster.json')),
  ),
  chapters: [{ id: 1, title: 'Chapter One' }],
};

const FULL: SentenceOutput[] = stage2Schema.parse(
  JSON.parse(read('../analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json')),
).sentences;

/** A full-text reply that covers any span: one narrator sentence per paragraph. */
const paragraphSentences = (text: string): SentenceOutput[] =>
  text
    .split(/\n+/)
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .map((line, i) => ({ id: i + 1, chapterId: 1, characterId: 'narrator', confidence: 0.9, text: line }));

function baseDouble(runStage2Chapter: Analyzer['runStage2Chapter']): Analyzer {
  return {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter,
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
}

function run(analyzer: Analyzer, chapter = CHAPTER) {
  return attributeChapterStage2({
    analyzer,
    manuscriptId: 'm1',
    title: 'The Coalfall Commission',
    stage1: STAGE1,
    chapter,
    stageCall: { language: 'en' } as StageCall,
  });
}

beforeEach(() => {
  vi.mocked(readPrompt).mockClear();
  vi.mocked(configValue).mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('attributeChapterStage2 — output shape `full` (invariant 2)', () => {
  /* The snapshots were taken from the code before the units seam existed. */
  it.each([
    ['the whole chapter', undefined, FULL],
    ['a chunked chapter', '2500', undefined],
  ] as const)('keeps the prompt, handoff key and sentences of %s', async (_name, budget, reply) => {
    if (budget) vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', budget);
    const calls: Array<{ prompt: string; handoffKey: string; inputBody: string | undefined }> = [];
    const result = await run(
      baseDouble(async (_manuscriptId, chapterId, prompt, call) => {
        calls.push({
          prompt,
          handoffKey: stage2HandoffKey(chapterId, call.stage2CallSeq),
          inputBody: call.inputBody,
        });
        return { sentences: structuredClone(reply ?? paragraphSentences(call.inputBody!)) };
      }),
    );
    expect(calls.length).toBeGreaterThanOrEqual(budget ? 2 : 1);
    expect(calls).toMatchSnapshot('calls');
    expect(result.sentences).toMatchSnapshot('sentences');
    expect(readPrompt).not.toHaveBeenCalled();
  });
});

/** The roster as the seam sees it: consolidated before stage 2. */
const ROSTER = dedupeRosterByName(STAGE1.characters, [], {
  language: 'en',
  constraints: EMPTY_DEDUP_CONSTRAINTS,
}).characters;

const UNITS = buildStage2Units(BODY, ROSTER, conventionsFor('en')!);

/** A units reply that passes U1 to U5: each line's first word, all narrator. */
const goodReply = (inputBody: string): { u: Array<[string, string]> } => ({
  u: inputBody
    .split('\n')
    .filter(Boolean)
    .map((line) => [cutTags(line.replace(/^\d+: /, '')).match(WORD_TOKEN_RE)?.[0] ?? '', 'narrator']),
});

type UnitsFn = NonNullable<Analyzer['runStage2ChapterUnits']>;

function unitsDouble(units: UnitsFn = async (_m, _c, _p, call) => goodReply(call.inputBody!)) {
  const full = vi.fn<Analyzer['runStage2Chapter']>(async (_m, _c, _p, call) => ({
    sentences: paragraphSentences(call.inputBody!),
  }));
  const numbered = vi.fn<UnitsFn>(units);
  const analyzer: Analyzer = { ...baseDouble(full), runStage2ChapterUnits: numbered };
  return { analyzer, full, units: numbered };
}

describe('attributeChapterStage2 — output shape `compact`', () => {
  let log: MockInstance<typeof console.log>;
  const fallbackLines = () =>
    log.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('fallback reason='));

  beforeEach(() => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('returns sentences cut from the body, with no full-text call', async () => {
    const double = unitsDouble();
    const result = await run(double.analyzer);

    expect(result.sentences.map((s) => s.text)).toEqual(
      UNITS.map((u) => extractInlineEmotion(cutTags(BODY.slice(u.start, u.end))).text),
    );
    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('sends the numbered lines as the prompt body and as `inputBody`', async () => {
    const double = unitsDouble();
    await run(double.analyzer);

    const [, , prompt, call] = double.units.mock.calls[0];
    expect(call.inputBody).toBe(renderUnitLines(BODY, UNITS));
    expect(prompt).toContain(renderUnitLines(BODY, UNITS));
    expect(call).not.toHaveProperty('stage2CallSeq');
  });

  /* The full-text call a fallback must make: the one the knob at `full` makes. */
  async function fullTextRun() {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const double = unitsDouble();
    const result = await run(double.analyzer);
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    return { call: double.full.mock.calls[0], sentences: result.sentences };
  }

  it.each([
    [
      'a reply missing its last entry',
      'length-mismatch',
      (async (_m, _c, _p, call) => ({ u: goodReply(call.inputBody!).u.slice(0, -1) })) as UnitsFn,
    ],
    [
      'AnalyzerInvalidOutputError',
      'invalid-output',
      (async () => {
        throw new AnalyzerInvalidOutputError('ollama', 'm', 'c2-ch1', 'bad shape', 'schema');
      }) as UnitsFn,
    ],
  ])('falls back to one full-text call on %s', async (_name, reason, units) => {
    const expected = await fullTextRun();
    const double = unitsDouble(units);
    const result = await run(double.analyzer);

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full.mock.calls).toEqual([expected.call]);
    expect(result.sentences).toEqual(expected.sentences);
    expect(fallbackLines()).toEqual([`[analysis:stage2-units] ch=1 seq=0 fallback reason=${reason}`]);
  });

  it('lets AnalyzerTruncatedError reach the re-split, with no full-text call', async () => {
    let first = true;
    const double = unitsDouble(async (_m, _c, _p, call) => {
      if (first) {
        first = false;
        throw new AnalyzerTruncatedError('ollama', 'length', 100);
      }
      return goodReply(call.inputBody!);
    });
    await run(double.analyzer);

    expect(double.units.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('propagates any other error untouched', async () => {
    const boom = new Error('boom');
    const double = unitsDouble(async () => {
      throw boom;
    });

    await expect(run(double.analyzer)).rejects.toBe(boom);
    expect(double.full).not.toHaveBeenCalled();
  });

  it('runs full text on an analyzer without the units method', async () => {
    const full = vi.fn<Analyzer['runStage2Chapter']>(async () => ({ sentences: structuredClone(FULL) }));
    await run(baseDouble(full));

    expect(full).toHaveBeenCalledTimes(1);
    expect(full.mock.calls[0][3].inputBody).toBe(BODY);
  });

  it('runs full text for a span with no units', async () => {
    const double = unitsDouble();
    await run(double.analyzer, { ...CHAPTER, body: '---' });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalled();
  });

  it('applies a knob change to the next call of the same chapter', async () => {
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '2500');
    const double = unitsDouble(async (_m, _c, _p, call) => {
      vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
      return goodReply(call.inputBody!);
    });
    await run(double.analyzer);

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.units.mock.calls[0][2]).toContain('## Section to attribute');
    expect(double.full.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it.each([true, false])(
    'reads the structure knob once per call (first read %s, then flipped)',
    async (first) => {
      let reads = 0;
      vi.mocked(configValue).mockImplementation(<T extends number | boolean | string>(key: string) => {
        if (key !== 'analyzer.structure.enabled') return realConfigValue<T>(key);
        reads += 1;
        return (reads === 1 ? first : !first) as T;
      });
      const double = unitsDouble();
      const result = await run(double.analyzer);

      expect(reads).toBe(1);
      expect(double.units).toHaveBeenCalledTimes(first ? 1 : 0);
      expect(double.full).toHaveBeenCalledTimes(first ? 0 : 1);
      /* The engine reports; the narrator default does not. */
      expect(result.structureReport !== undefined).toBe(first);
    },
  );
});
