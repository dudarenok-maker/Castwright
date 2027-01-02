/* fs-58 — integration tests for the script-review SSE route
   POST /api/books/:bookId/script-review.

   The analyzer is faked via vi.mock('../analyzer/select-analyzer.js') so no
   real LLM is hit. The route is the contract under test: it streams per-chapter
   `ops` events with the review operations, guards an unattributed book with a
   `no_attribution` error, and on mid-pass DailyQuotaExhaustedError emits a
   `quota_exhausted` error after the chapters it already streamed.
   When an optional `chapterId` is supplied in the body, only that chapter is
   reviewed (the analyzer is called exactly once). */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import type { Analyzer } from '../analyzer/index.js';
import { held } from '../test-utils/held-state.js';
import { _setUserSettingsCacheForTest, _resetUserSettingsCache, USER_SETTINGS_PATH } from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { _resetEndpointBusyForTest, isEndpointBusy } from '../analyzer/analyzer-concurrency.js';
import { isAnyAnalyzerRunBusy } from '../tts/design-lock.js';
import { AnalyzerKeyOriginError, AnalyzerTruncatedError } from '../analyzer/errors.js';
import type { ScriptReviewOutput } from '../handoff/schemas.js';
import type {
  buildReviewSentencesInput as BuildReviewSentencesInput,
  priorChapterBoundaryExchange as PriorChapterBoundaryExchange,
  buildScriptReviewChapterInbox as BuildScriptReviewChapterInbox,
  priorChapterIdFor as PriorChapterIdFor,
} from './script-review.js';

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
let buildReviewSentencesInput: typeof BuildReviewSentencesInput;
let priorChapterBoundaryExchange: typeof PriorChapterBoundaryExchange;
let buildScriptReviewChapterInbox: typeof BuildScriptReviewChapterInbox;
let priorChapterIdFor: typeof PriorChapterIdFor;

/* The fake analyzer's runScriptReviewChapter — each test swaps its implementation.
   `selectedEngine` lets a test flip the reported engine to 'local' (so the
   chunker derives a finite, num_ctx-bound budget and a large chapter splits);
   it defaults to 'gemini' so the existing single-call tests are unchanged. */
const { runReview, engineState, selectAnalyzerForPhaseMock, warmOllamaModelMock, unloadResidentOllamaMock, selectAnalyzerMock } = vi.hoisted(() => ({
  runReview: vi.fn(),
  engineState: { engine: 'gemini' as 'gemini' | 'local' },
  selectAnalyzerForPhaseMock: vi.fn(),
  warmOllamaModelMock: vi.fn(),
  /* Resolves immediately; the real one evicts every resident Ollama model. */
  unloadResidentOllamaMock: vi.fn(async () => {}),
  selectAnalyzerMock: vi.fn(),
}));

/* #3710 F5 — lets one test make the manuscript hydrate throw, to exercise a failure between
   the warm-fail endpoint switch and the review's try/finally. */
/* #6919 -- `holdNext` holds the book's state.json for the length of that one lookup. */
const { hydrateState } = vi.hoisted(() => ({
  hydrateState: { throwNext: false, holdNext: null as { path: string; once: boolean } | null },
}));
vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  const { heldRead } = await import('../test-utils/held-state.js');
  return { ...actual, readStateJsonWithRecovery: heldRead(actual.readStateJsonWithRecovery) };
});
vi.mock('../store/manuscripts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/manuscripts.js')>();
  return {
    ...actual,
    getOrHydrateManuscript: (...args: Parameters<typeof actual.getOrHydrateManuscript>) => {
      if (hydrateState.throwNext) {
        hydrateState.throwNext = false;
        throw new Error('hydrate exploded');
      }
      const hold = hydrateState.holdNext;
      if (hold) {
        hydrateState.holdNext = null;
        actual.removeManuscript(args[0]);
        (hold.once ? held.once : held.always).add(hold.path);
        return actual.getOrHydrateManuscript(...args).finally(() => held.clear());
      }
      return actual.getOrHydrateManuscript(...args);
    },
  };
});

const { reviewMarks, reviewReleases } = vi.hoisted(() => ({ reviewMarks: [] as string[][], reviewReleases: { count: 0 } }));

vi.mock('../analyzer/analyzer-concurrency.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/analyzer-concurrency.js')>();
  return {
    ...actual,
    markEndpointRunActive: (ids: readonly string[]) => {
      reviewMarks.push([...ids]);
      const release = actual.markEndpointRunActive(ids);
      return () => {
        reviewReleases.count += 1;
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
    runScriptReviewChapter: (m, c, p, call) => runReview(m, c, p, call),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return {
    ...actual,
    selectAnalyzerForPhase: selectAnalyzerForPhaseMock.mockImplementation(() => ({
      analyzer: fakeAnalyzer,
      engine: engineState.engine,
      model: 'test-model',
      fallbackModel: null,
      fallbackEngine: null,
    })),
  };
});

/* Task 6 — warm step + Gemini-switch. `warmOllamaModel` is mocked so tests
   control the warm outcome without a real Ollama daemon; `selectAnalyzer`
   (the RE-selection `switchToFallback` performs) is mocked too so the
   post-fallback analyzer instance is the SAME fake analyzer wired to
   `runReview`, not a real GeminiAnalyzer that would attempt a network call.

   `unloadResidentOllama` MUST be mocked too. This factory spreads
   `importOriginal`, so overriding only `warmOllamaModel` left the real one in
   place — and script-review.ts's teardown (`pinnedLocal` →
   `!isAnyAnalyzerRunBusy()` → `void unloadResidentOllama()`) calls it. On any
   box with a live daemon that meant a real /api/tags probe followed by a real
   `keep_alive: 0` /api/generate against EVERY resident model: running this
   unit test evicted the developer's analyzer model, and would evict the model
   out from under a long analysis run in progress. Same leak shape as the one
   closed in ollama-vram-sample.test.ts. */
vi.mock('./ollama-health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ollama-health.js')>();
  return {
    ...actual,
    warmOllamaModel: warmOllamaModelMock,
    unloadResidentOllama: unloadResidentOllamaMock,
  };
});

vi.mock('../analyzer/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/index.js')>();
  const fakeAnalyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter: () => Promise.reject(new Error('not used')),
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: (m, c, p, call) => runReview(m, c, p, call),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return {
    ...actual,
    selectAnalyzer: selectAnalyzerMock.mockImplementation((opts?: { model?: string; engine?: string }) => ({
      analyzer: fakeAnalyzer,
      engine: opts?.engine ?? 'gemini',
      model: opts?.model ?? 'gemini-fallback-model',
      fallbackModel: null,
      fallbackEngine: null,
    })),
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
      /* Task 6 (#2246) — an unset book language must not silently review as
         English (the route now emits a per-chapter `chapter-failed` for a null
         language), so the positive-path fixture states English explicitly. */
      language: 'en',
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters,
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(dir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [{ id: 'wren', name: 'Wren', role: 'protagonist', color: '#ff0000' }],
    }),
  );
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

/** Fires a POST immediately and returns both the in-flight request (so a
    caller can `.abort()` it) and a promise that resolves once the response
    completes. A bare `request(app).post(...).send(...)` assigned to a
    variable does NOT actually dispatch — supertest/superagent defer the
    real HTTP send until the request is awaited or `.then()`/`.end()` is
    invoked — so a "kick off request A, sleep, then send request B" test
    would otherwise send both around the same tick instead of A first. */
function firePost(path: string, body: Record<string, unknown>): { req: request.Test; done: Promise<request.Response> } {
  const req = request(app).post(path).send(body);
  const done = new Promise<request.Response>((resolve, reject) => {
    req.end((err, res) => {
      if (err && !res) reject(err);
      else resolve(res as request.Response);
    });
  });
  return { req, done };
}

/** A deferred gate for a mocked async call under test (srv, #1960). Many
    tests need to hold a mocked `runReview`/`warmOllamaModel` call open while
    a second HTTP action (cancel, a conflicting POST, a GET /state read...)
    fires, then release it once that action is done. The old approach was a
    fixed wall-clock sleep guessing at "the request has registered and
    reached the gated call" — under filesystem/CPU contention 20ms isn't
    always enough, so the assertion after it fails for reasons unrelated to
    the contract under test. `entered` resolves the instant `enter()` runs
    (call it at the top of the mock body, before awaiting `gate`), giving a
    real signal to await instead. `release(value)` resolves `gate`. */
function makeGate<T>(): { entered: Promise<void>; enter: () => void; gate: Promise<T>; release: (v: T) => void } {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: (v: T) => void;
  const gate = new Promise<T>((resolve) => { release = resolve; });
  return { entered, enter, gate, release };
}

const SENTENCES = [
  { id: 1, chapterId: 1, characterId: 'narrator', text: 'The room was quiet.' },
  { id: 2, chapterId: 1, characterId: 'wren', text: '"Get down!"' },
  { id: 3, chapterId: 2, characterId: 'marlow', text: '"It will be okay," he whispered.' },
];

const CANNED_OPS: ScriptReviewOutput = {
  ops: [
    {
      id: 1,
      op: 'strip_tag',
      anchor: 'Get down',
      newText: '"Get down!"',
      rationale: 'Remove attribution tag',
    },
  ],
};

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-script-review-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* #2083 — sequential awaits, not Promise.all: a Promise.all of dynamic
     imports here races the async vi.mock factories above (module-under-test can
     receive the real binding instead of the mock). Measured latent for this
     file — 0 failures in 14 runs (#2083's own survey) — not the live
     ~2-in-5 rate, which belongs to voices.test.ts, a different file already
     fixed under #2046. */
  const {
    scriptReviewRouter,
    buildReviewSentencesInput: build,
    priorChapterBoundaryExchange: pcbe,
    buildScriptReviewChapterInbox: bsrci,
    priorChapterIdFor: pcif,
  } = await import('./script-review.js');
  const { makeBookId } = await import('../workspace/paths.js');
  buildReviewSentencesInput = build;
  priorChapterBoundaryExchange = pcbe;
  buildScriptReviewChapterInbox = bsrci;
  priorChapterIdFor = pcif;
  bookId = makeBookId(AUTHOR, SERIES, BOOK);
  manuscriptId = `m_${bookId}`;
  app = express();
  app.use(express.json());
  app.use('/api/books', scriptReviewRouter);
});

