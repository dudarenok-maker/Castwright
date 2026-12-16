/* fs-57 — integration tests for the instruct-annotation route
   POST /api/books/:bookId/instruct-annotation.

   The analyzer is faked via vi.mock('../analyzer/select-analyzer.js') so no
   real LLM is hit. The route is the contract under test: it streams per-chapter
   `annotation` events with {sentenceId, text?, instruct?, vocalization?}, NEVER
   returns characterId (re-attribution is out of scope), guards an unattributed
   book with a `no_attribution` error, and on mid-pass DailyQuotaExhaustedError
   emits a `quota_exhausted` error after the chapters it already streamed. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { Analyzer } from '../analyzer/index.js';
import type { Stage3ChapterOutput } from '../handoff/schemas.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest, USER_SETTINGS_PATH } from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { isEndpointBusy, _resetEndpointBusyForTest } from '../analyzer/analyzer-concurrency.js';
import * as chapterPacing from '../analyzer/chapter-pacing.js';

const AUTHOR = 'Test Author';
const SERIES = 'Test Series';
const BOOK = 'Test Book';

/* #5801 — a spy over the real warmCapacityFor: the route's warm is observed, and its behaviour is the real one. */
const { warmSpy } = vi.hoisted(() => ({ warmSpy: vi.fn() }));
vi.mock('../analyzer/capacity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/capacity.js')>();
  warmSpy.mockImplementation(actual.warmCapacityFor);
  return { ...actual, warmCapacityFor: warmSpy };
});

let workspaceRoot: string;
let app: Express;
let bookId: string;
let manuscriptId: string;

/* The fake analyzer's runStage3Chapter — each test swaps its implementation.
   `engineState` lets a test flip the reported engine to 'local' so the chunker
   derives a finite, num_ctx-bound budget and a large chapter splits. */
const { runStage3, engineState: instructEngineState } = vi.hoisted(() => ({
  runStage3: vi.fn(),
  engineState: {
    engine: 'gemini' as 'gemini' | 'local',
    selectError: null as Error | null,
    model: 'test-model' as string,
    fallbackModel: null as string | null,
    fallbackEngine: null as 'gemini' | 'local' | 'openai' | null,
    activate: false,
    wrap: null as ((target: Analyzer) => Analyzer) | null, // #5625 — a test puts the real FallbackAnalyzer around the recording fake
  },
}));

const { instructMarks, instructReleases } = vi.hoisted(() => ({ instructMarks: [] as string[][], instructReleases: { count: 0 } }));

vi.mock('../analyzer/analyzer-concurrency.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/analyzer-concurrency.js')>();
  return {
    ...actual,
    markEndpointRunActive: (ids: readonly string[]) => {
      instructMarks.push([...ids]);
      const release = actual.markEndpointRunActive(ids);
      return () => {
        instructReleases.count += 1;
        release();
      };
    },
  };
});

vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/select-analyzer.js')>();
  const fakeAnalyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter: () => Promise.reject(new Error('not used')),
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: (m, c, p, call) => runStage3(m, c, p, call),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return {
    ...actual,
    selectAnalyzerForPhase: () => {
      if (instructEngineState.selectError) throw instructEngineState.selectError;
      return {
        analyzer: instructEngineState.wrap ? instructEngineState.wrap(fakeAnalyzer) : fakeAnalyzer,
        engine: instructEngineState.engine,
        model: instructEngineState.model,
        fallbackModel: instructEngineState.fallbackModel,
        fallbackEngine: instructEngineState.fallbackEngine,
      };
    },
  };
});

function bookDir(): string {
  return join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK);
}

function writeBook(sentences: unknown[] | null, chapters: unknown[] = []): void {
  const dir = bookDir();
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId,
      title: BOOK,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: 1,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters,
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [] }));
  if (sentences) {
    writeFileSync(
      join(dir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({ sentences }),
    );
  }
}

/** Parse an SSE response body into the array of JSON `data:` payloads. */
function parseSse(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice('data: '.length)));
}

const SENTENCES = [
  { id: 1, chapterId: 1, characterId: 'narrator', text: 'The room was quiet.' },
  { id: 2, chapterId: 1, characterId: 'wren', text: '"Get down!"' },
  { id: 3, chapterId: 2, characterId: 'marlow', text: '"It will be okay," he whispered.' },
];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-instruct-annotation-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* #2083 — sequential awaits, not Promise.all: a Promise.all of dynamic
     imports here races the async vi.mock factory above (module-under-test can
     receive the real binding instead of the mock). Measured latent for this
     file — 0 failures in 14 runs (#2083's own survey) — not the live
     ~2-in-5 rate, which belongs to voices.test.ts, a different file already
     fixed under #2046. */
  const { instructAnnotationRouter } = await import('./instruct-annotation.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, BOOK);
  manuscriptId = `m_${bookId}`;
  app = express();
  app.use(express.json());
  app.use('/api/books', instructAnnotationRouter);
});

