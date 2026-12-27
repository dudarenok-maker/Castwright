/* #6490 — a short reply naming a person the cast lacks, driven through the real jobs: the
   book-wide attribution-drift check must not stop a run over lines the seam accepted. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import { ANALYSIS_CACHE_VERSION, clearAnalysisCache, saveAnalysisCache } from '../store/analysis-cache.js';
import { getManuscript, putManuscript, removeManuscript } from '../store/manuscripts.js';

vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'unknown'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
const phase1Factory = vi.hoisted(() => ({ build: undefined as undefined | (() => unknown) }));
vi.mock('../analyzer/select-analyzer.js', async () => ({
  ...(await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  )),
  selectAnalyzerForPhase: () => phase1Factory.build!(),
  isPerPhaseModelSelectionActive: () => false,
}));
vi.mock('../config/prompts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/prompts.js')>()),
  readPrompt: vi.fn(async (id: string) => ({ id, text: 't', defaultText: 't', isForked: false })),
}));

beforeEach(() => {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
  vi.stubEnv('STAGE2_COVERAGE_RETRIES', '0');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/* Quotes the body holds, so the cast survives the evidence check. */
const evidence = [1, 2, 4].map((i) => ({ quote: `Word${i} is here.` }));
const characters = ['narrator', 'wren', 'pell'].map((id) => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  role: id === 'narrator' ? 'narrator' : 'character',
  color: id === 'narrator' ? 'narrator' : 'unset',
  evidence,
}));

/* 120 one-sentence paragraphs: every third is narration, the others are spoken. */
const LINES = Array.from({ length: 120 }, (_, i) =>
  i % 3 === 0 ? `Lamp${i} burned low.` : `“Word${i} is here.”`,
);
const BODY = LINES.join('\n\n');

const numberOf = (text: string) => Number(/(?:Word|Lamp)(\d+)/.exec(text)![1]);
type Speaker = (line: number) => string;
/* Nine spoken lines go to `marlow`, who is not in the cast. */
const nine: Speaker = (i) => (i % 3 === 0 ? 'narrator' : i < 14 ? 'marlow' : i % 2 ? 'wren' : 'pell');
/* A broken cast: nearly every spoken line names somebody outside it. */
const broken: Speaker = (i) => (i % 3 === 0 ? 'narrator' : i < 100 ? 'marlow' : 'wren');

type SecondPass = 'answers' | 'empty' | 'off';

async function run(kind: 'main' | 'subset', secondPass: SecondPass, speaker: Speaker) {
  vi.stubEnv('ATTRIBUTION_ESCALATION', secondPass === 'off' ? 'off' : 'local');
  const full = vi.fn(async (_m: string, chapterId: number, _p: string, call: { inputBody?: string }) => ({
    sentences: call
      .inputBody!.split(/\n+/)
      .filter(Boolean)
      .map((text, i) => ({
        id: i + 1,
        chapterId,
        text,
        confidence: 0.9,
        /* The long reply lacks the person too: a broken cast is named, a gap narrated. */
        characterId: speaker === nine && speaker(numberOf(text)) === 'marlow' ? 'narrator' : speaker(numberOf(text)),
      })),
  }));
  const analyzer = {
    runStage1Chapter: async () => ({ characters }),
    runStage2Chapter: full,
    runStage2ChapterUnits: async (_m: string, _c: number, _p: string, call: { inputBody?: string }) => ({
      u: call
        .inputBody!.split('\n')
        .filter(Boolean)
        .map((line) => {
          const [, n, text] = /^(\d+): (.*)$/.exec(line)!;
          return [Number(n), /(?:Word|Lamp)\d+/.exec(text)![0], speaker(numberOf(text))];
        }),
    }),
    runAttributionEscalation: async (_m: string, _c: number, _w: number, prompt: string) =>
      secondPass === 'answers'
        ? {
            assignments: [...prompt.matchAll(/>>(\d+)<</g)].map((m) => ({
              line: Number(m[1]),
              characterId: 'wren',
            })),
          }
        : null,
  } as unknown as Analyzer;
  const selection = { engine: 'local', model: 'qwen3.5:4b', analyzer } as AnalyzerSelection;
  phase1Factory.build = () => selection;

  const manuscriptId = `test-6490-drift-${kind}-${secondPass}-${Date.now()}`;
  const chapterHints = [{ id: 1, title: 'Chapter 1', body: BODY }];
  putManuscript({
    manuscriptId,
    format: 'plaintext',
    title: manuscriptId,
    wordCount: 500,
    byteSize: BODY.length,
    uploadedAt: new Date().toISOString(),
    sourceText: BODY,
    chapterHints,
  });
  const events: Array<{ kind?: string; code?: string }> = [];
  const job = {
    controller: new AbortController(),
    subscribers: new Set([
      { send: (p: unknown) => events.push(p as never), res: { end: () => {} }, keepAlive: undefined },
    ]),
    manuscriptId,
    kind,
    bookDir: null,
    engine: 'local',
    replay: { logs: [], lastPhase: null, lastEta: null, lastCastUpdate: null, failedByChapterId: new Map(), lastSeriesPrior: null, warnings: new Map() },
    lastDiskWriteAt: 0,
    ended: false,
    halting: false,
    left: false,
    liveWork: 0,
    ...(kind === 'subset' ? { subsetChapterIds: [1] } : {}),
  } as unknown as AnalysisJob;
  const logged = vi.spyOn(console, 'log');
  try {
    const record = getManuscript(manuscriptId) as never;
    if (kind === 'main') {
      await runMainAnalyzerJob(job, record, selection, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      await saveAnalysisCache(manuscriptId, {
        version: ANALYSIS_CACHE_VERSION,
        chapters: {},
        stage1: { characters, chapters: [{ id: 1, title: 'Chapter 1' }] },
      } as never);
      await runSubsetAnalyzerJob(job, record, selection, selection, chapterHints as never, true);
    }
  } finally {
    logged.mockRestore();
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
  }
  const text = JSON.stringify(events);
  return { drift: text.includes('attribution_drift'), finished: events.some((e) => e.kind === 'result'), full };
}

describe.each(['main', 'subset'] as const)('the %s job and a short reply naming a person outside the cast (#6490)', (kind) => {
  it.each(['answers', 'empty', 'off'] as const)(
    'finishes with no long call when the second pass is %s',
    async (secondPass) => {
      const result = await run(kind, secondPass, nine);
      expect(result).toMatchObject({ drift: false, finished: true });
      expect(result.full).not.toHaveBeenCalled();
    },
    60_000,
  );

  it('still reads a broken cast in full text and reports drift', async () => {
    const result = await run(kind, 'off', broken);
    expect(result.full).toHaveBeenCalled();
    expect(result.drift).toBe(true);
  }, 60_000);
});