beforeEach(() => {
  runReview.mockReset();
  engineState.engine = 'gemini';
  delete process.env.ANALYZER_NUM_CTX;
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // Default: warm succeeds instantly so the existing local-engine tests
  // (which don't care about the warm step) are unaffected; individual
  // Task 6 tests override this per-case.
  warmOllamaModelMock.mockReset();
  warmOllamaModelMock.mockResolvedValue({ ok: true });
  selectAnalyzerMock.mockClear();
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('POST /api/books/:bookId/script-review', () => {
  it('streams per-chapter ops events and a final result', async () => {
    writeBook(SENTENCES);
    runReview.mockImplementation((_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.resolve(CANNED_OPS);
      return Promise.resolve({ ops: [] });
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    // A chunk with no owned ops emits no `ops` event (the chunker only sends
    // owned ops), so the empty chapter 2 produces no event — but is still counted.
    const opsEvents = events.filter((e) => e.kind === 'ops');
    expect(opsEvents).toHaveLength(1);
    expect(opsEvents[0]).toMatchObject({ kind: 'ops', chapterId: 1, ops: CANNED_OPS.ops });

    const result = events.find((e) => e.kind === 'result');
    expect(result).toMatchObject({ done: true, reviewedChapters: 2 });
  });

  it('skips excluded chapters on a whole-book review but honours an explicit per-chapter request', async () => {
    writeBook(SENTENCES, [
      { id: 1, title: 'One', slug: 'one' },
      { id: 2, title: 'Two', slug: 'two', excluded: true },
    ]);
    runReview.mockResolvedValue(CANNED_OPS);

    // Whole-book review: the excluded chapter 2 must be skipped.
    const whole = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(whole.status).toBe(200);
    const wholeChapters = runReview.mock.calls.map((c) => c[1]);
    expect(wholeChapters).toContain(1);
    expect(wholeChapters).not.toContain(2);

    // An explicit per-chapter request for the excluded chapter is still honoured.
    runReview.mockClear();
    const single = await request(app)
      .post(`/api/books/${bookId}/script-review`)
      .send({ chapterId: 2 });
    expect(single.status).toBe(200);
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(runReview.mock.calls[0][1]).toBe(2);
  });

  it('limits the pass to one chapter when chapterId is provided', async () => {
    writeBook(SENTENCES);
    runReview.mockResolvedValue(CANNED_OPS);

    const res = await request(app)
      .post(`/api/books/${bookId}/script-review`)
      .send({ chapterId: 1 });
    expect(res.status).toBe(200);

    // Analyzer called exactly once (for chapter 1 only)
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(runReview.mock.calls[0][1]).toBe(1);

    const events = parseSse(res.text);
    const opsEvents = events.filter((e) => e.kind === 'ops');
    expect(opsEvents).toHaveLength(1);
    expect(opsEvents[0]).toMatchObject({ kind: 'ops', chapterId: 1 });
  });

  it('emits a no_attribution error when the book has no attributed sentences', async () => {
    writeBook(null); // no manuscript-edits.json, no cache
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'error' && e.code === 'no_attribution')).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(runReview).not.toHaveBeenCalled();
  });

  it('emits a no_such_chapter error when a requested chapterId matches no attributed chapter', async () => {
    writeBook(SENTENCES); // book IS analysed — chapters 1 and 2 carry sentences
    const res = await request(app)
      .post(`/api/books/${bookId}/script-review`)
      .send({ chapterId: 99 }); // no such chapter
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'error' && e.code === 'no_such_chapter')).toBe(true);
    // Must NOT be conflated with the unanalysed-book code.
    expect(events.some((e) => e.kind === 'error' && e.code === 'no_attribution')).toBe(false);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(runReview).not.toHaveBeenCalled();
  });

  it('404s for an unknown book', async () => {
    const res = await request(app).post(`/api/books/does-not-exist/script-review`).send({});
    expect(res.status).toBe(404);
  });

  it('on mid-pass daily-quota exhaustion, keeps already-streamed chapters and stops with quota_exhausted', async () => {
    writeBook(SENTENCES);
    const { DailyQuotaExhaustedError } = await import('../analyzer/rate-limit.js');
    runReview.mockImplementation((_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.resolve(CANNED_OPS);
      return Promise.reject(new DailyQuotaExhaustedError('test-model', new Date('2099-01-01')));
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    // Chapter 1 ops survived.
    expect(events.some((e) => e.kind === 'ops' && e.chapterId === 1)).toBe(true);
    // Quota error reported; no success result.
    expect(events.some((e) => e.kind === 'error' && e.code === 'quota_exhausted')).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
  });

  it('a Gemini content-block (RECITATION) fast-fails the whole pass with content_blocked — no per-chapter grind', async () => {
    /* A gemini-* content-filter block is deterministic and whole-book-fatal:
       the same filter blocks every chapter identically. So the FIRST block must
       stop the run with one actionable terminal error, NOT emit a chapter-failed
       for chapter 1 and grind on to chapter 2 (the "frozen at 0%, no error"
       symptom this fixes). */
    writeBook(SENTENCES);
    const { GeminiContentBlockedError } = await import('../analyzer/errors.js');
    runReview.mockImplementation((): Promise<ScriptReviewOutput> =>
      Promise.reject(new GeminiContentBlockedError('gemini-3.1-flash-lite', 'RECITATION')),
    );

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    const err = events.find((e) => e.kind === 'error') as
      | { code?: string; message?: string; model?: string; remediation?: string }
      | undefined;
    expect(err?.code).toBe('content_blocked');
    expect(err?.message).toMatch(/RECITATION/); // the actionable reason
    expect(err?.model).toBe('gemini-3.1-flash-lite'); // the model that actually ran
    // No success result, and — crucially — no chapter-failed grind: it stopped at
    // the first block, so chapter 2 was never even attempted.
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
  });

  it('a reasoning overflow fast-fails the whole pass with analyzer-reasoning-overflow — no per-chapter grind (#3084 P20)', async () => {
    /* Same reasoning as the content block above: the same settings overflow
       again on every chunk, each time spending a full output budget on
       thinking, so the FIRST overflow stops the pass with one terminal error. */
    writeBook(SENTENCES);
    const { AnalyzerReasoningOverflowError } = await import('../analyzer/errors.js');
    runReview.mockImplementation((): Promise<ScriptReviewOutput> =>
      Promise.reject(new AnalyzerReasoningOverflowError('gemini', 'gemini-3.6-flash', 8100)),
    );

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    const err = events.find((e) => e.kind === 'error') as
      | { code?: string; message?: string; model?: string; remediation?: string }
      | undefined;
    expect(err?.code).toBe('analyzer-reasoning-overflow');
    expect(err?.model).toBe('gemini-3.6-flash');
    expect(err?.remediation).toContain('Gemini max output tokens');
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
  });

  /* Round-3 review Important Finding 5 — the detached job launch
     (`void runScriptReviewJob(...).finally(...)`) had no `.catch`, so a
     SYNCHRONOUS throw inside runScriptReviewJob (e.g. selectAnalyzerForPhase
     throwing on a misconfigured engine, BEFORE the analyzer is ever called)
     became an unhandled promise rejection: no error/SSE event was ever sent
     and res.end() was never called, hanging the client's request forever.
     The fix broadcasts a kind:'error' event and ends every subscriber's
     response. */
  it('when the job runner throws synchronously (e.g. a misconfigured analyzer engine), the SSE client receives a kind:"error" event instead of hanging', async () => {
    writeBook(SENTENCES);
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => {
      throw new Error('misconfigured engine: missing GEMINI_API_KEY');
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    /* #3084 P23 — a selection error carries its classified code, no longer internal_error. */
    expect(events.find((e) => e.kind === 'error')).toMatchObject({
      kind: 'error',
      code: 'unknown',
      message: 'misconfigured engine: missing GEMINI_API_KEY',
    });
    expect(runReview).not.toHaveBeenCalled();
  });

  /* #3174 (G2) — the same detached `.catch` handler above sent the rejected
     error's RAW `.message` straight to the client. For a
     LockAcquisitionTimeoutError that message embeds the lock KEY, which
     embeds an absolute workspace path (see the class's own doc comment in
     file-lock.ts) — exactly the class of leak CLAUDE.md's cast-lock section
     forbids on any client-facing surface. This also proves the detached
     rejection itself is fully contained: no unhandledRejection reaches the
     process, and the SSE response still ends normally. */
  it('when the job runner rejects with a lock-acquisition timeout, the client sees the curated sentence — never the raw key/path — and the response ends cleanly', async () => {
    writeBook(SENTENCES);
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_REQUEST_ERROR } = await import(
      '../workspace/file-lock.js'
    );
    const fakeAbsolutePath = 'C:/Users/someone/AudiobookWorkspace/books/Author/Series/Title';
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => {
      throw new LockAcquisitionTimeoutError(`cast:${fakeAbsolutePath}`, 10_000);
    });

    let unhandledRejection: unknown = null;
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
      expect(res.status).toBe(200);
      const events = parseSse(res.text);
      const err = events.find((e) => e.kind === 'error' && e.code === 'lock-contention') as
        | { message?: string }
        | undefined;
      expect(err).toBeDefined();
      expect(err?.message).toBe(LOCK_CONTENTION_REQUEST_ERROR);
      expect(err?.message).not.toContain(fakeAbsolutePath);
      expect(err?.message).not.toContain('withKeyLock');
      // The response actually ended — supertest's own await above wouldn't
      // resolve otherwise, but assert explicitly per the brief.
      expect(res.text.length).toBeGreaterThan(0);

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandledRejection).toBeNull();
    } finally {
      process.removeListener('unhandledRejection', onUnhandledRejection);
    }
  });

  it('a single chapter failure does not abort the rest of the pass', async () => {
    writeBook(SENTENCES);
    runReview.mockImplementation((_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.reject(new Error('flaky chapter'));
      // chapter 2 carries sentence id 3 — return an owned op so it visibly emits.
      return Promise.resolve({
        ops: [{ id: 3, op: 'strip_tag', anchor: 'okay', newText: '"It will be okay."', rationale: 'r' }],
      });
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'chapter-failed' && e.chapterId === 1)).toBe(true);
    expect(events.some((e) => e.kind === 'ops' && e.chapterId === 2)).toBe(true);
    // Each chapter is counted once after its chunk loop, so a chapter whose only
    // chunk failed still counts as reviewed (both chapters here = 2).
    const result = events.find((e) => e.kind === 'result') as
      | { reviewedChapters?: number; failedChapters?: Array<{ chapterId: number }> }
      | undefined;
    expect(result).toMatchObject({ reviewedChapters: 2 });
    // Part 3 — the partial failure is carried on the (successful) result, not
    // swallowed: chapter 1 is listed even though chapter 2 produced ops.
    expect(result?.failedChapters).toEqual([{ chapterId: 1, message: expect.stringContaining('flaky chapter') }]);
  });

  it('Part 3 — EVERY chapter fails (zero ops) → terminal review_failed error, not a silent empty result', async () => {
    writeBook(SENTENCES);
    runReview.mockImplementation(() => Promise.reject(new Error('model exploded')));

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    // No silent empty result — a terminal error the panel can show + Retry on.
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    const err = events.find((e) => e.kind === 'error') as
      | { code?: string; failedChapters?: Array<{ chapterId: number }>; message?: string }
      | undefined;
    expect(err?.code).toBe('review_failed');
    expect(err?.failedChapters?.length).toBe(2);
    expect(err?.message).toMatch(/couldn't be reviewed/i);
  });

  it('Part 3 — a genuinely clean book (no failures, no ops) stays a normal empty result (no review_failed)', async () => {
    writeBook(SENTENCES);
    runReview.mockResolvedValue({ ops: [] });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    expect(events.some((e) => e.kind === 'error')).toBe(false);
    const result = events.find((e) => e.kind === 'result') as
      | { totalOps?: number; failedChapters?: unknown }
      | undefined;
    expect(result).toMatchObject({ done: true, totalOps: 0 });
    // No failedChapters key on a clean run.
    expect(result?.failedChapters).toBeUndefined();
  });

  it('Part 4 — a chunk that truncates (MAX_TOKENS) force-splits its core and completes, ops deduped by ownsOp', async () => {
    // One chapter, 4 sentences → one gemini chunk (core = {1,2,3,4}).
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'One.' },
      { id: 2, chapterId: 1, characterId: 'wren', text: '"Two!"' },
      { id: 3, chapterId: 1, characterId: 'marlow', text: '"Three."' },
      { id: 4, chapterId: 1, characterId: 'narrator', text: 'Four.' },
    ]);
    let calls = 0;
    runReview.mockImplementation((): Promise<ScriptReviewOutput> => {
      calls += 1;
      // The full-core call truncates once; the two halves succeed. Each half
      // returns BOTH ops — ownsOp filters each to the half whose core contains
      // it (left {1,2} keeps id 1, right {3,4} keeps id 3), so no double-emit.
      if (calls === 1) return Promise.reject(new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', 0));
      return Promise.resolve({
        ops: [
          { id: 1, op: 'strip_tag', anchor: 'One', newText: 'One!', rationale: 'r' },
          { id: 3, op: 'strip_tag', anchor: 'Three', newText: '"Three!"', rationale: 'r' },
        ],
      });
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    // Recovered: no chapter-failed, a normal result, and the full-core call plus
    // its two halves ran (>= 3 analyzer calls).
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
    expect(events.find((e) => e.kind === 'result')).toMatchObject({ done: true });
    expect(calls).toBeGreaterThanOrEqual(3);

    // Ops for id 1 and id 3 each appear exactly once across all ops events.
    const emittedIds = events
      .filter((e) => e.kind === 'ops')
      .flatMap((e) => (e as { ops: Array<{ id: number }> }).ops.map((o) => o.id))
      .sort();
    expect(emittedIds).toEqual([1, 3]);
  });

  it('Part 4 — a single verbose sentence that still truncates cannot split further → chapter-failed (not swallowed)', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'A very long sentence.' }]);
    runReview.mockImplementation(() => Promise.reject(new AnalyzerTruncatedError('gemini', 'MAX_TOKENS', 0)));

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);

    // core.length === 1 → can't force-split → surfaces via the honest-failure
    // path (Part 3): a single-chapter book where every chapter failed → review_failed.
    expect(events.some((e) => e.kind === 'chapter-failed' && e.chapterId === 1)).toBe(true);
    expect(events.find((e) => e.kind === 'error')).toMatchObject({ code: 'review_failed' });
  });

  it('carries chapterIndex/totalChapters on every phase event, and estRemainingMs only from the 2nd chapter onward', async () => {
    writeBook(SENTENCES); // 2 chapters
    // Stays wall-clock deliberately: this delay IS the thing under test —
    // estRemainingMs is derived from the chapter's actual measured wall-clock
    // duration, so the mock must genuinely take real time to produce a
    // meaningful (non-zero) estimate. There's no "entered" condition to gate
    // on here; the elapsed time itself is the assertion.
    runReview.mockImplementation(async (): Promise<ScriptReviewOutput> => {
      await new Promise((r) => setTimeout(r, 20));
      return { ops: [] };
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);
    // Chapter-start phases carry chapterIndex/totalChapters; the fs-58
    // heartbeat's per-chunk progress-creep phases (also kind:'phase' with a
    // chapterId, but no pacing fields) are filtered out here.
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterIndex === 'number');

    expect(phases[0]).toMatchObject({ chapterIndex: 1, totalChapters: 2 });
    expect(phases[0].estRemainingMs).toBeUndefined();
    expect(phases[1]).toMatchObject({ chapterIndex: 2, totalChapters: 2 });
    expect(typeof phases[1].estRemainingMs).toBe('number');
  });

  it('drops the "— chapter N" suffix from the phase label', async () => {
    writeBook(SENTENCES);
    runReview.mockResolvedValue({ ops: [] });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterId === 'number');
    expect(phases.every((e) => e.label === 'Reviewing script')).toBe(true);
  });

  it('never emits estRemainingMs for a single-chapter review', async () => {
    writeBook(SENTENCES);
    runReview.mockResolvedValue(CANNED_OPS);
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterIndex === 'number');
    expect(phases).toHaveLength(1);
    expect(phases[0]).toMatchObject({ chapterIndex: 1, totalChapters: 1 });
    expect(phases[0].estRemainingMs).toBeUndefined();
  });

  it('a failed chunk still contributes its wall-clock duration to the next chapter estimate', async () => {
    writeBook(SENTENCES);
    // Stays wall-clock deliberately — same reasoning as the test above: the
    // real elapsed time of the (failed) chunk is the thing this test asserts
    // gets carried into the next chapter's estimate.
    runReview.mockImplementation(async (_m, chapterId): Promise<ScriptReviewOutput> => {
      await new Promise((r) => setTimeout(r, 20));
      if (chapterId === 1) throw new Error('flaky chapter');
      return { ops: [] };
    });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase' && typeof e.chapterIndex === 'number');
    expect(typeof phases[1].estRemainingMs).toBe('number');
  });

  it('chunks a large chapter across calls and reviews each sentence exactly once', async () => {
    // Force the local engine + a small num_ctx so chapterChunkBudget() derives a
    // finite, sub-chapter char budget — a large chapter then splits into >=2 chunks
    // (gemini's MAX_SAFE_INTEGER budget would never split).
    engineState.engine = 'local';
    process.env.ANALYZER_NUM_CTX = '400'; // → budget Math.max(2000, min(24000, 560)) = 2000

    // ~800-char sentences: each chunk fits ~2 sentences before the 2000-char budget,
    // so 12 sentences split into several overlapping chunks.
    const longText = 'A'.repeat(800);
    const chapterSentences = Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      chapterId: 10,
      characterId: 'narrator',
      text: longText,
    }));
    writeBook(chapterSentences);

    // Each call returns one strip_tag op per sentenceId present in the prompt it
    // received (core + overlap context), so without ownership dedupe an overlapped
    // sentence would be emitted by >1 chunk.
    runReview.mockImplementation((_m, _c, prompt: string): Promise<ScriptReviewOutput> => {
      const ids = [...prompt.matchAll(/"sentenceId":\s*(\d+)/g)].map((m) => Number(m[1]));
      return Promise.resolve({
        ops: ids.map((id) => ({
          id,
          op: 'strip_tag' as const,
          anchor: 'x',
          newText: 'x',
          rationale: 'r',
        })),
      });
    });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(res.status).toBe(200);
    const events = parseSse(res.text);

    // The chapter split — the analyzer was called more than once.
    expect(runReview.mock.calls.length).toBeGreaterThan(1);

    // Zero chapter-failed events (the old 9000-char guard is gone).
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);

    // The union of emitted op ids equals the chapter's sentence ids, EACH EXACTLY ONCE.
    const emittedIds = events
      .filter((e) => e.kind === 'ops')
      .flatMap((e) => (e.ops as Array<{ id: number }>).map((o) => o.id));
    const expectedIds = chapterSentences.map((s) => s.id);
    expect([...emittedIds].sort((a, b) => a - b)).toEqual(expectedIds);
    expect(new Set(emittedIds).size).toBe(emittedIds.length); // no duplicates

    expect(events.some((e) => e.kind === 'result')).toBe(true);
  });

  it('stamps model/engine/activityState on the chapter-start phase, and emits per-chunk progress creep (fs-58 heartbeat)', async () => {
    // Force the local engine + a small num_ctx so the chapter splits into
    // >=2 chunks (mirrors "chunks a large chapter across calls" above) —
    // the intra-chapter creep only has something to observe when there's
    // more than one chunk.
    engineState.engine = 'local';
    process.env.ANALYZER_NUM_CTX = '400'; // → budget 2000

    const longText = 'A'.repeat(800);
    const chapterSentences = Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      chapterId: 10,
      characterId: 'narrator',
      text: longText,
    }));
    writeBook(chapterSentences);
    runReview.mockResolvedValue({ ops: [] });

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const phases = events.filter((e) => e.kind === 'phase');
    // Task 6's warm-model phase (activityState: 'loading') now precedes the
    // chapter-start phase for a local engine — filter to the chapter-start
    // phases specifically (activityState: 'waiting') rather than assuming
    // index 0.
    const chapterStartPhases = phases.filter((e) => e.activityState === 'waiting');

    // Chapter-start phase carries model + engine + waiting.
    expect(chapterStartPhases[0]).toMatchObject({
      label: 'Reviewing script',
      activityState: 'waiting',
      model: expect.any(String),
      engine: expect.stringMatching(/local|gemini/),
    });

    // A per-chunk phase advanced progress strictly between chapter starts.
    const progresses = phases.map((p) => p.progress as number);
    expect(progresses.some((p, i) => i > 0 && p > progresses[i - 1] && p < 1)).toBe(true);
  });

  /* Task 6 — the explicit warm step ahead of the per-chapter loop, and the
     switchToFallback latch it can trigger. Three branches: no-fallback warm
     failure hard-errors; a configured Gemini fallback survives a cold/dead
     Ollama instead of aborting a setup that works today; and a cancel that
     lands DURING the warm await must not be reported as a load failure. */
  describe('warm step + Gemini-switch latch (Task 6)', () => {
    it('local engine, no Gemini fallback configured, warm fails → model_load_failed and zero chapters reviewed', async () => {
      writeBook(SENTENCES);
      selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
        analyzer: {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () => Promise.reject(new Error('not used')),
          runStage2Chapter: () => Promise.reject(new Error('not used')),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: (m: string, c: number, p: string, call: unknown) =>
            (runReview as (...args: unknown[]) => unknown)(m, c, p, call),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.resolve(null),
        } as Analyzer,
        engine: 'local',
        model: 'qwen3.5:9b',
        fallbackModel: null,
        fallbackEngine: null,
      }));
      warmOllamaModelMock.mockResolvedValue({ ok: false, kind: 'unreachable', status: 503, error: 'connect ECONNREFUSED' });

      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      expect(res.status).toBe(200);
      const events = parseSse(res.text);

      expect(events).toContainEqual(expect.objectContaining({ kind: 'error', code: 'model_load_failed', warmKind: 'unreachable' }));
      expect(events.filter((e) => e.kind === 'ops')).toHaveLength(0);
      expect(events.some((e) => e.kind === 'result')).toBe(false);
      expect(runReview).not.toHaveBeenCalled();
    });

    it('local engine, no fallback, warm load_timeout → model_load_failed with the "took too long" copy (Part 2)', async () => {
      writeBook(SENTENCES);
      selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
        analyzer: {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () => Promise.reject(new Error('not used')),
          runStage2Chapter: () => Promise.reject(new Error('not used')),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: (m: string, c: number, p: string, call: unknown) =>
            (runReview as (...args: unknown[]) => unknown)(m, c, p, call),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.resolve(null),
        } as Analyzer,
        engine: 'local',
        model: 'qwen3.5:9b',
        fallbackModel: null,
        fallbackEngine: null,
      }));
      warmOllamaModelMock.mockResolvedValue({ ok: false, kind: 'load_timeout', status: 504, error: 'slow' });

      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      const events = parseSse(res.text);

      const err = events.find((e) => e.kind === 'error' && e.code === 'model_load_failed') as
        | { message?: string; warmKind?: string }
        | undefined;
      expect(err).toBeDefined();
      expect(err?.warmKind).toBe('load_timeout');
      expect(err?.message).toMatch(/finish loading|too long|slow disk/i);
      expect(runReview).not.toHaveBeenCalled();
    });

    it('Part 1.4 — warm fail with no analyzer fallback (target off) points the user to Advanced Settings → Analyzer fallback (#3084 P30)', async () => {
      writeBook(SENTENCES);
      selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
        analyzer: {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () => Promise.reject(new Error('not used')),
          runStage2Chapter: () => Promise.reject(new Error('not used')),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: () => Promise.reject(new Error('not used')),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.resolve(null),
        } as Analyzer,
        engine: 'local',
        model: 'qwen3.5:9b',
        fallbackModel: null, // gate off ⇒ selectAnalyzer wired no fallback
        fallbackEngine: null,
      }));
      warmOllamaModelMock.mockResolvedValue({ ok: false, kind: 'unreachable', status: 503, error: 'down' });
      // Key present (env) + cloud fallback opted OUT — the legacy step reads 'off'.
      const priorKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = 'k-present';
      _setUserSettingsCacheForTest({ allowCloudFallback: false });
      try {
        const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
        const events = parseSse(res.text);
        const err = events.find((e) => e.kind === 'error' && e.code === 'model_load_failed') as
          | { message?: string }
          | undefined;
        expect(err?.message).toMatch(/choose an analyzer fallback in Advanced Settings → Analyzer fallback/i);
      } finally {
        if (priorKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = priorKey;
        _resetUserSettingsCache();
      }
    });

    it('local engine, Gemini fallback configured, warm fails → no error, one gemini announcement phase, chapters still run', async () => {
      writeBook(SENTENCES);
      selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
        analyzer: {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () => Promise.reject(new Error('not used')),
          runStage2Chapter: () => Promise.reject(new Error('not used')),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: (m: string, c: number, p: string, call: unknown) =>
            (runReview as (...args: unknown[]) => unknown)(m, c, p, call),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.resolve(null),
        } as Analyzer,
        engine: 'local',
        model: 'qwen3.5:9b',
        fallbackModel: 'gemma-4-31b-it',
        fallbackEngine: 'gemini',
      }));
      warmOllamaModelMock.mockResolvedValue({ ok: false, kind: 'unreachable', status: 503, error: 'connect ECONNREFUSED' });
      runReview.mockResolvedValue({ ops: [] });

      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      expect(res.status).toBe(200);
      const events = parseSse(res.text);

      expect(events.find((e) => e.kind === 'error')).toBeUndefined();
      expect(
        events.filter((e) => e.kind === 'phase' && e.engine === 'gemini' && e.fallbackReason),
      ).toHaveLength(1);
      // switchToFallback re-selected via the (mocked) selectAnalyzer, so the
      // fallback model id it was asked for is the ORIGINAL selection's
      // fallbackModel, not the dead local model.
      expect(selectAnalyzerMock).toHaveBeenCalledWith({ model: 'gemma-4-31b-it', engine: 'gemini' });
      // Both chapters still get reviewed, on the switched-to analyzer.
      expect(runReview).toHaveBeenCalled();
      expect(events.find((e) => e.kind === 'result')).toMatchObject({ done: true, reviewedChapters: 2 });
    });

    it('cancel arriving during the warm await surfaces "cancelled", not "model_load_failed"', async () => {
      writeBook(SENTENCES);
      selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
        analyzer: {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () => Promise.reject(new Error('not used')),
          runStage2Chapter: () => Promise.reject(new Error('not used')),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: (m: string, c: number, p: string, call: unknown) =>
            (runReview as (...args: unknown[]) => unknown)(m, c, p, call),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.resolve(null),
        } as Analyzer,
        engine: 'local',
        model: 'qwen3.5:9b',
        fallbackModel: null,
        fallbackEngine: null,
      }));
      const warmGate = makeGate<{ ok: false; status: number; error: string }>();
      warmOllamaModelMock.mockImplementation(
        (_model: string, opts: { signal?: AbortSignal }) => {
          warmGate.enter();
          // Mirrors warmOllamaModel's real contract: an aborted signal
          // eventually resolves the pending call rather than hanging it.
          opts.signal?.addEventListener('abort', () => warmGate.release({ ok: false, status: 0, error: 'aborted' }));
          return warmGate.gate;
        },
      );

      const { done } = firePost(`/api/books/${bookId}/script-review`, {});
      done.catch(() => {});
      await warmGate.entered; // let the request register and reach the gated warm call

      await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});
      warmGate.release({ ok: false, status: 0, error: 'aborted' });
      const res = await done;

      const events = parseSse(res.text);
      expect(events).toContainEqual(expect.objectContaining({ kind: 'error', code: 'cancelled' }));
      expect(events.some((e) => e.kind === 'error' && e.code === 'model_load_failed')).toBe(false);
      expect(runReview).not.toHaveBeenCalled();
    });

    it('a MID-RUN fallback (warm succeeds, Ollama dies partway through the pass) announces the switch at the CURRENT progress, not 0', async () => {
      writeBook(SENTENCES); // two chapters — chapter 1 completes before the fallback fires on chapter 2
      selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
        analyzer: {
          runStage1: () => Promise.reject(new Error('not used')),
          runStage1Chapter: () => Promise.reject(new Error('not used')),
          runStage2Chapter: () => Promise.reject(new Error('not used')),
          runEmotionChapter: () => Promise.reject(new Error('not used')),
          runScriptReviewChapter: (m: string, c: number, p: string, call: unknown) =>
            (runReview as (...args: unknown[]) => unknown)(m, c, p, call),
          runStage3Chapter: () => Promise.reject(new Error('not used')),
          runAttributionEscalation: () => Promise.resolve(null),
        } as Analyzer,
        engine: 'local',
        model: 'qwen3.5:9b',
        fallbackModel: 'gemma-4-31b-it',
        fallbackEngine: 'gemini',
      }));
      // Warm succeeds (default mock: { ok: true }) — the fallback only fires
      // mid-run, via onFallback on chapter 2's call, AFTER chapter 1 has
      // already streamed a non-zero progress fraction.
      runReview.mockImplementation((_m: string, chapterId: number, _p: string, call: { onFallback: (info: { reason: string }) => void }) => {
        if (chapterId === 2) call.onFallback({ reason: 'Ollama unreachable mid-run' });
        return Promise.resolve({ ops: [] });
      });

      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      expect(res.status).toBe(200);
      const events = parseSse(res.text);

      // Sanity: progress DID advance past 0 before the fallback (chapter 1's
      // chapter-start/creep phases), so a hardcoded progress: 0 on the
      // announcement would be a visible regression, not a no-op.
      const preFallbackProgress = events
        .filter((e) => e.kind === 'phase' && !e.fallbackReason)
        .map((e) => e.progress as number);
      expect(Math.max(...preFallbackProgress)).toBeGreaterThan(0);

      const fallbackPhases = events.filter((e) => e.kind === 'phase' && e.engine === 'gemini' && e.fallbackReason);
      expect(fallbackPhases).toHaveLength(1);
      // The announcement must carry the LAST progress emitted before the
      // fallback (0.5 — chapter 1 of 2 fully done), not a reset to 0.
      expect(fallbackPhases[0].progress).toBe(0.5);
      expect(fallbackPhases[0].progress).toBeGreaterThan(0);
    });
  });

  it('#5625 — a local primary on a 16384 window is chunked unreserved: a 15000-char chapter is one call', async () => {
    engineState.engine = 'local';
    process.env.ANALYZER_NUM_CTX = '16384';
    writeBook(Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, chapterId: 10, characterId: 'narrator', text: 'C'.repeat(1250) })));
    runReview.mockResolvedValue({ ops: [] });
    await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);
    expect(runReview).toHaveBeenCalledTimes(1);
  });

  it('#5625 — after the switch to a 16384 local target, the next chapter is chunked under the output-aware cap', async () => {
    process.env.ANALYZER_NUM_CTX = '16384';
    const base = (selectAnalyzerForPhaseMock.getMockImplementation() as (o: unknown) => Record<string, unknown>)({ phase: 'phase1' });
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({ ...base, fallbackModel: 'qwen3.5:4b', fallbackEngine: 'local' }));
    const chapter = (chapterId: number, first: number) =>
      Array.from({ length: 12 }, (_, i) => ({ id: first + i, chapterId, characterId: 'narrator', text: 'C'.repeat(1250) }));
    writeBook([...chapter(1, 100), ...chapter(2, 200)], [{ id: 1, title: 'One', excluded: false }, { id: 2, title: 'Two', excluded: false }]);
    const callsByChapter = new Map<number, number>();
    let switched = false;
    runReview.mockImplementation(async (_m: string, chapterId: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      callsByChapter.set(chapterId, (callsByChapter.get(chapterId) ?? 0) + 1);
      if (!switched) {
        switched = true;
        call.onFallback?.({ reason: 'switched' });
      }
      return { ops: [] };
    });
    await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);
    expect(callsByChapter.get(1)).toBe(1); // the gemini primary is never split
    expect(callsByChapter.get(2)).toBeGreaterThanOrEqual(3); // 15000 chars of body / ~5400 per chunk
  });

  it('#5625 — a chapter sized for a big primary splits past the depth cap down to an 8192 target (cap 2096), not refused', async () => {
    process.env.ANALYZER_NUM_CTX = '8192';
    const { targetInputGuard } = await import('../analyzer/index.js'); // not at the top: it would load before beforeAll sets WORKSPACE_DIR
    const guard = targetInputGuard({ engine: 'local', model: 'qwen3.5:4b' });
    writeBook(Array.from({ length: 24 }, (_, i) => ({ id: 100 + i, chapterId: 10, characterId: 'narrator', text: 'C'.repeat(1000) })));
    const bodies: number[] = [];
    runReview.mockImplementation(async (_m: string, _c: number, p: string, call: { inputBody?: string }) => {
      guard('script-review', p, call.inputBody); // the real guard: over the target's budget throws the splitting refusal
      bodies.push(call.inputBody?.length ?? 0);
      return { ops: [] };
    });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);
    expect(parseSse(res.text).some((e) => e.kind === 'chapter-failed')).toBe(false);
    expect(bodies.reduce((a, b) => a + b, 0)).toBeGreaterThan(24000);
    expect(Math.max(...bodies)).toBeLessThanOrEqual(2096);
  });

  it('feeds the prior chapter exchange into the next chapter, first chunk only (fs-64)', async () => {
    writeBook([
      { id: 1, chapterId: 1, characterId: 'wren', text: '"Where to?"' },
      { id: 2, chapterId: 1, characterId: 'marlow', text: '"Somewhere safe."' },
      { id: 1, chapterId: 2, characterId: 'wren', text: '"I know this place."' },
    ], [
      { id: 1, title: 'One', excluded: false },
      { id: 2, title: 'Two', excluded: false },
    ]);
    const prompts: Record<number, string> = {};
    runReview.mockImplementation((_m: string, c: number, p: string) => {
      prompts[c] = p;
      return Promise.resolve({ ops: [] });
    });

    await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);

    expect(prompts[2]).toContain('Prior chapter');
    // The seeded cast.json has only `wren`, so `marlow` resolves to its id via the
    // off-roster fallback — assert the fallback form `marlow (id: marlow)`.
    expect(prompts[2]).toContain('marlow (id: marlow): "Somewhere safe."');
    expect(prompts[1] ?? '').not.toContain('Prior chapter'); // chapter 1 has no predecessor
  });

  it('attaches the block to the FIRST chunk only of a multi-chunk chapter (fs-64)', async () => {
    // Force the local engine + small num_ctx so chapter 10 splits into >=2 chunks
    // (mirrors the existing "chunks a large chapter" harness). Chapter 9 ends A/B,
    // so chapter 10's FIRST chunk must carry the block and later chunks must not.
    engineState.engine = 'local';
    process.env.ANALYZER_NUM_CTX = '400'; // → budget 2000
    const big = Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i, chapterId: 10, characterId: 'narrator', text: 'A'.repeat(800),
    }));
    writeBook([
      { id: 1, chapterId: 9, characterId: 'wren', text: '"Where to?"' },
      { id: 2, chapterId: 9, characterId: 'marlow', text: '"Somewhere safe."' },
      ...big,
    ], [{ id: 9, title: 'Nine', excluded: false }, { id: 10, title: 'Ten', excluded: false }]);

    const calls: Array<{ chapterId: number; prompt: string }> = [];
    runReview.mockImplementation((_m: string, c: number, p: string) => {
      calls.push({ chapterId: c, prompt: p });
      return Promise.resolve({ ops: [] });
    });

    await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);

    const ch10 = calls.filter((c) => c.chapterId === 10).map((c) => c.prompt);
    expect(ch10.length).toBeGreaterThan(1); // the chapter split
    expect(ch10[0]).toContain('Prior chapter'); // first chunk carries it
    expect(ch10.slice(1).every((p) => !p.includes('Prior chapter'))).toBe(true); // later chunks don't
  });

  it('emits NO block when the predecessor ends on narration — scene break (fs-64)', async () => {
    // The headline regression guard: a non-exchange ending must not feed a
    // misleading turn-taking signal into the next chapter.
    writeBook([
      { id: 1, chapterId: 1, characterId: 'wren', text: '"Anyone there?"' },
      { id: 2, chapterId: 1, characterId: 'narrator', text: 'Silence answered.' },
      { id: 1, chapterId: 2, characterId: 'wren', text: '"I knew it."' },
    ], [{ id: 1, title: 'One', excluded: false }, { id: 2, title: 'Two', excluded: false }]);
    const prompts: Record<number, string> = {};
    runReview.mockImplementation((_m: string, c: number, p: string) => {
      prompts[c] = p;
      return Promise.resolve({ ops: [] });
    });

    await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);

    expect(prompts[2] ?? '').not.toContain('Prior chapter'); // gate failed → no block
  });

  it('does NOT cascade past the immediately-preceding chapter (fs-64)', async () => {
    // ch1 ends A/B, ch2 ends on narration (gate fails). ch3 must NOT pick up ch1's
    // exchange — selection takes ch2 (immediate predecessor) and stops.
    writeBook([
      { id: 1, chapterId: 1, characterId: 'wren', text: '"Where to?"' },
      { id: 2, chapterId: 1, characterId: 'marlow', text: '"Somewhere safe."' },
      { id: 1, chapterId: 2, characterId: 'wren', text: '"Wait."' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'The door closed.' },
      { id: 1, chapterId: 3, characterId: 'wren', text: '"Still here."' },
    ], [
      { id: 1, title: 'One', excluded: false },
      { id: 2, title: 'Two', excluded: false },
      { id: 3, title: 'Three', excluded: false },
    ]);
    const prompts: Record<number, string> = {};
    runReview.mockImplementation((_m: string, c: number, p: string) => {
      prompts[c] = p;
      return Promise.resolve({ ops: [] });
    });

    await request(app).post(`/api/books/${bookId}/script-review`).send({}).expect(200);

    expect(prompts[2] ?? '').toContain('Prior chapter');       // ch1 ended A/B → ch2 gets it
    expect(prompts[3] ?? '').not.toContain('Prior chapter');   // ch2 ended narration → no cascade to ch1
  });

  it('#3084 — refuses a model on a deleted endpoint before selecting an analyzer', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [] });
    selectAnalyzerForPhaseMock.mockClear();
    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:gone::m' });
      expect(parseSse(res.text)).toContainEqual(expect.objectContaining({ kind: 'error', code: 'analyzer-endpoint-missing' }));
      expect(selectAnalyzerForPhaseMock).not.toHaveBeenCalled();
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
    _resetUserSettingsCache();
    selectAnalyzerForPhaseMock.mockClear();
    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(parseSse(res.text)).not.toContainEqual(expect.objectContaining({ code: 'analyzer-endpoint-missing' }));
      expect(selectAnalyzerForPhaseMock).toHaveBeenCalled();
    } finally {
      rmSync(USER_SETTINGS_PATH, { force: true });
      _resetUserSettingsCache();
    }
  });

  it('#3084 P1 — a review on an endpoint marks it busy for the whole review and releases it at the end', async () => {
    writeBook(SENTENCES);
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab] });
    /* Reuse the file's default fake selection (:69) and only name an endpoint model on it. */
    const base = (selectAnalyzerForPhaseMock.getMockImplementation() as (o: unknown) => Record<string, unknown>)({ phase: 'phase1' });
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({ ...base, engine: 'openai', model: 'openai:lab::m' }));
    reviewMarks.length = 0;
    reviewReleases.count = 0;
    /* Sampled INSIDE each chapter's review call, so an early release is caught. */
    const busyDuringCalls: boolean[] = [];
    runReview.mockImplementation(async () => {
      busyDuringCalls.push(isEndpointBusy('lab'));
      return { ops: [] };
    });
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(busyDuringCalls.length).toBeGreaterThan(0);
      expect(busyDuringCalls.every(Boolean)).toBe(true);
      expect(reviewMarks).toEqual([['lab']]);
      expect(reviewReleases.count).toBe(1);
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  const lab = () => analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
  const spare = () => analyzerEndpointSchema.parse({ id: 'spare', name: 'Spare', baseUrl: 'http://127.0.0.1:8081/v1', gpu: 'cuda:0', contextTokens: 32768 });
  const reviewOn = (fallbackModel: string, fallbackEngine: string) => {
    const base = (selectAnalyzerForPhaseMock.getMockImplementation() as (o: unknown) => Record<string, unknown>)({ phase: 'phase1' });
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({ ...base, engine: 'openai', model: 'openai:lab::m', fallbackModel, fallbackEngine }));
  };

  it('#3084 P30 — a healthy review holds no mark for its fallback endpoint on the same card', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab(), spare()] });
    reviewOn('openai:spare::m', 'openai');
    let spareBusy: boolean | undefined;
    runReview.mockImplementation(async () => {
      spareBusy = isEndpointBusy('spare');
      return { ops: [] };
    });
    reviewMarks.length = 0;
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(reviewMarks).toEqual([['lab']]);
      expect(spareBusy).toBe(false);
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 P30 — once the review falls back, its endpoint target is marked until the review ends', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab(), spare()] });
    reviewOn('openai:spare::m', 'openai');
    let spareBusy: boolean | undefined;
    runReview.mockImplementation(async (_m: string, _c: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      call.onFallback?.({ reason: 'Analyzer endpoint unreachable (Lab · m) — switched to endpoint Spare (m)' });
      spareBusy = isEndpointBusy('spare');
      return { ops: [] };
    });
    reviewMarks.length = 0;
    reviewReleases.count = 0;
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(reviewMarks).toEqual([['lab'], ['spare']]);
      expect(spareBusy).toBe(true);
      expect(reviewReleases.count).toBe(2);
      expect(isEndpointBusy('spare')).toBe(false);
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 P30 — a healthy endpoint review whose fallback target is local does not pin Ollama', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab()] });
    reviewOn('qwen3.5:4b', 'local');
    let busyDuringCall: boolean | undefined;
    runReview.mockImplementation(async () => {
      busyDuringCall = isAnyAnalyzerRunBusy();
      return { ops: [] };
    });
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(busyDuringCall).toBe(false);
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 P30 — once an endpoint review falls back to local, the Ollama review pin holds until the end, then releases and unloads what the target loaded', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab()] });
    reviewOn('qwen3.5:4b', 'local');
    let busyAfterSwitch: boolean | undefined;
    runReview.mockImplementation(async (_m: string, _c: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      call.onFallback?.({ reason: 'Analyzer endpoint unreachable (Lab · m) — switched to Ollama (qwen3.5:4b)' });
      busyAfterSwitch = isAnyAnalyzerRunBusy();
      return { ops: [] };
    });
    unloadResidentOllamaMock.mockClear();
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(busyAfterSwitch).toBe(true);
      expect(isAnyAnalyzerRunBusy()).toBe(false);
      expect(unloadResidentOllamaMock).toHaveBeenCalledTimes(1);
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3084 wave 3d review pass 4 (K) — a tagless Ollama target ("llama3") is re-selected as Ollama, pins the review, and unloads at the end', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab()] });
    reviewOn('llama3', 'local'); // no ":" — the model-id rule would read it as Gemini
    let busyAfterSwitch: boolean | undefined;
    runReview.mockImplementation(async (_m: string, _c: number, _p: string, call: { onFallback?: (i: { reason: string }) => void }) => {
      call.onFallback?.({ reason: 'Analyzer endpoint unreachable (Lab · m) — switched to Ollama (llama3)' });
      busyAfterSwitch = isAnyAnalyzerRunBusy();
      return { ops: [] };
    });
    unloadResidentOllamaMock.mockClear();
    selectAnalyzerMock.mockClear();
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({ model: 'openai:lab::m' });
      expect(selectAnalyzerMock).toHaveBeenCalledWith({ model: 'llama3', engine: 'local' });
      expect(busyAfterSwitch).toBe(true);
      expect(isAnyAnalyzerRunBusy()).toBe(false);
      expect(unloadResidentOllamaMock).toHaveBeenCalledTimes(1);
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  /* #3710 F5 — an Ollama primary whose warm step fails switches to the fallback target. */
  const warmFailOnto = (fallbackModel: string, fallbackEngine: string) => {
    const base = (selectAnalyzerForPhaseMock.getMockImplementation() as (o: unknown) => Record<string, unknown>)({ phase: 'phase1' });
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({ ...base, engine: 'local', model: 'qwen3.5:9b', fallbackModel, fallbackEngine }));
    warmOllamaModelMock.mockResolvedValue({ ok: false, kind: 'unreachable', status: 503, error: 'connect ECONNREFUSED' });
  };

  it('#3710 F5 — a warm-fail switch whose target key is bound to another host reports auth, not internal_error', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [spare()] });
    warmFailOnto('openai:spare::m', 'openai');
    selectAnalyzerMock.mockImplementationOnce(() => {
      throw new AnalyzerKeyOriginError('spare', 'Spare');
    });
    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      const events = parseSse(res.text);
      expect(events).toContainEqual(expect.objectContaining({ kind: 'error', code: 'auth' }));
      expect(events.some((e) => e.kind === 'error' && e.code === 'internal_error')).toBe(false);
      expect(runReview).not.toHaveBeenCalled();
    } finally {
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });

  it('#3710 F5 — a throw between the warm-fail switch and the review loop does not leak the target endpoint mark', async () => {
    writeBook(SENTENCES);
    _setUserSettingsCacheForTest({ analyzerEndpoints: [spare()] });
    warmFailOnto('openai:spare::m', 'openai');
    hydrateState.throwNext = true;
    try {
      await request(app).post(`/api/books/${bookId}/script-review`).send({});
      expect(hydrateState.throwNext).toBe(false);
      expect(isEndpointBusy('spare')).toBe(false);
    } finally {
      hydrateState.throwNext = false;
      _resetUserSettingsCache();
      _resetEndpointBusyForTest();
    }
  });
});

