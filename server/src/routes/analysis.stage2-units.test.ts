/* #2366 (plan 298, "Seam, fallback, knob") — the stage-2 units seam in
   `attributeChapterStage2`, driven on parsed Coalfall Chapter One with a
   test-double analyzer. */

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { stage1Schema, stage2Schema, type SentenceOutput, type Stage1Output } from '../handoff/schemas.js';
import { stage2HandoffKey } from '../handoff/protocol.js';
import { readPrompt } from '../config/prompts.js';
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

function run(analyzer: Analyzer) {
  return attributeChapterStage2({
    analyzer,
    manuscriptId: 'm1',
    title: 'The Coalfall Commission',
    stage1: STAGE1,
    chapter: CHAPTER,
    stageCall: { language: 'en' } as StageCall,
  });
}

beforeEach(() => {
  vi.mocked(readPrompt).mockClear();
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
