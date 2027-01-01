/* #3198 — the two analysis SSE readers (`realAnalyseManuscript`,
 * `realRunAnalysisForChapters`) must reject with an `AnalysisError` carrying
 * a CONNECTION-level code (src/lib/analysis-stream-codes.ts) rather than a
 * plain `Error`, because the stream middleware classifies on that code:
 * `stream_no_result` is a quiet close, `stream_failed` is terminal. Pass 5
 * measured that reverting api.ts wholesale left 5008/5008 green — every
 * middleware test builds its own error, so nothing checked what api.ts
 * actually throws. These drive the real readers over a stubbed `fetch` (the
 * same fetch + ReadableStream SSE harness as api-analysis-run-engine.test.ts).
 *
 * Mutation per case: revert the named throw site to `throw new Error(...)`
 * → `toBeInstanceOf(AnalysisError)` reddens. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ANALYSIS_STREAM_FAILED, ANALYSIS_STREAM_NO_RESULT } from './analysis-stream-codes';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A 200 whose body emits the given SSE frames then closes cleanly. */
function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: stream,
    text: () => Promise.resolve(''),
  } as unknown as Response;
}

function failedResponse(status: number): Response {
  return {
    ok: false,
    status,
    statusText: 'Internal Server Error',
    body: null,
    text: () => Promise.resolve(''),
  } as unknown as Response;
}

const PHASE_FRAME = JSON.stringify({ kind: 'phase', phaseId: 0, progress: 0.5 });

describe('realAnalyseManuscript — connection-level failure codes', () => {
  it('a clean 200 that ends without a result frame rejects with AnalysisError code stream_no_result', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(sseResponse([PHASE_FRAME]));
    const err = await api.analyseManuscript('mns-1', {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe(ANALYSIS_STREAM_NO_RESULT);
    expect((err as Error).message).toBe('Analysis stream ended without a result event.');
  });

  it('a non-2xx response rejects with AnalysisError code stream_failed naming the status', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(failedResponse(500));
    const err = await api.analyseManuscript('mns-1', {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe(ANALYSIS_STREAM_FAILED);
    expect((err as Error).message).toBe('Analysis stream failed (500).');
  });
});

describe('realRunAnalysisForChapters — the same two codes on the subset route', () => {
  /* The middleware subscribes through this reader for `kind: 'subset'`
     snapshots, and the subset route ends WITHOUT a result frame by design
     when other chapters still need retry — so this reader, of the two, is
     the one that actually produces `stream_no_result` in normal use. Pass 5
     🟡 22: it still threw plain `Error` at both sites. */
  it('a clean 200 that ends without a result frame rejects with AnalysisError code stream_no_result', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(sseResponse([PHASE_FRAME]));
    const err = await api.runAnalysisForChapters('mns-1', [4], {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe(ANALYSIS_STREAM_NO_RESULT);
    expect((err as Error).message).toBe('Subset analysis stream ended without a result event.');
  });

  it('a non-2xx response rejects with AnalysisError code stream_failed naming the status', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(failedResponse(503));
    const err = await api.runAnalysisForChapters('mns-1', [4], {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe(ANALYSIS_STREAM_FAILED);
    expect((err as Error).message).toBe('Subset analysis failed (503).');
  });
});

describe('chapter-failed frames — phase reaches onChapterFailed (plan 287 T1)', () => {
  /* Both readers copy the frame's fields into the callback argument one by
     one, so a new field is dropped unless each parser names it. */
  const FAILED_FRAME = JSON.stringify({
    kind: 'chapter-failed',
    chapterId: 4,
    message: 'cast failed',
    code: 'analyzer-timeout',
    remediation: 'retry',
    phase: 'cast',
  });
  const RESULT_FRAME = JSON.stringify({
    kind: 'result',
    response: { characters: [], chapters: [], sentences: [] },
  });

  it('main stream parser passes phase to onChapterFailed', async () => {
    const { api } = await import('./api');
    fetchMock.mockResolvedValueOnce(sseResponse([FAILED_FRAME, RESULT_FRAME]));
    const seen: Array<{ chapterId: number; phase?: string }> = [];
    await api.analyseManuscript('mns-1', { onChapterFailed: (e) => seen.push(e) }).catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0].phase).toBe('cast');
  });

  it('subset stream parser passes phase to onChapterFailed', async () => {
    const { api } = await import('./api');
    fetchMock.mockResolvedValueOnce(sseResponse([FAILED_FRAME, RESULT_FRAME]));
    const seen: Array<{ chapterId: number; phase?: string }> = [];
    await api
      .runAnalysisForChapters('mns-1', [4], { onChapterFailed: (e) => seen.push(e) })
      .catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0].phase).toBe('cast');
  });
});