beforeEach(() => {
  runStage3.mockReset();
  instructEngineState.engine = 'gemini';
  instructEngineState.selectError = null;
  delete process.env.ANALYZER_NUM_CTX;
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('POST /api/books/:bookId/instruct-annotation', () => {
  it('streams per-chapter annotation events with Stage-3 fields and a final result', async () => {
    writeBook(SENTENCES);
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> => {
      if (chapterId === 1)
        return Promise.resolve({
          annotations: [{ sentenceId: 2, instruct: 'urgent, sharp', vocalization: false }],
        });
      return Promise.resolve({
        annotations: [{ sentenceId: 3, text: '[whispers]', instruct: 'whisper softly', vocalization: true }],
      });
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    const annotations = events.filter((e) => e.kind === 'annotation');
    expect(annotations).toEqual([
      {
        kind: 'annotation',
        chapterId: 1,
        annotations: [{ sentenceId: 2, instruct: 'urgent, sharp', vocalization: false }],
      },
      {
        kind: 'annotation',
        chapterId: 2,
        annotations: [{ sentenceId: 3, text: '[whispers]', instruct: 'whisper softly', vocalization: true }],
      },
    ]);

    const result = events.find((e) => e.kind === 'result');
    expect(result).toMatchObject({ done: true, annotatedChapters: 2, totalAnnotations: 2 });
  });

  it('sends the already-attributed sentences in the prompt and never asks for re-attribution', async () => {
    writeBook(SENTENCES);
    runStage3.mockResolvedValue({ annotations: [] });

    await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});

    // Chapter 1 call should carry both ch-1 sentences in the prompt.
    const ch1Call = runStage3.mock.calls.find((c) => c[1] === 1);
    expect(ch1Call).toBeTruthy();
    const prompt = ch1Call![2] as string;
    expect(prompt).toContain('"sentenceId": 1');
    expect(prompt).toContain('"sentenceId": 2');
    expect(prompt).toContain('"characterId": "wren"');
    // The output contract carries no characterId — re-attribution is impossible.
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    for (const e of parseSse(res.text).filter((e) => e.kind === 'annotation')) {
      for (const a of e.annotations as Array<Record<string, unknown>>) {
        expect(a).not.toHaveProperty('characterId');
      }
    }
  });

  it('emits a no_attribution error when the book has no attributed sentences', async () => {
    writeBook(null); // no manuscript-edits.json, no cache
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'error' && e.code === 'no_attribution')).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(runStage3).not.toHaveBeenCalled();
  });

  it('404s for an unknown book', async () => {
    const res = await request(app).post(`/api/books/does-not-exist/instruct-annotation`).send({});
    expect(res.status).toBe(404);
  });

  it('skips chapters the user excluded from narration', async () => {
    writeBook(SENTENCES, [
      { id: 1, title: 'One', slug: 'one' },
      { id: 2, title: 'Two', slug: 'two', excluded: true },
    ]);
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> =>
      Promise.resolve({
        annotations:
          chapterId === 1
            ? [{ sentenceId: 2, instruct: 'sharp' }]
            : [{ sentenceId: 3, vocalization: true }],
      }),
    );

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(res.status).toBe(200);

    // The analyzer is only called for the included chapter, never the excluded one.
    const calledChapters = runStage3.mock.calls.map((c) => c[1]);
    expect(calledChapters).toContain(1);
    expect(calledChapters).not.toContain(2);

    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 1)).toBe(true);
    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 2)).toBe(false);
  });

  it('scopes the pass to a single chapter when chapterId is provided', async () => {
    writeBook(SENTENCES);
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> =>
      Promise.resolve({
        annotations:
          chapterId === 1
            ? [{ sentenceId: 2, instruct: 'sharp' }]
            : [{ sentenceId: 3, instruct: 'soft' }],
      }),
    );

    const res = await request(app)
      .post(`/api/books/${bookId}/instruct-annotation`)
      .send({ chapterId: 2 });
    expect(res.status).toBe(200);

    expect(runStage3.mock.calls.map((c) => c[1])).toEqual([2]);
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 2)).toBe(true);
    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 1)).toBe(false);
    expect(events.find((e) => e.kind === 'result')).toMatchObject({ annotatedChapters: 1 });
  });

  it('emits no_attribution when the requested chapterId is absent/excluded', async () => {
    writeBook(SENTENCES);
    const res = await request(app)
      .post(`/api/books/${bookId}/instruct-annotation`)
      .send({ chapterId: 999 });
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'error' && e.code === 'no_attribution')).toBe(true);
    expect(runStage3).not.toHaveBeenCalled();
  });

  it('on mid-pass daily-quota exhaustion, keeps already-streamed chapters and stops with quota_exhausted', async () => {
    writeBook(SENTENCES);
    const { DailyQuotaExhaustedError } = await import('../analyzer/rate-limit.js');
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> => {
      if (chapterId === 1) return Promise.resolve({ annotations: [{ sentenceId: 2, instruct: 'urgent' }] });
      return Promise.reject(new DailyQuotaExhaustedError('test-model', new Date('2099-01-01')));
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);

    // Chapter 1 annotation survived.
    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 1)).toBe(true);
    // Quota error reported; no success result.
    expect(events.some((e) => e.kind === 'error' && e.code === 'quota_exhausted')).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
  });

  it('a reasoning overflow stops the pass like a daily quota: keeps streamed chapters, one analyzer-reasoning-overflow error, no chapter-failed (#3084 P20)', async () => {
    writeBook(SENTENCES);
    const { AnalyzerReasoningOverflowError } = await import('../analyzer/errors.js');
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> => {
      if (chapterId === 1) return Promise.resolve({ annotations: [{ sentenceId: 2, instruct: 'urgent' }] });
      return Promise.reject(new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100));
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);

    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 1)).toBe(true);
    const err = events.find((e) => e.kind === 'error');
    expect(err).toMatchObject({ code: 'analyzer-reasoning-overflow', model: 'gemini-3.6-flash' });
    expect(String(err?.remediation)).toContain('Gemini max output tokens');
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
  });

  it('a single chapter failure does not abort the rest of the pass', async () => {
    writeBook(SENTENCES);
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> => {
      if (chapterId === 1) return Promise.reject(new Error('flaky chapter'));
      return Promise.resolve({ annotations: [{ sentenceId: 3, vocalization: true }] });
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'chapter-failed' && e.chapterId === 1)).toBe(true);
    expect(events.some((e) => e.kind === 'annotation' && e.chapterId === 2)).toBe(true);
    expect(events.find((e) => e.kind === 'result')).toMatchObject({ annotatedChapters: 1 });
  });

  it('a chapter-failed frame for an endpoint 404 carries the Base URL hint (M4)', async () => {
    writeBook(SENTENCES);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { AnalyzerHttpError, ENDPOINT_404_BASE_URL_HINT } = await import('../analyzer/errors.js');
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> => {
      if (chapterId === 1) return Promise.reject(new AnalyzerHttpError('openai', 404, '404 page not found', 'Endpoint m returned 404: 404 page not found'));
      return Promise.resolve({ annotations: [{ sentenceId: 3, vocalization: true }] });
    });
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    quiet.mockRestore();
    const failed = parseSse(res.text).find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
    expect(failed?.message).toBe(`Endpoint m returned 404: 404 page not found ${ENDPOINT_404_BASE_URL_HINT}`);
  });

  it('a chapter-failed frame for a node fs error carries the curated sentence, never the path (#4236)', async () => {
    writeBook(SENTENCES);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fsErr = () =>
      Object.assign(
        new Error("EBUSY: resource busy or locked, open 'C:\\Users\\someone\\books\\The Quota\\.audiobook\\state.json'"),
        { code: 'EBUSY', syscall: 'open', path: 'C:\\Users\\someone\\books\\The Quota\\.audiobook\\state.json' },
      );
    runStage3.mockImplementation((_m, chapterId): Promise<Stage3ChapterOutput> => {
      if (chapterId === 1) return Promise.reject(fsErr());
      return Promise.resolve({ annotations: [{ sentenceId: 3, vocalization: true }] });
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    quiet.mockRestore();
    const failed = parseSse(res.text).find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
    expect(failed?.message).toBe('Files could not be read or written right now. Try again.');
    expect(res.text).not.toContain('Quota');
    expect(res.text).not.toContain('state.json');
  });

  it('chunks a large chapter across calls and emits each sentence annotation exactly once', async () => {
    // Force local engine + small num_ctx → chapterChunkBudget derives a finite budget
    // that splits a large chapter into ≥2 chunks (gemini's MAX_SAFE_INTEGER never splits).
    instructEngineState.engine = 'local';
    process.env.ANALYZER_NUM_CTX = '400'; // → budget Math.max(2000, min(24000, 560)) = 2000

    // ~800-char sentences: 2 per chunk under the 2000-char budget.
    const longText = 'B'.repeat(800);
    const chapterSentences = Array.from({ length: 12 }, (_, i) => ({
      id: 300 + i,
      chapterId: 30,
      characterId: 'narrator',
      text: longText,
    }));
    writeBook(chapterSentences);

    // Each call returns one annotation per sentenceId present in the prompt (core + context),
    // so without ownership filtering an overlapped sentence would be emitted by >1 chunk.
    runStage3.mockImplementation((_m, _c, prompt: string): Promise<Stage3ChapterOutput> => {
      const ids = [...prompt.matchAll(/"sentenceId":\s*(\d+)/g)].map((m) => Number(m[1]));
      return Promise.resolve({
        annotations: ids.map((sentenceId) => ({ sentenceId, instruct: 'test' })),
      });
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    // The chapter split → analyzer was called more than once.
    expect(runStage3.mock.calls.length).toBeGreaterThan(1);

    // Zero chapter-failed events (no truncation).
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);

    // Union of emitted sentenceIds == chapter sentence ids, each exactly once.
    const emittedIds = events
      .filter((e) => e.kind === 'annotation')
      .flatMap((e) => (e.annotations as Array<{ sentenceId: number }>).map((a) => a.sentenceId));
    const expectedIds = chapterSentences.map((s) => s.id);
    expect([...emittedIds].sort((a, b) => a - b)).toEqual(expectedIds);
    expect(new Set(emittedIds).size).toBe(emittedIds.length); // no duplicates

    expect(events.some((e) => e.kind === 'result')).toBe(true);
  });

  it('carries chapterIndex/totalChapters on every phase event, and estRemainingMs only from the 2nd chapter onward', async () => {
    writeBook(SENTENCES); // 2 chapters
    runStage3.mockImplementation(async (_m, chapterId): Promise<Stage3ChapterOutput> => {
      await new Promise((r) => setTimeout(r, 20));
      return chapterId === 1
        ? { annotations: [{ sentenceId: 2 }] }
        : { annotations: [{ sentenceId: 3 }] };
    });

    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterId === 'number');

    expect(phases[0]).toMatchObject({ chapterIndex: 1, totalChapters: 2 });
    expect(phases[0].estRemainingMs).toBeUndefined();
    expect(phases[1]).toMatchObject({ chapterIndex: 2, totalChapters: 2 });
    expect(typeof phases[1].estRemainingMs).toBe('number');
  });

  it('drops the "— chapter N" suffix from the phase label', async () => {
    writeBook(SENTENCES);
    runStage3.mockResolvedValue({ annotations: [] });
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterId === 'number');
    expect(phases.every((e) => e.label === 'Detecting instruct')).toBe(true);
  });

  it('a failed chapter still contributes its wall-clock duration to the next chapter estimate', async () => {
    writeBook(SENTENCES);
    runStage3.mockImplementation(async (_m, chapterId): Promise<Stage3ChapterOutput> => {
      await new Promise((r) => setTimeout(r, 20));
      if (chapterId === 1) throw new Error('flaky chapter');
      return { annotations: [{ sentenceId: 3 }] };
    });
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterId === 'number');
    expect(typeof phases[1].estRemainingMs).toBe('number');
  });

  it('an endpoint that is not configured ends the instruct stream with analyzer-endpoint-missing, before any analyzer call (#3084 P23)', async () => {
    writeBook(SENTENCES);
    const { AnalyzerEndpointMissingError } = await import('../analyzer/errors.js');
    instructEngineState.selectError = new AnalyzerEndpointMissingError('gone', 'run-pick');
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:gone::m' });
    expect(res.status).toBe(200);
    expect(parseSse(res.text).find((e) => e.kind === 'error')).toMatchObject({ kind: 'error', code: 'analyzer-endpoint-missing' });
    expect(runStage3).not.toHaveBeenCalled();
  });

  it('any other selection error ends the instruct stream with its classified code instead of escaping the handler (#3084 P23)', async () => {
    writeBook(SENTENCES);
    instructEngineState.selectError = new Error('misconfigured engine: missing GEMINI_API_KEY');
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(res.status).toBe(200);
    expect(parseSse(res.text).find((e) => e.kind === 'error')).toMatchObject({
      kind: 'error',
      code: 'unknown',
      message: 'misconfigured engine: missing GEMINI_API_KEY',
    });
    expect(runStage3).not.toHaveBeenCalled();
  });

  it('a key-origin selection error (not an endpoint miss) is sent as a classified auth event on the open instruct stream, never rethrown (#3084 P23)', async () => {
    writeBook(SENTENCES);
    const { AnalyzerKeyOriginError } = await import('../analyzer/errors.js');
    instructEngineState.selectError = new AnalyzerKeyOriginError('run-pick', 'Run Pick');
    const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(res.status).toBe(200);
    expect(parseSse(res.text).find((e) => e.kind === 'error')).toMatchObject({ kind: 'error', code: 'auth' });
    expect(runStage3).not.toHaveBeenCalled();
  });

  it('#3084 — refuses a model on a deleted endpoint before the instruct analyzer is called', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [] });
    try {
      const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:gone::m' });
      expect(parseSse(res.text)).toContainEqual(expect.objectContaining({ kind: 'error', code: 'analyzer-endpoint-missing' }));
      expect(runStage3).not.toHaveBeenCalled();
    } finally {
      _resetUserSettingsCache();
    }
  });

  it('#3084 N7 — reads saved settings before the checks, so a saved endpoint passes them on a cold cache (after a restart)', async () => {
    writeBook(SENTENCES);
    writeFileSync(
      USER_SETTINGS_PATH,
      JSON.stringify({
        analyzerEndpoints: [{ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'any', contextTokens: 32768 }],
      }),
    );
    _resetUserSettingsCache(); // nothing cached, exactly as after a server restart
    try {
      const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:lab::m' });
      expect(parseSse(res.text)).not.toContainEqual(expect.objectContaining({ code: 'analyzer-endpoint-missing' }));
      expect(runStage3).toHaveBeenCalled();
    } finally {
      rmSync(USER_SETTINGS_PATH, { force: true });
      _resetUserSettingsCache();
    }
  });

  it('#3084 P1 — an instruct pass on an endpoint holds it busy for the whole pass, including the gaps between chapter calls, and releases it at the end', async () => {
    writeBook(SENTENCES);
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] }); // Task 3c.10's checks must pass
    instructEngineState.model = 'openai:lab::m';
    instructMarks.length = 0;
    instructReleases.count = 0;
    /* Sampled INSIDE every chapter call: the mark must already be held at the first call and
       still be held at the second, i.e. across the gap between them. */
    const busyDuringCalls: boolean[] = [];
    runStage3.mockImplementation(async () => {
      busyDuringCalls.push(isEndpointBusy('lab'));
      return { annotations: [] };
    });
    try {
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:lab::m' });
      expect(busyDuringCalls).toEqual([true, true]);
      expect(instructMarks).toEqual([['lab']]);
      expect(instructReleases.count).toBe(1);
      expect(isEndpointBusy('lab')).toBe(false);
    } finally {
      instructEngineState.model = 'test-model';
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 A4 — a throw between selection and the chapter loop does not leak the endpoint mark', async () => {
    writeBook(SENTENCES);
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    const spare = analyzerEndpointSchema.parse({ id: 'spare', name: 'Spare', baseUrl: 'http://127.0.0.1:8081/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab, spare] }); // the saved target: later chapters are sized for it
    instructEngineState.model = 'openai:lab::m';
    /* The window A4 names: buildCharsByChapter runs after selection and before the try. */
    const spy = vi.spyOn(chapterPacing, 'buildCharsByChapter').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    try {
      /* The synchronous throw happens after headers are flushed (SSE), so Express 5 forwards
         it to the default error handler, which destroys the socket — supertest sees that as a
         connection error, not a response. The server-side throw (and the mark leak it would
         cause) has already happened by the time that rejection surfaces, so swallow it here;
         the assertion below is what this case is actually proving. */
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:lab::m' }).catch(() => {});
      expect(isEndpointBusy('lab')).toBe(false);
    } finally {
      spy.mockRestore();
      instructEngineState.model = 'test-model';
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 P30 — an instruct pass marks its fallback endpoint only once the fallback activates', async () => {
    writeBook(SENTENCES);
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    const spare = analyzerEndpointSchema.parse({ id: 'spare', name: 'Spare', baseUrl: 'http://127.0.0.1:8081/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab, spare] }); // the saved target: later chapters are sized for it
    instructEngineState.model = 'openai:lab::m';
    instructEngineState.fallbackModel = 'openai:spare::m';
    instructEngineState.fallbackEngine = 'openai';
    runStage3.mockImplementation(async (_m: string, _c: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      if (instructEngineState.activate) call.onFallback?.({ reason: 'switched' });
      return { annotations: [] };
    });
    try {
      instructMarks.length = 0;
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:lab::m' });
      expect(instructMarks).toEqual([['lab']]);

      instructEngineState.activate = true;
      instructMarks.length = 0;
      instructReleases.count = 0;
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:lab::m' });
      expect(instructMarks).toEqual([['lab'], ['spare']]);
      expect(instructReleases.count).toBe(2);
      expect(isEndpointBusy('spare')).toBe(false);
    } finally {
      instructEngineState.model = 'test-model';
      instructEngineState.fallbackModel = null;
      instructEngineState.fallbackEngine = null;
      instructEngineState.activate = false;
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 wave 3d review — after the pass switches to a smaller fallback target, the next chapter is chunked for the target', async () => {
    process.env.ANALYZER_NUM_CTX = '400'; // the local target's budget: 2000 chars; the gemini primary never splits
    instructEngineState.fallbackModel = 'qwen3.5:4b';
    instructEngineState.fallbackEngine = 'local';
    const chapter = (chapterId: number, base: number) =>
      Array.from({ length: 12 }, (_, i) => ({ id: base + i, chapterId, characterId: 'narrator', text: 'C'.repeat(800) }));
    writeBook([...chapter(1, 100), ...chapter(2, 200)]);
    const callsByChapter = new Map<number, number>();
    let switched = false;
    runStage3.mockImplementation(async (_m: string, chapterId: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      callsByChapter.set(chapterId, (callsByChapter.get(chapterId) ?? 0) + 1);
      if (!switched) {
        switched = true;
        call.onFallback?.({ reason: 'switched' });
      }
      return { annotations: [] };
    });
    try {
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
      expect(callsByChapter.get(1)).toBe(1); // sized for the primary, before the switch
      expect(callsByChapter.get(2)).toBeGreaterThan(1); // sized for the target, after it
    } finally {
      instructEngineState.fallbackModel = null;
      instructEngineState.fallbackEngine = null;
    }
  });

  it('#5625 — a local primary on a 16384 window is chunked unreserved (22937 chars): a 15000-char chapter is one call', async () => {
    instructEngineState.engine = 'local';
    process.env.ANALYZER_NUM_CTX = '16384';
    writeBook(Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, chapterId: 1, characterId: 'narrator', text: 'C'.repeat(1250) })));
    runStage3.mockResolvedValue({ annotations: [] });
    await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(runStage3).toHaveBeenCalledTimes(1);
  });

  it('#5625 — after the switch to a 16384 local target, the next chapter is chunked under the output-aware cap (6192 chars)', async () => {
    process.env.ANALYZER_NUM_CTX = '16384';
    instructEngineState.fallbackModel = 'qwen3.5:4b';
    instructEngineState.fallbackEngine = 'local';
    const chapter = (chapterId: number, base: number) =>
      Array.from({ length: 12 }, (_, i) => ({ id: base + i, chapterId, characterId: 'narrator', text: 'C'.repeat(1250) }));
    writeBook([...chapter(1, 100), ...chapter(2, 200)]);
    const callsByChapter = new Map<number, number>();
    let switched = false;
    runStage3.mockImplementation(async (_m: string, chapterId: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      callsByChapter.set(chapterId, (callsByChapter.get(chapterId) ?? 0) + 1);
      if (!switched) {
        switched = true;
        call.onFallback?.({ reason: 'switched' });
      }
      return { annotations: [] };
    });
    try {
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
      expect(callsByChapter.get(1)).toBe(1); // the gemini primary is never split
      expect(callsByChapter.get(2)).toBeGreaterThanOrEqual(3); // 15000 chars of body / 6192 per chunk
    } finally {
      instructEngineState.fallbackModel = null;
      instructEngineState.fallbackEngine = null;
    }
  });

  it('#3084 wave 3d review pass 4 (K) — a tagless Ollama target ("llama3") is chunked for Ollama after the switch, not for Gemini', async () => {
    process.env.ANALYZER_NUM_CTX = '400'; // the local target's budget: 2000 chars; the gemini primary never splits
    instructEngineState.fallbackModel = 'llama3'; // no ":" — an id the model-id rule reads as Gemini
    instructEngineState.fallbackEngine = 'local';
    const chapter = (chapterId: number, base: number) =>
      Array.from({ length: 12 }, (_, i) => ({ id: base + i, chapterId, characterId: 'narrator', text: 'C'.repeat(800) }));
    writeBook([...chapter(1, 100), ...chapter(2, 200)]);
    const callsByChapter = new Map<number, number>();
    let switched = false;
    runStage3.mockImplementation(async (_m: string, chapterId: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      callsByChapter.set(chapterId, (callsByChapter.get(chapterId) ?? 0) + 1);
      if (!switched) {
        switched = true;
        call.onFallback?.({ reason: 'switched' });
      }
      return { annotations: [] };
    });
    try {
      await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
      expect(callsByChapter.get(1)).toBe(1); // sized for the primary, before the switch
      expect(callsByChapter.get(2)).toBeGreaterThan(1); // sized for the target, after it
    } finally {
      instructEngineState.fallbackModel = null;
      instructEngineState.fallbackEngine = null;
    }
  });

  it('#5625 — the chapter the switch happens in is re-chunked for the 16384 target: real FallbackAnalyzer + guard, no chapter-failed', async () => {
    /* Imported here, not at the top: loading the analyzer barrel before beforeAll sets WORKSPACE_DIR pins the workspace root. */
    const { FallbackAnalyzer, targetInputGuard } = await import('../analyzer/index.js');
    const { AnalyzerUnreachableError } = await import('../analyzer/errors.js');
    process.env.ANALYZER_NUM_CTX = '16384'; // the local target: output-aware cap 6192 chars; the 32768 primary takes the 10000-char chapter whole
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
    instructEngineState.model = 'openai:lab::m';
    instructEngineState.fallbackModel = 'qwen3.5:4b';
    instructEngineState.fallbackEngine = 'local';
    instructEngineState.wrap = (target) =>
      new FallbackAnalyzer(
        { ...target, runStage3Chapter: () => Promise.reject(new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai')) },
        target,
        undefined,
        targetInputGuard({ engine: 'local', model: 'qwen3.5:4b' }),
      );
    writeBook(Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, chapterId: 1, characterId: 'narrator', text: 'C'.repeat(1000) })));
    const bodies: number[] = [];
    runStage3.mockImplementation(async (_m: string, _c: number, _p: string, call: { inputBody?: string }) => {
      bodies.push(call.inputBody?.length ?? 0);
      return { annotations: [] };
    });
    try {
      const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({ model: 'openai:lab::m' });
      const events = parseSse(res.text);
      expect(events.filter((e) => e.kind === 'chapter-failed')).toEqual([]);
      expect(bodies.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...bodies)).toBeLessThanOrEqual(6192);
    } finally {
      instructEngineState.model = 'test-model';
      instructEngineState.fallbackModel = null;
      instructEngineState.fallbackEngine = null;
      instructEngineState.wrap = null;
      _resetUserSettingsCache();
    }
  });

  describe('#5625 — re-chunk of the switching chapter (real FallbackAnalyzer + guard, 16384 target)', () => {
    const idsIn = (text: string): number[] => [...text.matchAll(/"sentenceId":\s*(\d+)/g)].map((m) => Number(m[1]));
    const sentenceOf = (id: number, chapterId: number, len: number) => ({ id, chapterId, characterId: 'narrator', text: `S${id} ` + 'C'.repeat(len) });
    /* The primary serves its first call, then goes unreachable; the target records every call. */
    const withSwitch = async (
      book: ReturnType<typeof sentenceOf>[],
      primaryServes: number,
      body: object,
    ): Promise<{ primary: string[]; target: Array<{ chapterId: number; prompt: string; body: string }>; events: Array<Record<string, unknown>> }> => {
      const { FallbackAnalyzer, targetInputGuard } = await import('../analyzer/index.js');
      const { AnalyzerUnreachableError } = await import('../analyzer/errors.js');
      process.env.ANALYZER_NUM_CTX = '16384'; // the target's output-aware cap is 6192 chars
      const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
      _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
      instructEngineState.model = 'openai:lab::m';
      instructEngineState.fallbackModel = 'qwen3.5:4b';
      instructEngineState.fallbackEngine = 'local';
      const primary: string[] = [];
      let served = 0;
      /* The re-chunk loop runs only in microtasks, so a regression (dropping `!primarySized`) would
         hang past vitest's timeout instead of failing. Bound the guard calls so it fails fast, named. */
      const realGuard = targetInputGuard({ engine: 'local', model: 'qwen3.5:4b' });
      let guardCalls = 0;
      const boundedGuard: typeof realGuard = (...args) => {
        guardCalls += 1;
        if (guardCalls > 200) throw new Error('re-chunk loop did not terminate: guard called more than 200 times');
        return realGuard(...args);
      };
      instructEngineState.wrap = (target) =>
        new FallbackAnalyzer(
          {
            ...target,
            runStage3Chapter: async (...args: unknown[]) => {
              if (served >= primaryServes) throw new AnalyzerUnreachableError('connect ECONNREFUSED', 'openai');
              served += 1;
              primary.push((args[3] as { inputBody?: string }).inputBody ?? '');
              return { annotations: [] };
            },
          },
          target,
          undefined,
          boundedGuard,
        );
      writeBook(book);
      const target: Array<{ chapterId: number; prompt: string; body: string }> = [];
      runStage3.mockImplementation(async (_m: string, chapterId: number, prompt: string, call: { inputBody?: string }) => {
        target.push({ chapterId, prompt, body: call.inputBody ?? '' });
        return { annotations: [] };
      });
      try {
        const res = await request(app).post(`/api/books/${bookId}/instruct-annotation`).send(body);
        return { primary, target, events: parseSse(res.text) as Array<Record<string, unknown>> };
      } finally {
        instructEngineState.model = 'test-model';
        instructEngineState.fallbackModel = null;
        instructEngineState.fallbackEngine = null;
        instructEngineState.wrap = null;
        _resetUserSettingsCache();
      }
    };
    const longChapter = Array.from({ length: 70 }, (_, i) => sentenceOf(100 + i, 1, 1000));

    it('sends every sentence exactly once across a mid-chapter switch (primary serves chunk 0, then dies)', async () => {
      const { primary, target, events } = await withSwitch(longChapter, 1, { model: 'openai:lab::m' });
      expect(events.filter((e) => e.kind === 'chapter-failed')).toEqual([]);
      expect(primary).toHaveLength(1);
      expect(target.length).toBeGreaterThanOrEqual(2);
      const sent = [...primary, ...target.map((t) => t.body)].flatMap(idsIn).sort((a, b) => a - b);
      expect(sent).toEqual(longChapter.map((s) => s.id));
      expect(Math.max(...target.map((t) => t.body.length))).toBeLessThanOrEqual(6192);
    });

    it('gives the first target chunk after the switch the previous 3 sentences as context', async () => {
      const { target } = await withSwitch(longChapter, 1, { model: 'openai:lab::m' });
      const core = idsIn(target[0].body);
      const context = idsIn(target[0].prompt).filter((id) => id < core[0]);
      expect(context).toEqual([core[0] - 3, core[0] - 2, core[0] - 1]);
    });

    it('fails a chapter whose one sentence exceeds the target cap, and still annotates the next chapter', async () => {
      const book = [
        sentenceOf(100, 1, 1000),
        sentenceOf(101, 1, 7000), // over the 6192 cap on its own
        sentenceOf(102, 1, 1000),
        ...Array.from({ length: 4 }, (_, i) => sentenceOf(200 + i, 2, 1000)),
      ];
      const { target, events } = await withSwitch(book, 0, { model: 'openai:lab::m' });
      expect(events.filter((e) => e.kind === 'chapter-failed').map((e) => e.chapterId)).toEqual([1]);
      expect(target.some((t) => t.chapterId === 2)).toBe(true);
    });
  });});

