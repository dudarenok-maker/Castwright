/* #2366 (plan 298, Task 9) — the structure engine and the coverage guard on
   units output, with the guard ON (the existing structure fixture switches it
   off for the whole file). Coalfall Chapter One goes through the full-text path
   and through units at `compact`, with the same deliberately wrong speaker on
   the sentence `"Leave it,"`; the engine must correct it identically on both. */

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { stage1Schema, stage2Schema, type SentenceOutput, type Stage1Output } from '../handoff/schemas.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { buildStage2Units, mapFullSpeakersOntoUnits } from '../analyzer/stage2-units.js';
import { words } from '../analyzer/stage2-coverage.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { dedupeRosterByName, EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { attributeChapterStage2 } from './analysis.js';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const BODY = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;

const STAGE1: Stage1Output = {
  characters: stage1Schema.shape.characters.parse(
    JSON.parse(read('../analyzer/__fixtures__/stage2-units/coalfall-ch1.roster.json')),
  ),
  chapters: [{ id: 1, title: 'Chapter One' }],
};

const FULL: SentenceOutput[] = stage2Schema.parse(
  JSON.parse(read('../analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json')),
).sentences;

const ROSTER = dedupeRosterByName(STAGE1.characters, [], {
  language: 'en',
  constraints: EMPTY_DEDUP_CONSTRAINTS,
}).characters;

type UnitsFn = NonNullable<Analyzer['runStage2ChapterUnits']>;

function double(
  full: Analyzer['runStage2Chapter'],
  units: UnitsFn = async () => {
    throw new Error('units not expected');
  },
) {
  const fullCall = vi.fn<Analyzer['runStage2Chapter']>(full);
  const unitsCall = vi.fn<UnitsFn>(units);
  const analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter: fullCall,
    runStage2ChapterUnits: unitsCall,
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return { analyzer, fullCall, unitsCall };
}

type Stages = Parameters<NonNullable<Parameters<typeof attributeChapterStage2>[0]['onStages']>>[0];

async function run(analyzer: Analyzer, chapterBody: string, stage1: Stage1Output = STAGE1) {
  const box: { stages?: Stages } = {};
  const result = await attributeChapterStage2({
    analyzer,
    manuscriptId: 'm1',
    title: 'The Coalfall Commission',
    stage1,
    chapter: { id: 1, title: 'Chapter One', body: chapterBody },
    stageCall: { language: 'en' } as StageCall,
    analyzerEngine: 'local',
    onStages: (stages) => {
      box.stages = stages;
    },
  });
  if (!box.stages) throw new Error('onStages was not called');
  return { result, stages: box.stages };
}

/** One reply entry per unit: the unit's first word as the body has it, then its speaker. */
const unitsReply =
  (_body: string, speakerOf: (i: number) => string): UnitsFn =>
  async (_m, _c, _p, call) => ({
    u: call
      .inputBody!.split('\n')
      .filter(Boolean)
      .map((line, i): [number, string, string] => [
        i + 1,
        cutTags(line.replace(/^\d+: /, '')).match(WORD_TOKEN_RE)?.[0] ?? '',
        speakerOf(i),
      ]),
  });

