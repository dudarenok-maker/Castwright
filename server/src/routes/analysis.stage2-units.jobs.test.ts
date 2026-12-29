/* #6180 — both analysis jobs (whole book and chosen chapters) hand their own
   phase-1 engine to the units gate. Each case lists `en` for that engine alone,
   so a job passing another engine, or none, makes no units call. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalUnreachableError } from '../analyzer/errors.js';
import {
  FallbackAnalyzer,
  RunFallbackSwitch,
  type Analyzer,
  type AnalyzerSelection,
} from '../analyzer/index.js';
import type { AnalysisEngine } from '../analyzer/model-id.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { buildStage2Units, renderUnitLines, UNIT_LANGUAGES } from '../analyzer/stage2-units.js';
import { joinWrappedLines } from '../analyzer/wrapped-lines.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { clearAnalysisCache, saveAnalysisCache, ANALYSIS_CACHE_VERSION } from '../store/analysis-cache.js';
import { getManuscript, putManuscript, removeManuscript, type ManuscriptFormat } from '../store/manuscripts.js';
import { wrapLines } from '../test-utils/wrap-lines.js';
import { runMainAnalyzerJob, runSubsetAnalyzerJob, type AnalysisJob } from './analysis.js';

const picked = vi.hoisted(() => ({ phase1: undefined as unknown, pipelined: false, clamped: false }));

vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/select-analyzer.js')>();
  return {
    ...actual,
    selectAnalyzerForPhase: () => picked.phase1,
    isPerPhaseModelSelectionActive: () => picked.pipelined,
  };
});
/* Passes through; recorded so a test can see which engine each chapter warmed. */
const warm = vi.hoisted(() => vi.fn(async (_sel: { engine: string; model: string }) => {}));
vi.mock('../analyzer/capacity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/capacity.js')>();
  return {
    ...actual,
    warmCapacityFor: warm,
    /* `clamped`: the local daemon serves less than asked, which is when the cast
       list is trimmed and the small-window warning is raised. */
    resolveCapacity: (sel: Parameters<typeof actual.resolveCapacity>[0]) => ({
      ...actual.resolveCapacity(sel),
      ...(picked.clamped && sel.engine === 'local' ? { clampedFromNative: true } : {}),
    }),
  };
});
/* The book's language, when a test sets one; otherwise there is no book and the
   job reads it as English. */
const book = vi.hoisted(() => ({ language: undefined as string | undefined }));
vi.mock('../workspace/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/scan.js')>();
  return {
    ...actual,
    findBookByManuscriptId: async (id: string) =>
      book.language
        ? /* A folder and a manuscript file that do not exist: nothing is read or written. */
          ({
            bookDir: '/test-language-override',
            state: {
              manuscriptId: id,
              language: book.language,
              manuscriptFile: 'nonexistent-manuscript.txt',
            },
          } as never)
        : actual.findBookByManuscriptId(id),
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'unknown'),
  unloadResidentOllama: vi.fn(async () => {}),
}));

const table = { ...UNIT_LANGUAGES };

