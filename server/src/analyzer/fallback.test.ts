/* FallbackAnalyzer — verifies the load-bearing rule from plan 29: Gemini
   fallback fires ONLY when the primary analyzer throws LocalUnreachableError.
   Every other error type (HTTP 500, validation failure, schema mismatch)
   propagates unchanged. The rule prevents silent Gemini quota burn when
   the local stack is reachable but broken — surfacing the error forces
   the operator to fix the root cause. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { FallbackAnalyzer, selectAnalyzer } from './index.js';
import { OllamaAnalyzer } from './ollama.js';
import { OpenAIAnalyzer } from './openai.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { LocalUnreachableError, AnalysisAbortedError } from './ollama.js';
import type { Analyzer, StageCall } from './index.js';
import type {
  Stage1Output,
  Stage1ChapterOutput,
  Stage2ChapterOutput,
  EmotionAnnotationOutput,
  ScriptReviewOutput,
  Stage3ChapterOutput,
  EscalationOutput,
} from '../handoff/schemas.js';

const STAGE1_RESULT: Stage1Output = {
  characters: [{ id: 'n', name: 'Narrator', role: 'narrator', color: 'narrator' }],
  chapters: [{ id: 1, title: 'One' }],
};
const STAGE1_CHAPTER_RESULT: Stage1ChapterOutput = {
  characters: [{ id: 'n', name: 'Narrator', role: 'narrator', color: 'narrator' }],
};
const STAGE2_RESULT: Stage2ChapterOutput = {
  sentences: [{ id: 1, chapterId: 1, characterId: 'n', text: 'Once upon a time.' }],
};
const EMOTION_RESULT: EmotionAnnotationOutput = {
  annotations: [{ sentenceId: 1, emotion: 'angry' }],
};
const SCRIPT_REVIEW_RESULT: ScriptReviewOutput = {
  ops: [{ id: 1, op: 'fix_emotion', emotion: 'excited', rationale: 'test' }],
};
const STAGE3_RESULT: Stage3ChapterOutput = {
  annotations: [{ sentenceId: 1, instruct: 'whisper this line' }],
};
const ESCALATION_RESULT: EscalationOutput = {
  assignments: [{ line: 12, characterId: 'wren' }],
};

function makeAnalyzer(impl: Partial<Analyzer>): Analyzer & {
  runStage1: ReturnType<typeof vi.fn>;
  runStage1Chapter: ReturnType<typeof vi.fn>;
  runStage2Chapter: ReturnType<typeof vi.fn>;
  runEmotionChapter: ReturnType<typeof vi.fn>;
  runScriptReviewChapter: ReturnType<typeof vi.fn>;
  runStage3Chapter: ReturnType<typeof vi.fn>;
  runAttributionEscalation: ReturnType<typeof vi.fn>;
} {
  return {
    runStage1: vi.fn(impl.runStage1 ?? (() => Promise.resolve(STAGE1_RESULT))),
    runStage1Chapter: vi.fn(
      impl.runStage1Chapter ?? (() => Promise.resolve(STAGE1_CHAPTER_RESULT)),
    ),
    runStage2Chapter: vi.fn(impl.runStage2Chapter ?? (() => Promise.resolve(STAGE2_RESULT))),
    runEmotionChapter: vi.fn(impl.runEmotionChapter ?? (() => Promise.resolve(EMOTION_RESULT))),
    runScriptReviewChapter: vi.fn(
      impl.runScriptReviewChapter ?? (() => Promise.resolve(SCRIPT_REVIEW_RESULT)),
    ),
    runStage3Chapter: vi.fn(
      impl.runStage3Chapter ?? (() => Promise.resolve(STAGE3_RESULT)),
    ),
    runAttributionEscalation: vi.fn(
      impl.runAttributionEscalation ?? (() => Promise.resolve(ESCALATION_RESULT)),
    ),
  };
}

const CALL: StageCall = {};

describe('FallbackAnalyzer.runStage1Chapter — fallback policy', () => {
  it('routes to the primary when it succeeds; fallback is never invoked', async () => {
    const primary = makeAnalyzer({});
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    const result = await f.runStage1Chapter('m', 1, '# p', CALL);
    expect(result).toBe(STAGE1_CHAPTER_RESULT);
    expect(primary.runStage1Chapter).toHaveBeenCalledTimes(1);
    expect(fallback.runStage1Chapter).not.toHaveBeenCalled();
  });

  it('falls back to the secondary on LocalUnreachableError', async () => {
    const primary = makeAnalyzer({
      runStage1Chapter: () => Promise.reject(new LocalUnreachableError('daemon down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    const result = await f.runStage1Chapter('m', 1, '# p', CALL);
    expect(result).toBe(STAGE1_CHAPTER_RESULT);
    expect(primary.runStage1Chapter).toHaveBeenCalledTimes(1);
    expect(fallback.runStage1Chapter).toHaveBeenCalledTimes(1);
  });

  it('does NOT fall back on a plain Error — the error propagates and the secondary is untouched', async () => {
    const primary = makeAnalyzer({
      runStage1Chapter: () => Promise.reject(new Error('validation failed')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    await expect(f.runStage1Chapter('m', 1, '# p', CALL)).rejects.toThrow(/validation failed/);
    expect(fallback.runStage1Chapter).not.toHaveBeenCalled();
  });

  it('does NOT fall back on an HTTP-like Error (e.g. Ollama returned 500) — the daemon was reachable, so fallback is forbidden', async () => {
    const primary = makeAnalyzer({
      runStage1Chapter: () =>
        Promise.reject(
          new Error('Ollama http://localhost:11434 returned 500 Internal Server Error'),
        ),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    await expect(f.runStage1Chapter('m', 1, '# p', CALL)).rejects.toThrow(/500/);
    expect(fallback.runStage1Chapter).not.toHaveBeenCalled();
  });
});

/* AnalysisAbortedError must propagate without consulting the fallback.
   An abort means the SSE client went away (or the route deliberately
   tore the run down) — falling back to Gemini would waste paid quota
   on output nobody can receive. */