describe('#3435 refusal codes map to AnalysisError(message, code)', () => {
  function refusedResponse(body: Record<string, unknown>): Response {
    return {
      ok: false,
      status: 409,
      statusText: 'Conflict',
      body: null,
      text: () => Promise.resolve(JSON.stringify(body)),
    } as unknown as Response;
  }
  const MAIN_RUNNING = {
    error: 'main_analysis_running',
    draining: false,
    message: 'The analysis is still running on this book. Pause it first, then try again.',
  };
  const SUBSET_RUNNING = {
    error: 'subset_analysis_running',
    message: 'A chapter retry is running on this book. Wait for it to finish, then resume the analysis.',
  };
  const MAIN_DRAINING = {
    error: 'main_analysis_running',
    draining: true,
    message: 'The analysis on this book is still stopping. Try again in a moment.',
  };

  it('realRunAnalysisForChapters maps a 409 main_analysis_running body to AnalysisError(message, code)', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(refusedResponse(MAIN_RUNNING));
    const err = await api.runAnalysisForChapters('mns-1', [4], {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe('main_analysis_running');
    expect((err as Error).message).toBe(MAIN_RUNNING.message);
  });

  it('realAnalyseManuscript maps 409 subset_analysis_running and main_analysis_running', async () => {
    const { api, AnalysisError } = await import('./api');
    for (const body of [SUBSET_RUNNING, MAIN_DRAINING]) {
      fetchMock.mockResolvedValueOnce(refusedResponse(body));
      const err = await api.analyseManuscript('mns-1', {}).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AnalysisError);
      expect((err as InstanceType<typeof AnalysisError>).code).toBe(body.error);
      expect((err as Error).message).toBe(body.message);
    }
  });

  it('the same codes as SSE error frames map to the same AnalysisError', async () => {
    const { api, AnalysisError } = await import('./api');
    const frame = (b: Record<string, unknown>) =>
      JSON.stringify({ kind: 'error', code: b.error, message: b.message, draining: b.draining });
    fetchMock.mockResolvedValueOnce(sseResponse([frame(MAIN_RUNNING)]));
    const subsetErr = await api.runAnalysisForChapters('mns-1', [4], {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(subsetErr).toBeInstanceOf(AnalysisError);
    expect((subsetErr as InstanceType<typeof AnalysisError>).code).toBe('main_analysis_running');
    expect((subsetErr as Error).message).toBe(MAIN_RUNNING.message);
    for (const body of [SUBSET_RUNNING, MAIN_DRAINING]) {
      fetchMock.mockResolvedValueOnce(sseResponse([frame(body)]));
      const err = await api.analyseManuscript('mns-1', {}).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AnalysisError);
      expect((err as InstanceType<typeof AnalysisError>).code).toBe(body.error);
      expect((err as Error).message).toBe(body.message);
    }
  });

  /* #3967 pass 4 - whether the refused-against writer is still live or only draining is
     the one fact the middleware needs to decide if its snapshot is stale, so it travels on
     the error from the 409 body and from both SSE error frames. */
  it('carries `draining` from the 409 body and from both readers SSE error frames', async () => {
    const { api } = await import('./api');
    const draining = async (call: () => Promise<unknown>) =>
      ((await call().then(() => null, (e: unknown) => e)) as { draining?: boolean }).draining;
    const frame = (b: Record<string, unknown>) =>
      JSON.stringify({ kind: 'error', code: b.error, message: b.message, draining: b.draining });
    for (const [body, want] of [[MAIN_DRAINING, true], [MAIN_RUNNING, false]] as const) {
      fetchMock.mockResolvedValueOnce(refusedResponse(body));
      expect(await draining(() => api.analyseManuscript('mns-1', {}))).toBe(want);
      fetchMock.mockResolvedValueOnce(sseResponse([frame(body)]));
      expect(await draining(() => api.analyseManuscript('mns-1', {}))).toBe(want);
      fetchMock.mockResolvedValueOnce(sseResponse([frame(body)]));
      expect(await draining(() => api.runAnalysisForChapters('mns-1', [4], {}))).toBe(want);
    }
    fetchMock.mockResolvedValueOnce(refusedResponse(SUBSET_RUNNING));
    expect(await draining(() => api.analyseManuscript('mns-1', {}))).toBeUndefined();
  });

  /* #3829 - a start on a book whose chapter hints are out of sync with state.json is a 409
     `{ error: <curated sentence>, code }` (the restructure routes' shape: the sentence is in
     `error`, the machine code in `code`). The user must see the sentence, not "failed (409)". */
  it('maps a 409 hints_out_of_sync body to AnalysisError(error sentence, code) on both readers', async () => {
    const { api, AnalysisError } = await import('./api');
    const HINTS = {
      error: "This book's chapter list is out of date with its manuscript. Re-parse it from the book's menu in the Library to fix this.",
      code: 'hints_out_of_sync',
    };
    for (const start of [
      () => api.analyseManuscript('mns-1', {}),
      () => api.runAnalysisForChapters('mns-1', [4], {}),
    ]) {
      fetchMock.mockResolvedValueOnce(refusedResponse(HINTS));
      const err = await start().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AnalysisError);
      expect((err as InstanceType<typeof AnalysisError>).code).toBe('hints_out_of_sync');
      expect((err as Error).message).toBe(HINTS.error);
    }
  });

  /* #5145 - a chapter whose saved sentences are in no chapter is the same 409 shape under its own
     code: the user must see the server's sentence (re-analyse the chapter, not re-parse). */
  it('maps a 409 chapter_analysis_mismatch body to AnalysisError(error sentence, code) on both readers', async () => {
    const { api, AnalysisError } = await import('./api');
    const MISMATCH = {
      error:
        'The saved analysis of chapter 2 ("The Lighthouse") does not match its text. Re-analyse that chapter from the Generate screen to rebuild it.',
      code: 'chapter_analysis_mismatch',
      chapterId: 2,
    };
    for (const start of [
      () => api.analyseManuscript('mns-1', {}),
      () => api.runAnalysisForChapters('mns-1', [4], {}),
    ]) {
      fetchMock.mockResolvedValueOnce(refusedResponse(MISMATCH));
      const err = await start().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AnalysisError);
      expect((err as InstanceType<typeof AnalysisError>).code).toBe('chapter_analysis_mismatch');
      expect((err as Error).message).toBe(MISMATCH.error);
      // The named chapter rides on the error (#5145): the Generate view puts the sentence on its row.
      expect((err as InstanceType<typeof AnalysisError>).chapterId).toBe(2);
    }
  });

  /* #5145 - the restructure routes answer the same 409; the error keeps its sentence and carries the chapter. */
  it('a restructure 409 chapter_analysis_mismatch becomes an AnalysisError carrying chapterId; hints_out_of_sync stays a plain Error', async () => {
    const { api, AnalysisError } = await import('./api');
    const jsonResponse = (body: Record<string, unknown>): Response =>
      ({ ok: false, status: 409, json: () => Promise.resolve(body) }) as unknown as Response;
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'Mismatch sentence.', code: 'chapter_analysis_mismatch', chapterId: 3 }),
    );
    const mismatch = await api.mergeChapters('b1', [1, 2]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(mismatch).toBeInstanceOf(AnalysisError);
    expect((mismatch as Error).message).toBe('Mismatch sentence.');
    expect((mismatch as InstanceType<typeof AnalysisError>).code).toBe('chapter_analysis_mismatch');
    expect((mismatch as InstanceType<typeof AnalysisError>).chapterId).toBe(3);
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Re-parse it.', code: 'hints_out_of_sync' }));
    const hints = await api.mergeChapters('b1', [1, 2]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(hints).not.toBeInstanceOf(AnalysisError);
    expect((hints as Error).message).toBe('Re-parse it.');
  });

  /* #7044 — the Restructure view tells a refusal that changed nothing by this code. */
  it("a restructure refusal keeps the server's code", async () => {
    const { api } = await import('./api');
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: () => Promise.resolve({ error: 'Busy.', code: 'book_busy' }),
    } as unknown as Response);
    const err = await api.reorderChapters('b1', [2, 1]).catch((e: unknown) => e);
    expect((err as Error).message).toBe('Busy.');
    expect((err as { code?: unknown }).code).toBe('book_busy');
  });

  /* #5145 - rename answers the same 409 (finding D); the chapter must reach the caller. */
  it('a rename 409 chapter_analysis_mismatch becomes an AnalysisError carrying chapterId; every other rename failure stays a plain Error', async () => {
    const { api, AnalysisError } = await import('./api');
    const failure = (status: number, body: Record<string, unknown>): Response =>
      ({ ok: false, status, json: () => Promise.resolve(body) }) as unknown as Response;
    fetchMock.mockResolvedValueOnce(
      failure(409, { error: 'Mismatch sentence.', code: 'chapter_analysis_mismatch', chapterId: 2 }),
    );
    const mismatch = await api.renameChapter('b1', 1, 'New').then(
      () => null,
      (e: unknown) => e,
    );
    expect(mismatch).toBeInstanceOf(AnalysisError);
    expect((mismatch as Error).message).toBe('Mismatch sentence.');
    expect((mismatch as InstanceType<typeof AnalysisError>).code).toBe('chapter_analysis_mismatch');
    expect((mismatch as InstanceType<typeof AnalysisError>).chapterId).toBe(2);
    for (const [status, body] of [
      [409, { error: 'Re-parse it.', code: 'hints_out_of_sync' }],
      [400, { error: 'Title must not be empty.' }],
    ] as const) {
      fetchMock.mockResolvedValueOnce(failure(status, body));
      const other = await api.renameChapter('b1', 1, 'New').then(
        () => null,
        (e: unknown) => e,
      );
      expect(other).not.toBeInstanceOf(AnalysisError);
      expect((other as Error).message).toBe(body.error);
    }
  });

  /* #3436 - a start while the book is rendering is a 409 `{ error: <curated sentence>, code:
     'book_busy' }` before the stream opens, or a terminal SSE `error` frame (code `book_busy`,
     the sentence in `message`) when a render registered ahead of it. Either way the user must see
     the server's sentence, not "failed (409)". */
  it('maps a book_busy refusal (409 body and SSE frame) to AnalysisError(server sentence, book_busy) on both readers', async () => {
    const { api, AnalysisError } = await import('./api');
    const BUSY = {
      error:
        'This book is busy (rendering audio). Analysis is refused while it is rendering audio, so it was not started. Wait for the render to finish, then try again.',
      code: 'book_busy',
    };
    const starts = [
      () => api.analyseManuscript('mns-1', {}),
      () => api.runAnalysisForChapters('mns-1', [4], {}),
    ];
    for (const start of starts) {
      fetchMock.mockResolvedValueOnce(refusedResponse(BUSY));
      const err = await start().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AnalysisError);
      expect((err as InstanceType<typeof AnalysisError>).code).toBe('book_busy');
      expect((err as Error).message).toBe(BUSY.error);
    }
    for (const start of starts) {
      fetchMock.mockResolvedValueOnce(
        sseResponse([JSON.stringify({ kind: 'error', code: BUSY.code, message: BUSY.error })]),
      );
      const err = await start().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AnalysisError);
      expect((err as InstanceType<typeof AnalysisError>).code).toBe('book_busy');
      expect((err as Error).message).toBe(BUSY.error);
    }
  });

  /* #3400 pass 8 - the server refuses an analysis start while the book is being
     restructured. Same quiet "try again" outcome as the #3435 refusals, on every
     reader and both wire forms; never a generic `stream_failed`. */
  describe('chapters_restructuring', () => {
    const RESTRUCTURING = {
      error: 'chapters_restructuring',
      message: 'The chapters of this book are being changed. Try again in a moment.',
    };
    const frame = JSON.stringify({ kind: 'error', code: RESTRUCTURING.error, message: RESTRUCTURING.message });

    it('maps the 409 body on the main and the subset reader', async () => {
      const { api, AnalysisError } = await import('./api');
      for (const call of [
        () => api.analyseManuscript('mns-1', {}),
        () => api.runAnalysisForChapters('mns-1', [4], {}),
      ]) {
        fetchMock.mockResolvedValueOnce(refusedResponse(RESTRUCTURING));
        const err = await call().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(AnalysisError);
        expect((err as InstanceType<typeof AnalysisError>).code).toBe('chapters_restructuring');
        expect((err as Error).message).toBe(RESTRUCTURING.message);
      }
    });

    it('maps the late SSE error frame on the main and the subset reader', async () => {
      const { api, AnalysisError } = await import('./api');
      for (const call of [
        () => api.analyseManuscript('mns-1', {}),
        () => api.runAnalysisForChapters('mns-1', [4], {}),
      ]) {
        fetchMock.mockResolvedValueOnce(sseResponse([frame]));
        const err = await call().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(AnalysisError);
        expect((err as InstanceType<typeof AnalysisError>).code).toBe('chapters_restructuring');
        expect((err as Error).message).toBe(RESTRUCTURING.message);
      }
    });
  });
});

