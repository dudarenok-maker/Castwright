/* #5940 — a model sentence whose whole text is a reasoning-control token (`/no_think`) is dropped by
   `attributeChapterStage2`. The Qwen3 template appends ` /no_think` to the user turn when `think` is false and,
   in sentence mode, the model emits it as one more sentence. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { attributeChapterStage2 } from './analysis.js';

const BODY = 'The lamp flickered in the hall.\n\nNobody answered the door.';

const STAGE1: Stage1Output = { characters: [], chapters: [{ id: 1, title: 'Chapter One' }] };

const REAL: SentenceOutput[] = [
  { id: 1, chapterId: 1, characterId: 'narrator', confidence: 0.9, text: 'The lamp flickered in the hall.' },
  { id: 2, chapterId: 1, characterId: 'narrator', confidence: 0.9, text: 'Nobody answered the door.' },
];

const TOKEN: SentenceOutput = { id: 3, chapterId: 1, characterId: 'narrator', confidence: 0.9, text: '/no_think' };

function analyzerReturning(sentences: SentenceOutput[]): Analyzer {
  return {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter: async () => ({ sentences: structuredClone(sentences) }),
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
}

const run = (analyzer: Analyzer) =>
  attributeChapterStage2({
    analyzer,
    manuscriptId: 'm1',
    title: 'T',
    stage1: STAGE1,
    chapter: { id: 1, title: 'Chapter One', body: BODY },
    stageCall: { language: 'en' } as StageCall,
  });

beforeEach(() => {
  vi.stubEnv('STRUCTURE_ENGINE', 'false');
  vi.stubEnv('ATTRIBUTION_ESCALATION', 'off');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('attributeChapterStage2 — reasoning-control token sentences (#5940)', () => {
  it('drops a trailing `/no_think` sentence and keeps every other sentence unchanged', async () => {
    const withToken = await run(analyzerReturning([...REAL, TOKEN]));
    expect(withToken.sentences.some((s) => s.text === '/no_think')).toBe(false);
    expect(withToken.sentences.map((s) => [s.text, s.characterId])).toEqual(REAL.map((s) => [s.text, s.characterId]));
  });

  it('control: the same run without the trailing token returns the same sentences', async () => {
    const withToken = await run(analyzerReturning([...REAL, TOKEN]));
    const without = await run(analyzerReturning(REAL));
    expect(withToken.sentences).toEqual(without.sentences);
  });
});