beforeEach(() => {
  /* The guard stays at its default retries; only the engine and the knob are set. */
  vi.stubEnv('STRUCTURE_ENGINE', 'true');
  vi.stubEnv('ATTRIBUTION_ESCALATION', 'off');
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/* The model gets one speaker wrong, on the sentence the engine can prove. */
const WRONG: SentenceOutput[] = FULL.map((s) =>
  s.text.includes('Leave it') ? { ...s, characterId: 'wren' } : structuredClone(s),
);

const NAMED = (s: { text: string }) => s.text.includes('Leave it');

/** The speaker, and the scene-break flag, of every word of a sentence list. */
function perWord(sentences: SentenceOutput[]) {
  return sentences.flatMap((s) =>
    words(s.text).map((word, at) => ({
      word,
      speaker: s.characterId,
      sceneBreak: at === 0 && s.sceneBreakBefore === true,
    })),
  );
}

describe('structure engine and coverage guard on units output (#2366)', () => {
  async function fullRun() {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const d = double(async () => ({ sentences: structuredClone(WRONG) }));
    const out = await run(d.analyzer, BODY);
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    return { ...out, d };
  }

  async function unitsRun() {
    const units = buildStage2Units(BODY, ROSTER, conventionsFor('en')!);
    const { speakers } = mapFullSpeakersOntoUnits(BODY, units, WRONG);
    const d = double(async () => ({ sentences: [] }), unitsReply(BODY, (i) => speakers[i]!));
    const out = await run(d.analyzer, BODY);
    return { ...out, d };
  }

  it('full run: the wrong speaker is corrected to the tag speaker, with the prior kept', async () => {
    const { result, stages } = await fullRun();

    const sentence = result.sentences.find(NAMED)!;
    expect(sentence).toMatchObject({ characterId: 'oduvan', priorCharacterId: 'wren' });
    const index = stages.deterministic.findIndex(NAMED);
    expect(stages.reasons.find((r) => r.index === index)?.reason).toBe('tag-correct:oduvan');
  });

  it('units run: accepted without a fallback, with the same correction as the full run', async () => {
    const { result, stages, d } = await unitsRun();

    expect(d.unitsCall).toHaveBeenCalledTimes(1);
    expect(d.fullCall).not.toHaveBeenCalled();
    expect(vi.mocked(console.log).mock.calls.map((a) => String(a[0])).filter((l) => l.includes('fallback reason='))).toEqual([]);

    const sentence = result.sentences.find(NAMED)!;
    expect(sentence).toMatchObject({ characterId: 'oduvan', priorCharacterId: 'wren' });
    const index = stages.deterministic.findIndex(NAMED);
    expect(stages.reasons.find((r) => r.index === index)?.reason).toBe('tag-correct:oduvan');
  });

  it('units run: every word has the full run speaker and scene-break flag', async () => {
    const full = await fullRun();
    const units = await unitsRun();

    const a = perWord(full.result.sentences);
    const b = perWord(units.result.sentences);
    expect(b.map((w) => w.word)).toEqual(a.map((w) => w.word));
    expect(b.map((w) => w.speaker)).toEqual(a.map((w) => w.speaker));
    expect(b.map((w) => w.sceneBreak)).toEqual(a.map((w) => w.sceneBreak));
  });

  it('units run: the coverage guard saw the units sentences (invariant 7)', async () => {
    const { result } = await unitsRun();

    expect(result.coverage.coverageRatio).toBeCloseTo(1, 2);
    expect(result.coverage.endingPresent).toBe(true);
    expect(result.coverage.ok).toBe(true);
    expect(result.coverage.duplicatedBlock).toBeNull();
  });

  it('no stored sentence text contains `[`, on either path', async () => {
    const full = await fullRun();
    const units = await unitsRun();

    for (const s of [...full.result.sentences, ...units.result.sentences]) {
      expect(s.text).not.toContain('[');
    }
  });
});

describe('an interior scene break (#2366)', () => {
  const SCENE_BODY = [
    'The harbour lay quiet under a low grey sky that morning.',
    '* * *',
    'Wren came down to the quay before the bells had finished ringing.',
  ].join('\n\n');
  const PARAGRAPHS = SCENE_BODY.split(/\n+/).filter((line) => /[\p{L}\p{N}]/u.test(line));
  const NEXT = (s: { text: string }) => s.text.startsWith('Wren came down');

  it('flags the sentence after the break, through full text and through units', async () => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const fullDouble = double(async () => ({
      sentences: PARAGRAPHS.map((text, i) => ({
        id: i + 1,
        chapterId: 1,
        characterId: 'narrator',
        confidence: 0.9,
        text,
      })),
    }));
    const full = await run(fullDouble.analyzer, SCENE_BODY);
    expect(full.result.sentences.find(NEXT)?.sceneBreakBefore).toBe(true);

    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    const unitsDouble = double(async () => ({ sentences: [] }), unitsReply(SCENE_BODY, () => 'narrator'));
    const units = await run(unitsDouble.analyzer, SCENE_BODY);

    expect(unitsDouble.unitsCall).toHaveBeenCalledTimes(1);
    expect(unitsDouble.fullCall).not.toHaveBeenCalled();
    /* The `* * *` paragraph carries no word, so it is no unit. */
    expect(units.result.sentences.map((s) => s.text)).toEqual(PARAGRAPHS);
    expect(units.result.sentences.find(NEXT)?.sceneBreakBefore).toBe(true);
  });
});