describe('script review with the book held at the manuscript lookup (#6919)', () => {
  const review = async (once: boolean) => {
    writeBook(SENTENCES);
    runReview.mockResolvedValue({ ops: [] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    hydrateState.holdNext = { path: join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK, '.audiobook', 'state.json'), once };
    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      expect(hydrateState.holdNext).toBeNull();
      return { events: parseSse(res.text), warned: warn.mock.calls.filter((c) => String(c[0]).includes('structural evidence')) };
    } finally {
      hydrateState.holdNext = null;
      warn.mockRestore();
    }
  };

  it('held at both looks -> reviews without the evidence and logs once', async () => {
    const { events, warned } = await review(false);
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);
    expect(runReview).toHaveBeenCalled();
    expect(warned).toHaveLength(1);
  });

  it('held at the first look only -> reviews with it, nothing logged', async () => {
    const { events, warned } = await review(true);
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);
    expect(warned).toHaveLength(0);
  });
});

describe('buildReviewSentencesInput (fs-58)', () => {
  it('includes instruct only when present and vocalization only when true', () => {
    const out = buildReviewSentencesInput([
      { id: 1, characterId: 'narrator', text: 'Plain line.' },
      { id: 2, characterId: 'mira', text: 'Hhh… done.', instruct: 'a tired sigh', vocalization: true },
      { id: 3, characterId: 'mira', text: 'No instruct.', vocalization: false },
    ]);
    expect(out[0]).toEqual({ sentenceId: 1, characterId: 'narrator', text: 'Plain line.' });
    expect(out[1]).toEqual({
      sentenceId: 2, characterId: 'mira', text: 'Hhh… done.',
      instruct: 'a tired sigh', vocalization: true,
    });
    expect(out[2]).toEqual({ sentenceId: 3, characterId: 'mira', text: 'No instruct.' });
  });

  it('srv-59: appends the evidence annotation to text when present for that sentenceId', () => {
    const evidence = new Map([[2, '[structure: speech, tag→Антон]']]);
    const out = buildReviewSentencesInput(
      [
        { id: 1, characterId: 'narrator', text: 'Plain line.' },
        { id: 2, characterId: 'marina', text: 'Да' },
      ],
      evidence,
    );
    expect(out[0]).toEqual({ sentenceId: 1, characterId: 'narrator', text: 'Plain line.' });
    expect(out[1]).toEqual({
      sentenceId: 2, characterId: 'marina', text: 'Да [structure: speech, tag→Антон]',
    });
  });

  it('srv-59: no evidence arg / undefined lookup leaves text byte-identical', () => {
    const sentences = [{ id: 1, characterId: 'narrator', text: 'Plain line.' }];
    expect(buildReviewSentencesInput(sentences)).toEqual(buildReviewSentencesInput(sentences, new Map()));
    expect(buildReviewSentencesInput(sentences)).toEqual([
      { sentenceId: 1, characterId: 'narrator', text: 'Plain line.' },
    ]);
  });
});