describe('FallbackAnalyzer — abort policy', () => {
  it('does NOT fall back on AnalysisAbortedError; the abort propagates verbatim', async () => {
    const primary = makeAnalyzer({
      runStage1Chapter: () => Promise.reject(new AnalysisAbortedError('client gone')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    await expect(f.runStage1Chapter('m', 1, '# p', CALL)).rejects.toBeInstanceOf(
      AnalysisAbortedError,
    );
    expect(fallback.runStage1Chapter).not.toHaveBeenCalled();
  });

  it('abort propagation also applies to runStage1 and runStage2Chapter', async () => {
    const primary = makeAnalyzer({
      runStage1: () => Promise.reject(new AnalysisAbortedError('client gone')),
      runStage2Chapter: () => Promise.reject(new AnalysisAbortedError('client gone')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    await expect(f.runStage1('m', '# p', CALL)).rejects.toBeInstanceOf(AnalysisAbortedError);
    await expect(f.runStage2Chapter('m', 1, '# p', CALL)).rejects.toBeInstanceOf(
      AnalysisAbortedError,
    );
    expect(fallback.runStage1).not.toHaveBeenCalled();
    expect(fallback.runStage2Chapter).not.toHaveBeenCalled();
  });
});

describe('FallbackAnalyzer — all three Analyzer methods share the same policy', () => {
  it('runStage1 follows the same fallback rule', async () => {
    const primary = makeAnalyzer({
      runStage1: () => Promise.reject(new LocalUnreachableError('down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await f.runStage1('m', '# p', CALL);
    expect(fallback.runStage1).toHaveBeenCalledTimes(1);
  });

  it('runStage2Chapter follows the same fallback rule', async () => {
    const primary = makeAnalyzer({
      runStage2Chapter: () => Promise.reject(new LocalUnreachableError('down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await f.runStage2Chapter('m', 1, '# p', CALL);
    expect(fallback.runStage2Chapter).toHaveBeenCalledTimes(1);
  });

  it('runEmotionChapter (fs-33) follows the same fallback rule', async () => {
    const primary = makeAnalyzer({
      runEmotionChapter: () => Promise.reject(new LocalUnreachableError('down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    const result = await f.runEmotionChapter('m', 1, '# p', CALL);
    expect(result).toBe(EMOTION_RESULT);
    expect(primary.runEmotionChapter).toHaveBeenCalledTimes(1);
    expect(fallback.runEmotionChapter).toHaveBeenCalledTimes(1);
  });

  it('runEmotionChapter does NOT fall back on a plain Error', async () => {
    const primary = makeAnalyzer({
      runEmotionChapter: () => Promise.reject(new Error('validation failed')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runEmotionChapter('m', 1, '# p', CALL)).rejects.toThrow(/validation failed/);
    expect(fallback.runEmotionChapter).not.toHaveBeenCalled();
  });

  it('runEmotionChapter does NOT fall back on AnalysisAbortedError', async () => {
    const primary = makeAnalyzer({
      runEmotionChapter: () => Promise.reject(new AnalysisAbortedError('client gone')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runEmotionChapter('m', 1, '# p', CALL)).rejects.toBeInstanceOf(
      AnalysisAbortedError,
    );
    expect(fallback.runEmotionChapter).not.toHaveBeenCalled();
  });

  it('runScriptReviewChapter (fs-58) follows the same fallback rule', async () => {
    const primary = makeAnalyzer({
      runScriptReviewChapter: () => Promise.reject(new LocalUnreachableError('down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    const result = await f.runScriptReviewChapter('m', 1, '# p', CALL);
    expect(result).toBe(SCRIPT_REVIEW_RESULT);
    expect(primary.runScriptReviewChapter).toHaveBeenCalledTimes(1);
    expect(fallback.runScriptReviewChapter).toHaveBeenCalledTimes(1);
  });

  it('runScriptReviewChapter does NOT fall back on a plain Error', async () => {
    const primary = makeAnalyzer({
      runScriptReviewChapter: () => Promise.reject(new Error('validation failed')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runScriptReviewChapter('m', 1, '# p', CALL)).rejects.toThrow(
      /validation failed/,
    );
    expect(fallback.runScriptReviewChapter).not.toHaveBeenCalled();
  });

  it('runScriptReviewChapter does NOT fall back on AnalysisAbortedError', async () => {
    const primary = makeAnalyzer({
      runScriptReviewChapter: () => Promise.reject(new AnalysisAbortedError('client gone')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runScriptReviewChapter('m', 1, '# p', CALL)).rejects.toBeInstanceOf(
      AnalysisAbortedError,
    );
    expect(fallback.runScriptReviewChapter).not.toHaveBeenCalled();
  });

  it('runStage3Chapter (fs-57) follows the same fallback rule', async () => {
    const primary = makeAnalyzer({
      runStage3Chapter: () => Promise.reject(new LocalUnreachableError('down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    const result = await f.runStage3Chapter('m', 1, '# p', CALL);
    expect(result).toBe(STAGE3_RESULT);
    expect(primary.runStage3Chapter).toHaveBeenCalledTimes(1);
    expect(fallback.runStage3Chapter).toHaveBeenCalledTimes(1);
  });

  it('runStage3Chapter does NOT fall back on a plain Error', async () => {
    const primary = makeAnalyzer({
      runStage3Chapter: () => Promise.reject(new Error('validation failed')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runStage3Chapter('m', 1, '# p', CALL)).rejects.toThrow(/validation failed/);
    expect(fallback.runStage3Chapter).not.toHaveBeenCalled();
  });

  it('runStage3Chapter does NOT fall back on AnalysisAbortedError', async () => {
    const primary = makeAnalyzer({
      runStage3Chapter: () => Promise.reject(new AnalysisAbortedError('client gone')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runStage3Chapter('m', 1, '# p', CALL)).rejects.toBeInstanceOf(
      AnalysisAbortedError,
    );
    expect(fallback.runStage3Chapter).not.toHaveBeenCalled();
  });

  /* srv-59 Task 9 — runAttributionEscalation follows the same fallback
     policy as every other Analyzer method. A `null` return (empty/blocked/
     unparseable reply) is NOT an error — it just comes straight back from
     the primary without ever consulting the fallback. */
  it('runAttributionEscalation delegates to the primary when it succeeds; fallback is never invoked', async () => {
    const primary = makeAnalyzer({});
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    const result = await f.runAttributionEscalation('m', 1, 0, 'resolve these lines', CALL);
    expect(result).toBe(ESCALATION_RESULT);
    expect(primary.runAttributionEscalation).toHaveBeenCalledTimes(1);
    expect(fallback.runAttributionEscalation).not.toHaveBeenCalled();
  });

  it('runAttributionEscalation returns the primary\'s `null` verbatim without falling back', async () => {
    const primary = makeAnalyzer({ runAttributionEscalation: () => Promise.resolve(null) });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);

    const result = await f.runAttributionEscalation('m', 1, 0, 'resolve these lines', CALL);
    expect(result).toBeNull();
    expect(fallback.runAttributionEscalation).not.toHaveBeenCalled();
  });

  it('runAttributionEscalation follows the same LocalUnreachableError fallback rule', async () => {
    const primary = makeAnalyzer({
      runAttributionEscalation: () => Promise.reject(new LocalUnreachableError('down')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    const result = await f.runAttributionEscalation('m', 1, 0, 'resolve these lines', CALL);
    expect(result).toBe(ESCALATION_RESULT);
    expect(primary.runAttributionEscalation).toHaveBeenCalledTimes(1);
    expect(fallback.runAttributionEscalation).toHaveBeenCalledTimes(1);
  });

  it('runAttributionEscalation does NOT fall back on a plain Error', async () => {
    const primary = makeAnalyzer({
      runAttributionEscalation: () => Promise.reject(new Error('boom')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(f.runAttributionEscalation('m', 1, 0, 'resolve these lines', CALL)).rejects.toThrow(
      /boom/,
    );
    expect(fallback.runAttributionEscalation).not.toHaveBeenCalled();
  });

  it('runAttributionEscalation does NOT fall back on AnalysisAbortedError', async () => {
    const primary = makeAnalyzer({
      runAttributionEscalation: () => Promise.reject(new AnalysisAbortedError('client gone')),
    });
    const fallback = makeAnalyzer({});
    const f = new FallbackAnalyzer(primary, fallback);
    await expect(
      f.runAttributionEscalation('m', 1, 0, 'resolve these lines', CALL),
    ).rejects.toBeInstanceOf(AnalysisAbortedError);
    expect(fallback.runAttributionEscalation).not.toHaveBeenCalled();
  });
});

describe('FallbackAnalyzer — keyed on AnalyzerUnreachableError (#3084 wave 1)', () => {
  it('falls back on a bare AnalyzerUnreachableError from any transport, announcing the switch', async () => {
    const { AnalyzerUnreachableError } = await import('./errors.js');
    const primary = makeAnalyzer({
      runStage2Chapter: () => Promise.reject(new AnalyzerUnreachableError('endpoint down', 'openai')),
    });
    const fallback = makeAnalyzer({});
    const onFallback = vi.fn();
    const out = await new FallbackAnalyzer(primary, fallback).runStage2Chapter('m', 1, 'p', {
      onFallback,
    } as StageCall);
    expect(out).toEqual(STAGE2_RESULT);
    expect(fallback.runStage2Chapter).toHaveBeenCalledTimes(1);
    /* #3284 — the announced reason is derived from the error's own transport,
       not frozen to the Ollama wording. This error says 'openai', and the route
       renders `fallbackReason` in the UI (script-review.ts switchToFallback), so
       a hard-coded "Ollama unreachable" would re-label the pill with a daemon
       that was never involved. */
    expect(onFallback).toHaveBeenCalledWith({ reason: 'OpenAI unreachable' });
  });

  it('still announces "Ollama unreachable" for an Ollama-transport error (#3284)', async () => {
    const primary = makeAnalyzer({
      runStage2Chapter: () => Promise.reject(new LocalUnreachableError('daemon down')),
    });
    const fallback = makeAnalyzer({});
    const onFallback = vi.fn();
    const out = await new FallbackAnalyzer(primary, fallback).runStage2Chapter('m', 1, 'p', {
      onFallback,
    } as StageCall);
    expect(out).toEqual(STAGE2_RESULT);
    expect(fallback.runStage2Chapter).toHaveBeenCalledTimes(1);
    /* The transport-derived wording must not lose the Ollama case, which is the
       only one production can reach today. */
    expect(onFallback).toHaveBeenCalledWith({ reason: 'Ollama unreachable' });
  });

  it('does NOT fall back on AnalyzerHttpError (reachable but misbehaving, plan 29)', async () => {
    const { AnalyzerHttpError } = await import('./errors.js');
    const httpErr = new AnalyzerHttpError('ollama', 500, 'x', 'Ollama u returned 500 Internal Server Error: x');
    const primary = makeAnalyzer({ runStage2Chapter: () => Promise.reject(httpErr) });
    const fallback = makeAnalyzer({});
    await expect(new FallbackAnalyzer(primary, fallback).runStage2Chapter('m', 1, 'p', {})).rejects.toBe(httpErr);
    expect(fallback.runStage2Chapter).not.toHaveBeenCalled();
  });
});

/* #2366 (plan 298) — the units method routes exactly as runStage2Chapter does. */
describe('FallbackAnalyzer.runStage2ChapterUnits', () => {
  const UNITS = { u: [[1, 'Once', 'n']] as Array<[number, string, string]> };

  afterEach(() => {
    _resetUserSettingsCache();
    vi.restoreAllMocks();
  });

  it("lands on the fallback's units method when the primary is unreachable, guarded as stage 2", async () => {
    const primaryUnits = vi.fn(() => Promise.reject(new LocalUnreachableError('down')));
    const fallbackUnits = vi.fn(() => Promise.resolve(UNITS));
    const primary = { ...makeAnalyzer({}), runStage2ChapterUnits: primaryUnits };
    const fallback = { ...makeAnalyzer({}), runStage2ChapterUnits: fallbackUnits };
    const guard = vi.fn();
    const call: StageCall = { inputBody: '1: Once' };

    const out = await new FallbackAnalyzer(primary, fallback, undefined, guard).runStage2ChapterUnits('m', 1, '# p', call);

    expect(out).toBe(UNITS);
    expect(primaryUnits).toHaveBeenCalledTimes(1);
    expect(fallbackUnits).toHaveBeenCalledWith('m', 1, '# p', call);
    expect(guard).toHaveBeenCalledWith('stage2', '# p', '1: Once');
    expect(fallback.runStage2Chapter).not.toHaveBeenCalled();
  });

  it('forwards the side-tagged call, so a throttle on the fallback reports servedBy "fallback" (#5626)', async () => {
    const primary = {
      ...makeAnalyzer({}),
      runStage2ChapterUnits: vi.fn(() => Promise.reject(new LocalUnreachableError('down'))),
    };
    const fallback = {
      ...makeAnalyzer({}),
      runStage2ChapterUnits: vi.fn(async (_m: string, _c: number, _p: string, call: StageCall) => {
        call.onThrottle?.(5, 'rpm');
        return UNITS;
      }),
    };
    const onThrottle = vi.fn();

    await new FallbackAnalyzer(primary, fallback).runStage2ChapterUnits('m', 1, '# p', { onThrottle });

    expect(onThrottle).toHaveBeenCalledWith(5, 'rpm', 'fallback');
  });

  it("is forwarded by the fallback target's lazy proxy", async () => {
    const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'cuda:0', contextTokens: 32768 });
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [lab],
      analyzerEndpointKeys: {},
      configOverrides: { 'analyzer.fallback.target': 'openai:lab::qwen3-30b' },
    });
    vi.spyOn(OllamaAnalyzer.prototype, 'runStage2ChapterUnits').mockRejectedValue(new LocalUnreachableError('down'));
    const target = vi.spyOn(OpenAIAnalyzer.prototype, 'runStage2ChapterUnits').mockResolvedValue(UNITS);

    const { analyzer } = selectAnalyzer({ model: 'qwen3.5:4b' });
    await expect(analyzer.runStage2ChapterUnits!('m', 1, 'p', {})).resolves.toBe(UNITS);
    expect(target).toHaveBeenCalledWith('m', 1, 'p', {});
  });
});