/* #5801 step 4 — the pass awaits warmCapacityFor (learns the served context) before it sizes a chapter's chunks. */
describe('instruct-annotation learns the served context before sizing (#5801)', () => {
  const stubShow = () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (!String(url).endsWith('/api/show')) throw new Error('daemon not mocked');
      return new Response(JSON.stringify({ model_info: { 'arch.context_length': 8192 } }), { status: 200 });
    });
    const shows = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/show'));
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, shows };
  };
  beforeEach(async () => {
    warmSpy.mockClear();
    (await import('../analyzer/ollama-native-context.js'))._resetOllamaNativeContextForTest();
  });
  afterAll(() => vi.unstubAllGlobals());

  it('a local selection: warms with the active local selection, asking /api/show once', async () => {
    const { shows } = stubShow();
    instructEngineState.engine = 'local';
    writeBook(SENTENCES);
    runStage3.mockResolvedValue({ annotations: [] });
    await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(warmSpy).toHaveBeenCalled();
    expect(warmSpy.mock.calls[0][0]).toEqual({ engine: 'local', model: 'test-model' });
    expect(shows()).toHaveLength(1);
  });

  /* Review pass 1: the tests above only see the warm CALLED. Sizing must WAIT for it: a warm that is fired
     and not awaited sizes the first chapter against a cold cache, at the unclamped budget. */
  it('a local selection: the FIRST chapter is cut for the served 8192 window, not the cold 32768', async () => {
    stubShow();
    instructEngineState.engine = 'local';
    const big = Array.from({ length: 400 }, (_, i) => ({
      id: i + 1,
      chapterId: 1,
      characterId: 'narrator',
      text: `Sentence number ${i} of a long chapter that runs on and on.`,
    }));
    writeBook(big);
    runStage3.mockResolvedValue({ annotations: [] });
    await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    const prompts = runStage3.mock.calls.filter((c) => c[1] === 1).map((c) => (c[2] as string).length);
    /* 400 sentences / ~25k chars: 22 chunks of at most ~3.5k at the clamped budget (the cold 32768 cuts a handful). */
    expect(prompts.length).toBeGreaterThan(15);
    expect(Math.max(...prompts)).toBeLessThan(5000);
  });

  it('a gemini selection: no /api/show request is made', async () => {
    const { shows } = stubShow();
    instructEngineState.engine = 'gemini';
    writeBook(SENTENCES);
    runStage3.mockResolvedValue({ annotations: [] });
    await request(app).post(`/api/books/${bookId}/instruct-annotation`).send({});
    expect(warmSpy.mock.calls.every((c) => c[0].engine === 'gemini')).toBe(true);
    expect(shows()).toHaveLength(0);
  });
});
