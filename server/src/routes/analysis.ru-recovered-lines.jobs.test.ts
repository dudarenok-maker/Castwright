/* #6841 — both analysis jobs, from the model's reply to the finished script: narration cut
   off a Russian line stays with the narrator when tagged lines are recovered, also in a
   chapter that comes from the cache. All the lines are invented. */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import { ANALYSIS_CACHE_VERSION, clearAnalysisCache, saveAnalysisCache } from '../store/analysis-cache.js';
import { getManuscript, putManuscript, removeManuscript } from '../store/manuscripts.js';
import { runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';

const picked = vi.hoisted(() => ({ phase1: undefined as unknown }));
vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analyzer/select-analyzer.js')>()),
  selectAnalyzerForPhase: () => picked.phase1,
  isPerPhaseModelSelectionActive: () => false,
}));
vi.mock('../analyzer/capacity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analyzer/capacity.js')>()),
  warmCapacityFor: async () => {},
}));
/* A folder and a manuscript file that do not exist: nothing is read or written. */
vi.mock('../workspace/scan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/scan.js')>()),
  findBookByManuscriptId: async (id: string) => ({
    bookDir: '/test-language-override',
    state: { manuscriptId: id, language: 'ru', manuscriptFile: 'nonexistent-manuscript.txt' },
  }),
}));
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'unknown'),
  unloadResidentOllama: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
  vi.stubEnv('STAGE2_COVERAGE_RETRIES', '0');
  vi.stubEnv('ATTRIBUTION_ESCALATION', 'off');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const SCRIPT: Array<[text: string, characterId: string]> = [
  ['— Идём, — сказала Вера.', 'vera'],
  ['— Уже поздно, — сказала Вера.', 'vera'],
  ['— Подождите, — сказал Игнат.', 'ignat'],
  ['— Лодка ушла, — сказал Игнат.', 'ignat'],
  ['— Что там? — Вера прищурилась.', 'vera'],
  ['Игнат ответил не сразу.', 'narrator'],
  ['Дождь шёл всю ночь.', 'narrator'],
  ['— Пойдём.', 'narrator'],
  ['Игнат ответил не сразу и поднял фонарь.', 'narrator'],
  /* #6898 — the line before the tag, in the tag's own paragraph. */
  ['— Идите.', 'narrator'],
  ['Игнат ответил тихо.', 'narrator'],
  /* #6888 — the line after the tag: in the next paragraph, then in the tag's own. */
  ['— Стой, — сказала Вера.', 'vera'],
  ['— Я остался дома.', 'narrator'],
  ['— Беги, — сказала Вера.', 'vera'],
  ['— Скорее!', 'narrator'],
  /* #6898 — a colon's line, with the next speaker's tag in the paragraph after it. */
  ['Вера сказала:', 'narrator'],
  ['— Вёсла на месте.', 'narrator'],
  ['Игнат ответил и сел на вёсла.', 'narrator'],
];
/* Everything else is a paragraph of its own. */
const SAME_PARAGRAPH = ['Игнат ответил не сразу.', 'Игнат ответил тихо.', '— Скорее!'];
const bodyOf = (script: typeof SCRIPT) =>
  script
    .map(([text], i) => (i === 0 ? '' : SAME_PARAGRAPH.includes(text) ? ' ' : '\n\n') + text)
    .join('');
const BODY = bodyOf(SCRIPT);
const EVIDENCE = Array(3).fill({ quote: '— Идём, — сказала Вера.' });
const CHARACTERS = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator', evidence: EVIDENCE },
  { id: 'vera', name: 'Вера', role: 'character', color: 'unset', gender: 'female', evidence: EVIDENCE },
  { id: 'ignat', name: 'Игнат', role: 'character', color: 'unset', gender: 'male', evidence: EVIDENCE },
];
/* In the second chapter Игнат also says the words of the narration. */
const SAID = '— Вера прищурилась.';
const SECOND: typeof SCRIPT = [...SCRIPT, [SAID, 'ignat']];
const HINTS = [
  { id: 1, title: 'One', body: BODY },
  { id: 2, title: 'Two', body: bodyOf(SECOND) },
];
/** Who has the words in the finished script: both chapters' narration, then Игнат. */
const squints = (lines: string[]) => lines.filter((l) => l.endsWith(`: ${SAID}`));
const SQUINTS = [`narrator: ${SAID}`, `narrator: ${SAID}`, `ignat: ${SAID}`];