describe('priorChapterBoundaryExchange (fs-64)', () => {
  const roster = [
    { id: 'wren', name: 'Wren' },
    { id: 'marlow', name: 'Marlow' },
  ];
  const s = (id: number, characterId: string, text: string, excludeFromSynthesis?: boolean) =>
    ({ id, characterId, text, ...(excludeFromSynthesis ? { excludeFromSynthesis } : {}) });

  it('returns both turns when the chapter ends on an A/B exchange', () => {
    const out = priorChapterBoundaryExchange(
      [s(1, 'narrator', 'It was late.'), s(2, 'wren', '"Where to?"'), s(3, 'marlow', '"Somewhere safe."')],
      roster,
    );
    expect(out).toEqual({
      turns: [
        { speakerId: 'wren', speakerName: 'Wren', text: '"Where to?"' },
        { speakerId: 'marlow', speakerName: 'Marlow', text: '"Somewhere safe."' },
      ],
    });
  });

  it('returns null when the chapter ends on narration (single speaker in window)', () => {
    const out = priorChapterBoundaryExchange(
      [s(1, 'wren', '"Hello?"'), s(2, 'narrator', 'No answer came.'), s(3, 'narrator', 'The hall was empty.')],
      roster,
    );
    expect(out).toBeNull();
  });

  it('returns null on a single-speaker monologue ending', () => {
    const out = priorChapterBoundaryExchange(
      [s(1, 'wren', 'One.'), s(2, 'wren', 'Two.'), s(3, 'wren', 'Three.')],
      roster,
    );
    expect(out).toBeNull();
  });

  it('returns null when two speakers both folded to one id (unknown-male)', () => {
    const out = priorChapterBoundaryExchange(
      [s(1, 'unknown-male', '"Run!"'), s(2, 'unknown-male', '"This way!"')],
      roster,
    );
    expect(out).toBeNull();
  });

  it('returns null when the exchange is beyond the lookback window', () => {
    const out = priorChapterBoundaryExchange(
      [
        s(1, 'wren', '"Where to?"'), s(2, 'marlow', '"Safe."'),
        s(3, 'narrator', 'a'), s(4, 'narrator', 'b'), s(5, 'narrator', 'c'),
        s(6, 'narrator', 'd'), s(7, 'narrator', 'e'), s(8, 'narrator', 'f'),
      ],
      roster,
    );
    expect(out).toBeNull();
  });

  it('filters excludeFromSynthesis residue out of the turns', () => {
    const out = priorChapterBoundaryExchange(
      [s(1, 'wren', '"Where to?"'), s(2, 'marlow', '"Safe."'), s(3, 'page-header', 'Chapter 4', true)],
      roster,
    );
    expect(out).toEqual({
      turns: [
        { speakerId: 'wren', speakerName: 'Wren', text: '"Where to?"' },
        { speakerId: 'marlow', speakerName: 'Marlow', text: '"Safe."' },
      ],
    });
  });

  it('truncates a long line to MAX_PRIOR_TURN_CHARS with an ellipsis', () => {
    const long = '"' + 'x'.repeat(400) + '"';
    const out = priorChapterBoundaryExchange([s(1, 'wren', 'short'), s(2, 'marlow', long)], roster);
    expect(out!.turns[1].text.length).toBeLessThanOrEqual(240);
    expect(out!.turns[1].text.endsWith('…')).toBe(true);
  });

  it('falls back to the id when a speaker is off-roster', () => {
    const out = priorChapterBoundaryExchange([s(1, 'wren', '"Hi."'), s(2, 'ghost', '"Boo."')], roster);
    expect(out!.turns[1]).toEqual({ speakerId: 'ghost', speakerName: 'ghost', text: '"Boo."' });
  });

  it('returns null for an empty chapter', () => {
    expect(priorChapterBoundaryExchange([], roster)).toBeNull();
  });
});

