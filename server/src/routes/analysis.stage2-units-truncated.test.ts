/* #2366 — a truncated units reply re-splits the span instead of falling back to
   full text, and still writes the `fallback` line the reject screen counts. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { stage1Schema, type Stage1Output } from '../handoff/schemas.js';
import {
  AnalyzerTargetInputTooLargeError,
  AnalyzerTruncatedError,
  TargetInputOverBudgetError,
} from '../analyzer/errors.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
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

const STAGE1: Stage1Output = {
  characters: stage1Schema.shape.characters.parse(
    JSON.parse(read('../analyzer/__fixtures__/stage2-units/coalfall-ch1.roster.json')),
  ),
  chapters: [{ id: 1, title: 'Chapter One' }],
};

type UnitsFn = NonNullable<Analyzer['runStage2ChapterUnits']>;

/* The first units call throws `first`; every later one is a good all-narrator reply. */
async function compactRun(first: Error) {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let calls = 0;
  const units = vi.fn<UnitsFn>(async (_m, _c, _p, call) => {
    if (calls++ === 0) throw first;
    return {
      u: call
        .inputBody!.split('\n')
        .filter(Boolean)
        .map((line): [number, string, string] => [
          Number(/^(\d+): /.exec(line)![1]),
          cutTags(line.replace(/^\d+: /, '')).match(WORD_TOKEN_RE)?.[0] ?? '',
          'narrator',
        ]),
    };
  });
  const full = vi.fn<Analyzer['runStage2Chapter']>(() => Promise.reject(new Error('not used')));
  await attributeChapterStage2({
    analyzer: {
      runStage2Chapter: full,
      runStage2ChapterUnits: units,
      runAttributionEscalation: () => Promise.resolve(null),
    } as unknown as Analyzer,
    manuscriptId: 'm1',
    title: 'The Coalfall Commission',
    stage1: STAGE1,
    chapter: { id: 1, title: 'Chapter One', body: BODY },
    stageCall: { language: 'en' } as StageCall,
  });
  expect(units.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(full).not.toHaveBeenCalled();
  return log.mock.calls.map((a) => String(a[0])).filter((l) => l.includes('fallback reason='));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('attributeChapterStage2 — a truncated units reply', () => {
  it('writes one fallback line and re-splits, with no full-text call', async () => {
    const lines = await compactRun(new AnalyzerTruncatedError('ollama', 'length', 100));
    expect(lines).toEqual(['[analysis:stage2-units] ch=1 seq=0 fallback reason=truncated']);
  });

  it('writes no line for a span refused before any reply was made', async () => {
    const refusal = new AnalyzerTargetInputTooLargeError('ollama', 'm', 'target', 5, 'context');
    expect(await compactRun(new TargetInputOverBudgetError(refusal))).toEqual([]);
  });
});