let runs = 0;
async function script(job: (id: string, run: (kind: 'main' | 'subset', fresh: boolean) => Promise<string[]>) => Promise<void>) {
  const manuscriptId = `test-ru-recovered-${Date.now()}-${runs++}`;
  const run = async (kind: 'main' | 'subset', fresh: boolean) => {
    putManuscript({
      manuscriptId,
      format: 'plaintext',
      title: 'Stub',
      wordCount: 60,
      byteSize: 1000,
      uploadedAt: new Date().toISOString(),
      sourceText: HINTS.map((h) => h.body).join('\n\n'),
      chapterHints: HINTS,
    });
    const events: Array<{ kind: string; response?: { sentences: Array<{ characterId: string; text: string }> } }> = [];
    const live = {
      controller: new AbortController(),
      subscribers: new Set([{ send: (e: never) => events.push(e), res: { end: () => {} }, keepAlive: undefined }]),
      manuscriptId,
      kind,
      ...(kind === 'subset' ? { subsetChapterIds: [1, 2] } : {}),
      bookDir: null,
      engine: 'local',
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
      lastDiskWriteAt: 0,
      ended: false,
      halting: false,
      left: false,
      liveWork: 0,
    } as unknown as AnalysisJob;
    const record = getManuscript(manuscriptId) as never;
    if (kind === 'main') {
      await runMainAnalyzerJob(live, record, selection, {
        requestedFresh: fresh,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      await runSubsetAnalyzerJob(live, record, selection, selection, HINTS as never, true);
    }
    const result = events.find((e) => e.kind === 'result');
    expect(result, JSON.stringify(events.filter((e) => e.kind === 'error'))).toBeDefined();
    return result!.response!.sentences.map((s) => `${s.characterId}: ${s.text}`);
  };
  try {
    await job(manuscriptId, run);
  } finally {
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
  }
}

const attribute = vi.fn(async (_manuscriptId: string, chapterId: number) => ({
  sentences: (chapterId === 1 ? SCRIPT : SECOND).map(([text, characterId], i) => ({ id: i + 1, chapterId, characterId, text, confidence: 0.9 })),
}));
const selection: AnalyzerSelection = {
  analyzer: {
    runStage1Chapter: async () => ({ characters: CHARACTERS }),
    runStage2Chapter: attribute,
  } as unknown as Analyzer,
  engine: 'local',
  model: 'qwen3.5:4b',
  fallbackModel: null,
  fallbackEngine: null,
};
picked.phase1 = selection;

it('main job: the same script from a fresh run and from the cache', async () => {
  await script(async (_id, run) => {
    attribute.mockClear();
    const fresh = await run('main', true);
    expect(attribute).toHaveBeenCalledTimes(2);
    expect(squints(fresh)).toEqual(SQUINTS);
    expect(fresh).toContain('narrator: — Пойдём.');
    expect(fresh).toContain('ignat: — Идите.');
    expect(fresh).toContain('vera: — Вёсла на месте.');
    expect(fresh).toContain('narrator: — Я остался дома.');
    expect(fresh).toContain('vera: — Скорее!');
    const resumed = await run('main', false);
    expect(attribute).toHaveBeenCalledTimes(2);
    expect(resumed).toEqual(fresh);
  });
}, 60_000);

it('subset job', async () => {
  await script(async (id, run) => {
    await saveAnalysisCache(id, {
      version: ANALYSIS_CACHE_VERSION,
      chapters: {},
      stage1: { characters: CHARACTERS, chapters: HINTS.map(({ id: chapterId, title }) => ({ id: chapterId, title })) },
    } as never);
    const lines = await run('subset', true);
    expect(squints(lines)).toEqual(SQUINTS);
    expect(lines).toContain('narrator: — Пойдём.');
    expect(lines).toContain('ignat: — Идите.');
    expect(lines).toContain('vera: — Вёсла на месте.');
    expect(lines).toContain('narrator: — Я остался дома.');
    expect(lines).toContain('vera: — Скорее!');
  });
}, 60_000);