describe('buildScriptReviewChapterInbox (fs-64 priorExchange)', () => {
  const roster = [{ id: 'wren', name: 'Wren', role: 'protagonist' }];
  const sentences = [{ id: 1, characterId: 'narrator', text: 'Hi.' }] as unknown as Parameters<
    typeof buildScriptReviewChapterInbox
  >[2];

  it('is byte-identical to today when no priorExchange is given', () => {
    const expected = `---
manuscriptId: m1
task: script-review
chapterId: 2
---

## Cast roster (post-fold)

\`\`\`json
[
  {
    "id": "wren",
    "name": "Wren",
    "role": "protagonist"
  }
]
\`\`\`

## Sentences (already attributed)

\`\`\`json
[
  {
    "sentenceId": 1,
    "characterId": "narrator",
    "text": "Hi."
  }
]
\`\`\`
`;
    expect(buildScriptReviewChapterInbox('m1', 2, sentences, roster)).toBe(expected);
  });

  it('renders the labelled block above the sentences, with no sentenceId', () => {
    const out = buildScriptReviewChapterInbox('m1', 2, sentences, roster, {
      turns: [
        { speakerId: 'wren', speakerName: 'Wren', text: '"Where to?"' },
        { speakerId: 'marlow', speakerName: 'Marlow', text: '"Somewhere safe."' },
      ],
    });
    expect(out).toContain('Prior chapter');
    expect(out).toContain('do NOT emit an op');
    expect(out).toContain('Wren (id: wren): "Where to?"');
    expect(out).toContain('Marlow (id: marlow): "Somewhere safe."');
    // §4.6 read-only guard: the block region must surface NO sentenceId (so a
    // block-targeted op is unconstructible). Scan ONLY the block, not the whole
    // prompt — the legitimate sentence payload below DOES contain "sentenceId".
    const block = out.slice(out.indexOf('Prior chapter'), out.indexOf('## Sentences'));
    expect(block).not.toContain('sentenceId');
    expect(block).not.toMatch(/"id"\s*:\s*\d/); // no numeric id leaks into the block
    // block sits before the sentence list
    expect(out.indexOf('Prior chapter')).toBeLessThan(out.indexOf('## Sentences'));
  });
});

describe('buildScriptReviewChapterInbox (srv-59 structure evidence)', () => {
  const roster = [{ id: 'wren', name: 'Wren', role: 'protagonist' }];
  const sentences = [{ id: 1, characterId: 'narrator', text: 'Hi.' }] as unknown as Parameters<
    typeof buildScriptReviewChapterInbox
  >[2];

  it('(a) no evidence arg is byte-identical to an empty Map, and both equal the captured snapshot', () => {
    const expected = `---
manuscriptId: m1
task: script-review
chapterId: 2
---

## Cast roster (post-fold)

\`\`\`json
[
  {
    "id": "wren",
    "name": "Wren",
    "role": "protagonist"
  }
]
\`\`\`

## Sentences (already attributed)

\`\`\`json
[
  {
    "sentenceId": 1,
    "characterId": "narrator",
    "text": "Hi."
  }
]
\`\`\`
`;
    const noArg = buildScriptReviewChapterInbox('m1', 2, sentences, roster);
    const emptyMap = buildScriptReviewChapterInbox('m1', 2, sentences, roster, null, new Map());
    expect(noArg).toBe(expected);
    expect(emptyMap).toBe(expected);
  });

  it('(b) an evidence hit appends the annotation to only that sentence\'s text', () => {
    const twoSentences = [
      { id: 1, characterId: 'narrator', text: 'Hi.' },
      { id: 2, characterId: 'marina', text: 'Да' },
    ] as unknown as Parameters<typeof buildScriptReviewChapterInbox>[2];
    const evidence = new Map([[2, '[structure: speech, tag→Антон]']]);
    const out = buildScriptReviewChapterInbox('m1', 2, twoSentences, roster, null, evidence);
    expect(out).toContain('"text": "Hi."');
    expect(out).toContain('"text": "Да [structure: speech, tag→Антон]"');
  });

  it('(c) §4.6 cross-chapter guard: evidence keyed to ids NOT in this chunk leaves every text unchanged', () => {
    const foreignEvidence = new Map([[999, '[structure: narration]']]);
    const withForeign = buildScriptReviewChapterInbox('m1', 2, sentences, roster, null, foreignEvidence);
    const withoutEvidence = buildScriptReviewChapterInbox('m1', 2, sentences, roster);
    expect(withForeign).toBe(withoutEvidence);
  });
});

describe('priorChapterIdFor (fs-64)', () => {
  it('returns the nearest lower chapter id', () => {
    expect(priorChapterIdFor(3, [1, 2, 3, 4], new Set())).toBe(2);
  });
  it('skips excluded chapters', () => {
    expect(priorChapterIdFor(3, [1, 2, 3], new Set([2]))).toBe(1);
  });
  it('returns null for the first chapter (no lower id)', () => {
    expect(priorChapterIdFor(1, [1, 2, 3], new Set())).toBeNull();
  });
  it('returns null when every lower chapter is excluded', () => {
    expect(priorChapterIdFor(3, [1, 2, 3], new Set([1, 2]))).toBeNull();
  });
  it('handles non-contiguous ids', () => {
    expect(priorChapterIdFor(10, [2, 5, 10, 11], new Set())).toBe(5);
  });
});

/* #7130 -- "Discard and start new": the saved suggestions go only when a review really begins. */
describe('a review that starts over (#7130)', () => {
  const ledgerPath = () => join(bookDir(), '.audiobook', 'script-review-pending.json');
  const seedLedger = () => {
    const entry = { manuscriptId, version: 1, ops: CANNED_OPS.ops, selected: {}, completedAt: '2027-01-01T00:00:00.000Z' };
    writeFileSync(ledgerPath(), JSON.stringify({ nextVersion: 2, entries: { 1: entry, 2: entry } }));
  };
  const savedChapters = () => Object.keys(JSON.parse(readFileSync(ledgerPath(), 'utf8')).entries);
  const startOver = { chapterId: 1, discardChapterIds: [1] };
  const post = (body: Record<string, unknown>) => request(app).post(`/api/books/${bookId}/script-review`).send(body);
  const codes = (res: request.Response) => parseSse(res.text).filter((e) => e.kind === 'error').map((e) => e.code);
  const selectLocal = () => {
    const base = (selectAnalyzerForPhaseMock.getMockImplementation() as (o: unknown) => Record<string, unknown>)({ phase: 'phase1' });
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({ ...base, engine: 'local', model: 'qwen3.5:9b' }));
  };

  it('with Ollama off it keeps them', async () => {
    writeBook(SENTENCES);
    seedLedger();
    selectLocal();
    warmOllamaModelMock.mockResolvedValue({ ok: false, kind: 'unreachable', status: 503, error: 'connect ECONNREFUSED' });
    expect(codes(await post(startOver))).toEqual(['model_load_failed']);
    expect(savedChapters()).toEqual(['1', '2']);
  });

  it('with an endpoint that is gone it keeps them', async () => {
    writeBook(SENTENCES);
    seedLedger();
    _setUserSettingsCacheForTest({ analyzerEndpoints: [] });
    try {
      expect(codes(await post({ ...startOver, model: 'openai:gone::m' }))).toEqual(['analyzer-endpoint-missing']);
    } finally {
      _resetUserSettingsCache();
    }
    expect(savedChapters()).toEqual(['1', '2']);
  });

  it('in a book without a language it keeps them: no chapter is reviewed', async () => {
    writeBook(SENTENCES);
    seedLedger();
    const statePath = join(bookDir(), '.audiobook', 'state.json');
    writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), language: null }));
    expect(codes(await post(startOver))).toEqual(['review_failed']);
    expect(savedChapters()).toEqual(['1', '2']);
  });

  it('once the model is ready they are gone before the first chapter is reviewed', async () => {
    writeBook(SENTENCES);
    seedLedger();
    selectLocal();
    const whileLoading: string[][] = [];
    warmOllamaModelMock.mockImplementation(async () => {
      whileLoading.push(savedChapters());
      return { ok: true };
    });
    const whileReviewing: string[][] = [];
    runReview.mockImplementation(async () => {
      whileReviewing.push(savedChapters());
      return { ops: [] };
    });
    await post({ discardChapterIds: [1, 2] });
    expect(whileLoading).toEqual([['1', '2']]);
    expect(whileReviewing).toEqual([[], []]);
  });

  it('one that joins a running review removes nothing', async () => {
    writeBook(SENTENCES);
    seedLedger();
    const call = makeGate<ScriptReviewOutput>();
    runReview.mockImplementation(() => {
      call.enter();
      return call.gate;
    });
    const first = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await call.entered;
    const joined = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1, discardChapterIds: [1, 2] });
    await new Promise((r) => setTimeout(r, 100)); // the join has no signal of its own, see 'sticky job registry'
    call.release({ ops: [] });
    await Promise.all([first.done, joined.done]);
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(savedChapters()).toContain('2');
  });
});