beforeEach(() => {
  vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
  vi.stubEnv('STAGE2_COVERAGE_RETRIES', '0');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  picked.pipelined = false;
  picked.clamped = false;
  book.language = undefined;
  Object.assign(UNIT_LANGUAGES, table);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const EVIDENCE = Array(3).fill({ quote: 'lorem ipsum dolor sit amet' });
const CHARACTERS = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator', evidence: EVIDENCE },
  { id: 'wren', name: 'Wren', role: 'character', color: 'unset', evidence: EVIDENCE },
];

function doubles() {
  const units = vi.fn<NonNullable<Analyzer['runStage2ChapterUnits']>>(async (_m, _c, _p, call) => ({
    u: call
      .inputBody!.split('\n')
      .filter(Boolean)
      .map((line): [number, string, string] => [
        Number(/^(\d+): /.exec(line)![1]),
        cutTags(line.replace(/^\d+: /, '')).match(WORD_TOKEN_RE)?.[0] ?? '',
        'narrator',
      ]),
  }));
  const full = vi.fn(async (_m: string, chapterId: number) => ({
    sentences: [{ id: 1, chapterId, characterId: 'narrator', text: 'He walked home.' }],
  }));
  const analyzer = {
    runStage1Chapter: async () => ({ characters: CHARACTERS }),
    runStage2Chapter: full,
    runStage2ChapterUnits: units,
    runAttributionEscalation: async () => null,
  } as unknown as Analyzer;
  return { analyzer, units, full };
}

const selection = (analyzer: Analyzer, engine: AnalysisEngine): AnalyzerSelection => ({
  analyzer,
  engine,
  model: engine === 'gemini' ? 'gemini-3.6-flash' : 'qwen3.5:4b',
  fallbackModel: null,
  fallbackEngine: null,
});

async function runJob(
  kind: 'main' | 'subset',
  phase0: AnalyzerSelection,
  phase1: AnalyzerSelection,
  {
    chapters = 1,
    fallbackSwitch,
    body = 'He walked home. '.repeat(20),
    bodies,
    format = 'plaintext',
  }: {
    chapters?: number;
    fallbackSwitch?: RunFallbackSwitch;
    body?: string;
    bodies?: string[];
    format?: ManuscriptFormat;
  } = {},
) {
  const manuscriptId = `test-units-engine-${kind}-${phase1.engine}-${Date.now()}`;
  const chapterHints = (bodies ?? Array<string>(chapters).fill(body)).map((text, i) => ({
    id: i + 1,
    title: `Chapter ${i + 1}`,
    body: text,
  }));
  putManuscript({
    manuscriptId,
    format,
    title: 'Stub',
    wordCount: 60,
    byteSize: 1000,
    uploadedAt: new Date().toISOString(),
    sourceText: chapterHints[0].body,
    chapterHints,
  });
  const job = {
    controller: new AbortController(),
    subscribers: new Set(),
    manuscriptId,
    kind,
    ...(kind === 'subset' ? { subsetChapterIds: chapterHints.map((c) => c.id) } : {}),
    fallbackSwitch,
    bookDir: null,
    engine: phase0.engine,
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
  try {
    const record = getManuscript(manuscriptId) as never;
    if (kind === 'main') {
      picked.phase1 = phase1;
      await runMainAnalyzerJob(job, record, phase0, {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      });
    } else {
      /* The subset job starts from a cached cast. */
      await saveAnalysisCache(manuscriptId, {
        version: ANALYSIS_CACHE_VERSION,
        chapters: {},
        stage1: {
          characters: CHARACTERS,
          chapters: chapterHints.map(({ id, title }) => ({ id, title })),
        },
      } as never);
      await runSubsetAnalyzerJob(job, record, phase0, phase1, chapterHints as never, true);
    }
  } finally {
    removeManuscript(manuscriptId);
    await clearAnalysisCache(manuscriptId);
  }
  return job;
}

describe.each(['main', 'subset'] as const)('%s job: the units gate reads its own engine', (kind) => {
  it.each([
    ['gemini', 'local'],
    ['local', 'gemini'],
  ] as const)('phase 1 on %s (phase 0 on %s)', async (engine, other) => {
    Object.assign(UNIT_LANGUAGES, { local: [], gemini: [], openai: [], [engine]: ['en'] });
    const phase1 = doubles();
    await runJob(kind, selection(doubles().analyzer, other), selection(phase1.analyzer, engine));

    expect(phase1.units).toHaveBeenCalled();
  }, 60_000);

  /* The shipped language table and the knob's default (compact). */
  it.each([
    ['en', 'gemini', true],
    ['en', 'local', true],
    ['ja', 'gemini', false],
    ['ja', 'local', true],
  ] as const)('a %s chapter on %s makes a units call: %s', async (language, engine, short) => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', undefined);
    book.language = language;
    const phase1 = doubles();
    await runJob(kind, selection(doubles().analyzer, engine), selection(phase1.analyzer, engine), {
      body: language === 'ja' ? '彼は歩いて家に帰った。'.repeat(20) : undefined,
    });

    expect(phase1.units.mock.calls.length > 0).toBe(short);
    expect(phase1.full.mock.calls.length > 0).toBe(!short);
  }, 60_000);

  /* #6301 — one path for every book format: only the text decides. */
  const PARAGRAPHS = [
    'The lamp in the harbour office had been burning since four, and nobody had come along to put it out.',
    'He set the ledger on the desk and ran a finger down the column of names until he found the one he wanted.',
    'Outside, the tide had turned, and the boats were knocking softly against the wall of the quay as he left.',
    'It took him most of an hour to walk home, and the rain kept him company for every single step of the way.',
  ].join('\n\n');
  const FORMATS: ManuscriptFormat[] = ['plaintext', 'markdown', 'epub', 'mobi', 'pdf'];
  const run = async (body: string, format: ManuscriptFormat) => {
    const phase1 = doubles();
    await runJob(kind, selection(doubles().analyzer, 'local'), selection(phase1.analyzer, 'local'), {
      body,
      format,
    });
    return phase1;
  };

  it.each(FORMATS)('wrapped English text from %s gets the units call on its joined lines', async (format) => {
    for (const body of [wrapLines(PARAGRAPHS), wrapLines(PARAGRAPHS, [72], '\n')]) {
      const { units, full } = await run(body, format);
      const joined = joinWrappedLines(body, conventionsFor('en')!) as { text: string };
      const sent = renderUnitLines(
        joined.text,
        buildStage2Units(joined.text, CHARACTERS as never, conventionsFor('en')!),
      );

      expect(units.mock.calls.map(([, , , call]) => call.inputBody)).toEqual([sent]);
      expect(full).not.toHaveBeenCalled();
    }
  }, 60_000);

  it.each(FORMATS)('wrapped text the rule refuses stays on the long format from %s', async (format) => {
    const body = wrapLines(PARAGRAPHS, [72, 72, 40, 72, 68]);
    const { units, full } = await run(body, format);

    expect(units).not.toHaveBeenCalled();
    expect(full).toHaveBeenCalledTimes(1);
  }, 60_000);
});

/* #2366 — a local run that falls back to Gemini: the format follows the engine
   in use when a chapter starts. One chapter at a time, so the order is fixed. */
describe.each(['main', 'subset'] as const)('%s job: the units gate after a fallback', (kind) => {
  /* Local wrapped as `withFallback` wraps it; the daemon is down for every units
     call, so the target is a Gemini double. */
  function localWithGeminiFallback() {
    const fallbackSwitch = new RunFallbackSwitch();
    const primary = doubles();
    primary.units.mockImplementation(async () => {
      throw new LocalUnreachableError('daemon down');
    });
    const gemini = doubles();
    const phase1: AnalyzerSelection = {
      analyzer: new FallbackAnalyzer(primary.analyzer, gemini.analyzer, undefined, undefined, {
        switch: fallbackSwitch,
        key: 'local',
      }),
      engine: 'local',
      model: 'qwen3.5:4b',
      fallbackModel: 'gemini-3.6-flash',
      fallbackEngine: 'gemini',
    };
    return { fallbackSwitch, primary, gemini, phase1 };
  }
  const chapterIds = (mock: { mock: { calls: unknown[][] } }) => mock.mock.calls.map((c) => c[1]);

  beforeEach(() => {
    vi.stubEnv('ANALYZER_OLLAMA_CONCURRENCY', '1');
    /* Short on local, full on Gemini, so the switch shows. */
    book.language = 'ja';
  });

  it('asks Gemini for full text from the chapter after the switch', async () => {
    const { fallbackSwitch, primary, gemini, phase1 } = localWithGeminiFallback();
    await runJob(kind, selection(doubles().analyzer, 'local'), phase1, {
      chapters: 3,
      fallbackSwitch,
    });

    /* Chapter 1 was already under way, so it keeps the short format. */
    expect(chapterIds(primary.units)).toEqual([1]);
    expect(chapterIds(gemini.units)).toEqual([1]);
    expect(chapterIds(gemini.full)).toEqual([2, 3]);
  }, 60_000);

  it('asks Gemini for full text when phase 0 had already switched', async () => {
    const { fallbackSwitch, primary, gemini, phase1 } = localWithGeminiFallback();
    fallbackSwitch.trip('local', 'Ollama unreachable');
    await runJob(kind, selection(doubles().analyzer, 'local'), phase1, {
      chapters: 3,
      fallbackSwitch,
    });

    expect(primary.units).not.toHaveBeenCalled();
    expect(gemini.units).not.toHaveBeenCalled();
    expect(chapterIds(gemini.full)).toEqual([1, 2, 3]);
  }, 60_000);

  /* #6263 — a local window this small cuts the chapter into several sections;
     sized for Gemini it is one call. */
  const LONG_BODY = Array(20).fill('He walked home. '.repeat(20).trim()).join('\n\n');

  async function runLong(fallbackSwitch: RunFallbackSwitch, phase1: AnalyzerSelection) {
    await runJob(kind, selection(doubles().analyzer, 'gemini'), phase1, {
      fallbackSwitch,
      body: LONG_BODY,
    });
  }

  /* Echoes the section it is sent, so the coverage guard accepts it. */
  function echo(double: ReturnType<typeof doubles>) {
    double.full.mockImplementation(async (...args: unknown[]) => {
      const [, chapterId, , call] = args as [string, number, string, { inputBody: string }];
      return {
        sentences: call.inputBody
          .split(/(?<=\.)\s+/)
          .filter(Boolean)
          .map((text, i) => ({ id: i + 1, chapterId, characterId: 'narrator', text })),
      };
    });
  }

  beforeEach(() => {
    vi.stubEnv('ANALYZER_NUM_CTX', '2048');
    warm.mockReset();
  });

  it('sizes a long chapter into several sections while local serves it', async () => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const { fallbackSwitch, primary, phase1 } = localWithGeminiFallback();
    echo(primary);
    await runLong(fallbackSwitch, phase1);

    expect(primary.full.mock.calls.length).toBeGreaterThan(2);
  }, 60_000);

  it('sizes the first chapter for Gemini when phase 0 had already switched', async () => {
    const { fallbackSwitch, gemini, phase1 } = localWithGeminiFallback();
    echo(gemini);
    fallbackSwitch.trip('local', 'Ollama unreachable');
    await runLong(fallbackSwitch, phase1);

    expect(gemini.full).toHaveBeenCalledTimes(1);
    expect(warm.mock.calls.map(([sel]) => sel.engine)).not.toContain('local');
  }, 60_000);

  it('sizes for Gemini when the switch lands during the local warm call', async () => {
    const { fallbackSwitch, gemini, phase1 } = localWithGeminiFallback();
    echo(gemini);
    warm.mockImplementation(async (sel) => {
      if (sel.engine === 'local') fallbackSwitch.trip('local', 'Ollama unreachable');
    });
    await runLong(fallbackSwitch, phase1);

    expect(gemini.units).not.toHaveBeenCalled();
    expect(gemini.full).toHaveBeenCalledTimes(1);
  }, 60_000);
});