describe('#5001 a 409 design_in_progress body maps to AnalysisError(server sentence, code)', () => {
  const DESIGN_BUSY = {
    error:
      'A "Design full cast" run is in progress for this book. Wait for it to finish (or cancel it) before re-analysing.',
    code: 'design_in_progress',
  };
  const refused = {
    ok: false,
    status: 409,
    statusText: 'Conflict',
    body: null,
    text: () => Promise.resolve(JSON.stringify(DESIGN_BUSY)),
  } as unknown as Response;

  it('realAnalyseManuscript rejects with the server sentence', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(refused);
    const err = await api.analyseManuscript('mns-1', {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as Error).message).toBe(DESIGN_BUSY.error);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe('design_in_progress');
  });

  it('realRunAnalysisForChapters rejects with the server sentence', async () => {
    const { api, AnalysisError } = await import('./api');
    fetchMock.mockResolvedValueOnce(refused);
    const err = await api.runAnalysisForChapters('mns-1', [4], {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as Error).message).toBe(DESIGN_BUSY.error);
    expect((err as InstanceType<typeof AnalysisError>).code).toBe('design_in_progress');
  });
});

/* #6919 -- a held book answers 503 before the stream opens, with a sentence to show. */
describe.each([
  ['realAnalyseManuscript', false],
  ['realRunAnalysisForChapters', true],
])('%s — a book that is in use', (_name, subset) => {
  it("rejects with the server's sentence", async () => {
    const { api, AnalysisError } = await import('./api');
    const sentence = "The book's state file could not be read right now.";
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      body: null,
      text: () => Promise.resolve(JSON.stringify({ error: sentence })),
    } as unknown as Response);
    const run = subset ? api.runAnalysisForChapters('mns-1', [1], {}) : api.analyseManuscript('mns-1', {});
    const err = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as Error).message).toBe(sentence);
  });
});