describe('sticky job registry', () => {
  it('a second POST for the same chapter joins the running job and is replayed its ops', async () => {
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' },
    ]);
    const firstCall = makeGate<void>();
    runReview.mockImplementation(async () => {
      firstCall.enter();
      await firstCall.gate;
      return { ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] };
    });

    const first = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await firstCall.entered; // let the first request register the job

    // A joined SSE response only completes once the job finishes broadcasting
    // to every subscriber — so it must not be awaited before firstCall.release()
    // unblocks the gated analyzer call, or both requests deadlock waiting on
    // each other. Kick the join off, give it time to attach as a subscriber,
    // THEN release the gate and await both responses together.
    //
    // This 20ms sleep stays wall-clock: the second request doesn't invoke
    // runReview (it joins the already-running job), so there's no mocked
    // call to gate on — the wait is for the SSE subscriber-registration
    // step itself, which has no test-visible signal.
    const second = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await new Promise((r) => setTimeout(r, 20)); // let the second request join as a subscriber

    firstCall.release();
    const [, secondRes] = await Promise.all([first.done, second.done]);

    expect(runReview).toHaveBeenCalledTimes(1); // joined the running job, didn't start a second analyzer call
    expect(secondRes.text).toContain('"kind":"ops"');
    expect(secondRes.text).toContain('strip_tag');
  });

  it('a whole-book POST while a single-chapter job is running for the same book is rejected with 409', async () => {
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
    ]);
    const firstCall = makeGate<void>();
    runReview.mockImplementation(async () => { firstCall.enter(); await firstCall.gate; return { ops: [] }; });

    const first = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await firstCall.entered;

    const conflict = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(conflict.status).toBe(409);

    firstCall.release();
    await first.done;
  });

  it('res.on("close") removes only the disconnecting subscriber; the job keeps running and completes', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    // Gate only the FIRST (aborted) request's analyzer call. Once the earlier
    // job has actually finished and cleaned itself out of the job map, the
    // reconnect below starts a genuinely new job with its own analyzer call —
    // that one resolves immediately so the reconnect assertion doesn't need
    // a second manual release.
    const firstCall = makeGate<{ ops: unknown[] }>();
    runReview.mockImplementationOnce(() => { firstCall.enter(); return firstCall.gate; });
    runReview.mockResolvedValue({ ops: [] });

    const { req, done } = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    done.catch(() => {}); // aborting rejects the promise; the test only cares about the server-side effect
    // Give the job time to actually register and reach the gated analyzer
    // call BEFORE aborting — an immediate abort() (no delay) can cancel the
    // request before the server even accepts the connection, so no job (and
    // no runReview call) is ever created, which isn't the "disconnect mid-run"
    // scenario this test means to exercise.
    await firstCall.entered;
    req.abort(); // simulate client disconnect
    // Stays wall-clock: waiting for the abort()'d socket's close event to
    // actually be processed server-side (res.on('close') firing and
    // unsubscribing) has no mocked call to gate on.
    await new Promise((r) => setTimeout(r, 20));

    firstCall.release({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });

    // A fresh connection should see the job either already finished or still
    // running to completion — never aborted by the earlier disconnect. Stays
    // wall-clock: this waits for the ALREADY-RELEASED job to finish running
    // and remove itself from the registry, which has no mocked-call signal
    // (the mock already resolved above).
    await new Promise((r) => setTimeout(r, 50));
    const reconnect = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
    expect(reconnect.status).toBe(200);
  });

  it('the requested model is threaded through to selectAnalyzerForPhase, not dropped by the detached job runner', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    runReview.mockResolvedValue({ ops: [] });
    await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1, model: 'gemini-3.5-flash' });
    expect(selectAnalyzerForPhaseMock).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'phase1', model: 'gemini-3.5-flash' }),
    );
  });

  it('regression (Bug 1): two different chapters of the same book run independently — the subset map is keyed by bookId:chapterId, not bare bookId', async () => {
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Chapter one line.' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'Chapter two line.' },
    ]);
    const chapter1Call = makeGate<void>();
    runReview.mockImplementation(async (_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) {
        chapter1Call.enter();
        await chapter1Call.gate;
        return { ops: [{ id: 1, op: 'strip_tag', newText: 'Chapter one line', rationale: 'r' }] };
      }
      return { ops: [{ id: 2, op: 'strip_tag', newText: 'Chapter two line', rationale: 'r' }] };
    });

    // Start chapter 1's review — gated, not yet resolved.
    const chapter1 = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await chapter1Call.entered; // let it register into the map

    // Chapter 2 of the SAME book must NOT be treated as a conflict — before the
    // fix, the bare-bookId subset map would have (incorrectly) let this request
    // fall through to "no existing job for this scope" and then clobber chapter
    // 1's map entry on write, since both would key on the same bare bookId.
    const chapter2Res = await request(app)
      .post(`/api/books/${bookId}/script-review`)
      .send({ chapterId: 2 });
    expect(chapter2Res.status).toBe(200);
    const chapter2Events = parseSse(chapter2Res.text);
    expect(chapter2Events.some((e) => e.kind === 'ops' && e.chapterId === 2)).toBe(true);

    // Chapter 1's job must still be reachable — a third request for chapter 1
    // joins the still-running job rather than starting a brand-new (duplicate)
    // one. If Bug 1 were present, chapter 1's map entry would have been
    // orphaned by chapter 2's registration and this would start a SECOND
    // analyzer call for chapter 1 instead of joining.
    // Stays wall-clock: the rejoin request either joins chapter 1's existing
    // map entry or (in the buggy case) triggers a second runReview call —
    // which of those happens is exactly what this test is checking, so there
    // is no single mocked-call-entered condition to gate on here; the wait
    // is for the rejoin POST's own network round trip to be processed.
    const rejoin = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await new Promise((r) => setTimeout(r, 20));

    chapter1Call.release();
    const [, rejoinRes] = await Promise.all([chapter1.done, rejoin.done]);

    // Exactly one analyzer call for chapter 1 (the original), one for chapter 2.
    const chapter1Calls = runReview.mock.calls.filter((c) => c[1] === 1);
    const chapter2Calls = runReview.mock.calls.filter((c) => c[1] === 2);
    expect(chapter1Calls).toHaveLength(1);
    expect(chapter2Calls).toHaveLength(1);

    // The rejoined response replays chapter 1's ops (from the ONE shared job).
    expect(rejoinRes.text).toContain('"kind":"ops"');
    expect(rejoinRes.text).toContain('Chapter one line');
  });

  it('regression (Bug 2): two near-simultaneous requests for the identical scope produce exactly one analyzer call, and both responses reflect the same job', async () => {
    // This pins the OBSERVABLE correctness property, not the zero-width race
    // window itself — the fix makes the conflict/join check and the new job's
    // registration happen in one synchronous block with no `await` between
    // them, so the window a black-box HTTP test could exploit to force two
    // concurrent registrations no longer exists (Node can't interleave a
    // second request's handler mid-synchronous-block). A raw fire-both-at-once
    // test is therefore structurally equivalent to the "second POST joins the
    // running job" test above; this test names the race explicitly so the
    // regression intent is documented even though it can't observe the race
    // window directly.
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const call = makeGate<void>();
    runReview.mockImplementation(async (): Promise<ScriptReviewOutput> => {
      call.enter();
      await call.gate;
      return { ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] };
    });

    // Fire both requests back-to-back with no await between the two firePost
    // calls, as close to simultaneous as this test harness allows.
    const first = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    const second = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await call.entered; // exactly one of the two requests invokes runReview

    call.release();
    const [firstRes, secondRes] = await Promise.all([first.done, second.done]);

    // Exactly one analyzer call — one of the two requests always registers
    // the job and the other always joins it, never both registering.
    expect(runReview).toHaveBeenCalledTimes(1);
    // Both responses reflect the same single job's ops.
    expect(firstRes.text).toContain('"kind":"ops"');
    expect(secondRes.text).toContain('"kind":"ops"');
    expect(firstRes.text).toContain('strip_tag');
    expect(secondRes.text).toContain('strip_tag');
  });
});

describe('cancellation (fs-58 follow-up #1481)', () => {
  it('cancel aborts a running whole-book job, sends a cancelled terminal event, and skips the in-flight chapter\'s checkpoint', async () => {
    const { readLedger } = await import('../workspace/script-review-ledger.js');
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
    ]);
    const chapter1 = makeGate<ScriptReviewOutput>();
    runReview.mockImplementationOnce(() => { chapter1.enter(); return chapter1.gate; });
    runReview.mockResolvedValue({ ops: [] });

    const { done } = firePost(`/api/books/${bookId}/script-review`, {});
    done.catch(() => {});
    await chapter1.entered; // let chapter 1's job register and reach the gated analyzer call

    const cancelRes = await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toEqual({ ok: true, cancelled: true });

    chapter1.release({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });
    const res = await done;

    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'error' && e.code === 'cancelled')).toBe(true);
    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(events.some((e) => e.kind === 'checkpoint')).toBe(false);
    // The intra-chapter progress-creep `phase` event (chapter 1's single
    // chunk resolves AFTER the cancel above) must not be emitted once the
    // job is aborted — it's distinguishable from the per-chapter "waiting"
    // phase by carrying `progress` + `chapterId` but no `activityState`
    // (only the chapter-start phase sets that). Guards
    // server/src/routes/script-review.ts:758.
    expect(
      events.some((e) => e.kind === 'phase' && e.progress !== undefined && 'chapterId' in e && !('activityState' in e)),
    ).toBe(false);

    const ledger = await readLedger(bookDir(), manuscriptId);
    expect(ledger.entries['1']).toBeUndefined();
  });

  it('cancel is idempotent — no job running for the book returns cancelled:false', async () => {
    const res = await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, cancelled: false });
  });

  it('cancel aborts every running subset job for a book independently of a main job', async () => {
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Chapter one.' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'Chapter two.' },
    ]);
    const gateCh1 = makeGate<ScriptReviewOutput>();
    const gateCh2 = makeGate<ScriptReviewOutput>();
    runReview.mockImplementation(async (_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) { gateCh1.enter(); return gateCh1.gate; }
      gateCh2.enter();
      return gateCh2.gate;
    });

    const ch1 = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    ch1.done.catch(() => {});
    const ch2 = firePost(`/api/books/${bookId}/script-review`, { chapterId: 2 });
    ch2.done.catch(() => {});
    await Promise.all([gateCh1.entered, gateCh2.entered]);

    const cancelRes = await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});
    expect(cancelRes.body).toEqual({ ok: true, cancelled: true });

    gateCh1.release({ ops: [] });
    gateCh2.release({ ops: [] });
    const [res1, res2] = await Promise.all([ch1.done, ch2.done]);

    expect(parseSse(res1.text).some((e) => e.kind === 'error' && e.code === 'cancelled')).toBe(true);
    expect(parseSse(res2.text).some((e) => e.kind === 'error' && e.code === 'cancelled')).toBe(true);
  });

  it('a chapter fully completed before the cancel is still checkpointed and kept', async () => {
    const { readLedger } = await import('../workspace/script-review-ledger.js');
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Chapter one.' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'Chapter two.' },
    ]);
    const chapter2 = makeGate<ScriptReviewOutput>();
    runReview
      .mockResolvedValueOnce({ ops: [{ id: 1, op: 'strip_tag', newText: 'Chapter one fixed', rationale: 'r' }] })
      .mockImplementationOnce(() => { chapter2.enter(); return chapter2.gate; });

    const { done } = firePost(`/api/books/${bookId}/script-review`, {});
    done.catch(() => {});
    await chapter2.entered; // let chapter 1 finish and chapter 2's gated call start

    await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});
    chapter2.release({ ops: [] });
    await done;

    const ledger = await readLedger(bookDir(), manuscriptId);
    expect(ledger.entries['1'].ops).toHaveLength(1); // chapter 1 (finished before cancel) survives
    expect(ledger.entries['2']).toBeUndefined(); // chapter 2 (in flight at cancel) does not
  });

  /* Regression for the code-review-workflow finding: cancel used to only
     abort the job's controller, never removing it from the registry maps
     — that only happened later, asynchronously, once the in-flight
     analyzer call actually rejected from the abort (which can take a
     real amount of time for a genuine LLM call). In that window, a
     same-scope retry would find the doomed job still registered and JOIN
     it instead of starting fresh, silently defeating the
     cancel-then-restart-immediately UX this route exists for. */
  it('cancel immediately removes the job from the registry, so a same-scope retry starts fresh instead of joining the doomed job', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const firstCall = makeGate<ScriptReviewOutput>();
    runReview.mockImplementationOnce(() => { firstCall.enter(); return firstCall.gate; });
    runReview.mockResolvedValue({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });

    const { done: firstDone } = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    firstDone.catch(() => {});
    await firstCall.entered; // let the first job register and reach the gated call

    const cancelRes = await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});
    expect(cancelRes.body).toEqual({ ok: true, cancelled: true });

    // Retry the SAME scope immediately — WITHOUT waiting for the first
    // (still-gated, not-yet-actually-rejected) job to settle. This is the
    // exact race the finding describes.
    runReview.mockImplementationOnce(() =>
      Promise.resolve({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] }),
    );
    const second = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    /* #2262 — this was a bare 20ms sleep, which is the whole budget for the
       second request to travel supertest -> handler -> fs writes -> runReview,
       and not enough under contention. Wait for the condition instead of at it.
       vi.waitFor rejects with the CALLBACK's own error, so a genuine regression
       still fails on `expected 2, got 1` rather than a polling message — no
       swallow-and-reassert needed. Same idiom as gemini.test.ts:696.

       Asserting the PRESENCE of the second call is what makes this pollable;
       the sibling rejoin test above asserts its ABSENCE and stays wall-clock
       for that reason — the two are not interchangeable.

       Note both causes print the same text: a genuine rejoin regression and a
       box slow enough to blow 2000ms are indistinguishable here. If this ever
       reddens, re-run it in isolation before hunting a registry bug. */
    await vi.waitFor(() => expect(runReview).toHaveBeenCalledTimes(2), { timeout: 2000, interval: 5 });

    firstCall.release({ ops: [] });
    const secondRes = await second.done;
    expect(secondRes.status).toBe(200);
    expect(secondRes.text).toContain('"kind":"ops"');
    expect(secondRes.text).not.toContain('"code":"cancelled"');
  });

  it('cancel immediately clears the conflict lock, so a cross-scope retry does not 409 against the doomed job', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const firstCall = makeGate<ScriptReviewOutput>();
    runReview.mockImplementationOnce(() => { firstCall.enter(); return firstCall.gate; });
    runReview.mockResolvedValue({ ops: [] });

    const { done: wholeBookDone } = firePost(`/api/books/${bookId}/script-review`, {});
    wholeBookDone.catch(() => {});
    await firstCall.entered;

    await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});

    const chapterRes = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
    expect(chapterRes.status).toBe(200); // not 409 — the cancelled whole-book job no longer holds the lock

    firstCall.release({ ops: [] });
    await wholeBookDone;
  });

  it('cancel immediately clears the job from GET /state instead of still reporting it as running', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const firstCall = makeGate<ScriptReviewOutput>();
    runReview.mockImplementationOnce(() => { firstCall.enter(); return firstCall.gate; });

    const { done } = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    done.catch(() => {});
    await firstCall.entered;

    await request(app).post(`/api/books/${bookId}/script-review/cancel`).send({});

    const state = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(state.body.kind).toBe('ledger');

    firstCall.release({ ops: [] });
    await done;
  });
});