/* #6263 — phase 0 of the whole-book job, sized the same way: a switch made by
   the other phase (or during the warm call) reaches the next chapter's sizing. */
describe('main job: a phase-0 chapter after a fallback', () => {
  const LONG_BODY = Array(20).fill('He walked home. '.repeat(20).trim()).join('\n\n');
  /* More cast than the small local window has room to list. */
  const BIG_CAST = [
    ...CHARACTERS,
    ...Array.from({ length: 60 }, (_, i) => ({
      id: `extra-${i}`,
      name: `Extra${i}`,
      role: 'character',
      color: 'unset',
      evidence: EVIDENCE,
    })),
  ];

  beforeEach(() => {
    vi.stubEnv('ANALYZER_OLLAMA_CONCURRENCY', '1');
    vi.stubEnv('ANALYZER_NUM_CTX', '2048');
    vi.stubEnv('ANALYZER_PHASE1_MIN_LAG_CHAPTERS', '0');
    picked.clamped = true;
    warm.mockReset();
  });

  function wrapped(
    primary: Analyzer,
    target: Analyzer,
    fallbackSwitch: RunFallbackSwitch,
  ): AnalyzerSelection {
    return {
      analyzer: new FallbackAnalyzer(primary, target, undefined, undefined, {
        switch: fallbackSwitch,
        key: 'local',
      }),
      engine: 'local',
      model: 'qwen3.5:4b',
      fallbackModel: 'gemini-3.6-flash',
      fallbackEngine: 'gemini',
    };
  }

  function stage1Double() {
    const run = vi.fn<Analyzer['runStage1Chapter']>(
      async () => ({ characters: CHARACTERS }) as never,
    );
    return { run, analyzer: { ...doubles().analyzer, runStage1Chapter: run } as Analyzer };
  }

  const chapterCalls = (run: ReturnType<typeof stage1Double>['run'], chapterId: number) =>
    run.mock.calls.filter((c) => c[1] === chapterId);

  it('sizes for Gemini when phase 1 made the switch between two phase-0 chapters', async () => {
    picked.pipelined = true;
    const fallbackSwitch = new RunFallbackSwitch();
    const switched = () => fallbackSwitch.reasonFor('local') !== undefined;
    const primary = stage1Double();
    const gemini = stage1Double();
    /* Phase 1 switches only once chapter 2 is in flight on local, so no phase-0
       call has seen the switch when chapter 3 is sized. */
    let chapter2InFlight = false;
    primary.run.mockImplementation(async (_m, chapterId) => {
      if (chapterId === 2) {
        chapter2InFlight = true;
        await vi.waitFor(() => expect(switched()).toBe(true), 10_000);
      }
      return { characters: chapterId === 1 ? CHARACTERS : BIG_CAST } as never;
    });
    const down = doubles();
    down.units.mockImplementation(async () => {
      await vi.waitFor(() => expect(chapter2InFlight).toBe(true), 10_000);
      throw new LocalUnreachableError('daemon down');
    });
    let localWarmsAfterSwitch = 0;
    warm.mockImplementation(async (sel) => {
      if (sel.engine === 'local' && switched()) localWarmsAfterSwitch++;
    });

    await runJob(
      'main',
      wrapped(primary.analyzer, gemini.analyzer, fallbackSwitch),
      wrapped(down.analyzer, doubles().analyzer, fallbackSwitch),
      { fallbackSwitch, bodies: [LONG_BODY, 'He walked home.', LONG_BODY] },
    );

    expect(chapterCalls(primary.run, 1).length).toBeGreaterThan(2);
    expect(chapterCalls(primary.run, 2)).toHaveLength(1);
    expect(chapterCalls(primary.run, 3)).toHaveLength(0);
    expect(chapterCalls(gemini.run, 3)).toHaveLength(1);
    /* The whole running cast is listed, and no warning says otherwise. */
    const inbox = String(chapterCalls(gemini.run, 3)[0][2]);
    expect(BIG_CAST.filter((c) => !inbox.includes(c.id))).toEqual([]);
    expect(localWarmsAfterSwitch).toBe(0);
  }, 60_000);

  it('sizes for Gemini when the switch lands during the local warm call', async () => {
    const fallbackSwitch = new RunFallbackSwitch();
    const primary = stage1Double();
    const gemini = stage1Double();
    warm.mockImplementation(async (sel) => {
      if (sel.engine === 'local') fallbackSwitch.trip('local', 'Ollama unreachable');
    });

    const job = await runJob(
      'main',
      wrapped(primary.analyzer, gemini.analyzer, fallbackSwitch),
      selection(doubles().analyzer, 'gemini'),
      { fallbackSwitch, body: LONG_BODY },
    );

    expect(primary.run).not.toHaveBeenCalled();
    expect(gemini.run).toHaveBeenCalledTimes(1);
    /* No "context window too small" warning about the model that is not serving. */
    expect(JSON.stringify([...job.replay.warnings.values()])).not.toContain('qwen3.5:4b');
  }, 60_000);

  it('warns about the small local window while local serves the chapter', async () => {
    const fallbackSwitch = new RunFallbackSwitch();
    const primary = stage1Double();

    const job = await runJob(
      'main',
      wrapped(primary.analyzer, stage1Double().analyzer, fallbackSwitch),
      selection(doubles().analyzer, 'gemini'),
      { fallbackSwitch, body: LONG_BODY },
    );

    expect(JSON.stringify([...job.replay.warnings.values()])).toContain('qwen3.5:4b');
  }, 60_000);
});