describe('reattach-only endpoint (fs-58 follow-up #1481)', () => {
  it('attach joins a live job and replays its buffered events, without starting a second analyzer call', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const call = makeGate<ScriptReviewOutput>();
    runReview.mockImplementation(async () => { call.enter(); return call.gate; });

    const first = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await call.entered;

    // Stays wall-clock: attach doesn't invoke runReview (it joins the
    // existing job), so there's no mocked call to gate on here — the wait
    // is for the attach POST's own subscriber-registration step.
    const attach = firePost(`/api/books/${bookId}/script-review/attach`, { chapterId: 1 });
    await new Promise((r) => setTimeout(r, 20));

    call.release({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });
    const [, attachRes] = await Promise.all([first.done, attach.done]);

    expect(runReview).toHaveBeenCalledTimes(1); // attach joined, did not start a second analyzer call
    expect(attachRes.text).toContain('"kind":"ops"');
    expect(attachRes.text).toContain('strip_tag');
  });

  it('attach 404s when no job matches the requested chapter, and leaves the actually-running chapter untouched', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const jobEntered = new Promise<void>((resolve) => {
      runReview.mockImplementationOnce(async () => { resolve(); return { ops: [] }; });
    });
    const running = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await jobEntered;

    const res = await request(app).post(`/api/books/${bookId}/script-review/attach`).send({ chapterId: 2 });
    expect(res.status).toBe(404);

    await running.done;
  });

  it('attach 404s when no job is running at all for the book', async () => {
    const res = await request(app).post(`/api/books/${bookId}/script-review/attach`).send({});
    expect(res.status).toBe(404);
  });

  it('attach to a whole-book job (no chapterId) joins it and replays events', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const call = makeGate<ScriptReviewOutput>();
    runReview.mockImplementation(async () => { call.enter(); return call.gate; });

    const first = firePost(`/api/books/${bookId}/script-review`, {});
    await call.entered;

    // Stays wall-clock: attach doesn't invoke runReview (it joins the
    // existing job) — see the same-shaped comment above.
    const attach = firePost(`/api/books/${bookId}/script-review/attach`, {});
    await new Promise((r) => setTimeout(r, 20));

    call.release({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });
    const [, attachRes] = await Promise.all([first.done, attach.done]);

    expect(attachRes.text).toContain('"kind":"ops"');
  });
});

describe('ledger checkpointing', () => {
  it('checkpoints a chapter to the ledger as soon as it completes, even with zero subscribers attached', async () => {
    const { readLedger } = await import('../workspace/script-review-ledger.js');
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
    ]);
    const chapter2 = makeGate<{ ops: unknown[] }>();
    runReview
      .mockResolvedValueOnce({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] })
      .mockImplementationOnce(() => { chapter2.enter(); return chapter2.gate; });

    // Use firePost (not a bare `request(app)...send()`) so `.end()` actually
    // dispatches the request — per the established pattern/comment above (see
    // the "res.on('close')" sticky-registry test), an unawaited/undispatched
    // supertest Request has no underlying `req` yet, so `.abort()` on it is a
    // silent no-op and the server never even sees the POST.
    const { req, done } = firePost(`/api/books/${bookId}/script-review`, {});
    done.catch(() => {}); // aborting rejects the promise; only the server-side effect matters here
    await chapter2.entered; // let chapter 1 finish and chapter 2 start before disconnecting
    req.abort(); // disconnect before chapter 2 resolves — job keeps running
    // Stays wall-clock: waiting for the abort()'d socket's close event to be
    // processed server-side has no mocked call to gate on.
    await new Promise((r) => setTimeout(r, 30));

    const ledgerMidRun = await readLedger(bookDir(), manuscriptId);
    expect(ledgerMidRun.entries['1'].ops).toHaveLength(1);
    expect(ledgerMidRun.entries['1'].manuscriptId).toBe(manuscriptId);

    chapter2.release({ ops: [] });
    // Stays wall-clock: waiting for the (already-resolved) chapter 2 result
    // to finish its async ledger write has no mocked-call signal — the mock
    // already resolved above.
    await new Promise((r) => setTimeout(r, 30));
    const ledgerAfter = await readLedger(bookDir(), manuscriptId);
    // Chapter 2 produced zero ops, so no entry is created for it.
    expect(ledgerAfter.entries['2']).toBeUndefined();
  });

  it('broadcasts a checkpoint event carrying the minted version once a chapter is upserted', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    runReview.mockResolvedValue({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
    expect(res.text).toContain('"kind":"checkpoint"');
    expect(res.text).toMatch(/"chapterId":1,"version":\d+/);
  });

  it('a checkpoint write failure for one chapter reports chapter-failed and lets the rest of the run finish', async () => {
    writeBook([
      { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' },
      { id: 2, chapterId: 2, characterId: 'narrator', text: 'World.' },
    ]);
    runReview.mockImplementation((_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.resolve({ ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }] });
      return Promise.resolve({ ops: [{ id: 2, op: 'strip_tag', newText: 'World', rationale: 'r' }] });
    });

    // Not module-mocked (Task 3's other checkpointing tests need the real
    // ledger reads/writes) — spy on the live namespace object so only this
    // one call throws; vi.spyOn on a dynamically-imported ESM namespace
    // works here because the route imports `upsertChapterEntry` as a named
    // (live) binding, same pattern as generation.test.ts's configModule/
    // aggregateModule spies.
    const ledgerModule = await import('../workspace/script-review-ledger.js');
    const spy = vi.spyOn(ledgerModule, 'upsertChapterEntry').mockRejectedValueOnce(new Error('disk full'));

    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      const events = parseSse(res.text);

      // (a) chapter 1's checkpoint write failed -> chapter-failed reported, no checkpoint for it.
      const chapter1Failed = events.find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
      expect(chapter1Failed).toMatchObject({ message: expect.stringContaining('disk full') });
      expect(events.some((e) => e.kind === 'checkpoint' && e.chapterId === 1)).toBe(false);

      // (b) the job kept going — chapter 2 was still reviewed and checkpointed normally.
      expect(events.some((e) => e.kind === 'ops' && e.chapterId === 2)).toBe(true);
      expect(events.some((e) => e.kind === 'checkpoint' && e.chapterId === 2)).toBe(true);

      // (c) the stream still closes cleanly with a final result event, not hung.
      expect(events.find((e) => e.kind === 'result')).toMatchObject({ done: true, reviewedChapters: 2 });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GET /:bookId/script-review/state', () => {
  it('returns kind:"ledger" with existing entries when no job is running', async () => {
    const { upsertChapterEntry } = await import('../workspace/script-review-ledger.js');
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    await upsertChapterEntry(bookDir(), bookId, {
      chapterId: 1,
      manuscriptId,
      ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }],
    });
    const res = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('ledger');
    expect(res.body.entries['1'].ops).toHaveLength(1);
  });

  it('returns kind:"running" with the replay buffer while a job is in flight', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const call = makeGate<{ ops: unknown[] }>();
    runReview.mockImplementation(() => { call.enter(); return call.gate; });

    // Use firePost, not a bare `request(app).post(...).send(...)` — per the
    // established pattern documented above (see the "res.on('close')"
    // sticky-registry test), an unawaited/undispatched supertest Request
    // never actually sends until awaited/.end()'d, so the job would not yet
    // be registered when the GET below fires.
    const { done } = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await call.entered;

    const res = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(res.body.kind).toBe('running');
    // Finding 6 (PR review round 4): `running` is now an ARRAY of running
    // jobs (two different chapters can legitimately run concurrently for
    // the same book) rather than a single {chapterId, replay} pair.
    expect(res.body.running).toHaveLength(1);
    expect(res.body.running[0].chapterId).toBe(1);

    call.release({ ops: [] });
    await done;
  });

  it('replay.lastPhase carries model/engine/activityState so a reattaching client learns them immediately', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const call = makeGate<{ ops: unknown[] }>();
    runReview.mockImplementation(() => { call.enter(); return call.gate; });

    const { done } = firePost(`/api/books/${bookId}/script-review`, { chapterId: 1 });
    await call.entered;

    const res = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(res.body.kind).toBe('running');
    expect(res.body.running[0].replay.lastPhase).toMatchObject({
      activityState: 'waiting',
      model: expect.any(String),
      engine: expect.stringMatching(/local|gemini/),
    });

    call.release({ ops: [] });
    await done;
  });

  it('returns kind:"ledger" with empty entries for a book with neither a job nor pending findings', async () => {
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    const res = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(res.body).toEqual({ kind: 'ledger', entries: {} });
  });

  /* Round-3 review Critical Finding 2 — subsetScriptReviewJobByChapter allows
     two DIFFERENT chapters' single-chapter jobs to run concurrently for the
     same book. The `running` branch used to short-circuit before the ledger
     read ever ran, so a job running for chapter 7 completely hid chapter 3's
     already-persisted, unresolved ledger entry from any client hydrating
     while chapter 7's job was in flight. The fix reads the ledger
     unconditionally and includes it alongside a running job's own replay. */
  it('includes ledger entries for OTHER chapters alongside kind:"running" when a job is running for a different chapter', async () => {
    const { upsertChapterEntry } = await import('../workspace/script-review-ledger.js');
    writeBook([
      { id: 1, chapterId: 3, characterId: 'narrator', text: 'Chapter three line.' },
      { id: 2, chapterId: 7, characterId: 'narrator', text: 'Chapter seven line.' },
    ]);
    // Chapter 3 already has a persisted, unresolved finding from an earlier run.
    await upsertChapterEntry(bookDir(), bookId, {
      chapterId: 3,
      manuscriptId,
      ops: [{ id: 1, op: 'strip_tag', newText: 'Chapter three line', rationale: 'r' }],
    });

    const call = makeGate<{ ops: unknown[] }>();
    runReview.mockImplementation(() => { call.enter(); return call.gate; });

    // Start a job for chapter 7 — a DIFFERENT chapter than the one with the
    // persisted ledger entry.
    const { done } = firePost(`/api/books/${bookId}/script-review`, { chapterId: 7 });
    await call.entered;

    const res = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(res.body.kind).toBe('running');
    expect(res.body.running).toHaveLength(1);
    expect(res.body.running[0].chapterId).toBe(7);
    // Chapter 3's persisted finding must still be visible, not hidden by
    // chapter 7's in-flight job.
    expect(res.body.entries['3']).toBeDefined();
    expect(res.body.entries['3'].ops).toHaveLength(1);

    call.release({ ops: [] });
    await done;
  });

  /* Round-4 review Finding 6 — two different chapters' single-chapter
     reviews can legitimately run concurrently for the same book
     (subsetScriptReviewJobByChapter is keyed by bookId:chapterId — see the
     "sticky job registry" Bug-1 regression test above). GET /state used to
     report only the FIRST match (mainScriptReviewJobByBook.get(bookId) ??
     findSubsetJobForBook(bookId)), so a client reloading while two jobs were
     running only ever attached to one of them, missing the other job's live
     progress/error visibility entirely (a visibility gap, not data loss —
     the other job still completes and checkpoints correctly regardless).
     Report every currently-running job for the book. */
  it('reports BOTH running jobs when two different chapters are concurrently running for the same book', async () => {
    writeBook([
      { id: 1, chapterId: 5, characterId: 'narrator', text: 'Chapter five line.' },
      { id: 2, chapterId: 8, characterId: 'narrator', text: 'Chapter eight line.' },
    ]);
    const gateCh5 = makeGate<{ ops: unknown[] }>();
    const gateCh8 = makeGate<{ ops: unknown[] }>();
    runReview.mockImplementation((_m, chapterId): Promise<{ ops: unknown[] }> => {
      if (chapterId === 5) { gateCh5.enter(); return gateCh5.gate; }
      gateCh8.enter();
      return gateCh8.gate;
    });

    const first = firePost(`/api/books/${bookId}/script-review`, { chapterId: 5 });
    await gateCh5.entered;
    const second = firePost(`/api/books/${bookId}/script-review`, { chapterId: 8 });
    await gateCh8.entered;

    const res = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(res.body.kind).toBe('running');
    expect(res.body.running).toHaveLength(2);
    const chapterIds = res.body.running.map((r: { chapterId: number }) => r.chapterId).sort();
    expect(chapterIds).toEqual([5, 8]);

    gateCh5.release({ ops: [] });
    gateCh8.release({ ops: [] });
    await Promise.all([first.done, second.done]);
  });
});

describe('mutation endpoints', () => {
  async function seedEntry() {
    const { upsertChapterEntry } = await import('../workspace/script-review-ledger.js');
    writeBook([{ id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello,' }]);
    return upsertChapterEntry(bookDir(), bookId, {
      chapterId: 1,
      manuscriptId,
      ops: [{ id: 1, op: 'strip_tag', newText: 'Hello', rationale: 'r' }],
    });
  }

  it('POST /discard removes the named chapters entirely', async () => {
    await seedEntry();
    const res = await request(app)
      .post(`/api/books/${bookId}/script-review/discard`)
      .send({ chapterIds: [1] });
    expect(res.status).toBe(200);
    const state = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(state.body.entries['1']).toBeUndefined();
  });

  it('POST /resolve removes only the named op keys and no-ops on a stale version', async () => {
    const entry = await seedEntry();
    const stale = await request(app)
      .post(`/api/books/${bookId}/script-review/resolve`)
      .send({ chapterId: 1, version: entry.version + 1, appliedOpKeys: ['1:1:strip_tag'] });
    expect(stale.body.ok).toBe(false);

    const ok = await request(app)
      .post(`/api/books/${bookId}/script-review/resolve`)
      .send({ chapterId: 1, version: entry.version, appliedOpKeys: ['1:1:strip_tag'] });
    expect(ok.body.ok).toBe(true);
    const state = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(state.body.entries['1']).toBeUndefined(); // was the only op — entry deleted
  });

  it('PATCH /selection merges overrides and no-ops on a stale version', async () => {
    const entry = await seedEntry();
    const res = await request(app)
      .patch(`/api/books/${bookId}/script-review/selection`)
      .send({ chapterId: 1, version: entry.version, selected: { '1:1:strip_tag': false } });
    expect(res.body.ok).toBe(true);
    const state = await request(app).get(`/api/books/${bookId}/script-review/state`);
    expect(state.body.entries['1'].selected).toEqual({ '1:1:strip_tag': false });
  });

  it('PATCH /selection rejects null selected payload with 400', async () => {
    const entry = await seedEntry();
    const res = await request(app)
      .patch(`/api/books/${bookId}/script-review/selection`)
      .send({ chapterId: 1, version: entry.version, selected: null });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('chapterId, version, and selected are required.');
  });
});

/* #2292 (owner decision) — a checkpoint-save lock timeout reports contention,
 * not a broken chapter.
 *
 * `upsertChapterEntry` takes `script-review-ledger:<bookId>`, so ordinary
 * contention (a concurrent /resolve or selection PATCH on the same book)
 * reaches this route's per-chapter failure path. The shape stays per-chapter —
 * failing a whole multi-chapter review because one chapter hit the ledger lock
 * is worse than reporting the one, and the chapter's ops were already
 * broadcast live — but the reason no longer reads as a fault in that chapter.
 *
 * Two-directional: an ordinary ledger-write failure keeps its own message,
 * which is the half that reddens if the route rewrote every reason.
 */
describe('script-review — per-chapter reason on a lock timeout (#2292)', () => {
  async function reviewWithLedgerThrow(toThrow: unknown) {
    writeBook(SENTENCES);
    runReview.mockImplementation((_m: string, chapterId: number): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.resolve(CANNED_OPS);
      return Promise.resolve({ ops: [] });
    });

    const ledger = await import('../workspace/script-review-ledger.js');
    const spy = vi.spyOn(ledger, 'upsertChapterEntry').mockRejectedValue(toThrow);
    try {
      return await request(app).post(`/api/books/${bookId}/script-review`).send({});
    } finally {
      spy.mockRestore();
    }
  }

  it('names contention in the chapter-failed message', async () => {
    const { LockAcquisitionTimeoutError, LOCK_CONTENTION_ITEM_REASON } = await import(
      '../workspace/file-lock.js'
    );
    const res = await reviewWithLedgerThrow(
      new LockAcquisitionTimeoutError('script-review-ledger:b_x', 10_000),
    );

    const events = parseSse(res.text);
    /* The site really ran — chapter 1 is the only one with ops, so it is the
       only one that reaches `upsertChapterEntry` at all. */
    const failed = events.find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
    expect(failed).toBeDefined();
    expect(failed?.message).toBe(`Failed to save findings: ${LOCK_CONTENTION_ITEM_REASON}`);
    /* The route's own framing survives; only the reason changed. And never
       the raw lock text, which read as "this chapter is broken". */
    expect(failed?.message).toContain('Failed to save findings:');
    expect(failed?.message).not.toContain('withKeyLock');
  });

  it('an ordinary ledger failure keeps its own message', async () => {
    const res = await reviewWithLedgerThrow(new Error('simulated disk-full'));

    const events = parseSse(res.text);
    const failed = events.find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
    expect(failed?.message).toBe('Failed to save findings: simulated disk-full');
  });
});
describe('script-review -- a chapter-failed frame never carries a path (#4236)', () => {
  const ABS = 'C:\\Users\\someone\\books\\The Quota\\.audiobook\\script-review.json';
  const fsErr = () =>
    Object.assign(new Error(`EBUSY: resource busy or locked, open '${ABS}'`), {
      code: 'EBUSY',
      syscall: 'open',
      path: ABS,
    });
  const CURATED = 'Files could not be read or written right now. Try again.';

  it('an analyzer-side fs error is curated', async () => {
    writeBook(SENTENCES);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    runReview.mockImplementation((_m: string, chapterId: number): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.reject(fsErr());
      return Promise.resolve({ ops: [] });
    });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    quiet.mockRestore();
    const failed = parseSse(res.text).find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
    expect(failed?.message).toBe(CURATED);
    expect(res.text).not.toContain('Quota');
    expect(res.text).not.toContain('script-review.json');
  });

  it('an endpoint 404 carries the Base URL hint, once, and a 503 does not (M4)', async () => {
    writeBook(SENTENCES);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { AnalyzerHttpError, ENDPOINT_404_BASE_URL_HINT } = await import('../analyzer/errors.js');
    let status = 404;
    runReview.mockImplementation((_m: string, chapterId: number): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.reject(new AnalyzerHttpError('openai', status, '404 page not found', `Endpoint m returned ${status}: 404 page not found`));
      return Promise.resolve({ ops: [] });
    });
    const notFound = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    status = 503;
    const unavailable = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    quiet.mockRestore();
    const msg = (r: { text: string }) => parseSse(r.text).find((e) => e.kind === 'chapter-failed' && e.chapterId === 1)?.message as string;
    expect(msg(notFound)).toBe(`Endpoint m returned 404: 404 page not found ${ENDPOINT_404_BASE_URL_HINT}`);
    expect(msg(unavailable)).toBe('Endpoint m returned 503: 404 page not found');
  });

  it('a ledger-save fs error is curated and keeps the route framing', async () => {
    writeBook(SENTENCES);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    runReview.mockImplementation((_m: string, chapterId: number): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.resolve(CANNED_OPS);
      return Promise.resolve({ ops: [] });
    });
    const ledger = await import('../workspace/script-review-ledger.js');
    const spy = vi.spyOn(ledger, 'upsertChapterEntry').mockRejectedValue(fsErr());
    try {
      const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
      const failed = parseSse(res.text).find((e) => e.kind === 'chapter-failed' && e.chapterId === 1);
      expect(failed?.message).toBe(`Failed to save findings: ${CURATED}`);
      expect(res.text).not.toContain('Quota');
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });
});

describe('POST /api/books/:bookId/script-review — unset book language (Task 6 #2246)', () => {
  it('emits a per-chapter chapter-failed (never a whole-request 409) when the book has no language', async () => {
    writeBook(SENTENCES);
    // Baseline fixture sets language:'en'; carve it out to model an unset book.
    const dir = bookDir();
    const statePath = join(dir, '.audiobook', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    delete state.language;
    writeFileSync(statePath, JSON.stringify(state));
    runReview.mockResolvedValue(CANNED_OPS);

    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    /* Batch tier shape: the route still 200s and streams, and each chapter
       that would need the language fails on its OWN `chapter-failed` event.
       A whole-request 409 is explicitly WRONG here (design Part 2). */
    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    const failures = events.filter((e) => e.kind === 'chapter-failed');
    expect(failures.length).toBeGreaterThan(0);
    /* The reviewer was never asked to run on an unstated language. */
    expect(runReview).not.toHaveBeenCalled();
    /* No client-facing message carries a filesystem path. */
    for (const f of failures) {
      expect(String(f.message)).not.toMatch(/[A-Za-z]:\\|\/(Users|home|AudiobookWorkspace)/);
    }
    /* Task 9b (#2409) — each language-unset chapter-failed carries the
       machine-readable code the frontend keys on, with the message unchanged. */
    for (const f of failures) {
      expect(f.code).toBe('language_unset');
      expect(String(f.message)).toBeTruthy();
    }
  });

  it('the control: a book WITH a language reviews normally (no chapter-failed)', async () => {
    writeBook(SENTENCES); // fixture language:'en'
    runReview.mockImplementation((_m, chapterId): Promise<ScriptReviewOutput> => {
      if (chapterId === 1) return Promise.resolve(CANNED_OPS);
      return Promise.resolve({ ops: [] });
    });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(res.status).toBe(200);
    const events = parseSse(res.text);
    expect(events.some((e) => e.kind === 'chapter-failed')).toBe(false);
    expect(events.find((e) => e.kind === 'result')).toBeTruthy();
  });

  it('a throw after selection (the warm step rejecting) still reaches the launch catch as internal_error (#3084 P23 keeps it)', async () => {
    writeBook(SENTENCES);
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => ({
      analyzer: {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: () => Promise.reject(new Error('not used')),
        runStage2Chapter: () => Promise.reject(new Error('not used')),
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: () => Promise.reject(new Error('not used')),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () => Promise.resolve(null),
      } as Analyzer,
      engine: 'local',
      model: 'qwen3.5:9b',
      fallbackModel: null,
      fallbackEngine: null,
    }));
    warmOllamaModelMock.mockRejectedValueOnce(new Error('warm step exploded'));
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1 });
    expect(res.status).toBe(200);
    expect(parseSse(res.text).some((e) => e.kind === 'error' && e.code === 'internal_error')).toBe(true);
    expect(runReview).not.toHaveBeenCalled();
  });

  it('an endpoint that is not configured reports analyzer-endpoint-missing, not internal_error (#3084 P23)', async () => {
    writeBook(SENTENCES);
    const { AnalyzerEndpointMissingError } = await import('../analyzer/errors.js');
    selectAnalyzerForPhaseMock.mockImplementationOnce(() => {
      throw new AnalyzerEndpointMissingError('gone', 'run-pick');
    });
    const res = await request(app).post(`/api/books/${bookId}/script-review`).send({ chapterId: 1, model: 'openai:gone::m' });
    expect(res.status).toBe(200);
    const error = parseSse(res.text).find((e) => e.kind === 'error');
    expect(error).toMatchObject({ kind: 'error', code: 'analyzer-endpoint-missing' });
    expect(runReview).not.toHaveBeenCalled();
  });
});


/* #5801 step 4 — the pass awaits warmCapacityFor (learns the served context) before it sizes a chapter's chunks. */
describe('script-review learns the served context before sizing (#5801)', () => {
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
    /* An earlier test can leave a one-shot selection queued; start from the plain selection. */
    selectAnalyzerForPhaseMock.mockReset();
    selectAnalyzerForPhaseMock.mockImplementation(() => ({
      analyzer: {
        runStage1: () => Promise.reject(new Error('not used')),
        runStage1Chapter: () => Promise.reject(new Error('not used')),
        runStage2Chapter: () => Promise.reject(new Error('not used')),
        runEmotionChapter: () => Promise.reject(new Error('not used')),
        runScriptReviewChapter: (m: string, c: number, p: string, call: unknown) => runReview(m, c, p, call),
        runStage3Chapter: () => Promise.reject(new Error('not used')),
        runAttributionEscalation: () => Promise.resolve(null),
      } as Analyzer,
      engine: engineState.engine,
      model: 'test-model',
      fallbackModel: null,
      fallbackEngine: null,
    }));
  });
  afterAll(() => vi.unstubAllGlobals());

  it('a local selection: warms with the active local selection, asking /api/show once', async () => {
    const { shows } = stubShow();
    engineState.engine = 'local';
    writeBook(SENTENCES);
    runReview.mockResolvedValue({ ops: [] });
    await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(warmSpy).toHaveBeenCalled();
    expect(warmSpy.mock.calls[0][0]).toEqual({ engine: 'local', model: 'test-model' });
    expect(shows()).toHaveLength(1);
  });

  /* Review pass 1: the tests above only see the warm CALLED. Sizing must WAIT for it: a warm that is fired
     and not awaited sizes the first chapter against a cold cache, at the unclamped budget. */
  it('a local selection: the FIRST chapter is cut for the served 8192 window, not the cold 32768', async () => {
    stubShow();
    engineState.engine = 'local';
    const big = Array.from({ length: 400 }, (_, i) => ({
      id: i + 1,
      chapterId: 1,
      characterId: 'narrator',
      text: `Sentence number ${i} of a long chapter that runs on and on.`,
    }));
    writeBook(big);
    runReview.mockResolvedValue({ ops: [] });
    await request(app).post(`/api/books/${bookId}/script-review`).send({});
    const prompts = runReview.mock.calls.filter((c) => c[1] === 1).map((c) => (c[2] as string).length);
    /* 400 sentences / ~25k chars: 22 chunks of at most ~3.6k at the clamped budget (the cold 32768 cuts a handful). */
    expect(prompts.length).toBeGreaterThan(15);
    expect(Math.max(...prompts)).toBeLessThan(5000);
  });

  it('a gemini selection: no /api/show request is made', async () => {
    const { shows } = stubShow();
    engineState.engine = 'gemini';
    writeBook(SENTENCES);
    runReview.mockResolvedValue({ ops: [] });
    await request(app).post(`/api/books/${bookId}/script-review`).send({});
    expect(warmSpy.mock.calls.every((c) => c[0].engine === 'gemini')).toBe(true);
    expect(shows()).toHaveLength(0);
  });
});
